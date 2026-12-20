// The identity's shared work: group chats with its agents, workflows that
// chain them, and the jobs (one agent turn each) both make. Like the
// identity's devices (devices/state.ts), it's ops in an Autobase folded by
// a pure `apply`, and the rules are the coordinator: when you post a
// message, or a job's result lands, they work out what runs next and post
// it as a job, so every replica agrees and no device has to stay up to
// drive anything. The device that hosts a job's agent runs it (a
// computer's agent on that computer, a cloud agent on a phone) and posts
// its result (work/worker.ts).
//
// Its writers are the identity's devices: the base's creator, and each
// device another one adds (`writer.add`, after that device asked over its
// identity's own connection: node.ts). A writer signs once it has written
// (`hello`), as in the devices base.

import { createHash } from 'node:crypto'
import { isId } from '../util/replica.js'
import type { ApplyNode, Host, View } from '../util/replica.js'

// ---- shapes ----

// An agent that can be in a group or a workflow: one a computer's host
// keeps (`device` is that computer, `agent` its id there), or a cloud
// agent the phones keep. `name` is how @mentions and messages name it.
export type Member =
  | { kind: 'host', device: string, agent: string, name: string }
  | { kind: 'cloud', agent: string, name: string }

export interface Group {
  id: string
  name: string
  members: Member[]
  at: number
}

export interface Message {
  group: string
  // Numbers the group's messages, from 1.
  n: number
  // null: the person; otherwise the member who said it.
  from: Member | null
  text: string
  // What the agent changed while answering, if anything.
  files?: string[]
  // Said by the rules (a member that couldn't answer).
  note?: true
  at: number
}

// A workflow's step: an agent's turn with a prompt (`{{input}}` is the
// run's input); a review of an earlier step, which sends it back with the
// reviewer's notes until the reviewer approves (at most `rounds` times);
// or a question for the person, which waits for a yes.
export type Step =
  | { kind: 'agent', name: string, agent: Member, prompt: string }
  | { kind: 'review', name: string, agent: Member, prompt: string, of: number, rounds: number }
  | { kind: 'ask', name: string, prompt: string }

export interface Flow {
  id: string
  name: string
  steps: Step[]
  at: number
}

export type RunState = 'running' | 'waiting' | 'done' | 'failed' | 'canceled'

export interface StepResult {
  step: number
  // Which time this step ran (from 1): a reviewed step runs again for
  // each round of changes.
  round: number
  agent: string | null
  reply: string
  files: string[]
  ok: boolean
  // A review's verdict, or the person's answer to an ask step.
  approved?: boolean
  at: number
}

export interface Run {
  id: string
  flow: string
  name: string
  // The flow's steps as they were when it started.
  steps: Step[]
  input: string
  state: RunState
  // The step running or waiting now.
  step: number
  // Per reviewed step, how many rounds of changes it had.
  rounds: Record<string, number>
  results: StepResult[]
  why: string | null
  at: number
  updated: number
  // The ask step the person was told about, and the computer that told
  // them (the first to say so: one notification).
  told?: { step: number, by: string }
}

// A job is kept until it ends (its result goes to its thread or run).
export type JobState = 'open' | 'claimed'

export interface Job {
  id: string
  agent: Member
  // What the agent is sent.
  text: string
  state: JobState
  // The device running it, and when it took it.
  claim: { device: string, at: number } | null
  // Where it came from: a group's message (`hop`: how many agents handed
  // it on since the person's message `root`), or a run's step.
  group?: { id: string, root: number, hop: number }
  run?: { id: string, step: number, round: number }
  at: number
  updated: number
}

export interface Work {
  groups: Group[]
  flows: Flow[]
  runs: Run[]
  // Jobs not ended yet (open or claimed).
  jobs: Job[]
  // Writer key → device, for the writers that are in.
  writers: Record<string, string>
  signers: string[]
}

// ---- ops ----

export type WorkOp =
  | { type: 'init', device: string }
  | { type: 'writer.add', writer: string, device: string }
  | { type: 'writer.remove', writer: string }
  | { type: 'hello' }
  | { type: 'group.put', group: Omit<Group, 'at'> }
  | { type: 'group.remove', id: string }
  | { type: 'msg.post', group: string, text: string }
  | { type: 'flow.put', flow: Omit<Flow, 'at'> }
  | { type: 'flow.remove', id: string }
  | { type: 'run.start', id: string, flow: string, input: string }
  | { type: 'run.cancel', id: string }
  | { type: 'ask.answer', run: string, step: number, yes: boolean, note?: string }
  | { type: 'job.claim', job: string }
  | { type: 'job.done', job: string, reply: string, files?: string[], diff?: string }
  | { type: 'job.fail', job: string, why: string }
  | { type: 'job.cancel', job: string }
  | { type: 'run.told', run: string, step: number }

export type Op = WorkOp & { at: number }

// ---- limits ----

export const MAX_GROUPS = 64
export const MAX_FLOWS = 64
export const MAX_MEMBERS = 16
export const MAX_STEPS = 20
export const MAX_ROUNDS = 10
export const DEFAULT_ROUNDS = 3
// How many times agents may hand one of your messages on to another.
export const MAX_HOPS = 3
// Messages a group keeps, and runs a workflow keeps.
export const KEEP_MESSAGES = 1000
export const KEEP_RUNS = 50
export const MAX_NAME = 200
export const MAX_TEXT = 20_000
export const MAX_REPLY = 20_000
export const MAX_DIFF = 100_000
export const MAX_FILES = 200
// The thread a group job carries, at most.
export const MAX_THREAD = 20_000
// A cloud job's claim lapses this long after it was made, if it hasn't
// ended: another phone may take it.
export const LEASE = 10 * 60_000
// A job's id: hex characters.
const JOB_ID = 24

// ---- apply ----

export async function apply (nodes: ApplyNode[], view: View, host: Host, bootstrap: Uint8Array): Promise<void> {
  for (const node of nodes) {
    const op = parseOp(node.value)
    if (op === null) continue
    const writer = Buffer.from(node.from.key).toString('hex')
    // What names the jobs this op makes, whatever order it's applied in:
    // its writer and its place in that writer's log.
    const c: Ctx = { at: op.at, cause: `${writer}:${node.length ?? 0}`, made: 0 }
    await applyOp(op, writer, view, host, Buffer.from(bootstrap).toString('hex'), c)
  }
}

// The op being applied: its time, what it is (see apply), and how many
// jobs it has made so far.
interface Ctx { at: number, cause: string, made: number }

async function applyOp (op: Op, writer: string, view: View, host: Host, bootstrap: string, c: Ctx): Promise<void> {
  if (op.type === 'init') {
    if (writer !== bootstrap || await view.get('meta') !== null) return
    await view.put('meta', { by: op.device, at: op.at })
    await view.put(`writer/${writer}`, { device: op.device, at: op.at })
    await view.put(`signer/${writer}`, { at: op.at })
    return
  }
  const device = await deviceOf(view, writer)
  if (device === null) return
  switch (op.type) {
    case 'writer.add': {
      // A writer serves one device, once.
      if (await view.get(`writer/${op.writer}`) !== null || await view.get(`retired/${op.writer}`) !== null) return
      await view.put(`writer/${op.writer}`, { device: op.device, at: op.at })
      await host.addWriter(Buffer.from(op.writer, 'hex'), { indexer: false })
      return
    }
    case 'writer.remove': {
      if (await view.get(`writer/${op.writer}`) === null) return
      // The last writer stays: a base with none can't change again.
      if ((await keys(view, 'writer/')).length === 1) return
      await view.del(`writer/${op.writer}`)
      await view.put(`retired/${op.writer}`, { at: op.at })
      const key = Buffer.from(op.writer, 'hex')
      if (await view.get(`signer/${op.writer}`) === null) {
        if (host.removeable(key)) await host.removeWriter(key)
        return
      }
      await retireSigners(view, host)
      return
    }
    case 'hello': {
      if (await view.get(`signer/${writer}`) === null) {
        await host.addWriter(Buffer.from(writer, 'hex'), { indexer: true })
        await view.put(`signer/${writer}`, { at: op.at })
      }
      await retireSigners(view, host)
      return
    }
    case 'group.put': {
      const old = await get<Group>(view, `group/${op.group.id}`)
      if (old === null && (await keys(view, 'group/')).length >= MAX_GROUPS) return
      await view.put(`group/${op.group.id}`, { ...op.group, at: old?.at ?? op.at } satisfies Group)
      return
    }
    case 'group.remove': {
      if (await view.get(`group/${op.id}`) === null) return
      await view.del(`group/${op.id}`)
      for (const k of await keys(view, `msg/${op.id}/`)) await view.del(`msg/${op.id}/${k}`)
      await view.del(`count/${op.id}`)
      for (const job of await openJobs(view)) {
        if (job.group?.id === op.id) await endJob(view, job)
      }
      return
    }
    case 'msg.post': {
      const group = await get<Group>(view, `group/${op.group}`)
      if (group === null) return
      const msg = await postMessage(view, group, { from: null, text: op.text }, op.at)
      await handOn(view, group, msg, null, { root: msg.n, hop: 0 }, c)
      return
    }
    case 'flow.put': {
      const old = await get<Flow>(view, `flow/${op.flow.id}`)
      if (old === null && (await keys(view, 'flow/')).length >= MAX_FLOWS) return
      await view.put(`flow/${op.flow.id}`, { ...op.flow, at: old?.at ?? op.at } satisfies Flow)
      return
    }
    case 'flow.remove': {
      if (await view.get(`flow/${op.id}`) === null) return
      await view.del(`flow/${op.id}`)
      return
    }
    case 'run.start': {
      const flow = await get<Flow>(view, `flow/${op.flow}`)
      if (flow === null || await view.get(`run/${op.id}`) !== null) return
      const run: Run = { id: op.id, flow: flow.id, name: flow.name, steps: flow.steps, input: op.input, state: 'running', step: 0, rounds: {}, results: [], why: null, at: op.at, updated: op.at }
      await startStep(view, run, 0, null, c)
      await pruneRuns(view, flow.id)
      return
    }
    case 'run.cancel': {
      const run = await get<Run>(view, `run/${op.id}`)
      if (run === null || !isLive(run)) return
      await finishRun(view, run, 'canceled', 'You stopped it', op.at)
      for (const job of await openJobs(view)) {
        if (job.run?.id === run.id) await endJob(view, job)
      }
      return
    }
    case 'ask.answer': {
      const run = await get<Run>(view, `run/${op.run}`)
      if (run === null || run.state !== 'waiting' || run.step !== op.step) return
      const step = run.steps[op.step]
      if (step?.kind !== 'ask') return
      run.results.push({ step: op.step, round: roundOf(run, op.step) + 1, agent: null, reply: op.note ?? '', files: [], ok: true, approved: op.yes, at: op.at })
      if (!op.yes) return await finishRun(view, run, 'canceled', op.note ? `You said no: ${op.note}` : 'You said no', op.at)
      run.state = 'running'
      // The work goes on, with your note beside it.
      await startStep(view, run, op.step + 1, lastWork(run), c, op.note !== undefined && op.note.trim() !== '' ? { said: op.note } : {})
      return
    }
    case 'run.told': {
      const run = await get<Run>(view, `run/${op.run}`)
      if (run === null || run.state !== 'waiting' || run.step !== op.step || run.told?.step === op.step) return
      run.told = { step: op.step, by: device }
      await view.put(`run/${run.id}`, run)
      return
    }
    case 'job.claim': {
      const job = await get<Job>(view, `job/${op.job}`)
      if (job === null) return
      const mine = job.agent.kind === 'host' ? job.agent.device === device : true
      if (!mine) return
      const lapsed = job.state === 'claimed' && job.agent.kind === 'cloud' && job.claim !== null && op.at >= job.claim.at + LEASE
      if (job.state !== 'open' && !lapsed) return
      job.state = 'claimed'
      job.claim = { device, at: op.at }
      job.updated = op.at
      await view.put(`job/${job.id}`, job)
      return
    }
    case 'job.done':
    case 'job.fail': {
      const job = await get<Job>(view, `job/${op.job}`)
      if (job === null || job.state !== 'claimed' || job.claim?.device !== device) return
      if (op.type === 'job.fail') {
        await endJob(view, job)
        await jobFailed(view, job, op.why, op.at)
        return
      }
      const result = { reply: op.reply, files: op.files ?? [], diff: op.diff ?? null }
      await endJob(view, job)
      await jobDone(view, job, result, c)
      return
    }
    case 'job.cancel': {
      const job = await get<Job>(view, `job/${op.job}`)
      if (job === null) return
      await endJob(view, job)
      if (job.run) {
        const run = await get<Run>(view, `run/${job.run.id}`)
        if (run !== null && isLive(run)) await finishRun(view, run, 'canceled', 'You stopped a step', op.at)
      }
    }
  }
}

// ---- groups ----

async function postMessage (view: View, group: Group, m: { from: Member | null, text: string, files?: string[], note?: true }, at: number): Promise<Message> {
  const n = ((await get<number>(view, `count/${group.id}`)) ?? 0) + 1
  await view.put(`count/${group.id}`, n)
  const msg: Message = { group: group.id, n, from: m.from, text: m.text, ...(m.files && m.files.length > 0 ? { files: m.files } : {}), ...(m.note ? { note: true } : {}), at }
  await view.put(`msg/${group.id}/${pad(n)}`, msg)
  if (n > KEEP_MESSAGES) await view.del(`msg/${group.id}/${pad(n - KEEP_MESSAGES)}`)
  return msg
}

// Posts a job for each member `msg` mentions (not its own author).
async function handOn (view: View, group: Group, msg: Message, author: Member | null, from: { root: number, hop: number }, c: Ctx): Promise<void> {
  if (from.hop > MAX_HOPS) return
  for (const member of mentioned(msg.text, group.members)) {
    if (author !== null && sameMember(member, author)) continue
    await postJob(view, {
      agent: member,
      text: await groupPrompt(view, group, member, msg.n),
      group: { id: group.id, root: from.root, hop: from.hop }
    }, c)
  }
}

// The members `text` @mentions, in the order they're named. A mention is
// `@` and the member's name (any case), not inside a word or an address.
export function mentioned (text: string, members: Member[]): Member[] {
  const lower = text.toLowerCase()
  // Longer names first, so "@Code Review" isn't taken as "@Code".
  const byLength = [...members].sort((a, b) => b.name.length - a.name.length)
  const found: Array<{ at: number, member: Member }> = []
  for (const member of byLength) {
    const name = member.name.toLowerCase()
    if (name === '') continue
    let i = lower.indexOf('@' + name)
    while (i !== -1) {
      const before = i === 0 ? undefined : lower[i - 1]
      const after = lower.slice(i + 1 + name.length)
      const taken = found.some((f) => i >= f.at && i < f.at + 1 + f.member.name.length)
      // Not inside a word or an address: no word character (or dot) right
      // before it, and none right after, nor a dot that goes on into one
      // ("@ops.com"); a dot that ends a sentence is fine.
      if (!/[\p{L}\p{N}_.]/u.test(before ?? '') && !/^(?:[\p{L}\p{N}_]|\.[\p{L}\p{N}_])/u.test(after) && !taken) {
        if (!found.some((f) => sameMember(f.member, member))) found.push({ at: i, member })
        break
      }
      i = lower.indexOf('@' + name, i + 1)
    }
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.member)
}

// What a member is sent: who's in the group, and the thread since it last
// spoke there (up to the message `upTo`), newest kept when it's long.
async function groupPrompt (view: View, group: Group, member: Member, upTo: number): Promise<string> {
  const lines: string[] = []
  let size = 0
  const msgs: Message[] = []
  for await (const { value } of view.createReadStream({ gt: `msg/${group.id}/`, lt: `msg/${group.id}0` })) msgs.push(value)
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!
    if (m.n > upTo) continue
    if (m.from !== null && sameMember(m.from, member) && m.n < upTo) break
    const line = `${m.from === null ? 'You' : m.from.name}: ${m.text}${m.files ? `\n(changed: ${m.files.join(', ')})` : ''}`
    if (size + line.length > MAX_THREAD && lines.length > 0) break
    lines.unshift(line.slice(-MAX_THREAD))
    size += line.length
  }
  const others = group.members.filter((m) => !sameMember(m, member)).map((m) => `@${m.name}`)
  return [
    `[Group chat "${group.name}": you are ${member.name}. In it are the person you work for${others.length > 0 ? ` and ${others.join(', ')}` : ''}. To hand something to another agent, mention them by @name. The thread since you last spoke:]`,
    '',
    lines.join('\n\n')
  ].join('\n')
}

// ---- workflows ----

// Starts step `i` of `run` (or ends the run past its last), with the work
// it builds on.
// `notes`: a reviewer's, for a step sent back; `said`: what the person
// said when they answered the ask step before it.
async function startStep (view: View, run: Run, i: number, prev: Work0 | null, c: Ctx, extra: { notes?: string, said?: string } = {}): Promise<void> {
  run.step = i
  run.updated = c.at
  const step = run.steps[i]
  if (step === undefined) return await finishRun(view, run, 'done', null, c.at)
  if (step.kind === 'ask') {
    run.state = 'waiting'
    await view.put(`run/${run.id}`, run)
    return
  }
  run.state = 'running'
  await view.put(`run/${run.id}`, run)
  const round = roundOf(run, i) + 1
  await postJob(view, { agent: step.agent, text: stepPrompt(run, step, prev, extra), run: { id: run.id, step: i, round } }, c)
}

// What a step's agent is sent.
function stepPrompt (run: Run, step: Exclude<Step, { kind: 'ask' }>, prev: Work0 | null, extra: { notes?: string, said?: string }): string {
  const parts = [`[Workflow "${run.name}", step "${step.name}"]`, '', step.prompt.replaceAll('{{input}}', run.input)]
  if (step.kind === 'review') {
    parts.push('', 'Review the work below. End your reply with a line that says APPROVED, or CHANGES: and what to change.')
  }
  if (prev !== null) parts.push('', `--- From ${prev.from}:`, prev.reply, ...workDetails(prev))
  if (extra.notes !== undefined) parts.push('', '--- The reviewer asked for changes:', extra.notes)
  if (extra.said !== undefined) parts.push('', '--- The person you work for said, as they OK\'d it:', extra.said)
  return parts.join('\n')
}

function workDetails (w: Work0): string[] {
  const out: string[] = []
  if (w.files.length > 0) out.push('', `Files changed: ${w.files.join(', ')}`)
  if (w.diff) out.push('', 'The diff:', w.diff)
  return out
}

// Work a step hands on: who did it, what they said, what they changed.
interface Work0 { from: string, reply: string, files: string[], diff: string | null }

async function jobDone (view: View, job: Job, result: { reply: string, files: string[], diff: string | null }, c: Ctx): Promise<void> {
  const at = c.at
  if (job.group) {
    const group = await get<Group>(view, `group/${job.group.id}`)
    if (group === null) return
    const msg = await postMessage(view, group, { from: job.agent, text: result.reply || '(no reply)', files: result.files }, at)
    await handOn(view, group, msg, job.agent, { root: job.group.root, hop: job.group.hop + 1 }, c)
    return
  }
  if (!job.run) return
  const run = await get<Run>(view, `run/${job.run.id}`)
  if (run === null || !isLive(run) || run.step !== job.run.step) return
  const step = run.steps[run.step]
  if (step === undefined || step.kind === 'ask') return
  const work: Work0 = { from: `${step.agent.name} (step "${step.name}")`, ...result }
  if (step.kind === 'agent') {
    run.results.push({ step: run.step, round: job.run.round, agent: step.agent.name, reply: result.reply, files: result.files, ok: true, at })
    return await startStep(view, run, run.step + 1, work, c)
  }
  const approved = verdict(result.reply)
  run.results.push({ step: run.step, round: job.run.round, agent: step.agent.name, reply: result.reply, files: result.files, ok: true, approved, at })
  if (approved) return await startStep(view, run, run.step + 1, lastWorkBefore(run, run.step) ?? work, c)
  const done = run.rounds[String(step.of)] ?? 0
  if (done >= step.rounds) return await finishRun(view, run, 'failed', `Not approved after ${step.rounds} round${step.rounds === 1 ? '' : 's'} of changes`, at)
  run.rounds[String(step.of)] = done + 1
  // Back to the reviewed step, with what it did last and the notes.
  await startStep(view, run, step.of, lastWorkOf(run, step.of), c, { notes: result.reply })
}

async function jobFailed (view: View, job: Job, why: string, at: number): Promise<void> {
  if (job.group) {
    const group = await get<Group>(view, `group/${job.group.id}`)
    if (group !== null) await postMessage(view, group, { from: job.agent, text: `${job.agent.name} couldn't answer: ${why}`, note: true }, at)
    return
  }
  if (!job.run) return
  const run = await get<Run>(view, `run/${job.run.id}`)
  if (run === null || !isLive(run) || run.step !== job.run.step) return
  const step = run.steps[run.step]
  run.results.push({ step: run.step, round: job.run.round, agent: step && step.kind !== 'ask' ? step.agent.name : null, reply: why, files: [], ok: false, at })
  await finishRun(view, run, 'failed', `Step "${step?.name ?? run.step}" failed: ${why}`, at)
}

// A review approves when its last line starts with APPROVED.
export function verdict (reply: string): boolean {
  const last = reply.trim().split('\n').map((l) => l.trim()).filter(Boolean).at(-1) ?? ''
  return /^\**approved\b/i.test(last)
}

function roundOf (run: Run, step: number): number {
  return run.results.filter((r) => r.step === step).length
}

// The latest result of step `i`, as work to hand on.
function lastWorkOf (run: Run, i: number): Work0 | null {
  const r = run.results.filter((x) => x.step === i && x.ok).at(-1)
  const step = run.steps[i]
  if (r === undefined || step === undefined) return null
  return { from: `${r.agent ?? 'you'} (step "${step.name}")`, reply: r.reply, files: r.files, diff: null }
}

// The latest agent step's work before step `i` (what a review approved).
function lastWorkBefore (run: Run, i: number): Work0 | null {
  for (let j = i - 1; j >= 0; j--) {
    if (run.steps[j]?.kind === 'agent') return lastWorkOf(run, j)
  }
  return null
}

function lastWork (run: Run): Work0 | null {
  return lastWorkBefore(run, run.step)
}

function isLive (run: Run): boolean {
  return run.state === 'running' || run.state === 'waiting'
}

async function finishRun (view: View, run: Run, state: RunState, why: string | null, at: number): Promise<void> {
  run.state = state
  run.why = why
  run.updated = at
  await view.put(`run/${run.id}`, run)
}

async function pruneRuns (view: View, flow: string): Promise<void> {
  const runs: Run[] = []
  for await (const { value } of view.createReadStream({ gt: 'run/', lt: 'run0' })) if (value.flow === flow) runs.push(value)
  const ended = runs.filter((r) => !isLive(r)).sort((a, b) => a.at - b.at)
  for (const r of ended.slice(0, Math.max(0, runs.length - KEEP_RUNS))) await view.del(`run/${r.id}`)
}

// ---- jobs ----

async function postJob (view: View, j: { agent: Member, text: string, group?: Job['group'], run?: Job['run'] }, c: Ctx): Promise<void> {
  const at = c.at
  // Named by the op that made it, so a reorder of ops from different
  // devices can't give it another job's id.
  const id = createHash('sha256').update(`${c.cause}:${c.made++}`).digest('hex').slice(0, JOB_ID)
  const job: Job = { id, agent: j.agent, text: j.text, state: 'open', claim: null, ...(j.group ? { group: j.group } : {}), ...(j.run ? { run: j.run } : {}), at, updated: at }
  await view.put(`job/${job.id}`, job)
}

// Ends a job: its result went into its group's thread or its run, so
// the job itself goes.
async function endJob (view: View, job: Job): Promise<void> {
  await view.del(`job/${job.id}`)
}

async function openJobs (view: View): Promise<Job[]> {
  const jobs: Job[] = []
  for await (const { value } of view.createReadStream({ gt: 'job/', lt: 'job0' })) jobs.push(value)
  return jobs
}

// ---- reading ----

export async function readWork (view: View): Promise<Work> {
  const groups: Group[] = []
  for await (const { value } of view.createReadStream({ gt: 'group/', lt: 'group0' })) groups.push(value)
  const flows: Flow[] = []
  for await (const { value } of view.createReadStream({ gt: 'flow/', lt: 'flow0' })) flows.push(value)
  const runs: Run[] = []
  for await (const { value } of view.createReadStream({ gt: 'run/', lt: 'run0' })) runs.push(value)
  const writers: Record<string, string> = {}
  for await (const { key, value } of view.createReadStream({ gt: 'writer/', lt: 'writer0' })) writers[key.slice('writer/'.length)] = value.device
  return {
    groups: groups.sort((a, b) => a.at - b.at),
    flows: flows.sort((a, b) => a.at - b.at),
    runs: runs.sort((a, b) => b.at - a.at),
    jobs: await openJobs(view),
    writers,
    signers: await keys(view, 'signer/')
  }
}

// A group's messages: the latest `limit`, or with `after` (a message
// number), the `limit` that come after it.
export async function readMessages (view: View, group: string, after?: number, limit = 200): Promise<Message[]> {
  const out: Message[] = []
  for await (const { value } of view.createReadStream({ gt: `msg/${group}/${pad(after ?? 0)}`, lt: `msg/${group}0` })) {
    out.push(value)
    // Paging on from `after`: the next `limit`, none skipped.
    if (after !== undefined && out.length === limit) break
  }
  return after === undefined ? out.slice(-limit) : out
}

// ---- helpers ----

export function sameMember (a: Member, b: Member): boolean {
  return a.kind === b.kind && a.agent === b.agent && (a.kind !== 'host' || (b.kind === 'host' && a.device === b.device))
}

async function deviceOf (view: View, writer: string): Promise<string | null> {
  return (await get<{ device: string }>(view, `writer/${writer}`))?.device ?? null
}

async function retireSigners (view: View, host: Host): Promise<void> {
  for (const w of await keys(view, 'signer/')) {
    if (await view.get(`writer/${w}`) !== null) continue
    const key = Buffer.from(w, 'hex')
    if (!host.removeable(key)) continue
    await host.removeWriter(key)
    await view.del(`signer/${w}`)
  }
}

async function get<T> (view: View, key: string): Promise<T | null> {
  return (await view.get(key))?.value ?? null
}

async function keys (view: View, prefix: string): Promise<string[]> {
  const out: string[] = []
  for await (const { key } of view.createReadStream({ gt: prefix, lt: prefix.slice(0, -1) + '0' })) out.push(key.slice(prefix.length))
  return out
}

function pad (n: number): string {
  return String(n).padStart(10, '0')
}

// ---- parsing ----

const ID = /^[0-9a-f]{16,64}$/
const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max
const isName = (v: unknown): v is string => isText(v, MAX_NAME) && v.trim() !== ''

export function isMember (v: unknown): v is Member {
  if (typeof v !== 'object' || v === null) return false
  const m = v as Record<string, unknown>
  if (!isName(m.name) || !isText(m.agent, 64) || m.agent === '') return false
  if (m.kind === 'host') return isId(m.device)
  return m.kind === 'cloud'
}

function isStep (v: unknown, i: number): v is Step {
  if (typeof v !== 'object' || v === null) return false
  const s = v as Record<string, unknown>
  if (!isName(s.name) || !isText(s.prompt, MAX_TEXT)) return false
  switch (s.kind) {
    case 'agent': return isMember(s.agent)
    case 'review': return isMember(s.agent) && Number.isInteger(s.of) && (s.of as number) >= 0 && (s.of as number) < i && Number.isInteger(s.rounds) && (s.rounds as number) >= 1 && (s.rounds as number) <= MAX_ROUNDS
    case 'ask': return true
    default: return false
  }
}

export function isGroup (v: unknown): v is Omit<Group, 'at'> {
  if (typeof v !== 'object' || v === null) return false
  const g = v as Record<string, unknown>
  return typeof g.id === 'string' && ID.test(g.id) && isName(g.name) && Array.isArray(g.members) && g.members.length <= MAX_MEMBERS && g.members.every(isMember)
}

export function isFlow (v: unknown): v is Omit<Flow, 'at'> {
  if (typeof v !== 'object' || v === null) return false
  const f = v as Record<string, unknown>
  return typeof f.id === 'string' && ID.test(f.id) && isName(f.name) && Array.isArray(f.steps) && f.steps.length >= 1 && f.steps.length <= MAX_STEPS && f.steps.every((s, i) => isStep(s, i))
}

const isJob = (v: unknown): v is string => typeof v === 'string' && v.length === JOB_ID && /^[0-9a-f]+$/.test(v)
const isFiles = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.length <= MAX_FILES && v.every((f) => isText(f, 4096)))

export function parseOp (value: unknown): Op | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, any>
  if (typeof v.at !== 'number' || !Number.isFinite(v.at)) return null
  const id = (x: unknown): boolean => typeof x === 'string' && ID.test(x)
  switch (v.type) {
    case 'init': return isId(v.device) ? v as Op : null
    case 'writer.add': return isId(v.writer) && isId(v.device) ? v as Op : null
    case 'writer.remove': return isId(v.writer) ? v as Op : null
    case 'hello': return v as Op
    case 'group.put': return isGroup(v.group) ? v as Op : null
    case 'group.remove': return id(v.id) ? v as Op : null
    case 'msg.post': return id(v.group) && isText(v.text, MAX_TEXT) && v.text.trim() !== '' ? v as Op : null
    case 'flow.put': return isFlow(v.flow) ? v as Op : null
    case 'flow.remove': return id(v.id) ? v as Op : null
    case 'run.start': return id(v.id) && id(v.flow) && isText(v.input, MAX_TEXT) ? v as Op : null
    case 'run.cancel': return id(v.id) ? v as Op : null
    case 'ask.answer': return id(v.run) && Number.isInteger(v.step) && typeof v.yes === 'boolean' && (v.note === undefined || isText(v.note, MAX_TEXT)) ? v as Op : null
    case 'job.claim': return isJob(v.job) ? v as Op : null
    case 'job.done': return isJob(v.job) && isText(v.reply, MAX_REPLY) && isFiles(v.files) && (v.diff === undefined || isText(v.diff, MAX_DIFF)) ? v as Op : null
    case 'job.fail': return isJob(v.job) && isText(v.why, MAX_NAME * 5) ? v as Op : null
    case 'job.cancel': return isJob(v.job) ? v as Op : null
    case 'run.told': return id(v.run) && Number.isInteger(v.step) ? v as Op : null
    default: return null
  }
}
