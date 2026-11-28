// One device of a person's identity: a computer that hosts agents, or a
// phone that drives them. Devices of one identity find each other on a
// topic derived from its secret, connect directly over Holepunch (through
// home routers, with no server in between), and prove the identity with a
// MAC only its devices can make. A device that proves it gets the
// identity's base replicated (the list of its devices), and once that list
// names it, its calls: JSON-RPC over the pai/v1 channel, answered by the
// services added here (a host's agents: host/host.ts).

import { EventEmitter } from 'node:events'
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto'
import type { EventEmitter as Emitter } from 'node:events'
import BlindPairing from 'blind-pairing'
import Corestore from 'corestore'
import type { BootstrapNode } from 'hyperdht'
import Hyperswarm from 'hyperswarm'
import { DeviceBase } from './devices/base.js'
import type { DeviceRecord } from './devices/state.js'
import { PaiRpcError } from './errors.js'
import { inviteCode, readNewDevice, storeDir } from './identity.js'
import type { IdentityKeys } from './identity.js'
import { PAI_VERSION, createChannel } from './protocol/channel.js'
import type { Channel } from './protocol/channel.js'
import { ErrorCodes } from './protocol/jsonrpc.js'
import type { JsonRpcMessage, JsonRpcRequest } from './protocol/jsonrpc.js'
import { RpcConnection } from './protocol/rpc.js'
import { loadKeyPair } from './store/key-file.js'
import { lockStorage } from './util/lock.js'
import { hex, isId } from './util/replica.js'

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
  #swarm: Hyperswarm | null = null
  #pairing: BlindPairing | null = null
  #member: { close (): Promise<void> } | null = null
  // Device invites made here, by invite id: in memory only (a restart
  // drops them), answered while this device runs.
  #invites = new Map<string, { publicKey: Uint8Array, expires: number, additional: unknown }>()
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
  // identity's other devices.
  async ready (): Promise<void> {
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
    swarm.join(this.#topic, { server: true, client: true })
    this.#changed()
    await swarm.flush()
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
    if (!rpc || rpc.closed) throw new Error(`Device ${device.slice(0, 8)}… isn't connected`)
    return await rpc.request<R>(method, params)
  }

  // A one-use code that adds another device to this identity, answered by
  // this device while it runs.
  async inviteDevice (opts: { expiresIn?: number } = {}): Promise<{ code: string, expires: number }> {
    const own = this.#need()
    if (!own.writable) throw new Error('This device is not a writer of its identity yet (still syncing?)')
    const expires = Date.now() + (opts.expiresIn ?? DEFAULT_INVITE_TTL)
    for (const [id, inv] of this.#invites) if (inv.expires <= Date.now()) this.#invites.delete(id)
    const created = BlindPairing.createInvite(own.key, { expires })
    this.#invites.set(hex(created.id), { publicKey: created.publicKey, expires, additional: created.additional })
    this.#pairing ??= new BlindPairing(this.#swarm!, { poll: 5000 })
    this.#member ??= this.#pairing.addMember({
      discoveryKey: own.base.discoveryKey,
      onadd: async (candidate) => { await this.#onNewDevice(candidate) }
    })
    return { code: inviteCode(created.invite), expires }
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
    await this.#member?.close().catch(() => {})
    await this.#pairing?.close().catch(() => {})
    await this.#swarm?.destroy().catch(() => {})
    await this.#own?.close().catch(() => {})
    await this.#store?.close().catch(() => {})
    await this.#unlock?.()
    this.#unlock = null
  }

  // ---- connections ----

  async #onConnection (conn: any): Promise<void> {
    conn.on('error', () => {})
    if ((await conn.opened) === false || this.#closed) return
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

  async #onNewDevice (candidate: { inviteId: Uint8Array, userData: Uint8Array, open (k: Uint8Array): void, confirm (r: { key: Uint8Array, encryptionKey: Uint8Array, additional?: unknown }): void, deny (opts?: { status?: number }): void }): Promise<void> {
    const own = this.#need()
    const inviteId = hex(candidate.inviteId)
    const invite = this.#invites.get(inviteId)
    if (!invite || invite.expires <= Date.now()) return
    candidate.open(invite.publicKey)
    const who = readNewDevice(candidate.inviteId, candidate.userData)
    if (who === null) return
    // The code is spent once a real redemption reaches it, whatever follows.
    this.#invites.delete(inviteId)
    // A device already listed (or removed before) can't come in again
    // this way: its old writer is retired.
    if (own.hasDevice(who.device) !== 'pending') return candidate.deny()
    const name = typeof who.name === 'string' ? who.name.slice(0, 200) : undefined
    try {
      await own.append({ type: 'device.add', device: who.device, writer: who.identityWriter, ...(name ? { name } : {}) })
    } catch {
      return candidate.deny()
    }
    const listed = own.state.devices.find((d) => d.device === who.device)
    if (listed?.writer !== who.identityWriter) return candidate.deny()
    candidate.confirm({ key: own.key, encryptionKey: Buffer.from(this.#opts.keys.secret), additional: invite.additional })
  }

  #need (): DeviceBase {
    if (!this.#own || this.#closed) throw new Error('pai is not running')
    return this.#own
  }
}

function derive (secret: Uint8Array, label: 'auth' | 'topic'): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(secret), IDENTITY_SALT, label, 32))
}

