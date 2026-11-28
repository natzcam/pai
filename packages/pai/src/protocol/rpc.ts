import { randomUUID } from 'node:crypto'
import { PaiConnectionError, PaiRpcError } from '../errors.js'
import type { JsonRpcFailure, JsonRpcId, JsonRpcMessage, JsonRpcRequest, JsonRpcResponse } from './jsonrpc.js'
import { ErrorCodes, failure, isFailure, isRequest, isResponse, request, success } from './jsonrpc.js'

// Where envelopes for the other device go: its pai/v1 channel.
export interface Outbox {
  send (envelope: JsonRpcMessage): void
}

export type RequestHandler = (req: JsonRpcRequest) => Promise<unknown>

// Symmetric JSON-RPC endpoint over one channel: either side can send
// requests, and responses are matched back by id.
export class RpcConnection {
  #pending = new Map<JsonRpcId, { resolve (result: unknown): void, reject (err: Error): void }>()
  #closed = false

  constructor (readonly outbox: Outbox, readonly onRequest: RequestHandler) {}

  get closed (): boolean {
    return this.#closed
  }

  request<R> (method: string, params?: unknown): Promise<R> {
    if (this.#closed) return Promise.reject(new PaiConnectionError('Connection closed'))
    const id = randomUUID()
    return new Promise<R>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (r: unknown) => void, reject })
      this.outbox.send(request(id, method, params))
    })
  }

  receive (raw: unknown): void {
    if (isRequest(raw)) void this.#handle(raw)
    else if (isResponse(raw)) this.#settle(raw)
    else this.outbox.send(failure(null, ErrorCodes.InvalidRequest, 'Invalid JSON-RPC 2.0 envelope'))
  }

  close (): void {
    if (this.#closed) return
    this.#closed = true
    const err = new PaiConnectionError('Connection closed')
    for (const pending of this.#pending.values()) pending.reject(err)
    this.#pending.clear()
  }

  async #handle (req: JsonRpcRequest): Promise<void> {
    let res: JsonRpcResponse
    try {
      res = success(req.id, await this.onRequest(req))
    } catch (err) {
      res = toFailure(req.id, err)
    }
    if (!this.#closed) this.outbox.send(res)
  }

  #settle (res: JsonRpcResponse): void {
    if (res.id === null) return
    const pending = this.#pending.get(res.id)
    if (!pending) return
    this.#pending.delete(res.id)
    if (isFailure(res)) pending.reject(new PaiRpcError(res.error.code, res.error.message, res.error.data))
    else pending.resolve(res.result)
  }
}

function toFailure (id: JsonRpcId, err: unknown): JsonRpcFailure {
  return err instanceof PaiRpcError
    ? failure(id, err.code, err.message, err.data)
    : failure(id, ErrorCodes.InternalError, err instanceof Error ? err.message : String(err))
}
