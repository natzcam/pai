// A turn of a Claude Code agent: `claude -p` with stream-json output in
// the agent's folder, resuming its session. Permission requests come
// through Claude Code's permission prompt tool, and pai's own tools
// (pai-tools.ts) through the same MCP server (approver.ts), which the host
// answers.

import { writeFile } from 'node:fs/promises'
import { spawnGroup } from '../util/spawn.js'
import { APPROVER_TOOL, PAI_MCP_TOOLS } from './approver.js'
import { PAI_GUIDE, SAID_NO_GUIDE } from './pai-tools.js'
import { READ_TOOLS, clip, jsonLines, startError, summarize } from './turn.js'
import type { TurnContext, TurnResult } from './turn.js'

export async function claudeTurn (ctx: TurnContext): Promise<TurnResult> {
  const a = ctx.agent
  const { mcp, script, socket, token } = ctx.approver
  const helps = ctx.paiTool !== null
  await writeFile(mcp, JSON.stringify({ mcpServers: { pai_host: { command: process.execPath, args: [script], env: { PAI_HOST_SOCKET: socket, PAI_HOST_TOKEN: token, ...(helps ? { PAI_HOST_TOOLS: '1' } : {}) } } } }))
  const prompt = !a.session && a.instructions ? `${a.instructions}\n\n${ctx.text}` : ctx.text
  const told = [helps ? PAI_GUIDE : null, a.mode === 'read' ? null : SAID_NO_GUIDE].filter((s) => s !== null)
  const args = [
    '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--disable-slash-commands', '--mcp-config', mcp,
    ...(a.mode === 'read'
      ? ['--permission-mode', 'dontAsk', '--tools', READ_TOOLS]
      : ['--permission-mode', a.mode === 'edits' ? 'acceptEdits' : 'default', '--permission-prompt-tool', APPROVER_TOOL]),
    // Its questions come through pai's, which the phone shows.
    ...(helps ? ['--allowedTools', PAI_MCP_TOOLS.join(','), '--disallowedTools', 'AskUserQuestion'] : []),
    ...(told.length > 0 ? ['--append-system-prompt', told.join('\n\n')] : []),
    ...(a.model ? ['--model', a.model] : []),
    ...(a.session ? ['--resume', a.session] : [])
  ]
  let streamed = ''
  let said = false
  let final: string | null = null
  let error: string | null = null
  let cost: number | null = null
  let session: string | null = null
  let heard = false
  const flush = (): void => {
    if (streamed) ctx.emit({ kind: 'reply', text: streamed })
    streamed = ''
  }
  const tools = new Set<string>()
  // pai's own tools show as what they do (a question, buttons), not as steps.
  const own = new Set<string>()
  const lines = jsonLines((e: any) => {
    heard = true
    if (typeof e?.session_id === 'string') session = e.session_id
    if (e?.type === 'stream_event' && e.event?.type === 'content_block_delta' && e.event.delta?.type === 'text_delta' && typeof e.event.delta.text === 'string') {
      streamed += e.event.delta.text
      said = true
      ctx.emit({ kind: 'delta', text: e.event.delta.text })
    } else if (e?.type === 'stream_event' && e.event?.type === 'message_start') {
      flush()
    } else if (e?.type === 'assistant' && Array.isArray(e.message?.content)) {
      for (const b of e.message.content) {
        if (b?.type !== 'tool_use' || typeof b.id !== 'string' || tools.has(b.id)) continue
        tools.add(b.id)
        if (String(b.name).startsWith('mcp__pai_host__')) { own.add(b.id); flush(); continue }
        // What it said before the call comes before it.
        flush()
        ctx.emit({ kind: 'tool', toolId: b.id, name: String(b.name ?? 'tool'), summary: summarize(b.name, b.input), input: clip(JSON.stringify(b.input ?? {}, null, 2)) })
      }
    } else if (e?.type === 'user' && Array.isArray(e.message?.content)) {
      for (const b of e.message.content) {
        if (b?.type !== 'tool_result' || typeof b.tool_use_id !== 'string' || own.has(b.tool_use_id)) continue
        ctx.emit({ kind: 'toolResult', toolId: b.tool_use_id, ok: b.is_error !== true, text: clip(resultText(b.content)) })
      }
    } else if (e?.type === 'result') {
      if (typeof e.total_cost_usd === 'number') cost = e.total_cost_usd
      if (e.is_error === true || e.subtype !== 'success') error = typeof e.result === 'string' && e.result ? e.result : `claude stopped: ${e.subtype ?? 'error'}`
      else final = typeof e.result === 'string' ? e.result : ''
    }
  })
  const { child, done } = spawnGroup(ctx.bin, args, { cwd: a.cwd, env: ctx.env }, ctx.signal, ctx.pids)
  child.stdin.end(prompt)
  child.stdout.setEncoding('utf-8')
  child.stdout.on('data', lines.push)
  const { code, stderr, error: spawnError } = await done
  lines.end()
  if (ctx.signal.aborted) error = 'Stopped'
  else if (spawnError) error ??= startError(ctx.bin, spawnError)
  else if (error === null && code !== 0) error = stderr.trim() || `${ctx.bin} exited with code ${code}`
  // The final answer, when nothing streamed it.
  if (!said && final) streamed = final
  flush()
  // A session claude can't resume fails before it prints anything: the
  // next message starts afresh. Stopping, or failing to start claude at
  // all, keeps the session.
  const lost = a.session !== null && error !== null && !heard && !ctx.signal.aborted && !spawnError && code !== 0
  return { error, cost, session, lost }
}

function resultText (content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((c) => typeof c?.text === 'string' ? c.text : '').join('\n')
  return ''
}
