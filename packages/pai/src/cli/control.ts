// How the CLI reaches a running daemon: HTTP on loopback, with a bearer
// token from the daemon's folder. It does only what `pai device` needs:
// list this identity's devices, make an invite, remove one.

import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { timingSafeEqual } from 'node:crypto'
import type { Pai } from '../node.js'

export interface DeviceList {
  identity: string
  device: string
  devices: Array<{ device: string, name: string | null, connected: boolean }>
}

const MAX_BODY = 64 * 1024

export function devicesOf (pai: Pai): DeviceList {
  const connected = new Set(pai.ownDevices())
  return { identity: pai.identity, device: pai.device, devices: pai.devices().map((d) => ({ device: d.device, name: d.name, connected: connected.has(d.device) })) }
}

// Serves `pai` to the CLI on 127.0.0.1 (a port of the system's choosing).
export async function startControl (pai: Pai, token: string): Promise<{ url: string, close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => { void handle(pai, token, req, res, server) })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { resolve() })
  })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, close: async () => { await new Promise<void>((resolve) => { server.close(() => { resolve() }) }) } }
}

async function handle (pai: Pai, token: string, req: IncomingMessage, res: ServerResponse, server: Server): Promise<void> {
  const send = (status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }
  // Loopback only, by its own address (no DNS rebinding), no browsers,
  // and the token.
  const port = (server.address() as AddressInfo).port
  if (req.headers.host !== `127.0.0.1:${port}` || req.headers.origin !== undefined) return send(403, { error: 'Forbidden' })
  const given = Buffer.from(req.headers.authorization ?? '')
  const wanted = Buffer.from(`Bearer ${token}`)
  if (given.byteLength !== wanted.byteLength || !timingSafeEqual(given, wanted)) return send(401, { error: 'Unauthorized' })
  try {
    if (req.method === 'GET' && req.url === '/devices') return send(200, devicesOf(pai))
    if (req.method === 'POST' && req.url === '/devices') {
      const body = await readBody(req)
      if (body.action === 'invite') {
        const hours = typeof body.hours === 'number' && body.hours > 0 ? body.hours : undefined
        return send(200, await pai.inviteDevice(hours ? { expiresIn: hours * 3600_000 } : {}))
      }
      if (body.action === 'remove' && typeof body.device === 'string') {
        await pai.removeDevice(body.device)
        return send(200, {})
      }
      return send(400, { error: 'action is invite or remove' })
    }
    send(404, { error: 'Not found' })
  } catch (err) {
    send(400, { error: (err as Error).message })
  }
}

async function readBody (req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += (chunk as Buffer).byteLength
    if (size > MAX_BODY) throw new Error('Too big')
    chunks.push(chunk as Buffer)
  }
  const v = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}') as unknown
  return typeof v === 'object' && v !== null ? v as Record<string, unknown> : {}
}

// The CLI's side.
export async function control<T> (at: { url: string, token: string }, method: 'GET' | 'POST', body?: object): Promise<T> {
  const res = await fetch(`${at.url}/devices`, {
    method,
    headers: { authorization: `Bearer ${at.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  })
  const out = await res.json() as T & { error?: string }
  if (!res.ok) throw new Error(out.error ?? `pai said ${res.status}`)
  return out
}
