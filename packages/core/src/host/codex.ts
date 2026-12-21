// A turn of a Codex agent, through `codex app-server`: its JSON-RPC over
// stdio (one JSON object a line, no "jsonrpc" field), which, unlike
// `codex exec`, asks before a command or an edit and waits for the answer.
// Each turn starts the server, resumes the agent's thread (or starts one
// in its folder, with its instructions), runs one turn, and stops it.
//
// Modes map to Codex's approval policy and sandbox: ask is untrusted in a
// read-only sandbox (anything but a trusted read asks), edits is untrusted
// in a workspace-write sandbox (edits in its folder go ahead, commands
// that aren't trusted ask), read never asks in a read-only sandbox.

import { spawnGroup } from '../util/spawn.js'
import { clip, jsonLines, startError, summarize } from './turn.js'
import { PAI_GUIDE, PAI_TOOLS, isPaiTool } from './pai-tools.js'
import type { AgentMode, TurnContext, TurnResult } from './turn.js'

const MODES: Record<AgentMode, { approvalPolicy: 'untrusted' | 'never', sandbox: 'read-only' | 'workspace-write' }> = {
  ask: { approvalPolicy: 'untrusted', sandbox: 'read-only' },
  edits: { approvalPolicy: 'untrusted', sandbox: 'workspace-write' },
  read: { approvalPolicy: 'never', sandbox: 'read-only' }
}

// How long a stopped turn gets to wind down before its server is killed.
const STOP_GRACE = 5000

export const CODEX_TOOLS = { shell: 'shell', edit: 'edit' } as const

interface Completed { status: string, error: string | null }

export async function codexTurn (ctx: TurnContext): Promise<TurnResult> {
  const a = ctx.agent
  const mode = MODES[a.mode]
  // Its own signal: a stop interrupts the turn first, and kills the
  // server only if it doesn't end.
  const kill = new AbortController()
  const { child, done } = spawnGroup(ctx.bin, ['app-server'], { cwd: a.cwd, env: ctx.env }, kill.signal, ctx.pids)
  child.stdout.setEncoding('utf-8')

  let next = 1
  const calls = new Map<number, { resolve: (v: any) => void, reject: (e: Error) => void }>()
  const write = (msg: object): void => { if (child.stdin.writable) child.stdin.write(JSON.stringify(msg) + '\n') }
  const request = async (method: string, params: object): Promise<any> => await new Promise((resolve, reject) => {
    const id = next++
    calls.set(id, { resolve, reject })
    write({ id, method, params })
  })

  // What the turn did.
  const completed = new Map<string, Completed>()
  let onCompleted: (() => void) | null = null
  let failure: string | null = null
  const items = new Map<string, any>()
  const streamed = new Map<string, string>()

  const started = (item: any): void => {
    if (typeof item?.id !== 'string') return
    items.set(item.id, item)
    const tool = toolOf(item)
    if (tool) ctx.emit({ kind: 'tool', toolId: item.id, ...tool })
  }
  const finished = (item: any): void => {
    if (typeof item?.id !== 'string') return
    if (item.type === 'agentMessage') {
      const text = typeof item.text === 'string' ? item.text : streamed.get(item.id) ?? ''
      streamed.delete(item.id)
      if (text) ctx.emit({ kind: 'reply', text })
      return
    }
    if (!items.has(item.id)) started(item)
    const result = resultOf(item)
    if (result) ctx.emit({ kind: 'toolResult', toolId: item.id, ...result })
  }

  // The server's requests: approvals and its questions go to the person,
  // pai's tools to the host; anything else it might ask (an MCP form)
  // gets a no.
  const answer = async (method: string, params: any): Promise<object | null> => {
    if (method === 'item/tool/call' && ctx.paiTool && typeof params?.tool === 'string' && isPaiTool(params.tool)) {
      const r = await ctx.paiTool(params.tool, params.arguments)
      return { contentItems: [{ type: 'inputText', text: r.text }], success: r.ok }
    }
    if (method === 'item/tool/requestUserInput') {
      const answers: Record<string, { answers: string[] }> = {}
      for (const q of Array.isArray(params?.questions) ? params.questions : []) {
        if (typeof q?.id !== 'string') continue
        // A secret (a key, a password) isn't asked for on the phone, where
        // the answer would be kept in the chat.
        if (q.isSecret === true) { answers[q.id] = { answers: [] }; continue }
        const options = (Array.isArray(q.options) ? q.options : []).flatMap((o: any) => typeof o?.label === 'string' && o.label ? [{ label: clip(o.label, 80), detail: typeof o.description === 'string' && o.description ? clip(o.description, 200) : null }] : [])
        const text = clip([q.header, q.question].filter((x) => typeof x === 'string' && x).join(': '), 1000)
        const said = await ctx.question({ form: 'question', text: text || 'Codex is asking', options, other: q.isOther === true || options.length === 0 })
        answers[q.id] = { answers: said === null ? [] : [said] }
      }
      return { answers }
    }
    if (method === 'item/commandExecution/requestApproval') {
      const v = await ctx.ask(CODEX_TOOLS.shell, { command: params?.command ?? items.get(params?.itemId)?.command ?? '', cwd: params?.cwd ?? a.cwd, ...(params?.reason ? { reason: params.reason } : {}) })
      return { decision: v.allow ? 'accept' : 'decline' }
    }
    if (method === 'item/fileChange/requestApproval') {
      const changes = Array.isArray(items.get(params?.itemId)?.changes) ? items.get(params.itemId).changes : []
      const v = await ctx.ask(CODEX_TOOLS.edit, { path: changes.map((c: any) => c?.path).filter(Boolean).join(', ') || a.cwd, changes: changes.map((c: any) => ({ path: c?.path, diff: clip(String(c?.diff ?? ''), 2000) })), ...(params?.reason ? { reason: params.reason } : {}) })
      return { decision: v.allow ? 'accept' : 'decline' }
    }
    return null
  }

  const lines = jsonLines((m: any) => {
    if (m === null || typeof m !== 'object') return
    // A response to one of ours.
    if (typeof m.id === 'number' && m.method === undefined) {
      const call = calls.get(m.id)
      if (!call) return
      calls.delete(m.id)
      if (m.error) call.reject(new Error(typeof m.error.message === 'string' ? m.error.message : 'codex refused'))
      else call.resolve(m.result)
      return
    }
    if (typeof m.method !== 'string') return
    // A request from the server.
    if (m.id !== undefined) {
      answer(m.method, m.params).then(
        (result) => { write(result === null ? { id: m.id, error: { code: -32601, message: 'pai can\'t answer that from the phone' } } : { id: m.id, result }) },
        () => { write({ id: m.id, result: { decision: 'decline' } }) }
      )
      return
    }
    const p = m.params ?? {}
    switch (m.method) {
      case 'item/agentMessage/delta':
        if (typeof p.itemId === 'string' && typeof p.delta === 'string') {
          streamed.set(p.itemId, (streamed.get(p.itemId) ?? '') + p.delta)
          ctx.emit({ kind: 'delta', text: p.delta })
        }
        break
      case 'item/started': started(p.item); break
      case 'item/completed': finished(p.item); break
      case 'error':
        if (p.willRetry !== true && typeof p.error?.message === 'string') failure = p.error.message
        break
      case 'turn/completed':
        if (typeof p.turn?.id === 'string') {
          completed.set(p.turn.id, { status: String(p.turn.status ?? 'completed'), error: typeof p.turn.error?.message === 'string' ? p.turn.error.message : null })
          onCompleted?.()
        }
        break
    }
  })
  child.stdout.on('data', lines.push)

  let threadId: string | null = null
  let turnId: string | null = null
  let lost = false
  let error: string | null = null
  const ended = done.then((r) => { lines.end(); for (const c of calls.values()) c.reject(new Error(r.error ? startError(ctx.bin, r.error) : r.stderr.trim() || `${ctx.bin} exited with code ${r.code}`)); calls.clear(); return r })
  // A turn under way is interrupted, so Codex keeps the thread whole;
  // before one, there's nothing to keep.
  const stop = (): void => {
    if (!threadId || !turnId) return kill.abort()
    request('turn/interrupt', { threadId, turnId }).catch(() => {})
    setTimeout(() => { kill.abort() }, STOP_GRACE).unref()
  }
  ctx.signal.addEventListener('abort', stop, { once: true })
  try {
    // pai's own tools (dynamic tools) and its questions are experimental.
    await request('initialize', { clientInfo: { name: 'pai', title: 'pai host', version: '1' }, capabilities: { experimentalApi: true } })
    write({ method: 'initialized' })
    const settings = { cwd: a.cwd, approvalPolicy: mode.approvalPolicy, sandbox: mode.sandbox, ...(a.model ? { model: a.model } : {}) }
    if (a.session) {
      try {
        threadId = (await request('thread/resume', { threadId: a.session, ...settings, excludeTurns: true }))?.thread?.id ?? a.session
      } catch (err) {
        if (ctx.signal.aborted) throw err
        // Only a thread Codex no longer has is lost; anything else (it
        // crashed, a network or login problem) keeps it for next time.
        const why = (err as Error).message
        if (!/not found|no rollout|no such thread|unknown thread|does not exist/i.test(why)) throw new Error(`Codex couldn't pick up this chat: ${why}`)
        lost = true
        throw new Error(`Codex no longer has this chat (${why}): the next message starts a new one`)
      }
    } else {
      // pai's tools are the thread's from its start.
      const told = [a.instructions, ctx.paiTool ? PAI_GUIDE : null].filter(Boolean).join('\n\n')
      const tools = ctx.paiTool ? { dynamicTools: PAI_TOOLS.map((t) => ({ type: 'function', name: t.name, description: t.description, inputSchema: t.inputSchema })) } : {}
      threadId = (await request('thread/start', { ...settings, serviceName: 'pai', ...(told ? { developerInstructions: told } : {}), ...tools }))?.thread?.id ?? null
      if (!threadId) throw new Error('Codex started no thread')
    }
    if (ctx.signal.aborted) throw new Error('Stopped')
    const turn = await request('turn/start', { threadId, input: [{ type: 'text', text: ctx.text, text_elements: [] }] })
    turnId = typeof turn?.turn?.id === 'string' ? turn.turn.id : null
    if (!turnId) throw new Error('Codex started no turn')
    if (ctx.signal.aborted) stop()
    const end = await Promise.race([
      new Promise<Completed>((resolve) => {
        const check = (): void => { const c = completed.get(turnId!); if (c) resolve(c) }
        onCompleted = check
        check()
      }),
      ended.then((r): Completed => ({ status: 'failed', error: r.error ? startError(ctx.bin, r.error) : r.stderr.trim() || `${ctx.bin} exited mid-turn (code ${r.code})` }))
    ])
    if (end.status === 'interrupted') error = 'Stopped'
    else if (end.status !== 'completed') error = end.error ?? failure ?? 'Codex failed'
  } catch (err) {
    error = (err as Error).message
  } finally {
    ctx.signal.removeEventListener('abort', stop)
    child.stdin.end()
    kill.abort()
    await ended
  }
  // What streamed of a message that never completed.
  for (const text of streamed.values()) if (text) ctx.emit({ kind: 'reply', text })
  if (ctx.signal.aborted) error = 'Stopped'
  return { error, cost: null, session: lost ? null : threadId, lost }
}

// The tool call an item is, for the chat.
function toolOf (item: any): { name: string, summary: string, input: string } | null {
  switch (item.type) {
    case 'commandExecution':
      return { name: CODEX_TOOLS.shell, summary: summarize('shell', { command: String(item.command ?? '') }), input: clip(String(item.command ?? '')) }
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes : []
      return { name: CODEX_TOOLS.edit, summary: clip(changes.map((c: any) => c?.path).filter(Boolean).join(', ') || 'files', 200), input: clip(changes.map((c: any) => `${c?.path ?? '?'}\n${c?.diff ?? ''}`).join('\n')) }
    }
    case 'mcpToolCall':
      return { name: `${item.server ?? 'mcp'}.${item.tool ?? 'tool'}`, summary: summarize(item.tool, item.arguments), input: clip(JSON.stringify(item.arguments ?? {}, null, 2)) }
    case 'dynamicToolCall':
      // pai's own show as what they do (a question, buttons), not as steps.
      if (isPaiTool(String(item.tool))) return null
      return { name: String(item.tool ?? 'tool'), summary: summarize(item.tool, item.arguments), input: clip(JSON.stringify(item.arguments ?? {}, null, 2)) }
    case 'webSearch':
      return { name: 'web search', summary: clip(String(item.query ?? ''), 200), input: clip(String(item.query ?? '')) }
  }
  return null
}

function resultOf (item: any): { ok: boolean, text: string } | null {
  switch (item.type) {
    case 'commandExecution':
      return { ok: item.status === 'completed' && (item.exitCode === 0 || item.exitCode === null || item.exitCode === undefined), text: clip(String(item.aggregatedOutput ?? '')) }
    case 'fileChange':
      return { ok: item.status === 'completed', text: item.status === 'completed' ? 'applied' : String(item.status ?? '') }
    case 'mcpToolCall':
      return { ok: item.status === 'completed', text: clip(JSON.stringify(item.result ?? item.error ?? '')) }
    case 'dynamicToolCall':
      if (isPaiTool(String(item.tool))) return null
      return { ok: item.success !== false, text: clip(JSON.stringify(item.contentItems ?? '')) }
    case 'webSearch':
      return { ok: true, text: '' }
  }
  return null
}
