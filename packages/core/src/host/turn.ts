// One turn of a host agent, whatever runs it (claude.ts, codex.ts,
// antigravity.ts, local.ts): what the host gives a harness's driver, and what it gets
// back. The driver turns the harness's output into chat events and asks
// the person, through the host, before anything that needs their yes.

import type { Running } from '../util/spawn.js'
import type { Ask, PaiToolName } from './pai-tools.js'

// ask: every tool call that needs permission waits for the person.
// edits: file edits in its folder run on their own; the rest asks.
// read: it can only read, and never asks.
export const AGENT_MODES = ['ask', 'edits', 'read'] as const
export type AgentMode = typeof AGENT_MODES[number]

// claude: Claude Code (claude -p). codex: Codex (codex app-server).
// antigravity: Google Antigravity (agy acp). local: a model behind an
// OpenAI-compatible API (Ollama, LM Studio), with no tools.
export const AGENT_HARNESSES = ['claude', 'codex', 'antigravity', 'local'] as const
export type AgentHarness = typeof AGENT_HARNESSES[number]

export interface HostAgent {
  id: string
  name: string
  harness: AgentHarness
  model: string | null
  cwd: string
  // A local agent's server: its OpenAI-compatible API's base URL.
  url: string | null
  instructions: string | null
  mode: AgentMode
  // Tools the person said may always run, for this agent.
  allowed: string[]
  // The harness's own conversation (Claude Code's session, Codex's
  // thread, Antigravity's conversation); a local agent's conversation is its chat history.
  session: string | null
  created: number
}

// The events a driver emits during a turn (the host adds the rest).
export type TurnEvent =
  | { kind: 'delta', text: string }
  | { kind: 'reply', text: string }
  | { kind: 'tool', toolId: string, name: string, summary: string, input: string }
  | { kind: 'toolResult', toolId: string, ok: boolean, text: string }

export interface Verdict { allow: boolean, message?: string }

export interface TurnContext {
  agent: Readonly<HostAgent>
  // What to say this turn.
  text: string
  // The command that runs the harness.
  bin: string
  env: NodeJS.ProcessEnv
  signal: AbortSignal
  pids: Running
  emit: (e: TurnEvent) => void
  // Asks the person whether `tool` may run with `input`, as long as it
  // takes (a tool they always allow is allowed at once). The turn's end
  // denies what's still waiting. `always: false`: it asks every time, and
  // can't be always allowed. `gone` gets what withdraws the request.
  ask: (tool: string, input: unknown, opts?: { always?: boolean, gone?: (cancel: () => void) => void }) => Promise<Verdict>
  // Asks the person a question (or a plan's go-ahead) and waits for their
  // answer (null: none, as the turn ended, or it's a turn nobody follows).
  question: (ask: Ask) => Promise<string | null>
  // Runs one of pai's own tools (pai-tools.ts) and returns what the agent
  // gets back; null in a turn that doesn't get them (a group's or a
  // workflow's, which nobody follows live).
  paiTool: ((name: PaiToolName, args: unknown) => Promise<{ ok: boolean, text: string }>) | null
  // Asks what one of pai's tools would (a question, a plan) before the
  // harness calls it, and keeps the answer for when it does. `gone` gets
  // what withdraws it.
  askAhead: (name: PaiToolName, args: unknown, gone: (cancel: () => void) => void) => Promise<void>
  // The chat so far, oldest first, without this turn (a local agent's
  // conversation).
  history: () => Promise<Array<{ role: 'user' | 'assistant', content: string }>>
  // Claude Code's permission prompt tool: its MCP config file to write,
  // and what the approver needs to reach the host.
  approver: { mcp: string, script: string, socket: string, token: string }
  // The folder with the hook that gates an Antigravity agent's tools.
  gate: string
}

export interface TurnResult {
  // Why it failed (null: it didn't).
  error: string | null
  cost: number | null
  // The harness's conversation after the turn (null: unchanged).
  session: string | null
  // The conversation it was to resume is gone: the next turn starts afresh.
  lost: boolean
}

export const MAX_FIELD = 4000

// What a harness gets of the daemon's environment: only what its login,
// network and locale need, so it never attaches to a session the daemon
// was started from.
export const ENV_KEEP = [
  'HOME', 'PATH', 'USER', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CODEX_HOME', 'OPENAI_API_KEY', 'OPENAI_BASE_URL',
  'GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'AGY_ADC_AUTH', 'AGY_CA_CERT', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_APPLICATION_CREDENTIALS',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR'
]

// A Claude Code agent's tools when it may only read.
export const READ_TOOLS = 'Read,Grep,Glob'

export function clip (s: string, max = MAX_FIELD): string {
  return s.length > max ? s.slice(0, max) + '…' : s
}

// One line about a tool call, for the chat.
export function summarize (tool: unknown, input: any): string {
  const i = typeof input === 'object' && input !== null ? input : {}
  const pick = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description
  const s = typeof pick === 'string' ? pick : JSON.stringify(i)
  return clip(s.replace(/\s+/g, ' '), 200)
}

// Calls `on` with each JSON line as it comes (a partial line waits for
// the rest); `end()` takes what's left.
export function jsonLines (on: (e: any) => void): { push: (s: string) => void, end: () => void } {
  let buf = ''
  const one = (line: string): void => {
    if (!line.trim()) return
    // A line that isn't JSON, or that the driver can't read, is skipped.
    try {
      on(JSON.parse(line))
    } catch {}
  }
  return {
    push (s) {
      buf += s
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        one(buf.slice(0, nl))
        buf = buf.slice(nl + 1)
      }
    },
    end () { one(buf); buf = '' }
  }
}

// What went wrong starting `bin`, said plainly.
export function startError (bin: string, err: NodeJS.ErrnoException): string {
  return err.code === 'ENOENT' ? `${bin} is not installed on this host (or not on PATH)` : err.message
}
