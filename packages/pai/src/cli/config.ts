// Where pai keeps this computer's device: one folder (~/.pai, or PAI_HOME,
// or --home), holding its key pair (agent.key), its store, the identity's
// keys (identity.json), how `pai daemon` hosts (setup.json, from `pai
// init`), the host's agents (host/), and, while the daemon runs, how the
// CLI reaches it (daemon.json, daemon-token).

import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { IdentityKeys } from '../identity.js'

export interface Env {
  cwd: string
  env: NodeJS.ProcessEnv
}

export function homeDir (flag: string | undefined, { cwd, env }: Env): string {
  return resolve(cwd, flag ?? env.PAI_HOME ?? join(homedir(), '.pai'))
}

// The identity's keys, and this device's name: whoever has them can act
// as this device, so the file is private (mode 600).
interface IdentityFile { pai: 'identity/1', identity: string, secret: string, name: string }

export interface Device { keys: IdentityKeys, name: string }

function identityFile (home: string): string {
  return join(home, 'identity.json')
}

export async function hasIdentity (home: string): Promise<boolean> {
  return await exists(identityFile(home))
}

export async function readIdentity (home: string): Promise<Device> {
  const file = identityFile(home)
  let raw: IdentityFile
  try {
    raw = JSON.parse(await readFile(file, 'utf-8')) as IdentityFile
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new CliError(`No identity in ${home} yet: run \`pai init\` first`)
    throw new CliError(`${file} is not valid JSON: ${(err as Error).message}`)
  }
  if (raw?.pai !== 'identity/1') throw new CliError(`${file} is not a pai identity file`)
  for (const field of ['identity', 'secret'] as const) {
    if (typeof raw[field] !== 'string' || bytes(raw[field]).byteLength !== 32) throw new CliError(`${file} has no valid ${field}`)
  }
  return { keys: { identity: bytes(raw.identity), secret: bytes(raw.secret) }, name: typeof raw.name === 'string' ? raw.name : 'computer' }
}

export async function writeIdentity (home: string, device: Device): Promise<void> {
  const raw: IdentityFile = { pai: 'identity/1', identity: b64(device.keys.identity), secret: b64(device.keys.secret), name: device.name }
  await writeSecret(identityFile(home), JSON.stringify(raw, null, 2))
}

// How the daemon hosts, as `pai init` set it up: the folders its agents
// may work in, and their own Claude Code config folder (null: the
// person's). Its flags win over these.
export interface Setup { roots: string[], claudeConfig: string | null }

interface SetupFile extends Setup { pai: 'setup/1' }

function setupFile (home: string): string {
  return join(home, 'setup.json')
}

export async function readSetup (home: string): Promise<Setup | null> {
  const file = setupFile(home)
  let text: string
  try {
    text = await readFile(file, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new CliError(`Can't read ${file}: ${(err as Error).message}`)
  }
  let raw: SetupFile
  try {
    raw = JSON.parse(text) as SetupFile
  } catch (err) {
    throw new CliError(`${file} is not valid JSON: ${(err as Error).message}`)
  }
  if (raw?.pai !== 'setup/1' || !Array.isArray(raw.roots) || raw.roots.length === 0 || !raw.roots.every((r) => typeof r === 'string' && r !== '')) throw new CliError(`${file} is not a pai setup file (run \`pai init\` again, or delete it)`)
  return { roots: raw.roots, claudeConfig: typeof raw.claudeConfig === 'string' ? raw.claudeConfig : null }
}

export async function writeSetup (home: string, setup: Setup): Promise<void> {
  const raw: SetupFile = { pai: 'setup/1', roots: setup.roots, claudeConfig: setup.claudeConfig }
  await mkdir(home, { recursive: true })
  await writeFile(setupFile(home), JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 })
}

function tokenFile (home: string): string {
  return join(home, 'daemon-token')
}

// The daemon's control token, made on first use.
export async function ensureToken (home: string): Promise<string> {
  try {
    const value = (await readFile(tokenFile(home), 'utf-8')).trim()
    if (value) return value
  } catch {}
  const value = randomBytes(32).toString('base64url')
  await writeSecret(tokenFile(home), value)
  return value
}

// Where a running daemon listens for the CLI: written when it starts,
// removed when it stops.
export interface DaemonAddress { url: string, pid: number }

function daemonFile (home: string): string {
  return join(home, 'daemon.json')
}

export async function writeDaemonAddress (home: string, address: DaemonAddress): Promise<void> {
  await writeFile(daemonFile(home), JSON.stringify(address) + '\n', { mode: 0o600 })
}

// Removes the file if it's still this process's.
export async function removeDaemonAddress (home: string, pid: number): Promise<void> {
  const current = await readDaemonAddress(home)
  if (current?.pid === pid) await rm(daemonFile(home), { force: true })
}

async function readDaemonAddress (home: string): Promise<DaemonAddress | null> {
  try {
    const address = JSON.parse(await readFile(daemonFile(home), 'utf-8')) as Partial<DaemonAddress>
    return typeof address.url === 'string' && typeof address.pid === 'number' ? { url: address.url, pid: address.pid } : null
  } catch {
    return null
  }
}

// The running daemon's control address and token.
export async function daemonConnection (home: string): Promise<{ url: string, token: string }> {
  const address = await readDaemonAddress(home)
  if (!address || !alive(address.pid)) throw new CliError('pai isn\'t running here. Start it with `pai daemon` (in another terminal), then try again.')
  try {
    const token = (await readFile(tokenFile(home), 'utf-8')).trim()
    if (token) return { url: address.url, token }
  } catch {}
  throw new CliError(`The daemon token is missing (${tokenFile(home)}); restart \`pai daemon\``)
}

function alive (pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

// Private (mode 600) and whole: written to a temporary name, then renamed
// into place.
async function writeSecret (file: string, secret: string): Promise<void> {
  await mkdir(resolve(file, '..'), { recursive: true })
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(tmp, secret + '\n', { mode: 0o600 })
    await chmod(tmp, 0o600)
    await rename(tmp, file)
  } catch (err) {
    await rm(tmp, { force: true })
    throw err
  }
}

async function exists (path: string): Promise<boolean> {
  try {
    await readFile(path)
    return true
  } catch {
    return false
  }
}

function bytes (s: string): Buffer {
  return Buffer.from(s, 'base64url')
}

function b64 (b: Uint8Array): string {
  return Buffer.from(b).toString('base64url')
}

// An error meant for the user: printed without a stack trace.
export class CliError extends Error {
  constructor (message: string, readonly exitCode = 1) {
    super(message)
    this.name = 'CliError'
  }
}
