// The command line, on a computer that hosts agents for your phone: make
// or join your identity, add and remove devices (your phone, another
// computer), and run the daemon that hosts the agents.

import { mkdir } from 'node:fs/promises'
import type { Readable } from 'node:stream'
import { homedir, hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import QRCode from 'qrcode'
import type { BootstrapNode } from 'hyperdht'
import { ENV_KEEP, Host, Pai, Worker, createIdentity, joinDevice, loadKeyPair, lockStorage } from '@pai/core'
import type { Env, Setup } from './config.js'
import { CliError, daemonConnection, ensureToken, hasIdentity, homeDir, readIdentity, readSetup, removeDaemonAddress, writeDaemonAddress, writeIdentity, writeSetup } from './config.js'
import { describe, detect } from './detect.js'
import { control, devicesOf, startControl } from './control.js'
import type { DaemonStatus, DeviceList } from './control.js'
import { realSystem, serviceAvailable, serviceManager } from './service.js'
import type { ServiceState, System } from './service.js'

export interface CliIo extends Env {
  stdout: { write (s: string): unknown }
  stderr: { write (s: string): unknown, isTTY?: boolean }
  stdin: Readable & { isTTY?: boolean }
  signal?: AbortSignal
  // This pai's bin.js, which the background service runs.
  self?: string
  // The system `pai service` installs into (tests give their own).
  system?: System
  // How long init waits for pai in the background to start, and then to
  // answer, to show the phone's pairing code (default 30 s; tests give
  // their own).
  startWait?: number
}

export const USAGE = `pai: your coding agents, from your phone

Set up this computer (once)
  init [--name <n>]           a new identity, with this computer as its
                              first device (default name: the machine's)
  init --device <code> [--name <n>]
                              this computer joins your identity instead,
                              with a code from \`pai device invite\` on one
                              of your running devices
                              At a terminal, init shows the agents it finds
                              here (Claude Code, Codex, Antigravity,
                              Ollama, LM Studio, ...), asks for the agents' Claude Code config
                              folder, keeps that for \`pai daemon\`, and
                              starts it: in the
                              background (it starts again after a crash and
                              when you log in) or in the terminal. Then,
                              with no other device yet, it shows a pairing
                              code (and its QR) for the pai app's Join. Run again
                              on a computer set up already, it asks again.
       [--claude-config <dir>]
                              that answer as a flag (not at a terminal:
                              kept for \`pai daemon\`, which isn't started)

Your devices (through the running daemon)
  device invite [--hours <h>] a one-use pairing code (and, at a terminal,
                              its QR) for the pai app's Join (or another
                              computer's init --device); this daemon has to
                              be running when it's used
  device list [--json]        your identity's devices, and which are
                              connected now
  device remove <device>      take a lost phone or an old computer out

  id                          your identity and this device
  status [--json]             is the daemon running here, and how: its
                              agents, devices, network, service

Run it
  daemon                      host agents for your phone: Claude Code,
                              Codex and Antigravity in any folder you pick
                              in the app, and local models (Ollama, LM Studio)
         [--claude-config <dir>]
                              the agents' own Claude Code config folder, so
                              they don't use your settings, hooks and
                              CLAUDE.md (log in once: CLAUDE_CONFIG_DIR=<dir>
                              claude; default: init's, or else yours)
  service status | restart | uninstall
                              pai in the background (systemd on Linux,
                              launchd on macOS), which init sets up

Everywhere
  --home <dir>                this computer's pai folder (default ~/.pai,
                              or PAI_HOME)
  --bootstrap <host:port>     DHT bootstrap node (repeat; tests)
`

const OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  home: { type: 'string' },
  bootstrap: { type: 'string', multiple: true },
  name: { type: 'string' },
  device: { type: 'string' },
  hours: { type: 'string' },
  json: { type: 'boolean' },
  'claude-config': { type: 'string' }
} as const

type Flags = ReturnType<typeof parse>['values']

function parse (argv: string[]) {
  return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true })
}

// Runs one CLI command and returns the exit code.
export async function run (argv: string[], io: CliIo): Promise<number> {
  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse(argv)
  } catch (err) {
    io.stderr.write(`${(err as Error).message}\n\n${USAGE}`)
    return 2
  }
  const { values: flags, positionals } = parsed
  const [command, ...args] = positionals
  if (flags.help || command === 'help') {
    io.stdout.write(USAGE)
    return 0
  }
  try {
    switch (command) {
      case 'init': return await init(flags, io)
      case 'id': return await id(flags, io)
      case 'device': return await device(args, flags, io)
      case 'daemon': return await daemon(flags, io)
      case 'status': return await status(flags, io)
      case 'service': return await service(args, flags, io)
      case undefined:
        io.stderr.write(USAGE)
        return 2
      default:
        io.stderr.write(`Unknown command: ${command}\n\n${USAGE}`)
        return 2
    }
  } catch (err) {
    io.stderr.write(`pai: ${(err as Error).message ?? String(err)}\n`)
    return err instanceof CliError ? err.exitCode : 1
  }
}

// At a terminal, init asks how this computer hosts, then runs the daemon:
// in the background (a service) if the system has them and the person
// wants it, else here. Run again on a computer already set up, it asks
// the hosting questions again, and keeps the identity.
async function init (flags: Flags, io: CliIo): Promise<number> {
  const home = homeDir(flags.home, io)
  const interactive = io.stdin.isTTY === true
  const existing = await hasIdentity(home)
  if (existing && (!interactive || flags.device !== undefined)) throw new CliError(`${home} already has an identity (delete it to start over)`)
  let name = existing ? (await readIdentity(home)).name : cleanName(flags.name ?? hostname()) || 'computer'
  let claudeConfig = flags['claude-config'] === undefined ? null : expand(flags['claude-config'], io)
  const ask = interactive ? asker(io) : null
  try {
    if (ask) {
      if (existing) io.stdout.write(`pai is set up here already, as ${name} (${home}): this sets up how it hosts again (Enter keeps each answer).\n`)
      const found = await detect(io.env.PATH)
      io.stdout.write(describe(found) + '\n')
      if (!existing && flags.name === undefined) name = cleanName(await ask(`This computer's name, as the phone shows it [${name}]: `) ?? '') || name
      // Run again, the saved setup is what Enter keeps.
      const saved = existing ? await readSetup(home) : null
      const kept = flags['claude-config'] === undefined ? saved?.claudeConfig ?? null : null
      if (claudeConfig === null && found.harnesses[0]!.ready) {
        io.stdout.write('Claude Code agents can have a config folder of their own, so they don\'t run your settings, hooks and CLAUDE.md.\n')
        const answer = (await ask(kept ? `Their folder ("none": they use yours) [${kept}]: ` : 'Their folder (empty: they use yours) []: '))?.trim()
        claudeConfig = answer === 'none' ? null : answer ? expand(answer, io) : kept
      } else {
        // Not asked (Claude Code isn't on this PATH): the saved one stays.
        claudeConfig ??= kept
      }
    }
    const setup: Setup | null = interactive || claudeConfig !== null ? { claudeConfig } : null
    // Before the identity, so a bad folder leaves nothing half made.
    if (claudeConfig !== null) {
      await mkdir(claudeConfig, { recursive: true }).catch((err: Error) => { throw new CliError(`Can't make the Claude Code config folder ${claudeConfig}: ${err.message}`) })
    }
    if (!existing) await makeIdentity(home, name, flags, io)
    if (setup) await writeSetup(home, setup)
    if (!existing) io.stdout.write(`Kept in ${home}: keep it private.\n`)
    if (claudeConfig !== null) io.stdout.write(`Log the agents' Claude Code in once: CLAUDE_CONFIG_DIR=${claudeConfig} claude\n`)
    if (!ask) {
      io.stdout.write(`Next: run \`pai daemon\`, then \`pai device invite\` for the phone app's Join.\n`)
      return 0
    }
    // In the background, if this system has services and the person wants it.
    const sys = io.system ?? realSystem()
    const svc = io.self && await serviceAvailable(sys) ? serviceManager(home, sys) : null
    if (svc) {
      io.stdout.write('\npai can run in the background: it keeps running without this terminal, and starts again after a crash or when you log in.\n')
      if (yes(await ask('Run it in the background? [Y/n] '), true)) {
        try {
          return await installService(home, io, sys, ask)
        } catch (err) {
          // The daemon in a terminal holds the folder: nothing to fall back to.
          if (err instanceof CliError && /running here in a terminal/.test(err.message)) throw err
          io.stderr.write(`pai: ${(err as Error).message}\nIt runs in this terminal instead.\n`)
        }
      } else if ((await svc.state()).installed) {
        await svc.uninstall()
        io.stdout.write(`Removed ${svc.kind}: it runs in this terminal now.\n`)
      }
    }
    if (await daemonConnection(home).then(() => true, () => false)) {
      io.stdout.write('pai daemon is running already: stop it (Ctrl-C) and start it again (`pai daemon`) to host this way.\n')
      // No code from this daemon: the restart would drop it.
      io.stdout.write('To add a phone after that: `pai device invite`, and Join with the code in the pai app.\n')
      return 0
    }
    io.stdout.write('\nStarting pai daemon (Ctrl-C stops it; `pai daemon` starts it again, and `pai init` can run it in the background).\n')
  } finally {
    ask?.close()
  }
  return await daemon(flags, io, { pair: true })
}

// With no other device yet, a pairing code from the daemon in the
// background, shown for the app's Join. It waits up to `wait` ms for the
// daemon to start, and as long again for its answers.
async function pairPhone (home: string, io: CliIo, wait: number): Promise<void> {
  const until = Date.now() + wait
  let at = await daemonConnection(home).catch(() => null)
  if (!at) io.stdout.write('Waiting for it to start…\n')
  while (!at && Date.now() < until && io.signal?.aborted !== true) {
    await new Promise((resolve) => setTimeout(resolve, 250))
    at = await daemonConnection(home).catch(() => null)
  }
  try {
    if (!at) throw new Error('not started yet')
    const signal = AbortSignal.any([AbortSignal.timeout(wait), ...(io.signal ? [io.signal] : [])])
    const list = await control<DeviceList>(at, 'GET', undefined, '/devices', signal)
    if (list.devices.length > 1) {
      io.stdout.write(ANOTHER)
      return
    }
    io.stdout.write(await pairing(await control<{ code: string, expires: number }>(at, 'POST', { action: 'invite' }, '/devices', signal)))
  } catch {
    io.stdout.write('For your phone: run `pai device invite` once `pai status` says pai is running, and Join with the code in the pai app.\n')
  }
}

// What init says instead of a code when the identity has other devices:
// they don't say whether one is a phone.
const ANOTHER = 'To add a phone or another computer: `pai device invite` makes a pairing code.\n'

// A pairing code as init shows it: how to use it, its QR, the code.
async function pairing (res: { code: string, expires: number }): Promise<string> {
  const qr = await QRCode.toString(res.code, { type: 'terminal', small: true })
  return `\nAdd your phone: in the pai app, tap Join, then scan this or type the code.\n${qr}\n  ${res.code}\n\n${inviteNote(res.expires)}\n`
}

function inviteNote (expires: number): string {
  return `One use, until ${new Date(expires).toLocaleString()}. (Another computer joins with pai init --device <code>.) Keep pai running until it's used.`
}

// A new identity, or this computer joining one (--device).
async function makeIdentity (home: string, name: string, flags: Flags, io: CliIo): Promise<void> {
  const keyPair = await loadKeyPair(home)
  const unlock = await lock(home)
  try {
    if (flags.device !== undefined) {
      io.stdout.write('Looking for one of your devices (the one that made the code has to be running)…\n')
      const keys = await joinDevice({ storage: home, keyPair, code: flags.device, name, ...bootstrapOf(flags), ...(io.signal ? { signal: io.signal } : {}) })
        .catch((err: Error) => { throw new CliError(err.message) })
      await writeIdentity(home, { keys, name })
      io.stdout.write(`This computer is now a device of identity ${hex(keys.identity)}.\n`)
    } else {
      const keys = await createIdentity({ storage: home, keyPair, name })
      await writeIdentity(home, { keys, name })
      io.stdout.write(`identity: ${hex(keys.identity)}  (this computer is ${hex(keyPair.publicKey).slice(0, 8)}…, ${name})\n`)
    }
  } finally {
    await unlock()
  }
}

type Ask = ((prompt: string) => Promise<string | null>) & { close: () => void }

// Reads answers a line at a time; null once the input ends. Ctrl-C (the
// abort signal) stops init.
function asker (io: CliIo): Ask {
  const rl = createInterface({ input: io.stdin, terminal: false })
  const lines = rl[Symbol.asyncIterator]()
  const ask = async (prompt: string): Promise<string | null> => {
    if (io.signal?.aborted) throw new CliError('Stopped', 130)
    io.stdout.write(prompt)
    let onAbort = (): void => {}
    const stopped = new Promise<never>((_resolve, reject) => {
      onAbort = () => { reject(new CliError('Stopped', 130)) }
      io.signal?.addEventListener('abort', onAbort, { once: true })
    })
    try {
      const next = await Promise.race([lines.next(), stopped])
      return next.done === true ? null : String(next.value)
    } finally {
      io.signal?.removeEventListener('abort', onAbort)
    }
  }
  return Object.assign(ask, { close: () => { rl.close() } })
}

function expand (path: string, io: CliIo): string {
  return resolve(io.cwd, path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path)
}

function cleanName (name: string): string {
  return name.trim().slice(0, 200)
}

async function id (flags: Flags, io: CliIo): Promise<number> {
  const home = homeDir(flags.home, io)
  const { keys, name } = await readIdentity(home)
  const keyPair = await loadKeyPair(home)
  io.stdout.write(`identity: ${hex(keys.identity)}\ndevice:   ${hex(keyPair.publicKey)}  (${name})\n`)
  return 0
}

// The running daemon, or why there's none: with pai in the background,
// \`pai daemon\` in a terminal isn't the answer (it would fight the service).
async function connect (home: string, io: CliIo): Promise<{ url: string, token: string }> {
  try {
    return await daemonConnection(home)
  } catch (err) {
    const svc = await serviceState(home, io)
    if (svc?.running === true) throw new CliError('pai is starting in the background: try again in a moment')
    if (svc?.installed === true) throw new CliError(`pai is set up to run in the background, but isn't running${svc.broken ? `: ${svc.broken}` : ''}. Its logs: ${svc.logs} (\`pai service restart\` starts it again)`)
    throw err
  }
}

async function device (args: string[], flags: Flags, io: CliIo): Promise<number> {
  const [sub, target] = args
  const home = homeDir(flags.home, io)
  const at = async (): Promise<{ url: string, token: string }> => await connect(home, io)
  switch (sub) {
    case 'invite': {
      const hours = flags.hours === undefined ? undefined : Number(flags.hours)
      if (hours !== undefined && !(hours > 0)) throw new CliError('--hours must be a positive number', 2)
      const res = await control<{ code: string, expires: number }>(await at(), 'POST', { action: 'invite', ...(hours ? { hours } : {}) })
      io.stdout.write(`${res.code}\n`)
      // At a terminal, the code as a QR for the app's Scan too (the code
      // alone stays on stdout, for a pipe).
      if (io.stderr.isTTY) io.stderr.write(await QRCode.toString(res.code, { type: 'terminal', small: true }))
      io.stderr.write(`In the pai app: Join, then scan it or type this code. ${inviteNote(res.expires)}\n`)
      return 0
    }
    case 'list': {
      const list = await control<DeviceList>(await at(), 'GET')
      if (flags.json) {
        io.stdout.write(JSON.stringify(list, null, 2) + '\n')
        return 0
      }
      io.stdout.write(`Identity ${list.identity}\n`)
      for (const d of list.devices) io.stdout.write(`  ${d.device}  ${d.name ?? ''}${d.device === list.device ? '  (this computer)' : d.connected ? '  (connected)' : ''}\n`)
      return 0
    }
    case 'remove': {
      if (!target || !/^[0-9a-f]{64}$/i.test(target)) throw new CliError('device remove needs a device id (64 hex characters: pai device list shows them)', 2)
      await control(await at(), 'POST', { action: 'remove', device: target.toLowerCase() })
      io.stdout.write(`Removed device ${target.slice(0, 8)}…: your other devices stop talking to it as they hear.\n`)
      return 0
    }
    default:
      throw new CliError('Usage: pai device invite | list | remove <device id>', 2)
  }
}

// `pair` (from init): with no other device yet, it shows a pairing code.
async function daemon (flags: Flags, io: CliIo, opts: { pair?: boolean } = {}): Promise<number> {
  const home = homeDir(flags.home, io)
  const { keys, name } = await readIdentity(home)
  // The flags, read as init reads them, win over init's setup.
  const setup = flags['claude-config'] !== undefined ? null : await readSetup(home)
  const claudeConfig = flags['claude-config'] !== undefined ? expand(flags['claude-config'], io) : setup?.claudeConfig ?? undefined
  const pai = new Pai({ storage: home, keys, ...bootstrapOf(flags) })
  const host = new Host({
    storage: home,
    env: io.env,
    name,
    get device () { return pai.device },
    isDevice: (d) => pai.devices().some((x) => x.device === d),
    ...(claudeConfig !== undefined ? { claudeConfigDir: claudeConfig } : {})
  })
  try {
    // A phone that connects finds the agents already here.
    await pai.ready(async () => {
      await host.open().catch((err: Error) => { throw new CliError(`Can't start the host: ${err.message}`) })
      pai.addService(host)
    })
  } catch (err) {
    await host.close().catch(() => {})
    await pai.close().catch(() => {})
    throw !(err instanceof CliError) && /lock/i.test((err as Error).message) ? new CliError(`${home} is in use by another pai process (is \`pai daemon\` running?)`) : err
  }
  let ctl: { url: string, close: () => Promise<void> } | null = null
  let worker: Worker | null = null
  try {
    // Runs this computer's agents' turns in group chats and workflows.
    const jobs = new Worker({ device: pai.device, host, work: () => pai.work })
    worker = jobs
    pai.on('work', () => { jobs.check() })
    jobs.check()
    const since = Date.now()
    ctl = await startControl(pai, await ensureToken(home), async () => await daemonStatus(pai, host, { name, since, claudeConfig: claudeConfig ?? null }))
    await writeDaemonAddress(home, { url: ctl.url, pid: process.pid })
    const list = devicesOf(pai)
    io.stdout.write(`pai is hosting agents for your phone, as ${name}\n`)
    io.stdout.write(`identity: ${list.identity}\ndevice: ${list.device}\n`)
    if (list.devices.length === 1) {
      const invite = opts.pair === true ? await pai.inviteDevice().catch(() => null) : null
      io.stdout.write(invite ? await pairing(invite) : 'No phone yet: run `pai device invite` in another terminal, and Join with the code in the pai app.\n')
    } else if (opts.pair === true) {
      io.stdout.write(ANOTHER)
    }
    let told = pai.problem
    pai.on('change', () => {
      if (pai.problem !== told) {
        told = pai.problem
        if (told) io.stderr.write(`${told}\n`)
      }
    })
    await aborted(io.signal)
  } finally {
    worker?.stop()
    await removeDaemonAddress(home, process.pid)
    await ctl?.close()
    await host.close()
    await pai.close()
  }
  return 0
}

// What the control server says to `pai status`.
async function daemonStatus (pai: Pai, host: Host, at: { name: string, since: number, claudeConfig: string | null }): Promise<DaemonStatus> {
  const { harnesses } = await host.info()
  const agents = host.agents().map((a) => ({ name: a.name, harness: a.harness, folder: a.cwd, mode: a.mode, busy: host.busy(a.id) }))
  return { name: at.name, pid: process.pid, since: at.since, claudeConfig: at.claudeConfig, harnesses, agents, network: pai.network, problem: pai.problem, devices: devicesOf(pai) }
}

async function status (flags: Flags, io: CliIo): Promise<number> {
  const home = homeDir(flags.home, io)
  const { name } = await readIdentity(home)
  const svc = await serviceState(home, io)
  let st: DaemonStatus | null = null
  let down: string | null = null
  try {
    st = await control<DaemonStatus>(await daemonConnection(home), 'GET', undefined, '/status')
  } catch (err) {
    down = (err as Error).message
  }
  if (flags.json) {
    io.stdout.write(JSON.stringify({ running: st !== null, daemon: st, service: svc }, null, 2) + '\n')
    return st ? 0 : 3
  }
  const out = (line: string): void => { io.stdout.write(line + '\n') }
  if (!st && svc?.running === true) {
    // The service's daemon answers once it's on the network.
    out(`pai is starting in the background here (${name}, ${svc.kind}): try again in a moment. Its logs: ${svc.logs}`)
    return 3
  }
  if (!st) {
    out(`pai isn't running here (${name}, ${home}).`)
    if (down && !/isn't running here/.test(down)) out(`  ${down}`)
    if (svc?.installed) out(`It's set up to run in the background (${svc.kind}), but isn't running${svc.broken ? `: ${svc.broken}` : ''}. Its logs: ${svc.logs}`)
    else out('Start it with `pai daemon`, or run `pai init` to keep it running in the background.')
    return 3
  }
  out(`pai is running here as ${st.name} (pid ${st.pid}, for ${ago(Date.now() - st.since)})`)
  if (st.problem) out(`  ! ${st.problem}`)
  out(`background: ${svc === null ? 'not available on this system' : svc.installed ? `${svc.kind}, ${svc.running ? 'running' : 'not running'} (logs: ${svc.logs})` : 'no, in a terminal (`pai init` can run it in the background)'}`)
  if (svc?.broken) out(`  ! ${svc.broken}`)
  if (st.claudeConfig) out(`Claude Code config: ${st.claudeConfig}`)
  out(`harnesses: ${st.harnesses.map((h) => `${h.name}${h.installed ? '' : ' (not installed)'}`).join(', ')}`)
  out(`network: ${networkLine(st.network)}`)
  const others = st.devices.devices.filter((d) => d.device !== st.devices.device)
  out(`devices: ${others.length === 0 ? 'none yet (`pai device invite` makes a code for the app)' : `${others.filter((d) => d.connected).length} of ${others.length} connected`}`)
  for (const d of others) out(`  ${d.connected ? '●' : '○'} ${d.name ?? d.device.slice(0, 8) + '…'}`)
  out(`agents: ${st.agents.length === 0 ? 'none yet (make one in the app)' : st.agents.length}`)
  for (const a of st.agents) {
    out(`  ${a.busy ? '▶' : '·'} ${a.name} (${a.harness}, ${a.mode})${a.harness === 'local' ? '' : `  ${a.folder}`}`)
  }
  return 0
}

// What the network means for reaching this computer.
function networkLine (n: DaemonStatus['network']): string {
  if (!n.online) return 'offline: no route to the DHT, so your devices can\'t find this computer'
  const where = n.host ? ` (seen as ${n.host}${n.port ? `:${n.port}` : ''})` : ''
  const links = `${n.connections} connection${n.connections === 1 ? '' : 's'}`
  if (!n.firewalled) return `reachable directly${where}, ${links}`
  if (n.randomized) return `behind a NAT that changes ports per peer${where}, ${links}. A phone behind the same kind of NAT (often mobile data) may not connect; Wi-Fi or another network usually does`
  return `behind a NAT, reachable by holepunching${where}, ${links}`
}

function ago (ms: number): string {
  const m = Math.floor(ms / 60_000)
  if (m < 1) return 'under a minute'
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return h < 48 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} days`
}

async function serviceState (home: string, io: CliIo): Promise<(ServiceState & { kind: string }) | null> {
  try {
    const m = serviceManager(home, io.system ?? realSystem())
    return { ...(await m.state()), kind: m.kind }
  } catch {
    return null
  }
}

async function service (args: string[], flags: Flags, io: CliIo): Promise<number> {
  const [sub] = args
  const home = homeDir(flags.home, io)
  const sys = io.system ?? realSystem()
  switch (sub) {
    case 'status': {
      const m = serviceManager(home, sys)
      const st = await m.state()
      if (flags.json) {
        io.stdout.write(JSON.stringify({ kind: m.kind, ...st }, null, 2) + '\n')
      } else if (!st.installed) {
        io.stdout.write('pai doesn\'t run in the background here (`pai init` sets that up).\n')
      } else {
        io.stdout.write(`${m.kind}: ${st.running ? 'running' : 'not running'}\nfile: ${st.file}\nlogs: ${st.logs}\n`)
        if (st.broken) io.stdout.write(`! ${st.broken}\n`)
      }
      return st.running ? 0 : 3
    }
    case 'restart': {
      await serviceManager(home, sys).restart()
      io.stdout.write('Restarted pai in the background.\n')
      return 0
    }
    case 'uninstall': {
      const m = serviceManager(home, sys)
      await m.uninstall()
      io.stdout.write(`Removed ${m.kind}: pai no longer runs in the background (\`pai daemon\` runs it in a terminal, \`pai init\` sets the background up again).\n`)
      return 0
    }
    default:
      throw new CliError('Usage: pai service status | restart | uninstall', 2)
  }
}

// Runs the daemon in the background for this pai folder, as init's setup
// says (the service runs plain \`pai daemon\`), and asks whether it may
// keep running after logout.
async function installService (home: string, io: CliIo, sys: System, ask: Ask): Promise<number> {
  const m = serviceManager(home, sys)
  const before = await m.state()
  // A daemon in a terminal would hold the folder's lock, and the service
  // would fail to start.
  if (!before.running && await daemonConnection(home).then(() => true, () => false)) {
    throw new CliError('pai daemon is running here in a terminal: stop it (Ctrl-C), then run pai init again')
  }
  const env = serviceEnv(io.env)
  await m.install({ paiHome: home, command: [process.execPath, io.self!, 'daemon', '--home', home], env })
  io.stdout.write(`pai runs in the background now (${m.kind}), with this terminal's ${Object.keys(env).join(', ')}.\nlogs: ${(await m.state()).logs}\n`)
  for (const note of await m.notes()) {
    io.stdout.write(note.text + '\n')
    if (note.linger !== undefined && yes(await ask('Keep it running after you log out, and start it at boot? [y/N] '), false)) {
      const r = await sys.exec('loginctl', ['enable-linger', note.linger])
      io.stdout.write(r.code === 0 ? 'Done: it runs without you logged in.\n' : `loginctl said: ${(r.stderr || r.stdout).trim()} (run it yourself: loginctl enable-linger ${note.linger})\n`)
    }
  }
  await pairPhone(home, io, io.startWait ?? 30_000)
  io.stdout.write('`pai status` shows how it\'s doing.\n')
  return 0
}

// What the agents need of this terminal's environment (the host's own
// ENV_KEEP), less what the service manager gives every service itself.
function serviceEnv (env: NodeJS.ProcessEnv): Record<string, string> {
  const own = new Set(['HOME', 'USER', 'SHELL', 'TMPDIR', 'XDG_RUNTIME_DIR'])
  const out: Record<string, string> = {}
  for (const k of ENV_KEEP) {
    const v = env[k]
    if (!own.has(k) && v !== undefined && v !== '') out[k] = v
  }
  out.PATH ??= '/usr/local/bin:/usr/bin:/bin'
  return out
}

function yes (answer: string | null, byDefault: boolean): boolean {
  const a = answer?.trim().toLowerCase() ?? ''
  return a === '' ? byDefault : a === 'y' || a === 'yes'
}

async function lock (home: string): Promise<() => Promise<void>> {
  try {
    return await lockStorage(home)
  } catch (err) {
    throw new CliError(`${(err as Error).message}. Stop pai daemon first.`)
  }
}

function bootstrapOf (flags: Flags): { bootstrap?: BootstrapNode[] } {
  if (!flags.bootstrap?.length) return {}
  return {
    bootstrap: flags.bootstrap.map((spec) => {
      const i = spec.lastIndexOf(':')
      const port = Number(spec.slice(i + 1))
      if (i <= 0 || !Number.isInteger(port)) throw new CliError(`--bootstrap wants host:port, got ${spec}`, 2)
      return { host: spec.slice(0, i), port }
    })
  }
}

async function aborted (signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return await new Promise(() => {})
  if (signal.aborted) return
  await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
}

function hex (key: Uint8Array): string {
  return Buffer.from(key).toString('hex')
}
