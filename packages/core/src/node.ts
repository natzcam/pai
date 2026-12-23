// One device of a person's identity: a computer that hosts agents, or a
// phone that drives them. Devices of one identity find each other on a
// topic derived from its secret, connect directly over Holepunch (through
// home routers, with no server in between), and prove the identity with a
// MAC only its devices can make. A device that proves it gets the
// identity's base replicated (the list of its devices), and once that list
// names it, its calls: JSON-RPC over the pai/v1 channel, answered by the
// services added here (a host's agents: host/host.ts). Each device also
// keeps a replica of the identity's work base (work/base.ts): its group
// chats and workflows.

import { EventEmitter } from 'node:events'
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto'
import type { EventEmitter as Emitter } from 'node:events'
import Corestore from 'corestore'
import type { BootstrapNode } from 'hyperdht'
import Hyperswarm from 'hyperswarm'
import { DeviceBase } from './devices/base.js'
import type { DeviceRecord } from './devices/state.js'
import { PaiRpcError } from './errors.js'
import { storeDir } from './identity.js'
import type { IdentityKeys } from './identity.js'
import { newToken, readToken, servePairing } from './pairing.js'
import type { Pairing, Request } from './pairing.js'
import { PAI_VERSION, createChannel } from './protocol/channel.js'
import type { Channel } from './protocol/channel.js'
import { ErrorCodes } from './protocol/jsonrpc.js'
import type { JsonRpcMessage, JsonRpcRequest } from './protocol/jsonrpc.js'
import { RpcConnection } from './protocol/rpc.js'
import { loadKeyPair } from './store/key-file.js'
import { lockStorage } from './util/lock.js'
import { hex, isId } from './util/replica.js'
import { WorkBase } from './work/base.js'

// This device's network, as its DHT node sees it (Pai.network).
export interface Network {
  online: boolean
  firewalled: boolean
  randomized: boolean
  host: string | null
  port: number
  connections: number
}

export interface PaiOptions {
  // The device's folder: its key pair (agent.key), its store, and what its
  // services keep. One device at a time (pai.lock).
  storage: string
  keys: IdentityKeys
  // The key pair, when it's kept elsewhere (the phone keeps it in the
  // OS's key store): then agent.key isn't read or written.
  keyPair?: { publicKey: Uint8Array, secretKey: Uint8Array }
  // Replaces the DHT bootstrap list (tests).
  bootstrap?: BootstrapNode[]
}

// Methods a device serves to its identity's other devices.
export interface OwnService {
  serves (method: string): boolean
  serve (method: string, params: unknown, device: string): Promise<unknown>
}

const IDENTITY_SALT = Buffer.from('pai/identity/v1')
const PROOF = 64
const DEFAULT_INVITE_TTL = 24 * 60 * 60 * 1000
// Messages a device may send before it's let in; past that it's cut off.
const MAX_HELD = 64
const REFUSE_GRACE = 1000
// How long a device that proves the identity may wait to show up in its
// list of devices (one just added on another device, not synced here
// yet) before it's refused; it's let in when it connects again.
const LISTED_WITHIN = 30_000

// A connection that proved the identity: its calls, re-checking it
// against the list of devices, and dropping it.
interface Link { rpc: RpcConnection, check: () => void, drop: () => void }

export class Pai extends EventEmitter {
  readonly #opts: PaiOptions
  readonly #identity: string
  readonly #auth: Buffer
  readonly #topic: Buffer
  #unlock: (() => Promise<void>) | null = null
  #store: Corestore | null = null
  #own: DeviceBase | null = null
  #work: WorkBase | null = null
  #syncingWork: Promise<void> | null = null
  #workAgain = false
  // Since when this device has been connected to another of its identity,
  // without a break (null: it isn't), and the look at the work base due then.
  #peerSince: number | null = null
  #peerTimer: NodeJS.Timeout | null = null
  #swarm: Hyperswarm | null = null
  // Its lookup of the identity's other devices.
  #lookup: { refresh: () => Promise<unknown> } | null = null
  // Pairing codes out from here, by their topic (hex): in memory only (a
  // restart drops them), answered while this device runs.
  #pairings = new Map<string, { pairing: Pairing, timer: NodeJS.Timeout }>()
  // Every connection that proved the identity, and those let in, by device.
  #links = new Set<Link>()
  #peers = new Map<string, Link>()
  readonly #services: OwnService[] = []
  #closed = false

  constructor (opts: PaiOptions) {
    super()
    if (opts.keys.identity.byteLength !== 32) throw new Error('Identity key must be 32 bytes')
    if (opts.keys.secret.byteLength !== 32) throw new Error('Identity secret must be 32 bytes')
    this.#opts = opts
    this.#identity = hex(opts.keys.identity)
    this.#auth = derive(opts.keys.secret, 'auth')
    this.#topic = derive(opts.keys.secret, 'topic')
  }

  // Locks the storage, opens the identity's base, and starts finding this
  // identity's other devices. `before` runs before any of them can connect:
  // what serves them is set up there.
  async ready (before?: () => Promise<void>): Promise<void> {
    const keyPair = this.#opts.keyPair ?? await loadKeyPair(this.#opts.storage)
    this.#unlock = await lockStorage(this.#opts.storage)
    const store = new Corestore(storeDir(this.#opts.storage))
    this.#store = store
    const own = new DeviceBase(store, this.#opts.keys.identity)
    await own.ready()
    if (own.hasDevice(hex(keyPair.publicKey)) === false) {
      await own.close()
      throw new Error('This device was removed from its identity')
    }
    this.#own = own
    own.on('change', () => { this.#changed() })
    own.on('error', () => {})
    own.on('stall', () => { this.emit('change') })
    const swarm = new Hyperswarm({ keyPair, ...(this.#opts.bootstrap ? { bootstrap: this.#opts.bootstrap } : {}) })
    this.#swarm = swarm
    swarm.on('connection', (conn: unknown) => { void this.#onConnection(conn) })
    await before?.()
    this.#lookup = swarm.join(this.#topic, { server: true, client: true })
    this.#changed()
    await swarm.flush()
    // Another device's joining can mean this one can join the work base.
    this.on('change', () => {
      this.#watchPeers()
      this.#syncWork()
    })
    this.#syncWork()
  }

  // This device's Noise key.
  get id (): Uint8Array {
    if (!this.#swarm) throw new Error('pai is not ready')
    return this.#swarm.keyPair.publicKey
  }

  get device (): string {
    return hex(this.id)
  }

  // The identity this device acts for, hex.
  get identity (): string {
    return this.#identity
  }

  // How this device reaches the network, for `pai status`: its DHT node
  // online, firewalled (others reach it only by holepunching), on a NAT
  // that randomizes ports (holepunching to another such NAT fails), and
  // its open connections.
  get network (): Network {
    const swarm = this.#swarm
    if (!swarm) return { online: false, firewalled: true, randomized: false, host: null, port: 0, connections: 0 }
    const { online, firewalled, randomized, host, port } = swarm.dht
    return { online, firewalled, randomized, host, port, connections: swarm.connections.size }
  }

  // The identity's devices, as this device has them.
  devices (): DeviceRecord[] {
    return this.#need().state.devices
  }

  // Why the identity's base stopped (see Replica), or that this device
  // was removed from it; null otherwise.
  get problem (): string | null {
    if (!this.#own) return null
    if (this.#own.hasDevice(this.device) === false) return 'This device was removed from your identity'
    return this.#own.stalled
  }

  get writable (): boolean {
    return this.#own?.writable === true
  }

  // The identity's work base, once this device has it (emits 'work' when
  // it changes, or when it first opens).
  get work (): WorkBase | null {
    return this.#work
  }

  // Resolves once this device can write to the work base.
  async workReady (timeout = 30_000): Promise<WorkBase> {
    const end = Date.now() + timeout
    for (;;) {
      if (this.#work?.writable === true) return this.#work
      if (this.#closed) throw new Error('pai is not running')
      if (Date.now() > end) throw new Error('Your identity\'s groups and workflows aren\'t here yet (no other device reachable?)')
      await new Promise((resolve) => { setTimeout(resolve, 100) })
    }
  }

  addService (service: OwnService): void {
    this.#services.push(service)
  }

  // This identity's other devices connected now, by Noise key (hex).
  ownDevices (): string[] {
    return [...this.#peers.keys()]
  }

  // Calls a method on another device of this identity, connected now.
  async requestOwn<R = unknown> (device: string, method: string, params?: unknown): Promise<R> {
    const rpc = this.#peers.get(device)?.rpc
    if (!rpc || rpc.closed) throw new Error(`${this.#own?.state.devices.find((d) => d.device === device)?.name ?? `Device ${device.slice(0, 8)}…`} isn't connected`)
    return await rpc.request<R>(method, params)
  }

  // A one-use pairing code that adds another device to this identity
  // (pairing.ts), answered by this device while it runs.
  async inviteDevice (opts: { expiresIn?: number } = {}): Promise<{ code: string, expires: number }> {
    const own = this.#need()
    if (!own.writable) throw new Error('This device is not a writer of its identity yet (still syncing?)')
    const ttl = Math.min(opts.expiresIn ?? DEFAULT_INVITE_TTL, 2 ** 31 - 1)
    const expires = Date.now() + ttl
    const pairing = readToken(newToken())
    const topic = pairing.topic.toString('hex')
    const timer = setTimeout(() => { this.#spend(topic) }, ttl)
    timer.unref()
    this.#pairings.set(topic, { pairing, timer })
    this.#swarm!.join(pairing.topic, { server: true, client: false })
    await this.#swarm!.flush()
    return { code: pairing.token, expires }
  }

  #spend (topic: string): void {
    const p = this.#pairings.get(topic)
    if (!p) return
    clearTimeout(p.timer)
    this.#pairings.delete(topic)
    this.#swarm?.leave(p.pairing.topic).catch(() => {})
  }

  // A new device that proved a pairing code: added, and told the identity.
  async #pair (pairing: Pairing, req: Request): Promise<{ identity: Uint8Array, secret: Uint8Array }> {
    const own = this.#need()
    const topic = pairing.topic.toString('hex')
    if (!this.#pairings.has(topic)) throw new Error('That code was already used, or it lapsed')
    // Used once a device proves it, whatever follows.
    this.#spend(topic)
    if (!isId(req.writer)) throw new Error('The request names no writer')
    // A device listed (or removed) before can't come in again this way.
    if (own.hasDevice(req.device) !== 'pending') throw new Error('That device was in this identity before: join from a fresh install')
    await own.append({ type: 'device.add', device: req.device, writer: req.writer, ...(req.name ? { name: req.name } : {}) })
    if (own.state.devices.find((d) => d.device === req.device)?.writer !== req.writer) throw new Error('This identity couldn\'t add that device')
    return { identity: own.key, secret: this.#opts.keys.secret }
  }

  // Takes another device out of this identity.
  async removeDevice (device: string): Promise<void> {
    const own = this.#need()
    if (!isId(device)) throw new Error('Expected a device id (64 hex characters)')
    if (own.hasDevice(device) !== true) throw new Error('Not a device of this identity')
    if (device === this.device) throw new Error('This is the device you\'re on: remove it from another one')
    await own.append({ type: 'device.remove', device })
  }

  // This device leaves its identity (the phone's "leave"): it removes
  // itself, then waits until the removal has gone out to another device,
  // so it holds once this device's data is gone. It first waits for one
  // (`connect`, default 15 s), and changes nothing if there's none. If the
  // removal is made but doesn't go out in `timeout`, calling it again
  // waits once more (the removal stays made).
  async leave (opts: { connect?: number, timeout?: number } = {}): Promise<void> {
    const own = this.#need()
    const device = this.device
    // Applying its own removal retires this device's writer, and Autobase
    // stops replicating it: a session of its own keeps the core (and the
    // removal in it) going out.
    interface Core extends Emitter { length: number, peers: Array<{ remoteContiguousLength: number }>, ready (): Promise<void>, close (): Promise<void> }
    const base = own.base as unknown as { store: { get (o: { key: Uint8Array, active: boolean }): Core }, local: { key: Uint8Array } }
    const core = base.store.get({ key: base.local.key, active: true })
    const wait = async (until: () => boolean, ms: number): Promise<boolean> => {
      const end = Date.now() + ms
      while (!until()) {
        if (Date.now() > end) return false
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      return true
    }
    try {
      await core.ready()
      const made = own.hasDevice(device) === false
      if (!made) {
        if (own.state.devices.length === 1) throw new Error('An identity keeps at least one device: this is its only one')
        if (!await wait(() => core.peers.length > 0, opts.connect ?? 15_000)) {
          throw new Error('Not connected to another of your devices: leave while one of them is running (nothing changed)')
        }
      }
      // The removal is this device's last block on its core.
      const at = made ? core.length - 1 : core.length
      let sent = false
      core.on('upload', (index: number) => { if (index >= at) sent = true })
      if (!made) await own.append({ type: 'device.remove', device })
      if (!await wait(() => sent || core.peers.some((p) => p.remoteContiguousLength > at), opts.timeout ?? 60_000)) {
        throw new Error('This device removed itself, but no other device has heard yet: try again while one is running (it picks up from here)')
      }
    } finally {
      await core.close().catch(() => {})
    }
  }

  // Looks for the identity's other devices again, now. The swarm redials a
  // device it lost for under a minute, and then not until its next lookup,
  // 10 minutes or more later.
  async refresh (): Promise<void> {
    if (!this.#closed) await this.#lookup?.refresh()
  }

  // The OS is about to pause the app (the phone), or has resumed it.
  async suspend (): Promise<void> {
    await this.#swarm?.suspend()
  }

  async resume (): Promise<void> {
    await this.#swarm?.resume()
  }

  async close (): Promise<void> {
    this.#closed = true
    for (const link of this.#links) link.rpc.close()
    this.#links.clear()
    this.#peers.clear()
    if (this.#peerTimer !== null) clearTimeout(this.#peerTimer)
    for (const p of this.#pairings.values()) clearTimeout(p.timer)
    this.#pairings.clear()
    await this.#swarm?.destroy().catch(() => {})
    await this.#syncingWork?.catch(() => {})
    await this.#work?.close().catch(() => {})
    await this.#own?.close().catch(() => {})
    await this.#store?.close().catch(() => {})
    await this.#unlock?.()
    this.#unlock = null
  }

  // ---- connections ----

  async #onConnection (conn: any): Promise<void> {
    conn.on('error', () => {})
    if ((await conn.opened) === false || this.#closed) return
    // A new device with a pairing code comes in on its topic.
    if (this.#pairings.size > 0) servePairing(conn, () => new Map([...this.#pairings].map(([t, p]) => [t, p.pairing])), async (pairing, req) => await this.#pair(pairing, req))
    const device = hex(conn.remotePublicKey)
    // Checking its proof; then syncing until the identity's base says
    // whether it's one of its devices; then let in; or done.
    let state: 'checking' | 'syncing' | 'in' | 'done' = 'checking'
    let held: unknown[] = []
    let channel: Channel | null = null
    let unlisted: NodeJS.Timeout | null = null
    const rpc: RpcConnection = new RpcConnection({ send: (m: JsonRpcMessage) => { channel?.send(m) } }, async (req) => await this.#serve(device, req, rpc))
    const end = (): void => {
      if (state === 'done') return
      state = 'done'
      held = []
      if (unlisted) clearTimeout(unlisted)
      rpc.close()
      this.#links.delete(link)
      if (this.#peers.get(device) === link) {
        this.#peers.delete(device)
        this.emit('change')
      }
    }
    const refuse = (): void => {
      end()
      conn.end()
      setTimeout(() => { conn.destroy() }, REFUSE_GRACE).unref()
    }
    const link: Link = {
      rpc,
      drop: () => { refuse() },
      check: () => {
        if (state !== 'syncing' && state !== 'in') return
        const listed = this.#own?.hasDevice(device)
        if (listed === false) return refuse()
        if (listed !== true || state === 'in') return
        state = 'in'
        if (unlisted) clearTimeout(unlisted)
        // A newer connection from the device takes over: the older one goes.
        const older = this.#peers.get(device)
        this.#peers.set(device, link)
        if (older && older !== link) older.drop()
        const queued = held
        held = []
        for (const msg of queued) rpc.receive(msg)
        this.emit('change')
      }
    }
    channel = createChannel(conn, {
      onopen: (remote) => {
        if (remote.version !== PAI_VERSION || !this.#verify(conn, remote.proof)) return refuse()
        if (state !== 'checking') return
        // A device the identity removed gets nothing, not even a sync.
        if (this.#own?.hasDevice(device) === false) return refuse()
        state = 'syncing'
        unlisted = setTimeout(() => { if (state === 'syncing') refuse() }, LISTED_WITHIN)
        unlisted.unref()
        this.#store?.replicate(conn)
        this.#links.add(link)
        link.check()
      },
      onmessage: (msg) => {
        if (state === 'in') rpc.receive(msg)
        else if (state !== 'done') {
          if (held.length >= MAX_HELD) refuse()
          else held.push(msg)
        }
      },
      onclose: end
    })
    if (channel === null) return
    conn.once('close', end)
    channel.open({ version: PAI_VERSION, proof: this.#proof(conn) })
  }

  // The identity, and a MAC with the identity's key over the connection's
  // handshake, this device's key and the identity.
  #proof (conn: { handshakeHash: Uint8Array, publicKey: Uint8Array }): Uint8Array {
    const identity = Buffer.from(this.#identity, 'hex')
    return Buffer.concat([identity, this.#mac(conn.handshakeHash, conn.publicKey, identity)])
  }

  #verify (conn: { handshakeHash: Uint8Array, remotePublicKey: Uint8Array }, proof: Uint8Array): boolean {
    if (proof.byteLength !== PROOF) return false
    const p = Buffer.from(proof)
    const identity = p.subarray(0, 32)
    if (hex(identity) !== this.#identity) return false
    return timingSafeEqual(p.subarray(32), this.#mac(conn.handshakeHash, conn.remotePublicKey, identity))
  }

  #mac (handshakeHash: Uint8Array, device: Uint8Array, identity: Uint8Array): Buffer {
    return createHmac('sha256', this.#auth).update(handshakeHash).update(device).update(identity).digest()
  }

  async #serve (device: string, req: JsonRpcRequest, rpc: RpcConnection): Promise<unknown> {
    if (this.#peers.get(device)?.rpc !== rpc) throw new PaiRpcError(ErrorCodes.InvalidRequest, 'Only another device of this identity can ask that')
    if (req.method === WORK_JOIN) return await this.#addWorkWriter(device, (req.params as { writer?: unknown } | undefined)?.writer)
    const service = this.#services.find((s) => s.serves(req.method))
    if (!service) throw PaiRpcError.unsupported(req.method)
    return await service.serve(req.method, req.params ?? {}, device)
  }

  // ---- the identity's base ----

  #changed (): void {
    if (this.#closed || !this.#own) return
    for (const link of this.#links) link.check()
    // This device signs its identity's base once it can write there.
    this.#own.hello().catch(() => {})
    this.emit('change')
  }

  // ---- the work base ----

  // Brings this device's work base in line with its identity: makes one if
  // the identity has none, opens the one it names, asks another device to
  // let it write there, and takes out the writers of removed devices. One
  // pass at a time; a call meanwhile runs another after it.
  #syncWork (): void {
    if (this.#closed) return
    if (this.#syncingWork !== null) {
      this.#workAgain = true
      return
    }
    this.#syncingWork = this.#syncWorkOnce().catch(() => {}).finally(() => {
      this.#syncingWork = null
      if (this.#workAgain && !this.#closed) {
        this.#workAgain = false
        this.#syncWork()
      }
    })
  }

  // Keeps #peerSince, and looks at the work base again once it's been
  // MAKER_WAIT.
  #watchPeers (): void {
    if (this.ownDevices().length === 0) {
      this.#peerSince = null
      if (this.#peerTimer !== null) clearTimeout(this.#peerTimer)
      this.#peerTimer = null
      return
    }
    if (this.#peerSince !== null) return
    this.#peerSince = Date.now()
    this.#peerTimer = setTimeout(() => {
      this.#peerTimer = null
      this.#syncWork()
    }, MAKER_WAIT)
    this.#peerTimer.unref()
  }

  async #syncWorkOnce (): Promise<void> {
    const own = this.#own
    const store = this.#store
    if (!own || !store || this.#closed) return
    const named = own.state.work
    if (named === null) {
      // One device makes it, so a device that was away (and hasn't heard of
      // the one made meanwhile) can't make another: the identity's creator,
      // or with it gone, the device with the lowest key. Any device may,
      // once it has been connected to another for a while (long enough to
      // have heard of one) and there's still none: the maker may never
      // come back.
      const listed = own.state.devices.map((d) => d.device).sort()
      const maker = own.state.creator !== null && listed.includes(own.state.creator) ? own.state.creator : listed[0]
      const heard = this.#peerSince !== null && Date.now() - this.#peerSince >= MAKER_WAIT
      if (!own.writable || (maker !== this.device && !heard)) return
      const key = await WorkBase.create(store, this.device, this.#workKey)
      await own.append({ type: 'work.base', key: hex(key) })
      this.#workAgain = true
      return
    }
    if (this.#work === null || hex(this.#work.key) !== named) {
      const old = this.#work
      this.#work = null
      await old?.close().catch(() => {})
      const key = Buffer.from(named, 'hex')
      const work = new WorkBase(store, key, await WorkBase.namespaceFor(store, key), this.#workKey)
      work.on('error', () => {})
      work.on('change', () => {
        this.emit('work')
        this.#syncWork()
      })
      await work.ready()
      if (this.#closed) return await work.close()
      this.#work = work
      this.emit('work')
    }
    const work = this.#work
    if (!work.writable) {
      // Any device that writes there can let this one in.
      const writer = hex(work.writerKey)
      for (const peer of this.ownDevices()) {
        try {
          await this.requestOwn(peer, WORK_JOIN, { writer })
          break
        } catch {}
      }
      return
    }
    await work.hello().catch(() => {})
    // The writers of devices the identity removed go.
    const current = new Set(own.state.devices.map((d) => d.device))
    for (const [writer, device] of Object.entries(work.state.writers)) {
      if (!current.has(device) && own.state.removed.includes(device)) await work.append({ type: 'writer.remove', writer }).catch(() => {})
    }
  }

  // Another device of the identity asks to write to the work base.
  async #addWorkWriter (device: string, writer: unknown): Promise<object> {
    const work = this.#work
    if (!isId(writer)) throw PaiRpcError.invalidParams('Expected a writer key', 'writer')
    if (work === null || !work.writable) throw new PaiRpcError(ErrorCodes.InternalError, 'This device can\'t let others into the work base yet')
    if (work.state.writers[writer] === device) return {}
    await work.append({ type: 'writer.add', writer, device })
    return {}
  }

  get #workKey (): Buffer {
    return derive(Buffer.from(this.#opts.keys.secret), 'work')
  }

  #need (): DeviceBase {
    if (!this.#own || this.#closed) throw new Error('pai is not running')
    return this.#own
  }
}

// Asks another device to make this one a writer of the work base.
const WORK_JOIN = 'pai/work/Join'
// How long a device other than the work base's maker waits, connected to
// another device, before it makes the work base itself.
const MAKER_WAIT = 60_000

function derive (secret: Uint8Array, label: 'auth' | 'topic' | 'work'): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(secret), IDENTITY_SALT, label, 32))
}

