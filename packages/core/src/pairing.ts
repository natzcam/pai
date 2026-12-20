// Adding a device to an identity with a pairing token: a short random
// string one of the identity's running devices makes (`pai device
// invite`), typed or pasted on the new one. Both derive a DHT topic and
// a key from it. The inviting device listens on the topic; the new device
// looks it up and connects (over Holepunch, encrypted as every connection
// is), and each proves it knows the token with a MAC over the
// connection's handshake, so neither end can be faked or relayed. The new
// device's key is the one it connects with; it sends its writer in the
// identity's base and its name, and gets back the identity's key and
// secret. A token is used once, and lapses (a day by default).
//
// 95 random bits and a check character, as 20 Crockford base32
// characters in groups of four: the topic is public on the DHT, so the
// token has to be past guessing from it, not just past guessing online;
// the check catches a mistyped character before anything waits for it.

import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'
import c from 'compact-encoding'
import Hyperswarm from 'hyperswarm'
import Protomux from 'protomux'

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const LENGTH = 20
const SALT = Buffer.from('pai/pairing/v1')
const PROTOCOL = 'pai/pairing/v1'
// How long a new device looks for the device that made its code.
const JOIN_WAIT = 5 * 60_000

export interface Pairing {
  token: string
  // The DHT topic the inviting device listens on.
  topic: Buffer
  // What both sides prove knowledge of.
  auth: Buffer
}

// A new pairing token: 5 random bits a character (32 divides 256, so a
// byte's low bits are uniform), then the check.
export function newToken (): string {
  let raw = ''
  for (const b of randomBytes(LENGTH - 1)) raw += ALPHABET[b & 31]
  raw += check(raw)
  return raw.match(/.{4}/g)!.join('-')
}

// A weighted sum mod 32 with odd weights: any one wrong character changes
// it, and so does nearly any swap of two.
function check (raw: string): string {
  let sum = 0
  for (let i = 0; i < raw.length; i++) sum += (2 * i + 1) * ALPHABET.indexOf(raw[i]!)
  return ALPHABET[sum % 32]!
}

// The token as typed: case, spaces and dashes don't matter, nor O for 0
// or I and L for 1.
export function readToken (typed: string): Pairing {
  const raw = typed.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  if (raw.length !== LENGTH || [...raw].some((ch) => !ALPHABET.includes(ch))) throw new Error('That is not a pai pairing code (20 letters and digits, like 7KQ2-…)')
  if (check(raw.slice(0, -1)) !== raw.slice(-1)) throw new Error('That pairing code has a typo: check it against the one pai printed')
  const token = raw.match(/.{4}/g)!.join('-')
  const key = (label: string): Buffer => Buffer.from(hkdfSync('sha256', Buffer.from(raw), SALT, label, 32))
  return { token, topic: key('topic'), auth: key('auth') }
}

// The proof of one side (`role`) on a connection.
function proof (auth: Buffer, role: 'inviter' | 'joiner', handshakeHash: Uint8Array, key: Uint8Array): Buffer {
  return createHmac('sha256', auth).update(role).update(handshakeHash).update(key).digest()
}

function checks (auth: Buffer, role: 'inviter' | 'joiner', handshakeHash: Uint8Array, key: Uint8Array, given: unknown): boolean {
  if (typeof given !== 'string') return false
  const got = Buffer.from(given, 'hex')
  const want = proof(auth, role, handshakeHash, key)
  return got.byteLength === want.byteLength && timingSafeEqual(got, want)
}

// What a new device asks, and what it's answered.
export interface Request { device: string, writer: string, name?: string }
export interface Answer { identity: Uint8Array, secret: Uint8Array }

// The inviting side, on each connection while a token is out: answers a
// new device that proves `pairing`'s token with `answer`'s result (or its
// error). `pairings` maps each token's topic (hex) to it.
export function servePairing (conn: any, pairings: () => Map<string, Pairing>, answer: (pairing: Pairing, req: Request) => Promise<Answer>): void {
  const mux = Protomux.from(conn)
  const channel = mux.createChannel({ protocol: PROTOCOL, unique: true, onopen: () => {}, onclose: () => {} })
  if (channel === null) return
  const msg = channel.addMessage({
    encoding: c.json,
    onmessage: (m: any) => {
      const pairing = typeof m?.topic === 'string' ? pairings().get(m.topic) : undefined
      if (!pairing || !checks(pairing.auth, 'joiner', conn.handshakeHash, conn.remotePublicKey, m.proof)) return channel.close()
      const device = Buffer.from(conn.remotePublicKey).toString('hex')
      const reply = (body: object): void => { msg.send({ proof: proof(pairing.auth, 'inviter', conn.handshakeHash, conn.publicKey).toString('hex'), ...body }) }
      answer(pairing, { device, writer: String(m.writer ?? ''), ...(typeof m.name === 'string' ? { name: m.name.slice(0, 200) } : {}) }).then(
        (a) => { reply({ identity: Buffer.from(a.identity).toString('hex'), secret: Buffer.from(a.secret).toString('hex') }) },
        (err: Error) => { reply({ error: err.message }) }
      )
    }
  })
  channel.open()
}

// The new device's side: finds a device listening for `token`, on a swarm
// of its own with this device's key pair, and asks to be added. Waits
// until `timeout` (default 5 minutes) or `signal`; a device that turns
// the code down (used, or lapsed) ends it at once.
export async function redeem (typed: string, opts: { keyPair: { publicKey: Uint8Array, secretKey: Uint8Array }, writer: Uint8Array, name?: string, bootstrap?: unknown, timeout?: number, signal?: AbortSignal }): Promise<Answer> {
  const pairing = readToken(typed)
  const swarm = new Hyperswarm({ keyPair: opts.keyPair, ...(opts.bootstrap ? { bootstrap: opts.bootstrap } : {}) })
  let timer: NodeJS.Timeout | undefined
  let onAbort = (): void => {}
  try {
    return await new Promise<Answer>((resolve, reject) => {
      timer = setTimeout(() => { reject(new Error('None of your devices answered that code (the one that made it has to be running, and a code works once)')) }, opts.timeout ?? JOIN_WAIT)
      onAbort = () => { reject(new Error('Join canceled')) }
      if (opts.signal?.aborted) return onAbort()
      opts.signal?.addEventListener('abort', onAbort, { once: true })
      swarm.on('connection', (conn: any) => {
        conn.on('error', () => {})
        const mux = Protomux.from(conn)
        let msg: { send (m: unknown): void } | null = null
        let asked = false
        const channel = mux.createChannel({
          protocol: PROTOCOL,
          unique: true,
          // Open both ways: ask.
          onopen: () => {
            asked = true
            msg?.send({
              topic: pairing.topic.toString('hex'),
              proof: proof(pairing.auth, 'joiner', conn.handshakeHash, conn.publicKey).toString('hex'),
              writer: Buffer.from(opts.writer).toString('hex'),
              ...(opts.name ? { name: opts.name } : {})
            })
          },
          // Closed after it asked, with no answer: the code was turned down.
          onclose: () => { if (asked) reject(new Error('Your device turned that code down: it was already used, or it lapsed. Make a new one with `pai device invite`.')) }
        })
        if (channel === null) return
        msg = channel.addMessage({
          encoding: c.json,
          onmessage: (m: any) => {
            // Only a device that knows the token answers for it.
            if (!checks(pairing.auth, 'inviter', conn.handshakeHash, conn.remotePublicKey, m?.proof)) return channel.close()
            if (typeof m.error === 'string') return reject(new Error(m.error))
            const identity = Buffer.from(String(m.identity ?? ''), 'hex')
            const secret = Buffer.from(String(m.secret ?? ''), 'hex')
            if (identity.byteLength !== 32 || secret.byteLength !== 32) return reject(new Error('The device sent no identity'))
            resolve({ identity, secret })
          }
        })
        channel.open()
      })
      swarm.join(pairing.topic, { client: true, server: false })
    })
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
    await swarm.destroy().catch(() => {})
  }
}
