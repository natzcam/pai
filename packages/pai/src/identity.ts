// A person's identity: one Autobase (devices/base.ts) listing the devices
// that act as them (computers that host agents, and phones), and a secret
// only those devices hold, which lets them find and recognize each other.
// These are the parts that need no running device: making an identity,
// joining one as a new device (with a pairing code: pairing.ts).

import { randomBytes } from 'node:crypto'
import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import Autobase from 'autobase'
import Corestore from 'corestore'
import { DeviceBase, OWN_IDENTITY } from './devices/base.js'
import { readToken, redeem } from './pairing.js'

export interface IdentityKeys {
  // The identity's base key: its id.
  identity: Uint8Array
  // What its devices find and recognize each other with.
  secret: Uint8Array
}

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
  // The pairing code from `pai device invite` (see pairing.ts).
  code: string
  // The new device's name.
  name?: string
  bootstrap?: unknown
  // Give up after this long. Default 5 minutes (pairing.ts).
  timeout?: number
  signal?: AbortSignal
}

// Adds this device to an identity: redeems a pairing code with the
// running device that made it, and gets back the identity and its secret.
export async function joinDevice (opts: JoinOptions): Promise<IdentityKeys> {
  readToken(opts.code)
  await assertNoStore(opts.storage)
  let joined = false
  try {
    const store = new Corestore(storeDir(opts.storage))
    let writer: Uint8Array
    try {
      // Writer keys don't depend on the base: they come from the namespace.
      writer = await localWriter(store, OWN_IDENTITY)
    } finally {
      await store.close()
    }
    const keys = await redeem(opts.code, {
      keyPair: opts.keyPair,
      writer,
      ...(opts.name ? { name: opts.name } : {}),
      ...(opts.bootstrap ? { bootstrap: opts.bootstrap } : {}),
      ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
      ...(opts.signal ? { signal: opts.signal } : {})
    })
    joined = true
    return keys
  } finally {
    if (!joined) await rm(storeDir(opts.storage), { recursive: true, force: true }).catch(() => {})
  }
}

// A base's local writer key in `namespace` of `store`, before the base is
// known.
async function localWriter (store: Corestore, namespace: string): Promise<Uint8Array> {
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
