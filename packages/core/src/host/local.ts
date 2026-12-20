// A turn of a local model: a chat completion, streamed, from a server with
// an OpenAI-compatible API on the host (Ollama, LM Studio, llama.cpp's
// server, vLLM). It has no tools, so it never asks; its conversation is
// the chat's history, sent whole (the latest MAX_CONTEXT of it) each turn.

import type { TurnContext, TurnResult } from './turn.js'

// The servers a host looks for, at their usual addresses.
export const LOCAL_SERVERS = [
  { name: 'Ollama', url: 'http://127.0.0.1:11434/v1' },
  { name: 'LM Studio', url: 'http://127.0.0.1:1234/v1' }
]

const MAX_CONTEXT = 200_000
const PROBE_WAIT = 1500

// A base URL as the API's: http(s), no trailing slash.
export function localUrl (url: string): string {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new Error(`${url} isn't a URL`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('A local model\'s server is http:// or https://')
  return u.toString().replace(/\/+$/, '')
}

// Which servers are up, and their models.
export async function localServers (extra: string[] = []): Promise<Array<{ name: string, url: string, up: boolean, models: string[] }>> {
  const all = [...LOCAL_SERVERS, ...extra.filter((u) => !LOCAL_SERVERS.some((s) => s.url === u)).map((url) => ({ name: new URL(url).host, url }))]
  return await Promise.all(all.map(async (s) => {
    try {
      const res = await fetch(`${s.url}/models`, { signal: AbortSignal.timeout(PROBE_WAIT) })
      if (!res.ok) return { ...s, up: false, models: [] }
      const body = await res.json() as { data?: Array<{ id?: unknown }> }
      const models = (body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string').sort()
      return { ...s, up: true, models }
    } catch {
      return { ...s, up: false, models: [] }
    }
  }))
}

export async function localTurn (ctx: TurnContext): Promise<TurnResult> {
  const a = ctx.agent
  if (!a.url || !a.model) return { error: 'This agent has no server or model', cost: null, session: null, lost: false }
  const history = await ctx.history()
  // The latest messages that fit.
  let size = ctx.text.length + (a.instructions?.length ?? 0)
  let from = history.length
  while (from > 0 && size + history[from - 1]!.content.length <= MAX_CONTEXT) size += history[--from]!.content.length
  const messages = [
    ...(a.instructions ? [{ role: 'system', content: a.instructions }] : []),
    ...history.slice(from),
    { role: 'user', content: ctx.text }
  ]
  let text = ''
  let error: string | null = null
  try {
    const res = await fetch(`${a.url}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: a.model, messages, stream: true }),
      signal: ctx.signal
    })
    if (!res.ok || !res.body) {
      const body = await res.text().catch(() => '')
      throw new Error(`${a.url} said ${res.status}${body ? `: ${body.slice(0, 300)}` : ''}`)
    }
    const decoder = new TextDecoder()
    let buf = ''
    const line = (l: string): void => {
      if (!l.startsWith('data:')) return
      const data = l.slice(5).trim()
      if (data === '' || data === '[DONE]') return
      let e: any
      try {
        e = JSON.parse(data)
      } catch {
        return
      }
      if (typeof e?.error?.message === 'string') error = e.error.message
      const delta = e?.choices?.[0]?.delta?.content
      if (typeof delta === 'string' && delta) {
        text += delta
        ctx.emit({ kind: 'delta', text: delta })
      }
    }
    for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true })
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        line(buf.slice(0, nl).trim())
        buf = buf.slice(nl + 1)
      }
    }
    line(buf.trim())
  } catch (err) {
    error = ctx.signal.aborted ? 'Stopped' : (err as Error).cause instanceof Error ? `Can't reach ${a.url}: ${((err as Error).cause as Error).message}` : (err as Error).message
  }
  if (text) ctx.emit({ kind: 'reply', text })
  if (error === null && !text) error = 'The model said nothing'
  return { error, cost: null, session: null, lost: false }
}
