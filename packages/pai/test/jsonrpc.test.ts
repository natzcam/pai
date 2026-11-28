import { describe, expect, it } from 'vitest'
import { ErrorCodes, failure, isFailure, isRequest, isResponse, request, success } from '../src/protocol/jsonrpc.js'
import { RpcConnection } from '../src/protocol/rpc.js'
import { PaiRpcError } from '../src/errors.js'

describe('jsonrpc', () => {
  it('builds spec-shaped envelopes', () => {
    expect(request(1, 'pai/host/Info', { a: 1 })).toEqual({ jsonrpc: '2.0', id: 1, method: 'pai/host/Info', params: { a: 1 } })
    expect(request('x', 'm')).toEqual({ jsonrpc: '2.0', id: 'x', method: 'm' })
    expect(success(1, 'ok')).toEqual({ jsonrpc: '2.0', id: 1, result: 'ok' })
    expect(failure(1, ErrorCodes.Busy, 'nope')).toEqual({ jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'nope' } })
  })

  it('classifies messages', () => {
    expect(isRequest(request(1, 'm'))).toBe(true)
    expect(isResponse(request(1, 'm'))).toBe(false)
    const res = success(1, null)
    expect(isResponse(res)).toBe(true)
    expect(isFailure(res)).toBe(false)
    expect(isFailure(failure(null, -1, 'e'))).toBe(true)
  })

  it('answers requests both ways over one link, errors included', async () => {
    let a: RpcConnection | null = null
    const b: RpcConnection = new RpcConnection({ send: (m) => { a!.receive(m) } }, async (req) => {
      if (req.method === 'fail') throw PaiRpcError.invalidParams('bad', 'x')
      if (req.method === 'boom') throw new Error('broke')
      return { echo: req.params }
    })
    a = new RpcConnection({ send: (m) => { b.receive(m) } }, async () => 'from a')
    await expect(a.request('echo', { n: 1 })).resolves.toEqual({ echo: { n: 1 } })
    await expect(b.request('anything')).resolves.toBe('from a')
    await expect(a.request('fail')).rejects.toMatchObject({ code: ErrorCodes.InvalidParams, message: 'bad' })
    await expect(a.request('boom')).rejects.toMatchObject({ code: ErrorCodes.InternalError, message: 'broke' })
    // Closing fails what's waiting, and what comes after.
    const waiting = new RpcConnection({ send: () => {} }, async () => null)
    const pending = waiting.request('never')
    waiting.close()
    await expect(pending).rejects.toThrow(/closed/)
    await expect(waiting.request('again')).rejects.toThrow(/closed/)
  })
})
