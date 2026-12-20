// Your group chats and workflows: the identity's work base, shared by all
// your devices (packages/core/src/work). The app reads it through pai's
// worklet and changes it with ops; the computers that host the agents run
// their turns and post the results, which come back here as changes.
import { useCallback, useEffect, useState } from 'react'
import { pai } from './worklet'

// An agent in a group or a workflow: one on a computer (`device`), or a
// cloud agent.
export type Member =
  | { kind: 'host', device: string, agent: string, name: string }
  | { kind: 'cloud', agent: string, name: string }

export interface Group { id: string, name: string, members: Member[], at: number }

export interface Message { group: string, n: number, from: Member | null, text: string, files?: string[], note?: true, at: number }

export type Step =
  | { kind: 'agent', name: string, agent: Member, prompt: string }
  | { kind: 'review', name: string, agent: Member, prompt: string, of: number, rounds: number }
  | { kind: 'ask', name: string, prompt: string }

export interface Flow { id: string, name: string, steps: Step[], at: number }

export interface StepResult { step: number, round: number, agent: string | null, reply: string, files: string[], ok: boolean, approved?: boolean, at: number }

export interface Run {
  id: string
  flow: string
  name: string
  steps: Step[]
  input: string
  state: 'running' | 'waiting' | 'done' | 'failed' | 'canceled'
  step: number
  rounds: Record<string, number>
  results: StepResult[]
  why: string | null
  at: number
  updated: number
}

export interface Job {
  id: string
  agent: Member
  text: string
  state: 'open' | 'claimed'
  claim: { device: string, at: number } | null
  group?: { id: string, root: number, hop: number }
  run?: { id: string, step: number, round: number }
  at: number
}

export interface Work { groups: Group[], flows: Flow[], runs: Run[], jobs: Job[] }

export type WorkOp =
  | { type: 'group.put', group: Omit<Group, 'at'> }
  | { type: 'group.remove', id: string }
  | { type: 'msg.post', group: string, text: string }
  | { type: 'flow.put', flow: Omit<Flow, 'at'> }
  | { type: 'flow.remove', id: string }
  | { type: 'run.start', id: string, flow: string, input: string }
  | { type: 'run.cancel', id: string }
  | { type: 'ask.answer', run: string, step: number, yes: boolean, note?: string }
  | { type: 'job.cancel', job: string }
  | { type: 'job.claim', job: string }
  | { type: 'job.done', job: string, reply: string, files?: string[] }
  | { type: 'job.fail', job: string, why: string }

export const work = async (): Promise<Work | null> => await pai.call<Work | null>('work')
export const messages = async (group: string, after?: number): Promise<Message[]> => await pai.call<Message[]>('messages', after === undefined ? { group } : { group, after })
export const change = async (op: WorkOp): Promise<void> => { await pai.call('change', { op }) }

// A new id for a group, workflow or run.
export function newId (): string {
  let id = ''
  for (let i = 0; i < 16; i++) id += Math.floor(Math.random() * 16).toString(16)
  return id
}

export function sameMember (a: Member, b: Member): boolean {
  return a.kind === b.kind && a.agent === b.agent && (a.kind !== 'host' || (b.kind === 'host' && a.device === b.device))
}

// The work as it changes (null until this phone has it).
export function useWork (): { work: Work | null, reload: () => void } {
  const [state, setState] = useState<Work | null>(null)
  const reload = useCallback(() => { work().then(setState, () => {}) }, [])
  useEffect(() => {
    reload()
    const off = pai.onWork(reload)
    // The work base can open a while after the app starts.
    const every = setInterval(reload, 10_000)
    return () => { off(); clearInterval(every) }
  }, [reload])
  return { work: state, reload }
}

// A group's messages as they come.
export function useMessages (group: string): Message[] {
  const [list, setList] = useState<Message[]>([])
  useEffect(() => {
    let alive = true
    const load = (): void => { messages(group).then((m) => { if (alive) setList(m) }, () => {}) }
    load()
    const off = pai.onWork(load)
    return () => { alive = false; off() }
  }, [group])
  return list
}
