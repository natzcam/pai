// The phone's pai: one device of its person's identity, from which they
// drive the agents their computers host. It joins with a device invite
// (`pai device invite` on one of the identity's computers), then finds the
// computers that host agents among the identity's connected devices and
// calls their host methods (packages/core/src/host). It has no transport
// of its own; ipc.ts serves it to the app over the worklet's IPC.
//
// Its keys (the device's key pair, and the identity's key and secret)
// aren't kept in files: the app keeps them in the OS's key store
// (Keychain, Keystore) and hands them over at start (`secrets`). The
// identity's data under `dir` stays in the app's own storage.

import { EventEmitter } from 'node:events'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import HyperDHT from 'hyperdht'
import { Pai } from '../../core/src/node.js'
import { joinDevice } from '../../core/src/identity.js'
import { HOST_METHODS, HOST_PREFIX } from '../../core/src/host/methods.js'
import { parseOp } from '../../core/src/work/state.js'
import type { Message, Work, WorkOp } from '../../core/src/work/state.js'

// What the app keeps in the OS's key store: this phone's name, its device
// key pair (the secret key, hex: the public key is its last 32 bytes), and
// the identity's key and secret (hex).
export interface PhoneSecrets {
  pai: 'phone/1'
  name: string
  secretKey: string
  identity: string
  secret: string
}

export interface PhoneNodeOptions {
  // The app's own folder for pai.
  dir: string
  // The keys, once joined (see PhoneSecrets).
  secrets?: PhoneSecrets | null
  // DHT bootstrap nodes (a testnet's); the public DHT by default.
  bootstrap?: Array<{ host: string, port: number }>
  timeout?: number
  // How often it looks for devices it isn't connected to (tests).
  lookEvery?: number
}

export interface Status {
  // Joined an identity (has its keys), and running.
  joined: boolean
  running: boolean
  name: string | null
  identity: string | null
  device: string | null
  // The identity's devices, and which are connected now.
  devices: Array<{ device: string, name: string | null, connected: boolean }>
  // Devices it's connected to now: none while it (re)connects.
  peers: number
  // Why it stopped (this phone was removed, say), or null.
  problem: string | null
}

// How long a fresh start may go without reaching another device before
// it's tried once more (see #watchFirstPeer).
const FIRST_PEER_WAIT = 30_000
// How often it looks again for its devices while none is connected, and how
// many of those pass between looks when only some are missing (one that's
// off for good shouldn't cost a lookup each time).
const LOOK_EVERY = 15_000
const SOME_MISSING = 4
// The work ops the app may append.
const PHONE_OPS: ReadonlyArray<WorkOp['type']> = ['group.put', 'group.remove', 'msg.post', 'flow.put', 'flow.remove', 'run.start', 'run.cancel', 'ask.answer', 'job.cancel']

// How long a device has to say it hosts agents.
const HOST_INFO_WAIT = 8000

export class PhoneNode extends EventEmitter {
  readonly dir: string
  readonly storage: string
  #opts: PhoneNodeOptions
  #pai: Pai | null = null
  #secrets: PhoneSecrets | null
  #starting: Promise<void> | null = null
  #watch: ReturnType<typeof setTimeout> | null = null
  #looking: ReturnType<typeof setInterval> | null = null
  // Bumped by close and wipe: a restart begun before one of them doesn't
  // carry on after it.
  #generation = 0
  #suspended = false
  #joining = false

  constructor (opts: PhoneNodeOptions) {
    super()
    this.#opts = opts
    this.#secrets = opts.secrets ? checkSecrets(opts.secrets) : null
    this.dir = opts.dir
    this.storage = join(opts.dir, 'agent')
  }

  status (): Status {
    const pai = this.#pai
    const connected = new Set(pai?.ownDevices() ?? [])
    return {
      joined: this.#secrets !== null,
      running: pai !== null,
      name: this.#secrets?.name ?? null,
      identity: pai?.identity ?? this.#secrets?.identity ?? null,
      device: pai?.device ?? null,
      devices: (pai?.devices() ?? []).map((d) => ({ device: d.device, name: d.name, connected: connected.has(d.device) })),
      peers: connected.size,
      problem: pai?.problem ?? null
    }
  }

  // Starts if this phone has joined an identity; says whether.
  async start (): Promise<boolean> {
    if (this.#pai) return true
    if (this.#secrets === null) return false
    await this.#run(this.#secrets)
    return true
  }

  // Joins the identity whose device made `code`, as a new device named
  // `name`, then starts. That device has to be running. Returns the keys
  // for the app to keep (they're nowhere else).
  async join (code: string, name: string, opts: { signal?: AbortSignal } = {}): Promise<{ status: Status, secrets: PhoneSecrets, startError?: string }> {
    if (this.#secrets !== null) throw new Error('This phone already joined an identity')
    if (this.#joining) throw new Error('This phone is already joining: wait for it to finish')
    if (typeof code !== 'string' || code.trim() === '') throw new Error('A device invite code is needed (make one with `pai device invite`)')
    if (typeof name !== 'string' || name.trim() === '') throw new Error('A name for this phone is needed')
    // No keys, so any data here is from a join that didn't finish (the
    // app was killed before keeping them), or a phone that left: start clean.
    this.#joining = true
    try {
      await rm(this.storage, { recursive: true, force: true })
      await mkdir(this.storage, { recursive: true })
      return await this.#join(code, name, opts)
    } finally {
      this.#joining = false
    }
  }

  async #join (code: string, name: string, opts: { signal?: AbortSignal }): Promise<{ status: Status, secrets: PhoneSecrets, startError?: string }> {
    const keyPair = HyperDHT.keyPair()
    const named = name.trim().slice(0, 200)
    const keys = await joinDevice({
      storage: this.storage,
      keyPair,
      code: code.trim(),
      name: named,
      ...(this.#opts.bootstrap ? { bootstrap: this.#opts.bootstrap } : {}),
      ...(this.#opts.timeout ? { timeout: this.#opts.timeout } : {}),
      ...(opts.signal ? { signal: opts.signal } : {})
    })
    const secrets: PhoneSecrets = { pai: 'phone/1', name: named, secretKey: hex(keyPair.secretKey), identity: hex(keys.identity), secret: hex(keys.secret) }
    this.#secrets = secrets
    // Joined either way: the keys go back to be kept even if pai doesn't
    // start, and `start` tries again (else they'd be lost, and the
    // identity left with a device nobody has).
    let startError: string | undefined
    try {
      await this.#run(secrets)
    } catch (err) {
      startError = err instanceof Error ? err.message : String(err)
    }
    return { status: this.status(), secrets, ...(startError !== undefined ? { startError } : {}) }
  }

  // Leaves the identity: removes this phone from it (another of its
  // devices has to hear, so one has to be running), then wipes its data.
  // The app forgets the keys after.
  async leave (): Promise<void> {
    await this.#need().leave()
    await this.wipe()
  }

  // Stops and deletes this phone's pai data, without telling the identity
  // (when leaving can't reach another device: remove this one from there
  // with `pai device remove`).
  async wipe (): Promise<void> {
    await this.close()
    await rm(this.storage, { recursive: true, force: true })
    this.#secrets = null
    this.emit('change')
  }

  // This identity's devices that host agents (pai daemon), connected now:
  // each one's device key, its name in the identity, and what it says of
  // itself (pai/host/Info). A device that doesn't host is left out.
  async hosts (): Promise<Array<{ device: string, name: string | null, info: unknown }>> {
    const pai = this.#need()
    const names = new Map(pai.devices().map((d) => [d.device, d.name]))
    const found = await Promise.all(pai.ownDevices().map(async (device) => {
      try {
        const info = await withTimeout(pai.requestOwn(device, `${HOST_PREFIX}Info`, {}), HOST_INFO_WAIT)
        return { device, name: names.get(device) ?? null, info }
      } catch {
        return null
      }
    }))
    return found.filter((h): h is { device: string, name: string | null, info: unknown } => h !== null)
  }

  // One of a host's methods (pai/host/<method>), on that device.
  async host (device: string, method: string, params: unknown): Promise<unknown> {
    if (!(HOST_METHODS as readonly string[]).includes(method)) throw new Error(`No such host method: ${method}`)
    if (typeof device !== 'string' || !/^[0-9a-f]{64}$/.test(device)) throw new Error('Expected a device key (64 hex characters)')
    return await this.#need().requestOwn(device, `${HOST_PREFIX}${method}`, params ?? {})
  }

  // The identity's groups, workflows, runs and open jobs (work/state.ts),
  // as this phone has them; null until it has the work base.
  work (): Omit<Work, 'writers' | 'signers'> | null {
    const work = this.#need().work
    if (work === null) return null
    const { groups, flows, runs, jobs } = work.state
    return { groups, flows, runs, jobs }
  }

  // A group's messages after `after`.
  async messages (group: string, after?: number): Promise<Message[]> {
    const work = this.#need().work
    if (work === null) return []
    return await work.messages(group, after)
  }

  // Changes the work: what the person does.
  async change (op: WorkOp): Promise<void> {
    if (typeof op !== 'object' || op === null || !PHONE_OPS.includes(op.type)) throw new Error('Not a change the app makes')
    // One the work base would drop (a member or field it doesn't take)
    // fails here, rather than seem to have been made.
    if (parseOp({ ...op, at: Date.now() }) === null) throw new Error('That change isn’t valid')
    const work = await this.#need().workReady(10_000)
    await work.append(op as Exclude<WorkOp, { type: 'init' | 'hello' }>)
  }

  // The OS is about to pause the app, or has resumed it.
  async suspend (): Promise<void> {
    this.#suspended = true
    await this.#pai?.suspend()
  }

  // Reconnecting takes a while after (the swarm finds its peers again):
  // the status's `peers` says when it has.
  async resume (): Promise<void> {
    this.#suspended = false
    await this.#pai?.resume()
    this.emit('change')
  }

  async close (): Promise<void> {
    this.#generation++
    await this.#stop()
  }

  async #stop (): Promise<void> {
    if (this.#watch !== null) clearTimeout(this.#watch)
    this.#watch = null
    if (this.#looking !== null) clearInterval(this.#looking)
    this.#looking = null
    await this.#starting?.catch(() => {})
    const pai = this.#pai
    this.#pai = null
    pai?.removeAllListeners('change')
    pai?.removeAllListeners('work')
    await pai?.close()
  }

  // Seen on phones over the public DHT, mostly right after a join: it
  // never reaches another device, while a fresh start does at once. Until
  // that's understood: no peer 30 s after starting, and it restarts once.
  #watchFirstPeer (secrets: PhoneSecrets, retry: boolean): void {
    if (!retry) return
    this.#watch = setTimeout(() => {
      this.#watch = null
      if (this.#pai === null || this.#pai.ownDevices().length > 0 || this.#suspended) return
      this.#restart(secrets).catch(() => {})
    }, FIRST_PEER_WAIT)
  }

  // While the app is open, a device that was off or away is found soon
  // after it's back (see Pai.refresh).
  #lookForMissing (pai: Pai): void {
    let ticks = 0
    this.#looking = setInterval(() => {
      if (this.#suspended) return
      const connected = pai.ownDevices()
      const missing = pai.devices().some((d) => d.device !== pai.device && !connected.includes(d.device))
      ticks = missing ? ticks + 1 : 0
      if (missing && (connected.length === 0 || ticks % SOME_MISSING === 0)) pai.refresh().catch(() => {})
    }, this.#opts.lookEvery ?? LOOK_EVERY)
  }

  async #restart (secrets: PhoneSecrets): Promise<void> {
    const generation = this.#generation
    await this.#stop()
    if (generation !== this.#generation || this.#secrets !== secrets) return
    try {
      await this.#run(secrets, false)
    } finally {
      this.emit('change')
    }
  }

  async #run (secrets: PhoneSecrets, retry = true): Promise<void> {
    if (this.#starting) return await this.#starting
    this.#starting = (async () => {
      const secretKey = Buffer.from(secrets.secretKey, 'hex')
      await mkdir(this.storage, { recursive: true })
      const pai = new Pai({
        storage: this.storage,
        keys: { identity: bytes(secrets.identity), secret: bytes(secrets.secret) },
        keyPair: { publicKey: secretKey.subarray(32), secretKey },
        ...(this.#opts.bootstrap ? { bootstrap: this.#opts.bootstrap } : {})
      })
      try {
        await pai.ready()
      } catch (err) {
        await pai.close().catch(() => {})
        throw err
      }
      this.#pai = pai
      pai.on('change', () => { this.emit('change') })
      pai.on('work', () => { this.emit('work') })
      this.emit('change')
      this.#watchFirstPeer(secrets, retry)
      this.#lookForMissing(pai)
    })()
    try {
      await this.#starting
    } finally {
      this.#starting = null
    }
  }

  #need (): Pai {
    if (!this.#pai) throw new Error(this.#secrets === null ? 'This phone hasn\'t joined an identity yet' : 'pai isn\'t running yet')
    return this.#pai
  }
}

function checkSecrets (s: PhoneSecrets): PhoneSecrets {
  const hexOf = (v: unknown, n: number): boolean => typeof v === 'string' && v.length === n * 2 && /^[0-9a-f]+$/.test(v)
  if (s?.pai !== 'phone/1' || typeof s.name !== 'string' || !hexOf(s.secretKey, 64) || !hexOf(s.identity, 32) || !hexOf(s.secret, 32)) {
    throw new Error('The stored keys are damaged')
  }
  return s
}

function bytes (h: string): Uint8Array {
  return Buffer.from(h, 'hex')
}

function hex (x: Uint8Array): string {
  return Buffer.from(x).toString('hex')
}

async function withTimeout<T> (promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { reject(new Error('Timed out')) }, ms) })])
  } finally {
    clearTimeout(timer)
  }
}
