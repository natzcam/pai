// The command line, on a computer that hosts agents for your phone: make
// or join your identity, add and remove devices (your phone, another
// computer), and run the daemon that hosts the agents.

import type { Readable } from 'node:stream'
import { hostname } from 'node:os'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import QRCode from 'qrcode'
import type { BootstrapNode } from 'hyperdht'
import { Host } from '../host/host.js'
import { createIdentity, joinDevice } from '../identity.js'
import { Pai } from '../node.js'
import { loadKeyPair } from '../store/key-file.js'
import { lockStorage } from '../util/lock.js'
import type { Env } from './config.js'
import { CliError, daemonConnection, ensureToken, hasIdentity, homeDir, readIdentity, removeDaemonAddress, writeDaemonAddress, writeIdentity } from './config.js'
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
                              more; default: the folder you run it in)
         [--claude-config <dir>]
                              the agents' own Claude Code config folder, so
                              they don't use your settings, hooks and
                              CLAUDE.md (log in once: CLAUDE_CONFIG_DIR=<dir>
                              claude)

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

async function init (flags: Flags, io: CliIo): Promise<number> {
  const home = homeDir(flags.home, io)
  if (await hasIdentity(home)) throw new CliError(`${home} already has an identity (delete it to start over)`)
  const name = (flags.name ?? hostname()).trim().slice(0, 200) || 'computer'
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
  io.stdout.write(`Kept in ${home}: keep it private.\nNext: run \`pai daemon\`, then \`pai device invite\` for the phone app's Join.\n`)
  return 0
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
  const pai = new Pai({ storage: home, keys, ...bootstrapOf(flags) })
  try {
    await pai.ready()
  } catch (err) {
    await pai.close().catch(() => {})
    throw /lock/i.test((err as Error).message) ? new CliError(`${home} is in use by another pai process (is \`pai daemon\` running?)`) : err
  }
  let host: Host | null = null
  let ctl: { url: string, close: () => Promise<void> } | null = null
  try {
    host = new Host({
      storage: home,
      roots: (flags.root ?? ['.']).map((r) => resolve(io.cwd, r)),
      env: io.env,
      name,
      device: pai.device,
      isDevice: (d) => pai.devices().some((x) => x.device === d),
      ...(flags['claude-config'] !== undefined ? { claudeConfigDir: resolve(io.cwd, flags['claude-config']) } : {})
    })
    await host.open().catch((err: Error) => { throw new CliError(`Can't start the host: ${err.message}`) })
    pai.addService(host)
    ctl = await startControl(pai, await ensureToken(home))
    await writeDaemonAddress(home, { url: ctl.url, pid: process.pid })
    const list = devicesOf(pai)
    io.stdout.write(`pai is hosting agents for your phone, as ${name}\n`)
    io.stdout.write(`identity: ${list.identity}\ndevice: ${list.device}\n`)
    io.stdout.write(`folders: ${(flags.root ?? ['.']).map((r) => resolve(io.cwd, r)).join(', ')}\n`)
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
