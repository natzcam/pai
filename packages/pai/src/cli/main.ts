// The command line, on a computer that hosts agents for your phone: make
// or join your identity, add and remove devices (your phone, another
// computer), and run the daemon that hosts the agents.

import { mkdir, stat } from 'node:fs/promises'
import type { Readable } from 'node:stream'
import { homedir, hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import QRCode from 'qrcode'
import type { BootstrapNode } from 'hyperdht'
import { Host } from '../host/host.js'
import { createIdentity, joinDevice } from '../identity.js'
import { Pai } from '../node.js'
import { loadKeyPair } from '../store/key-file.js'
import { lockStorage } from '../util/lock.js'
import { Worker } from '../work/worker.js'
import type { Env, Setup } from './config.js'
import { CliError, daemonConnection, ensureToken, hasIdentity, homeDir, readIdentity, readSetup, removeDaemonAddress, writeDaemonAddress, writeIdentity, writeSetup } from './config.js'
import { describe, detect } from './detect.js'
import { control, devicesOf, startControl } from './control.js'
import type { DeviceList } from './control.js'

export interface CliIo extends Env {
  stdout: { write (s: string): unknown }
  stderr: { write (s: string): unknown, isTTY?: boolean }
  stdin: Readable & { isTTY?: boolean }
  signal?: AbortSignal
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
                              here (Claude Code, Codex, Ollama, LM Studio,
                              ...), asks for the folders the agents may work
                              in and their Claude Code config folder, keeps
                              that for \`pai daemon\`, and starts it.
       [--root <dir>] [--claude-config <dir>]
                              those answers as flags (not at a terminal:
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

Run it
  daemon                      host agents for your phone: Claude Code and
                              Codex in folders you allow, and local models
                              (Ollama, LM Studio)
         [--root <dir>]       a folder the agents may work in (repeat for
                              more; default: init's, or else workspace in
                              the pai folder)
         [--claude-config <dir>]
                              the agents' own Claude Code config folder, so
                              they don't use your settings, hooks and
                              CLAUDE.md (log in once: CLAUDE_CONFIG_DIR=<dir>
                              claude; default: init's, or else yours)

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
  root: { type: 'string', multiple: true },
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

// At a terminal, init asks how this computer hosts, then runs the daemon.
async function init (flags: Flags, io: CliIo): Promise<number> {
  const home = homeDir(flags.home, io)
  if (await hasIdentity(home)) throw new CliError(`${home} already has an identity (delete it to start over)`)
  let name = cleanName(flags.name ?? hostname()) || 'computer'
  let roots = flags.root === undefined ? null : await folders(flags.root, io)
  let claudeConfig = flags['claude-config'] === undefined ? null : expand(flags['claude-config'], io)
  const interactive = io.stdin.isTTY === true
  if (interactive) {
    const found = await detect(io.env.PATH)
    io.stdout.write(describe(found) + '\n')
    const ask = asker(io)
    try {
      if (flags.name === undefined) name = cleanName(await ask(`This computer's name, as the phone shows it [${name}]: `) ?? '') || name
      roots ??= await askFolders(ask, home, io)
      if (claudeConfig === null && found.harnesses[0]!.ready) {
        io.stdout.write('Claude Code agents can have a config folder of their own, so they don\'t run your settings, hooks and CLAUDE.md.\n')
        const answer = (await ask('Their folder (empty: they use yours) []: '))?.trim()
        if (answer) claudeConfig = expand(answer, io)
      }
    } finally {
      ask.close()
    }
  }
  const setup: Setup | null = interactive || roots !== null || claudeConfig !== null ? { roots: roots ?? [await workspace(home)], claudeConfig } : null
  // Before the identity, so a bad folder leaves nothing half made.
  if (claudeConfig !== null) {
    await mkdir(claudeConfig, { recursive: true }).catch((err: Error) => { throw new CliError(`Can't make the Claude Code config folder ${claudeConfig}: ${err.message}`) })
  }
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
  if (setup) await writeSetup(home, setup)
  io.stdout.write(`Kept in ${home}: keep it private.\n`)
  if (claudeConfig !== null) io.stdout.write(`Log the agents' Claude Code in once: CLAUDE_CONFIG_DIR=${claudeConfig} claude\n`)
  if (!interactive) {
    io.stdout.write(`Next: run \`pai daemon\`, then \`pai device invite\` for the phone app's Join.\n`)
    return 0
  }
  io.stdout.write('\nStarting pai daemon (Ctrl-C stops it; `pai daemon` starts it again).\n')
  return await daemon(flags, io)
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

async function askFolders (ask: Ask, home: string, io: CliIo): Promise<string[]> {
  for (;;) {
    const answer = (await ask(`Folders the agents may work in, comma-separated [${workspacePath(home)}]: `))?.trim()
    try {
      return answer ? await folders(answer.split(',').map((f) => f.trim()).filter(Boolean), io) : [await workspace(home)]
    } catch (err) {
      if (answer === undefined) throw err
      io.stdout.write(`${(err as Error).message}\n`)
    }
  }
}

// Each an existing folder, as an absolute path.
async function folders (dirs: string[], io: CliIo): Promise<string[]> {
  const all = dirs.map((d) => expand(d, io))
  for (const dir of all) {
    const ok = await stat(dir).then((s) => s.isDirectory(), () => false)
    if (!ok) throw new CliError(`${dir} isn't a folder`, 2)
  }
  return [...new Set(all)]
}

// The agents' folder when none is named: in the pai folder, made on first use.
function workspacePath (home: string): string {
  return join(home, 'workspace')
}

async function workspace (home: string): Promise<string> {
  const dir = workspacePath(home)
  await mkdir(dir, { recursive: true }).catch((err: Error) => { throw new CliError(`Can't make the agents' folder ${dir}: ${err.message}`) })
  return dir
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

async function device (args: string[], flags: Flags, io: CliIo): Promise<number> {
  const [sub, target] = args
  const home = homeDir(flags.home, io)
  const at = async (): Promise<{ url: string, token: string }> => await daemonConnection(home)
  switch (sub) {
    case 'invite': {
      const hours = flags.hours === undefined ? undefined : Number(flags.hours)
      if (hours !== undefined && !(hours > 0)) throw new CliError('--hours must be a positive number', 2)
      const res = await control<{ code: string, expires: number }>(await at(), 'POST', { action: 'invite', ...(hours ? { hours } : {}) })
      io.stdout.write(`${res.code}\n`)
      // At a terminal, the code as a QR for the app's Scan too (the code
      // alone stays on stdout, for a pipe).
      if (io.stderr.isTTY) io.stderr.write(await QRCode.toString(res.code, { type: 'terminal', small: true }))
      io.stderr.write(`One use, until ${new Date(res.expires).toISOString()}. In the pai app: Join, then scan it or type this code (or on a computer: pai init --device <code>). Keep pai daemon running until it's used.\n`)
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

async function daemon (flags: Flags, io: CliIo): Promise<number> {
  const home = homeDir(flags.home, io)
  const { keys, name } = await readIdentity(home)
  // The flags, read as init reads them, win over init's setup.
  const setup = flags.root !== undefined && flags['claude-config'] !== undefined ? null : await readSetup(home)
  const roots = flags.root !== undefined ? await folders(flags.root, io) : setup?.roots ?? [workspacePath(home)]
  // The default folder is made again if it was deleted since init saved it.
  if (roots.includes(workspacePath(home))) await workspace(home)
  const claudeConfig = flags['claude-config'] !== undefined ? expand(flags['claude-config'], io) : setup?.claudeConfig ?? undefined
  const pai = new Pai({ storage: home, keys, ...bootstrapOf(flags) })
  try {
    await pai.ready()
  } catch (err) {
    await pai.close().catch(() => {})
    throw /lock/i.test((err as Error).message) ? new CliError(`${home} is in use by another pai process (is \`pai daemon\` running?)`) : err
  }
  let host: Host | null = null
  let ctl: { url: string, close: () => Promise<void> } | null = null
  let worker: Worker | null = null
  try {
    host = new Host({
      storage: home,
      roots,
      env: io.env,
      name,
      device: pai.device,
      isDevice: (d) => pai.devices().some((x) => x.device === d),
      ...(claudeConfig !== undefined ? { claudeConfigDir: claudeConfig } : {})
    })
    await host.open().catch((err: Error) => { throw new CliError(`Can't start the host: ${err.message}`) })
    pai.addService(host)
    // Runs this computer's agents' turns in group chats and workflows.
    const jobs = new Worker({ device: pai.device, host, work: () => pai.work })
    worker = jobs
    pai.on('work', () => { jobs.check() })
    jobs.check()
    ctl = await startControl(pai, await ensureToken(home))
    await writeDaemonAddress(home, { url: ctl.url, pid: process.pid })
    const list = devicesOf(pai)
    io.stdout.write(`pai is hosting agents for your phone, as ${name}\n`)
    io.stdout.write(`identity: ${list.identity}\ndevice: ${list.device}\n`)
    io.stdout.write(`folders: ${roots.join(', ')}\n`)
    if (list.devices.length === 1) io.stdout.write('No phone yet: run `pai device invite` in another terminal, and Join with the code in the pai app.\n')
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
    await host?.close()
    await pai.close()
  }
  return 0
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
