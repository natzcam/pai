// JSON-RPC 2.0 envelopes, carried as JSON messages over the pai/v1
// Protomux channel between two devices of one identity.

export type JsonRpcId = string | number

export interface JsonRpcRequest<P = unknown> {
  jsonrpc: '2.0'
  id: JsonRpcId
  method: string
  params?: P
}

export interface JsonRpcError {
  code: number
  message: string
  data?: unknown
}

export interface JsonRpcSuccess<R = unknown> {
  jsonrpc: '2.0'
  id: JsonRpcId
  result: R
}

export interface JsonRpcFailure {
  jsonrpc: '2.0'
  id: JsonRpcId | null
  error: JsonRpcError
}

export type JsonRpcResponse<R = unknown> = JsonRpcSuccess<R> | JsonRpcFailure
export type JsonRpcMessage = JsonRpcRequest | JsonRpcResponse

export const ErrorCodes = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  // pai's own: the thing asked for is busy (an agent mid-turn).
  Busy: -32001
} as const

export function request<P> (id: JsonRpcId, method: string, params?: P): JsonRpcRequest<P> {
  const req: JsonRpcRequest<P> = { jsonrpc: '2.0', id, method }
  if (params !== undefined) req.params = params
  return req
}

export function success<R> (id: JsonRpcId, result: R): JsonRpcSuccess<R> {
  return { jsonrpc: '2.0', id, result }
}

export function failure (id: JsonRpcId | null, code: number, message: string, data?: unknown): JsonRpcFailure {
  const error: JsonRpcError = { code, message }
  if (data !== undefined) error.data = data
  return { jsonrpc: '2.0', id, error }
}

export function isRequest (msg: unknown): msg is JsonRpcRequest {
  return isEnvelope(msg) && typeof msg.method === 'string' && isId(msg.id)
}

export function isResponse (msg: unknown): msg is JsonRpcResponse {
  return isEnvelope(msg) && ('result' in msg || 'error' in msg) && (isId(msg.id) || msg.id === null)
}

export function isFailure (msg: JsonRpcResponse): msg is JsonRpcFailure {
  return 'error' in msg
}

function isEnvelope (msg: unknown): msg is Record<string, unknown> {
  return typeof msg === 'object' && msg !== null && (msg as Record<string, unknown>).jsonrpc === '2.0'
}

function isId (id: unknown): id is JsonRpcId {
  return typeof id === 'string' || typeof id === 'number'
}
