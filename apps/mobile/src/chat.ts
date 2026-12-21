// A chat with an agent, as the app shows it: the same items whether the
// agent runs on one of your computers (a pai host: packages/core/src/host)
// or in Anthropic's cloud (Managed Agents: cloud.ts). Each source's events
// fold into these.

export type ChatItem =
  | { key: string, kind: 'user', text: string }
  | { key: string, kind: 'reply', text: string, live: boolean }
  | { key: string, kind: 'tool', name: string, summary: string, input: string, result: { ok: boolean, text: string } | null }
  | { key: string, kind: 'approval', id: string, tool: string, summary: string, input: string, state: 'waiting' | 'allowed' | 'denied' | 'expired' }
  // A question the agent asks (pick an option, or say something else), or
  // its plan, for the person's go-ahead.
  | { key: string, kind: 'question', id: string, form: 'question' | 'plan', text: string, options: Option[], other: boolean, steps: string[], state: 'waiting' | 'answered' | 'expired', answer: string | null }
  // Next steps the agent offers: buttons that fill the message box.
  | { key: string, kind: 'suggest', items: Suggestion[] }
  | { key: string, kind: 'done', ok: boolean, why: string | null, cost: number | null }
  | { key: string, kind: 'note', text: string }

export interface Option { label: string, detail: string | null }
export interface Suggestion { label: string, text: string }

// What a chat can do, whichever kind of agent it's with.
export interface ChatActions {
  send (text: string): Promise<void>
  stop (): Promise<void>
  // `message`: with a no, what to do instead.
  approve (id: string, allow: boolean, always?: boolean, message?: string): Promise<void>
  // An answer to a question (null: this kind of agent asks none).
  answer: ((id: string, text: string) => Promise<void>) | null
  newChat (): Promise<void>
}

// ---- a pai host's agents ----

export type HostEvent = { seq: number, epoch: string, agent: string, at: number } & (
  | { kind: 'user', text: string }
  | { kind: 'delta', text: string }
  | { kind: 'reply', text: string }
  | { kind: 'tool', toolId: string, name: string, summary: string, input: string }
  | { kind: 'toolResult', toolId: string, ok: boolean, text: string }
  | { kind: 'approval', approvalId: string, tool: string, summary: string, input: string }
  // `gone`: the request was withdrawn, not answered.
  | { kind: 'decided', approvalId: string, allow: boolean, always: boolean, gone?: boolean }
  | { kind: 'question', questionId: string, form: 'question' | 'plan', text: string, options: Option[], other: boolean, steps: string[] }
  // `text` null: nobody answered (its turn ended).
  | { kind: 'answered', questionId: string, text: string | null }
  | { kind: 'suggest', items: Suggestion[] }
  | { kind: 'done', ok: boolean, why: string | null, cost: number | null }
  | { kind: 'cleared' }
)

// Folds a host agent's events, in order, into chat items.
export function hostItems (events: HostEvent[], before: ChatItem[] = []): ChatItem[] {
  const items = [...before]
  const live = (): number => items.findIndex((i) => i.kind === 'reply' && i.live)
  for (const e of events) {
    // Numbers start over when the host restarts: the epoch tells them apart.
    const key = `${e.epoch}-${e.seq}`
    switch (e.kind) {
      case 'user': items.push({ key, kind: 'user', text: e.text }); break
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
        if (cur?.kind === 'approval') items[at] = { ...cur, state: e.gone === true ? 'expired' : e.allow ? 'allowed' : 'denied' }
        break
      }
      case 'question': items.push({ key: `question-${e.questionId}`, kind: 'question', id: e.questionId, form: e.form, text: e.text, options: e.options, other: e.other, steps: e.steps, state: 'waiting', answer: null }); break
      case 'answered': {
        const at = items.findIndex((i) => i.key === `question-${e.questionId}`)
        const cur = items[at]
        if (cur?.kind === 'question') items[at] = { ...cur, state: e.text === null ? 'expired' : 'answered', answer: e.text }
        break
      }
      case 'suggest': items.push({ key, kind: 'suggest', items: e.items }); break
      case 'done': {
        // A request or question nobody answered went with the turn.
        for (let i = 0; i < items.length; i++) {
          const cur = items[i]
          if ((cur?.kind === 'approval' || cur?.kind === 'question') && cur.state === 'waiting') items[i] = { ...cur, state: 'expired' }
        }
        const at = live()
        const cur = items[at]
        if (cur?.kind === 'reply') items[at] = { ...cur, live: false }
        items.push({ key, kind: 'done', ok: e.ok, why: e.why, cost: e.cost })
        break
      }
      case 'cleared': items.push({ key, kind: 'note', text: 'New chat: the agent starts fresh from here.' }); break
    }
  }
  return items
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
  // What nobody answered before the session moved on (stopped, ended, went
  // idle for another reason) no longer waits.
  const expire = (): void => {
    items.forEach((i, at) => { if (i.kind === 'approval' && i.state === 'waiting') items[at] = { ...i, state: 'expired' } })
  }
  for (const e of events) {
    if (e.type === 'user.interrupt' || e.type === 'session.error' || e.type === 'session.status_terminated' || (e.type === 'session.status_idle' && e.stop_reason?.type !== 'requires_action')) expire()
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
