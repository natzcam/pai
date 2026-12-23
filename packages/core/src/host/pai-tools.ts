// pai's own tools, which every host agent with tools gets, whatever runs
// it (Claude Code and Antigravity through the pai_host MCP server:
// approver.ts; Codex as dynamic tools: codex.ts): ask the person a question with options,
// propose a plan for their go-ahead, and suggest next steps, which the
// phone shows as buttons that fill the message box (they never act by
// themselves).

import { clip } from './turn.js'

export interface Option { label: string, detail: string | null }
export interface Suggestion { label: string, text: string }
// What a question asks: pick an option (or, with `other`, say something
// else), or go ahead with a plan's steps (or say what to change).
export type Ask =
  | { form: 'question', text: string, options: Option[], other: boolean }
  | { form: 'plan', text: string, steps: string[] }

export const PAI_TOOL_NAMES = ['ask_user', 'propose_plan', 'suggest_next'] as const
export type PaiToolName = typeof PAI_TOOL_NAMES[number]

const MAX_OPTIONS = 6
const MAX_STEPS = 12
const MAX_SUGGESTIONS = 4

export const PAI_TOOLS: Array<{ name: PaiToolName, description: string, inputSchema: object }> = [
  {
    name: 'ask_user',
    description: 'Ask the person a question, with options they answer with one tap on their phone. Waits for the answer and returns it. Use it whenever you need them to choose or decide, instead of asking in your reply.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The question, in one or two sentences.' },
        options: { type: 'array', maxItems: MAX_OPTIONS, description: `2 to ${MAX_OPTIONS} answers, best first.`, items: { type: 'object', properties: { label: { type: 'string', description: 'The answer, in a few words.' }, detail: { type: 'string', description: 'What it means, if the label isn\'t enough.' } }, required: ['label'] } },
        allow_other: { type: 'boolean', description: 'Whether they may answer in their own words instead (default true).' }
      },
      required: ['question', 'options']
    }
  },
  {
    name: 'propose_plan',
    description: 'Show the person your plan before a change of several steps, and wait for their go-ahead. Returns their answer: a yes, or what to change.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'What the plan does, in a line.' },
        steps: { type: 'array', maxItems: MAX_STEPS, items: { type: 'string' }, description: 'The steps, each in a short sentence.' }
      },
      required: ['title', 'steps']
    }
  },
  {
    name: 'suggest_next',
    description: `At the end of your turn, offer the person up to ${MAX_SUGGESTIONS} next steps, shown as buttons on their phone. A tap puts the text in their message box for them to send. Returns at once.`,
    inputSchema: {
      type: 'object',
      properties: {
        suggestions: { type: 'array', maxItems: MAX_SUGGESTIONS, items: { type: 'object', properties: { label: { type: 'string', description: 'The button, in 2 to 5 words.' }, text: { type: 'string', description: 'The message it puts in their box, as they would say it to you.' } }, required: ['label', 'text'] } }
      },
      required: ['suggestions']
    }
  }
]

// What a tool call the person turned down with what to do instead says,
// before their words: without it an agent takes them for the tool's error.
export const SAID_NO_BUT = 'The person said no to this, and says to do this instead:'

// What an agent that asks for permission is told about that (Claude Code:
// the others take a plain no), in a group's or a workflow's turn too.
export const SAID_NO_GUIDE = `When the person turns down a tool call, it fails. If that error starts with "${SAID_NO_BUT}", what follows is the person's own message to you, typed on their phone: do as it says, like any message of theirs, and don't try the same call again.`

// What the agent is told about them.
export const PAI_GUIDE = `The person follows this conversation on their phone, through pai. It has tools for that (in Claude Code, prefixed mcp__pai_host__; in Antigravity, on the pai_host MCP server):
- ask_user: when you need them to choose or decide, ask with options instead of asking in your reply.
- propose_plan: before a change of several steps, show the plan and wait for their go-ahead.
- suggest_next: when you end your turn with something they might do next (run the tests, commit, look at something), offer up to ${MAX_SUGGESTIONS} next steps.
Keep the labels short. Don't use them for things that need no answer.`

export function isPaiTool (name: string): name is PaiToolName {
  return (PAI_TOOL_NAMES as readonly string[]).includes(name)
}

// A question from ask_user or propose_plan's arguments (null: not one).
export function askOf (tool: PaiToolName, args: any): Ask | null {
  const a = typeof args === 'object' && args !== null ? args : {}
  if (tool === 'ask_user') {
    const text = line(a.question, 1000)
    const options: Option[] = (Array.isArray(a.options) ? a.options : []).slice(0, MAX_OPTIONS).flatMap((o: any) => {
      const label = line(typeof o === 'string' ? o : o?.label, 80)
      return label ? [{ label, detail: line(o?.detail, 200) || null }] : []
    })
    if (!text) return null
    return { form: 'question', text, options, other: a.allow_other !== false || options.length === 0 }
  }
  if (tool === 'propose_plan') {
    const text = line(a.title, 300)
    const steps = (Array.isArray(a.steps) ? a.steps : []).slice(0, MAX_STEPS).map((s: unknown) => line(s, 300)).filter(Boolean)
    if (!text && steps.length === 0) return null
    return { form: 'plan', text: text || 'The plan', steps }
  }
  return null
}

export function suggestionsOf (args: any): Suggestion[] {
  const list = Array.isArray(args?.suggestions) ? args.suggestions : []
  return list.slice(0, MAX_SUGGESTIONS).flatMap((s: any) => {
    const label = line(s?.label, 40)
    const text = typeof s?.text === 'string' ? clip(s.text.trim(), 1000) : ''
    return label ? [{ label, text: text || label }] : []
  })
}

// The answer, as the agent reads it (null: nobody answered).
export function answerText (ask: Ask, answer: string | null): string {
  if (answer === null) return 'The person didn\'t answer (the turn ended or they stopped it). Don\'t go ahead with this.'
  return ask.form === 'plan' ? `The person answered your plan: ${answer}` : `The person answered: ${answer}`
}

function line (v: unknown, max: number): string {
  return typeof v === 'string' ? clip(v.replace(/\s+/g, ' ').trim(), max) : ''
}
