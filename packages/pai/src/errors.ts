import { ErrorCodes } from './protocol/jsonrpc.js'

const BAD_REQUEST = 'type.googleapis.com/google.rpc.BadRequest'

// A JSON-RPC error: thrown by a service to send a specific code, and raised
// on the caller when the other device answers with an error.
export class PaiRpcError extends Error {
  constructor (readonly code: number, message: string, readonly data?: unknown) {
    super(message)
    this.name = 'PaiRpcError'
  }

  static unsupported (what: string): PaiRpcError {
    return new PaiRpcError(ErrorCodes.MethodNotFound, `No such method: ${what}`)
  }

  static busy (message: string): PaiRpcError {
    return new PaiRpcError(ErrorCodes.Busy, message)
  }

  // With `field`, a google.rpc.BadRequest names the field that's wrong.
  static invalidParams (message: string, field?: string): PaiRpcError {
    const data = field ? [{ '@type': BAD_REQUEST, fieldViolations: [{ field, description: message }] }] : undefined
    return new PaiRpcError(ErrorCodes.InvalidParams, message, data)
  }
}

export class PaiConnectionError extends Error {
  constructor (message: string) {
    super(message)
    this.name = 'PaiConnectionError'
  }
}
