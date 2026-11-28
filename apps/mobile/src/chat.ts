// A chat with an agent, as the app shows it: the same items whether the
// agent runs on one of your computers (a pai host: packages/pai/src/host)
// or in Anthropic's cloud (Managed Agents: cloud.ts). Each source's events
// fold into these.

export type ChatItem =
  | { key: string, kind: 'user', text: string }
  | { key: string, kind: 'reply', text: string, live: boolean }
  | { key: string, kind: 'tool', name: string, summary: string, input: string, result: { ok: boolean, text: string } | null }
  | { key: string, kind: 'approval', id: string, tool: string, summary: string, input: string, state: 'waiting' | 'allowed' | 'denied' | 'expired' }
  | { key: string, kind: 'done', ok: boolean, why: string | null, cost: number | null }
  | { key: string, kind: 'note', text: string }
  | { key: string, kind: 'flow', group: string, groupName: string, spec: FlowDraftSpec | null, problems: string[], warnings: string[], fixing: boolean }

// A workflow an agent wrote (pai's FlowSpec, as far as the app reads it).
export interface FlowDraftStep {
  name: string
  to?: string | null
  text?: string
  after?: string[]
  if?: { step: string, equals?: string, contains?: string, failed?: boolean, not?: boolean }
  map?: string
  copies?: number
  settle?: 'all' | 'first' | { agree: number }
  repeat?: { from: string, until: { step: string, equals?: string, contains?: string, failed?: boolean, not?: boolean }, max: number }
  flow?: unknown
}
export interface FlowDraftSpec { name?: string, steps: FlowDraftStep[] }

// What a chat can do, whichever kind of agent it's with. `write`: ask a
// host agent for a workflow in a group.
export interface ChatActions {
  send (text: string): Promise<void>
  stop (): Promise<void>
  approve (id: string, allow: boolean, always?: boolean): Promise<void>
  newChat (): Promise<void>
  write?: (text: string, group: string) => Promise<void>
}

// ---- a pai host's agents ----

export type HostEvent = { seq: number, epoch: string, agent: string, at: number } & (
  | { kind: 'user', text: string, auto?: true }
  | { kind: 'delta', text: string }
  | { kind: 'reply', text: string }
  | { kind: 'tool', toolId: string, name: string, summary: string, input: string }
  | { kind: 'toolResult', toolId: string, ok: boolean, text: string }
  | { kind: 'approval', approvalId: string, tool: string, summary: string, input: string }
  | { kind: 'decided', approvalId: string, allow: boolean, always: boolean }
  | { kind: 'done', ok: boolean, why: string | null, cost: number | null }
  | { kind: 'cleared' }
  | { kind: 'flow', group: string, groupName: string, spec: unknown, problems: string[], warnings: string[], fixing: boolean }
)

// Folds a host agent's events, in order, into chat items.
export function hostItems (events: HostEvent[], before: ChatItem[] = []): ChatItem[] {
  const items = [...before]
  const live = (): number => items.findIndex((i) => i.kind === 'reply' && i.live)
  for (const e of events) {
    // Numbers start over when the host restarts: the epoch tells them apart.
    const key = `${e.epoch}-${e.seq}`
    switch (e.kind) {
      // The host's own message: a workflow's problems, sent back to fix.
      case 'user': items.push(e.auto ? { key, kind: 'note', text: 'pai sent it what the check found, to fix.' } : { key, kind: 'user', text: e.text }); break
      case 'delta': {
        const at = live()
        const cur = items[at]
        if (at >= 0 && cur?.kind === 'reply') items[at] = { ...cur, text: cur.text + e.text }
        else items.push({ key, kind: 'reply', text: e.text, live: true })
        break
      }
      case 'reply': {
        // The whole message stands for what streamed of it.
        const at = live()
        if (at >= 0) items.splice(at, 1)
        items.push({ key, kind: 'reply', text: e.text, live: false })
        break
      }
      case 'tool': items.push({ key: `tool-${e.toolId}`, kind: 'tool', name: e.name, summary: e.summary, input: e.input, result: null }); break
      case 'toolResult': {
        const at = items.findIndex((i) => i.key === `tool-${e.toolId}`)
        const cur = items[at]
        if (cur?.kind === 'tool') items[at] = { ...cur, result: { ok: e.ok, text: e.text } }
        break
      }
      case 'approval': items.push({ key: `approval-${e.approvalId}`, kind: 'approval', id: e.approvalId, tool: e.tool, summary: e.summary, input: e.input, state: 'waiting' }); break
      case 'decided': {
        const at = items.findIndex((i) => i.key === `approval-${e.approvalId}`)
        const cur = items[at]
        if (cur?.kind === 'approval') items[at] = { ...cur, state: e.allow ? 'allowed' : 'denied' }
        break
      }
      case 'done': {
        // A request nobody answered went with the turn.
        for (let i = 0; i < items.length; i++) {
          const cur = items[i]
          if (cur?.kind === 'approval' && cur.state === 'waiting') items[i] = { ...cur, state: 'expired' }
        }
        const at = live()
        const cur = items[at]
        if (cur?.kind === 'reply') items[at] = { ...cur, live: false }
        items.push({ key, kind: 'done', ok: e.ok, why: e.why, cost: e.cost })
        break
      }
      case 'cleared': items.push({ key, kind: 'note', text: 'New chat: the agent starts fresh from here.' }); break
      case 'flow': items.push({ key, kind: 'flow', group: e.group, groupName: e.groupName, spec: isSpec(e.spec) ? e.spec : null, problems: e.problems, warnings: e.warnings, fixing: e.fixing }); break
    }
  }
  return items
}

function isSpec (v: unknown): v is FlowDraftSpec {
  return typeof v === 'object' && v !== null && Array.isArray((v as FlowDraftSpec).steps) && (v as FlowDraftSpec).steps.every((s) => typeof s === 'object' && s !== null && typeof s.name === 'string')
}

// A workflow's steps by stage: a step's stage is one past the latest one
// it waits for, so the steps on one stage can run side by side.
export function stages (spec: FlowDraftSpec): FlowDraftStep[][] {
  const at = new Map<string, number>()
  const out: FlowDraftStep[][] = []
  for (const s of spec.steps) {
    const n = Math.max(-1, ...(s.after ?? []).map((a) => at.get(a) ?? -1)) + 1
    at.set(s.name, n)
    ;(out[n] ??= []).push(s)
  }
  return out.filter(Boolean)
}

// ---- Managed Agents ----

// The session events the app reads (the SDK's BetaManagedAgentsSessionEvent,
// as far as it goes).
export interface CloudEvent {
  id: string
  type: string
  processed_at?: string | null
  content?: Array<{ type: string, text?: string }>
  name?: string
  input?: Record<string, unknown>
  evaluated_permission?: string
  tool_use_id?: string
  result?: string
  is_error?: boolean | null
  stop_reason?: { type: string } | null
  error?: { message?: string } | null
}

const textOf = (content: CloudEvent['content']): string => (content ?? []).map((c) => c.type === 'text' ? c.text ?? '' : '').join('')

export function cloudItems (events: CloudEvent[]): ChatItem[] {
  const items: ChatItem[] = []
  const answered = new Map<string, boolean>()
  for (const e of events) if (e.type === 'user.tool_confirmation' && e.tool_use_id) answered.set(e.tool_use_id, e.result === 'allow')
  for (const e of events) {
    switch (e.type) {
      case 'user.message': items.push({ key: e.id, kind: 'user', text: textOf(e.content) }); break
      case 'agent.message': items.push({ key: e.id, kind: 'reply', text: textOf(e.content), live: false }); break
      case 'agent.tool_use':
      case 'agent.mcp_tool_use': {
        const summary = summarize(e.input)
        const input = JSON.stringify(e.input ?? {}, null, 2)
        items.push({ key: `tool-${e.id}`, kind: 'tool', name: e.name ?? 'tool', summary, input, result: null })
        if (e.evaluated_permission === 'ask') {
          const allowed = answered.get(e.id)
          items.push({ key: `approval-${e.id}`, kind: 'approval', id: e.id, tool: e.name ?? 'tool', summary, input, state: allowed === undefined ? 'waiting' : allowed ? 'allowed' : 'denied' })
        }
        break
      }
      case 'agent.tool_result':
      case 'agent.mcp_tool_result': {
        const at = items.findIndex((i) => i.key === `tool-${e.tool_use_id ?? ''}`)
        const cur = items[at]
        if (cur?.kind === 'tool') items[at] = { ...cur, result: { ok: e.is_error !== true, text: clip(textOf(e.content)) } }
        break
      }
      case 'session.status_idle':
        if (e.stop_reason?.type !== 'requires_action') items.push({ key: e.id, kind: 'done', ok: true, why: null, cost: null })
        break
      case 'session.error': items.push({ key: e.id, kind: 'done', ok: false, why: e.error?.message ?? 'The session hit an error', cost: null }); break
      case 'session.status_terminated': items.push({ key: e.id, kind: 'note', text: 'This session has ended. Start a new chat to go on.' }); break
    }
  }
  return items
}

// Whether the cloud agent is working: running, or waiting on you.
export function cloudBusy (events: CloudEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const t = events[i]!.type
    if (t === 'session.status_running' || t === 'session.status_rescheduled') return true
    if (t === 'session.status_idle' || t === 'session.status_terminated' || t === 'session.error') return false
    if (t === 'user.message') return true
  }
  return false
}

function summarize (input: Record<string, unknown> | undefined): string {
  const i = input ?? {}
  const pick = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query
  return clip((typeof pick === 'string' ? pick : JSON.stringify(i)).replace(/\s+/g, ' '), 200)
}

function clip (s: string, max = 4000): string {
  return s.length > max ? s.slice(0, max) + '…' : s
}
