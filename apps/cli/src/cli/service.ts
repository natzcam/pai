// `pai daemon` as a background service of the person's own account, so it
// keeps running without a terminal and comes back after a crash or a
// restart: a systemd user unit on Linux, a launchd agent on macOS. It runs
// this same pai (the node and the bin.js running now) for one pai folder,
// with the environment the agents need from the terminal that set it up.

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { CliError } from './config.js'

// What the service code needs of the system: tests give their own.
export interface System {
  platform: NodeJS.Platform
  // The user's home folder (where the unit or agent file goes).
  home: string
  user: string
  uid: number
  exec: (cmd: string, args: string[]) => Promise<{ code: number, stdout: string, stderr: string }>
}

export function realSystem (): System {
  const { username, uid } = userInfo()
  return {
    platform: process.platform,
    home: homedir(),
    user: username,
    uid,
    exec: async (cmd, args) => await new Promise((resolve) => {
      execFile(cmd, args, { encoding: 'utf8' }, (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof err.code === 'number' ? err.code : 127
        resolve({ code, stdout, stderr: err !== null && typeof err.code !== 'number' ? err.message : stderr })
      })
    })
  }
}

// How the service runs pai.
export interface ServiceSpec {
  // The pai folder (--home), which also names the service.
  paiHome: string
  // node, the pai bin.js, and the daemon's arguments.
  command: string[]
  // What the agents need of the setting-up terminal's environment (PATH,
  // their API keys, proxies): a service starts with almost none.
  env: Record<string, string>
}

export interface ServiceState {
  installed: boolean
  running: boolean
  // How to see its logs.
  logs: string
  // Where its file is.
  file: string
  // Set when it runs a node or pai that's gone (an upgrade moved them).
  broken: string | null
}

export interface ServiceManager {
  readonly kind: string
  install (spec: ServiceSpec): Promise<void>
  uninstall (): Promise<void>
  restart (): Promise<void>
  state (): Promise<ServiceState>
  // Anything to tell the person after installing; linger: the user whose
  // services stop at logout (systemd), which `loginctl enable-linger` changes.
  notes (): Promise<Array<{ text: string, linger?: string }>>
}

// The service's name: plain for the default folder, else with a hash of
// the folder, so two pai folders can each have one.
export function serviceName (paiHome: string, sys: System): string {
  if (paiHome === join(sys.home, '.pai')) return 'pai'
  return `pai-${createHash('sha256').update(paiHome).digest('hex').slice(0, 8)}`
}

// Whether this system can run pai in the background now: systemd's user
// manager reachable (not in WSL without systemd, a container, or an SSH
// session with no user bus), or macOS's launchd.
export async function serviceAvailable (sys: System): Promise<boolean> {
  if (sys.platform === 'darwin') return true
  if (sys.platform !== 'linux') return false
  return (await sys.exec('systemctl', ['--user', 'show-environment'])).code === 0
}

export function serviceManager (paiHome: string, sys: System): ServiceManager {
  const name = serviceName(paiHome, sys)
  if (sys.platform === 'linux') return systemd(name, paiHome, sys)
  if (sys.platform === 'darwin') return launchd(name, paiHome, sys)
  throw new CliError(`pai runs in the background on Linux (systemd) and macOS (launchd), not ${sys.platform}: keep \`pai daemon\` running in a terminal instead`)
}

// The command the service runs, kept beside it so a missing node or pai
// can be named (the unit or agent file itself is the system's format).
function specFile (paiHome: string): string {
  return join(paiHome, 'service.json')
}

async function writeSpec (spec: ServiceSpec): Promise<void> {
  await writeFile(specFile(spec.paiHome), JSON.stringify({ command: spec.command }) + '\n', { mode: 0o600 })
}

async function brokenSpec (paiHome: string): Promise<string | null> {
  let command: unknown
  try {
    command = (JSON.parse(await readFile(specFile(paiHome), 'utf-8')) as { command?: unknown }).command
  } catch {
    return null
  }
  if (!Array.isArray(command)) return null
  for (const file of command.slice(0, 2)) {
    if (typeof file === 'string' && !(await exists(file))) return `it runs ${file}, which is gone (moved by an upgrade?): run \`pai init\` again to point it at this pai`
  }
  return null
}

function systemd (name: string, paiHome: string, sys: System): ServiceManager {
  const unit = `${name}.service`
  const file = join(sys.home, '.config', 'systemd', 'user', unit)
  const ctl = async (...args: string[]): Promise<{ code: number, stdout: string, stderr: string }> => await sys.exec('systemctl', ['--user', ...args])
  const must = async (...args: string[]): Promise<void> => {
    const r = await ctl(...args)
    if (r.code !== 0) throw new CliError(`systemctl --user ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`)
  }
  const remove = async (): Promise<void> => {
    if (await exists(file)) {
      await ctl('disable', '--now', unit)
      await rm(file, { force: true })
    }
    await rm(specFile(paiHome), { force: true })
    await ctl('daemon-reload')
  }
  return {
    kind: `systemd user unit ${unit}`,
    async install (spec) {
      await mkdir(join(file, '..'), { recursive: true })
      // Private: the environment can hold API keys.
      await writeFile(file, systemdUnit(spec), { mode: 0o600 })
      await writeSpec(spec)
      try {
        await must('daemon-reload')
        await must('enable', unit)
        // restart, not start: a reinstall runs the new command.
        await must('restart', unit)
      } catch (err) {
        await remove()
        throw err
      }
    },
    uninstall: remove,
    async restart () {
      if (!(await exists(file))) throw new CliError('pai doesn\'t run in the background here: `pai init` sets that up')
      await must('restart', unit)
    },
    async state () {
      const installed = await exists(file)
      const running = installed && (await ctl('is-active', '--quiet', unit)).code === 0
      return { installed, running, logs: `journalctl --user -u ${unit} -f`, file, broken: installed ? await brokenSpec(paiHome) : null }
    },
    async notes () {
      const linger = await sys.exec('loginctl', ['show-user', sys.user, '--property=Linger', '--value'])
      if (linger.code === 0 && linger.stdout.trim() === 'no') {
        return [{ text: `It runs while you're logged in. To keep it running after you log out, and start it at boot: loginctl enable-linger ${sys.user}`, linger: sys.user }]
      }
      return []
    }
  }
}

// A systemd unit. The daemon closes its agents and its connections on
// SIGTERM (KillMode=mixed sends that to the daemon alone, then cleans up).
export function systemdUnit (spec: ServiceSpec): string {
  return [
    '[Unit]',
    'Description=pai: your coding agents, from your phone',
    'Wants=network-online.target',
    'After=network-online.target',
    '',
    '[Service]',
    `ExecStart=${spec.command.map((w) => systemdQuote(w, true)).join(' ')}`,
    ...Object.entries(spec.env).map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`, false)}`),
    'Restart=on-failure',
    'RestartSec=5',
    'KillMode=mixed',
    '',
    '[Install]',
    'WantedBy=default.target',
    ''
  ].join('\n')
}

// One word for systemd: quoted, with its specifiers (%) kept, and in a
// command line ($: systemd expands variables there) its dollars.
function systemdQuote (word: string, command: boolean): string {
  const quoted = word.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\n/g, ' ')
  return `"${command ? quoted.replace(/\$/g, '$$$$') : quoted}"`
}

function launchd (name: string, paiHome: string, sys: System): ServiceManager {
  const label = name === 'pai' ? 'dev.pai.daemon' : `dev.pai.daemon.${name.slice(4)}`
  const file = join(sys.home, 'Library', 'LaunchAgents', `${label}.plist`)
  const domain = `gui/${sys.uid}`
  const log = join(paiHome, 'daemon.log')
  const loaded = async (): Promise<boolean> => (await sys.exec('launchctl', ['print', `${domain}/${label}`])).code === 0
  const must = async (...args: string[]): Promise<{ stdout: string }> => {
    const r = await sys.exec('launchctl', args)
    if (r.code !== 0) throw new CliError(`launchctl ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`)
    return r
  }
  // bootout returns before the job is gone: wait for it, so a bootstrap or
  // a daemon in the terminal doesn't meet the old one.
  const unload = async (): Promise<void> => {
    if (!(await loaded())) return
    await sys.exec('launchctl', ['bootout', `${domain}/${label}`])
    for (let i = 0; i < 100 && await loaded(); i++) await new Promise((resolve) => setTimeout(resolve, 100))
    if (await loaded()) throw new CliError(`launchctl didn't unload ${label}: try \`launchctl bootout ${domain}/${label}\``)
  }
  return {
    kind: `launchd agent ${label}`,
    async install (spec) {
      await mkdir(join(file, '..'), { recursive: true })
      await unload()
      // Private: the environment can hold API keys.
      await writeFile(file, launchdPlist(label, spec, log), { mode: 0o600 })
      await writeSpec(spec)
      try {
        await must('bootstrap', domain, file)
      } catch (err) {
        await rm(file, { force: true })
        await rm(specFile(paiHome), { force: true })
        throw err
      }
    },
    async uninstall () {
      await unload()
      await rm(file, { force: true })
      await rm(specFile(paiHome), { force: true })
    },
    async restart () {
      if (!(await exists(file))) throw new CliError('pai doesn\'t run in the background here: `pai init` sets that up')
      if (await loaded()) await must('kickstart', '-k', `${domain}/${label}`)
      else await must('bootstrap', domain, file)
    },
    async state () {
      const installed = await exists(file)
      const r = installed ? await sys.exec('launchctl', ['print', `${domain}/${label}`]) : null
      return { installed, running: r !== null && r.code === 0 && /state = running/.test(r.stdout), logs: `tail -f ${log}`, file, broken: installed ? await brokenSpec(paiHome) : null }
    },
    async notes () {
      return [{ text: 'It runs while you\'re logged in, and starts again when you log in.' }]
    }
  }
}

export function launchdPlist (label: string, spec: ServiceSpec, log: string): string {
  const str = (s: string): string => `<string>${s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</string>`
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>', `  ${str(label)}`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...spec.command.map((w) => `    ${str(w)}`),
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...Object.entries(spec.env).flatMap(([k, v]) => [`    <key>${k}</key>`, `    ${str(v)}`]),
    '  </dict>',
    '  <key>RunAtLoad</key>', '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>', '    <false/>',
    '  </dict>',
    '  <key>ThrottleInterval</key>', '  <integer>5</integer>',
    '  <key>StandardOutPath</key>', `  ${str(log)}`,
    '  <key>StandardErrorPath</key>', `  ${str(log)}`,
    '</dict>',
    '</plist>',
    ''
  ].join('\n')
}

async function exists (file: string): Promise<boolean> {
  return await access(file).then(() => true, () => false)
}
