// A chat with an agent on one of your computers (a pai host:
// packages/core/src/host), as the app shows it: the host's events fold
// into these items.

export type ChatItem =
  | { key: string, kind: 'user', text: string }
  | { key: string, kind: 'reply', text: string, live: boolean }
  // `stopped`: its turn ended before it had a result.
  | { key: string, kind: 'tool', name: string, summary: string, input: string, result: { ok: boolean, text: string } | null, stopped: boolean }
  | { key: string, kind: 'approval', id: string, tool: string, summary: string, input: string, once?: boolean, state: 'waiting' | 'allowed' | 'denied' | 'expired' }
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
  // An answer to a question.
  answer: (id: string, text: string) => Promise<void>
  newChat (): Promise<void>
}

// ---- a pai host's agents ----

export type HostEvent = { seq: number, epoch: string, agent: string, at: number } & (
  | { kind: 'user', text: string }
  | { kind: 'delta', text: string }
  | { kind: 'reply', text: string }
  | { kind: 'tool', toolId: string, name: string, summary: string, input: string }
  | { kind: 'toolResult', toolId: string, ok: boolean, text: string }
  | { kind: 'approval', approvalId: string, tool: string, summary: string, input: string, once?: boolean }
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
      case 'tool': items.push({ key: `tool-${e.toolId}`, kind: 'tool', name: e.name, summary: e.summary, input: e.input, result: null, stopped: false }); break
      case 'toolResult': {
        const at = items.findIndex((i) => i.key === `tool-${e.toolId}`)
        const cur = items[at]
        if (cur?.kind === 'tool') items[at] = { ...cur, result: { ok: e.ok, text: e.text }, stopped: false }
        break
      }
      case 'approval': items.push({ key: `approval-${e.approvalId}`, kind: 'approval', id: e.approvalId, tool: e.tool, summary: e.summary, input: e.input, ...(e.once === true ? { once: true } : {}), state: 'waiting' }); break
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
        // A request or question nobody answered went with the turn, and
        // so did a tool call still going.
        for (let i = 0; i < items.length; i++) {
          const cur = items[i]
          if ((cur?.kind === 'approval' || cur?.kind === 'question') && cur.state === 'waiting') items[i] = { ...cur, state: 'expired' }
          else if (cur?.kind === 'tool' && cur.result === null) items[i] = { ...cur, stopped: true }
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

function summarize (input: Record<string, unknown> | undefined): string {
  const i = input ?? {}
  const pick = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query
  return clip((typeof pick === 'string' ? pick : JSON.stringify(i)).replace(/\s+/g, ' '), 200)
}

function clip (s: string, max = 4000): string {
  return s.length > max ? s.slice(0, max) + '…' : s
}
