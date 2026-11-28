// A person's identity: one Autobase (devices/base.ts) listing the devices
// that act as them (computers that host agents, and phones), and a secret
// only those devices hold, which lets them find and recognize each other.
// These are the parts that need no running device: making an identity,
// joining one as a new device, and the invite codes in between.

import { createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto'
import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import Autobase from 'autobase'
import BlindPairing from 'blind-pairing'
import Corestore from 'corestore'
import Hyperswarm from 'hyperswarm'
import type Corestore_ from 'corestore'
import { DeviceBase, OWN_IDENTITY } from './devices/base.js'
import { hex, isId } from './util/replica.js'

export interface IdentityKeys {
  // The identity's base key: its id.
  identity: Uint8Array
  // What its devices find and recognize each other with.
  secret: Uint8Array
}

// What a new device sends one of its identity's devices: its Noise key
// and its writer in the identity's base, signed by the device over
// DEVICE_DOMAIN, the invite id and the writer.
export interface NewDevice { device: string, identityWriter: string, name?: string, sig: string }

const DEVICE_DOMAIN = Buffer.from('pai/identity/v1/device\n')
// The longest a Node timer can wait (about 24.8 days).
const MAX_TIMER = 2 ** 31 - 1

// Where a device keeps its Corestore.
export function storeDir (storage: string): string {
  return join(storage, 'store')
}

// A new identity in `storage`, with this device (`keyPair`) as its only
// device. Refuses a folder that already holds one.
export async function createIdentity (opts: { storage: string, keyPair: { publicKey: Uint8Array }, name?: string }): Promise<IdentityKeys> {
  await assertNoStore(opts.storage)
  const store = new Corestore(storeDir(opts.storage))
  try {
    const identity = await DeviceBase.create(store, opts.keyPair.publicKey, opts.name)
    return { identity, secret: randomBytes(32) }
  } finally {
    await store.close()
  }
}

export interface JoinOptions {
  storage: string
  keyPair: { publicKey: Uint8Array, secretKey: Uint8Array }
  code: string
  // The new device's name.
  name?: string
  bootstrap?: unknown
  // Give up after this long. Default: until the invite expires.
  timeout?: number
  signal?: AbortSignal
}

// Adds this device to an identity: redeems a code from `pai device invite`
// with one of the identity's running devices, and gets back the identity
// and its secret.
export async function joinDevice (opts: JoinOptions): Promise<IdentityKeys> {
  const { invite, expires } = decodeInvite(opts.code)
  await assertNoStore(opts.storage)
  let joined = false
  try {
    const store = new Corestore(storeDir(opts.storage))
    let identityWriter: Uint8Array
    try {
      // Writer keys don't depend on the base: they come from the namespace.
      identityWriter = await localWriter(store, OWN_IDENTITY)
    } finally {
      await store.close()
    }
    const inviteId = BlindPairing.createRequest(invite, Buffer.alloc(0)).inviteId
    const userData: NewDevice = {
      device: hex(opts.keyPair.publicKey),
      identityWriter: hex(identityWriter),
      ...(opts.name ? { name: opts.name } : {}),
      sig: hex(sign(null, deviceBytes(inviteId, hex(identityWriter)), privateKey(opts.keyPair)))
    }
    const result = await redeem(invite, expires, userData, opts)
    if (!result.encryptionKey || result.encryptionKey.byteLength !== 32) throw new Error('The device sent no identity secret')
    joined = true
    return { identity: Buffer.from(result.key), secret: Buffer.from(result.encryptionKey) }
  } finally {
    if (!joined) await rm(storeDir(opts.storage), { recursive: true, force: true }).catch(() => {})
  }
}

// Whether `candidate`'s request is one a real device signed, as `who`.
export function readNewDevice (inviteId: Uint8Array, userData: Uint8Array): NewDevice | null {
  let who: NewDevice
  try {
    who = JSON.parse(Buffer.from(userData).toString())
  } catch {
    return null
  }
  if (!isId(who?.device) || !isId(who?.identityWriter) || typeof who.sig !== 'string') return null
  if (!verifySigned(who.device, deviceBytes(inviteId, who.identityWriter), who.sig)) return null
  return who
}

export function inviteCode (invite: Uint8Array): string {
  return Buffer.from(invite).toString('base64url')
}

export function decodeInvite (code: string): { invite: Uint8Array, expires: number } {
  let invite: Uint8Array
  let expires: number
  try {
    invite = Buffer.from(code.trim(), 'base64url')
    expires = BlindPairing.decodeInvite(invite).expires
  } catch {
    throw new Error('That is not a pai invite code')
  }
  if (expires && expires <= Date.now()) throw new Error(`That invite expired at ${new Date(expires).toISOString()}`)
  return { invite, expires }
}

// Blind pairing as the candidate, on a swarm of its own (a key of its own
// too: the signed userData names the device). Waits for an answer until
// the invite lapses (or `opts.timeout`, or `opts.signal`).
async function redeem (invite: Uint8Array, expires: number, userData: object, opts: Pick<JoinOptions, 'bootstrap' | 'timeout' | 'signal'>): Promise<{ key: Uint8Array, encryptionKey?: Uint8Array }> {
  const swarm = new Hyperswarm(opts.bootstrap ? { bootstrap: opts.bootstrap } : {})
  const using = new BlindPairing(swarm, { poll: 5000 })
  let candidate: { close (): Promise<void> } | null = null
  let timer: NodeJS.Timeout | undefined
  let onAbort = (): void => {}
  try {
    return await new Promise((resolve, reject) => {
      const wait = opts.timeout ?? (expires ? expires - Date.now() : 24 * 60 * 60 * 1000)
      const capped = wait > MAX_TIMER
      timer = setTimeout(() => {
        reject(new Error(capped ? 'Nobody answered in 24 days; try again' : 'None of your devices answered the invite before it expired (the one that made it has to be running)'))
      }, Math.min(wait, MAX_TIMER))
      onAbort = () => reject(new Error('Join canceled'))
      if (opts.signal?.aborted) return onAbort()
      opts.signal?.addEventListener('abort', onAbort, { once: true })
      candidate = using.addCandidate({ invite, userData: Buffer.from(JSON.stringify(userData)), onadd: (res) => { resolve(res) } })
    })
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
    await (candidate as { close (): Promise<void> } | null)?.close().catch(() => {})
    await using.close().catch(() => {})
    await swarm.destroy().catch(() => {})
  }
}

// A base's local writer key in `namespace` of `store`, before the base is
// known.
async function localWriter (store: Corestore_, namespace: string): Promise<Uint8Array> {
  const ns = store.namespace(namespace)
  try {
    return Buffer.from(await Autobase.getLocalKey(ns))
  } finally {
    await ns.close()
  }
}

// Throws if the storage folder already holds a device's store.
async function assertNoStore (storage: string): Promise<void> {
  const dir = storeDir(storage)
  if (await stat(dir).then(() => true, () => false)) {
    throw new Error(`${dir} already holds an identity; use another folder`)
  }
}

function deviceBytes (inviteId: Uint8Array, identityWriter: string): Buffer {
  return Buffer.concat([DEVICE_DOMAIN, inviteId, Buffer.from(identityWriter, 'hex')])
}

function verifySigned (device: string, bytes: Buffer, sig: string): boolean {
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(device, 'hex').toString('base64url') }, format: 'jwk' })
    return verify(null, bytes, key, Buffer.from(sig, 'hex'))
  } catch {
    return false
  }
}

// A Hyperswarm key pair's secret key is the 32-byte seed, then the public key.
function privateKey (keyPair: { publicKey: Uint8Array, secretKey: Uint8Array }) {
  const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64url')
  return createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: b64(keyPair.secretKey.subarray(0, 32)), x: b64(keyPair.publicKey) }, format: 'jwk' })
}
