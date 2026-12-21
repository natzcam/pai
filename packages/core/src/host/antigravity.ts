// A turn of an Antigravity agent, through `agy acp`: the Agent Client
// Protocol (JSON-RPC over stdio, one JSON object a line), which asks
// before a tool call and waits for the answer. Each turn starts the
// server, resumes the agent's conversation (or starts one in its folder),
// runs one prompt, and stops it.
//
// What asks is up to pai's gate (antigravity-gate.ts), a hook that sees
// every tool call; Antigravity's own mode is accept-edits for an agent
// whose edits are fine, and default otherwise. pai's tools (pai-tools.ts)
// come from the same MCP server as Claude Code's (approver.ts).

import { readFileSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { killGroup, spawnGroup } from '../util/spawn.js'
import { PAI_GUIDE, isPaiTool } from './pai-tools.js'
import { clip, jsonLines, startError, summarize } from './turn.js'
import type { TurnContext, TurnResult } from './turn.js'

// How long a stopped turn gets to wind down before its server is killed,
// and a finished one to put its conversation away.
const STOP_GRACE = 5000
const END_GRACE = 3000

// Calls that change nothing, which may run without the gate having seen them.
const HARMLESS = ['read_file', 'update_steps', 'ask_question']

class AcpError extends Error {
  constructor (message: string, readonly code: number) { super(message) }
}

export async function antigravityTurn (ctx: TurnContext): Promise<TurnResult> {
  const a = ctx.agent
  const helps = ctx.paiTool !== null
  const log = `${ctx.approver.mcp}.gate`
  // Its own signal: a stop cancels the turn first, and kills the server
  // only if it doesn't end.
  const kill = new AbortController()
  const { child, done } = spawnGroup(ctx.bin, ['acp', '--add-dir', ctx.gate], {
    cwd: a.cwd,
    env: { ...ctx.env, PAI_GATE_MODE: a.mode, PAI_GATE_LOG: log, ...(helps ? { PAI_GATE_TOOLS: '1' } : {}) }
  }, kill.signal, ctx.pids)
  child.stdout.setEncoding('utf-8')

  let next = 1
  const calls = new Map<number, { resolve: (v: any) => void, reject: (e: Error) => void }>()
  const write = (msg: object): void => { if (child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n') }
  let gone: Error | null = null
  const request = async (method: string, params: object): Promise<any> => await new Promise((resolve, reject) => {
    if (gone) return reject(gone)
    const id = next++
    calls.set(id, { resolve, reject })
    write({ id, method, params })
  })

  // The turn has begun: what comes before is the conversation so far.
  let live = false
  let streamed = ''
  let ungated: string | null = null
  const tools = new Set<string>()
  const ended = new Set<string>()
  const flush = (): void => {
    // Its links to files and conversations on the computer lead nowhere on a phone.
    const text = streamed.replace(/\[([^\]\n]+)\]\((?:file|conversation):\/\/[^)\s]*\)/g, '$1').trim()
    if (text) ctx.emit({ kind: 'reply', text })
    streamed = ''
  }

  const onTool = (u: any): void => {
    const id = u?.toolCallId
    if (typeof id !== 'string') return
    const over = u.status === 'completed' || u.status === 'failed'
    // One that failed ran too if it has an output (not just a reason).
    const ran = u.status === 'completed' || (u.status === 'failed' && typeof u.rawOutput === 'object' && u.rawOutput !== null)
    if (ran && !HARMLESS.includes(u.name) && ungated === null && gateSaid(log, id) === null) {
      ungated = String(u.name)
      kill.abort()
    }
    // pai's own tools show as what they do (a question, buttons), not as steps.
    if (isOwn(u)) { flush(); return }
    if (!tools.has(id)) {
      tools.add(id)
      // What it said before the call comes before it.
      flush()
      const { name, input } = toolOf(u, a.cwd)
      ctx.emit({ kind: 'tool', toolId: id, name, summary: summarize(name, input), input: clip(JSON.stringify(input, null, 2)) })
    }
    if (over && !ended.has(id)) {
      ended.add(id)
      ctx.emit({ kind: 'toolResult', toolId: id, ...resultOf(u) })
    }
  }

  const stopped = new Promise<false>((resolve) => { ctx.signal.addEventListener('abort', () => { resolve(false) }, { once: true }) })
  // Its permission requests go to the person; anything else it might ask
  // gets a no.
  const answer = async (method: string, params: any): Promise<object | null> => {
    if (method !== 'session/request_permission') return null
    const call = params?.toolCall ?? {}
    const options: any[] = Array.isArray(params?.options) ? params.options : []
    const { name, input } = toolOf(call, a.cwd)
    // What the gate allows needs nobody's yes, and one that may only read
    // asks nobody: what would ask is a no.
    const said = gateSaid(log, String(call.toolCallId))
    // A stop answers what's still waiting, or the turn couldn't end.
    const allow = said === 'allow' || (a.mode !== 'read' && await Promise.race([ctx.ask(name, input, { always: said !== 'protected' }).then((v) => v.allow), stopped]))
    // Once, never for good: pai keeps what's always allowed.
    const pick = options.find((o) => o?.kind === (allow ? 'allow_once' : 'reject_once'))
    return { outcome: pick && !ctx.signal.aborted ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } }
  }

  const lines = jsonLines((m: any) => {
    if (m === null || typeof m !== 'object') return
    // A response to one of ours.
    if (typeof m.method !== 'string') {
      const call = calls.get(m.id)
      if (!call) return
      calls.delete(m.id)
      if (m.error) call.reject(new AcpError(typeof m.error.message === 'string' ? m.error.message : 'Antigravity refused', Number(m.error.code)))
      else call.resolve(m.result)
      return
    }
    // A request from the server.
    if (m.id !== undefined) {
      answer(m.method, m.params).then(
        (result) => { write(result === null ? { id: m.id, error: { code: -32601, message: 'pai can\'t answer that from the phone' } } : { id: m.id, result }) },
        () => { write({ id: m.id, result: { outcome: { outcome: 'cancelled' } } }) }
      )
      return
    }
    const u = m.params?.update
    if (m.method !== 'session/update' || !live) return
    if (u?.sessionUpdate === 'agent_message_chunk' && typeof u.content?.text === 'string') {
      streamed += u.content.text
      ctx.emit({ kind: 'delta', text: u.content.text })
    } else if (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update') onTool(u)
  })
  child.stdout.on('data', lines.push)

  let session: string | null = null
  let lost = false
  let error: string | null = null
  const exited = done.then((r) => { 
    lines.end()
    gone = new Error(r.error ? startError(ctx.bin, r.error) : r.stderr.trim() || `${ctx.bin} exited with code ${r.code}`)
    for (const c of calls.values()) c.reject(gone)
    calls.clear()
  })
  // A turn under way is cancelled, so Antigravity keeps the conversation
  // whole; before one, there's nothing to keep.
  const stop = (): void => {
    if (!live) return kill.abort()
    write({ method: 'session/cancel', params: { sessionId: session } })
    setTimeout(() => { kill.abort() }, STOP_GRACE).unref()
  }
  ctx.signal.addEventListener('abort', stop, { once: true })
  if (ctx.signal.aborted) stop()
  try {
    const { agentCapabilities } = await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'pai', title: 'pai host', version: '1' } }) ?? {}
    const told = [a.instructions, helps ? PAI_GUIDE : null].filter(Boolean).join('\n\n')
    const system = agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true
    const { script, socket, token } = ctx.approver
    const env = { PAI_HOST_SOCKET: socket, PAI_HOST_TOKEN: token, PAI_HOST_TOOLS: '1' }
    const settings = {
      cwd: a.cwd,
      mcpServers: helps ? [{ name: 'pai_host', command: process.execPath, args: [script], env: Object.entries(env).map(([name, value]) => ({ name, value })) }] : [],
      ...(told && system ? { _meta: { antigravity: { systemPrompt: { append: told } } } } : {})
    }
    if (a.session) {
      session = a.session
      // Resuming says only that it failed; loading, that it's gone.
      try {
        await request('session/resume', { sessionId: session, ...settings })
      } catch {
        if (ctx.signal.aborted) throw new Error('Stopped')
        try {
          await request('session/load', { sessionId: session, ...settings })
        } catch (err) {
          if (!(err instanceof AcpError) || err.code !== -32002) throw err
          lost = true
          throw new Error(`Antigravity no longer has this chat (${err.message}): the next message starts a new one`)
        }
      }
    } else {
      const made = (await request('session/new', settings))?.sessionId
      if (typeof made !== 'string') throw new Error('Antigravity started no conversation')
      session = made
    }
    await request('session/set_mode', { sessionId: session, modeId: a.mode === 'edits' ? 'accept-edits' : 'default' })
    if (a.model) await request('session/set_model', { sessionId: session, modelId: a.model })
    if (ctx.signal.aborted) throw new Error('Stopped')
    const text = told && !system && !a.session ? `${told}\n\n${ctx.text}` : ctx.text
    live = true
    const end = await request('session/prompt', { sessionId: session, prompt: [{ type: 'text', text }] })
    if (end?.stopReason === 'cancelled') error = 'Stopped'
    else if (end?.stopReason !== 'end_turn') error = WHY[end?.stopReason] ?? `Antigravity stopped: ${end?.stopReason ?? 'no reason given'}`
  } catch (err) {
    error = err instanceof AcpError && err.code === -32000 ? `Antigravity isn't signed in on this computer: run agy there once (${err.message})` : (err as Error).message
  } finally {
    ctx.signal.removeEventListener('abort', stop)
    child.stdin.end()
    const late = setTimeout(() => { kill.abort() }, END_GRACE)
    await exited
    clearTimeout(late)
    // What it left running (a command, a server) goes with it.
    killGroup(child.pid)
    await unlink(log).catch(() => {})
  }
  flush()
  if (ungated !== null) error = `Antigravity ran ${ungated} without checking with pai, so pai stopped it. Update agy and pai on this computer.`
  else if (ctx.signal.aborted) error = 'Stopped'
  return { error, cost: null, session: lost ? null : session, lost }
}

const WHY: Record<string, string> = {
  max_tokens: 'Antigravity reached the most it can say in one turn',
  max_turn_requests: 'Antigravity reached the most steps it takes in one turn',
  refusal: 'Antigravity refused to go on'
}

// What the gate answered to this call (null: it never saw it). A
// subagent's call has its conversation before its id here, not there.
function gateSaid (log: string, callId: string): string | null {
  const id = callId.slice(callId.lastIndexOf(':') + 1)
  try {
    return readFileSync(log, 'utf-8').split('\n').find((l) => l.startsWith(`${id} `))?.slice(id.length + 1) ?? null
  } catch {
    return null
  }
}

// One of pai's own tools, or Antigravity reading what one takes.
function isOwn (u: any): boolean {
  const i = u?.rawInput ?? {}
  if (u?.name === 'call_mcp_tool') return i.ServerName === 'pai_host' && isPaiTool(String(i.ToolName))
  return u?.name === 'read_file' && typeof i.Path === 'string' && /[\\/]mcp[\\/]pai_host[\\/][^\\/]+\.json$/.test(i.Path)
}

// A tool call as the chat and the person see it. Commands and edits have
// the same names whatever runs the agent.
function toolOf (u: any, cwd: string): { name: string, input: Record<string, unknown> } {
  const i = typeof u?.rawInput === 'object' && u.rawInput !== null ? u.rawInput : {}
  switch (u?.name) {
    case 'run_command':
      return {
        name: 'shell',
        input: {
          command: String(i.CommandLine ?? ''),
          cwd: typeof i.Cwd === 'string' && i.Cwd ? i.Cwd : cwd,
          ...(i.BypassSandbox === true || i.IsDaemon === true ? { note: [i.BypassSandbox === true && 'Runs outside Antigravity’s sandbox.', i.IsDaemon === true && 'Keeps running in the background.'].filter(Boolean).join(' ') } : {})
        }
      }
    case 'write_file':
      return { name: 'edit', input: { path: i.Path, content: i.Content, ...(i.Append === true ? { append: true } : {}) } }
    case 'edit_file':
      return { name: 'edit', input: { path: i.Path, ...(i.Edits !== undefined ? { edits: i.Edits } : { from: i.Target, to: i.Replacement }) } }
    case 'read_file':
      return { name: 'read', input: { path: i.Path } }
    case 'search_web':
      return { name: 'web search', input: { query: i.query } }
    case 'call_mcp_tool':
      return { name: `${i.ServerName ?? 'mcp'}.${i.ToolName ?? 'tool'}`, input: typeof i.Arguments === 'object' && i.Arguments !== null ? i.Arguments : {} }
  }
  return { name: String(u?.name ?? u?.title ?? 'tool'), input: i }
}

function resultOf (u: any): { ok: boolean, text: string } {
  const raw = u.rawOutput
  const said = (Array.isArray(u.content) ? u.content : []).flatMap((c: any) => typeof c?.content?.text === 'string' ? [c.content.text] : []).join('\n')
  const text = said || (typeof raw === 'string' ? raw : typeof raw?.output === 'string' ? raw.output : '')
  const code = raw?.exit_code
  return { ok: u.status === 'completed' && (typeof code !== 'number' || code === 0), text: clip(text.replaceAll('\r\n', '\n')) }
}
