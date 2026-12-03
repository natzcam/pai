// Runs, on a computer, the jobs of the work base (work/state.ts) that are
// for this computer's agents: claims each, sends its text to the agent as
// a turn through the host, and posts the agent's reply and what it
// changed in its folder. Approvals in such a turn reach the phone like any.

import { PaiRpcError } from '../errors.js'
import type { Host, HostEvent } from '../host/host.js'
import { ErrorCodes } from '../protocol/jsonrpc.js'
import type { WorkBase } from './base.js'
import { MAX_DIFF, MAX_FILES, MAX_REPLY } from './state.js'
import type { Job } from './state.js'

export interface WorkerOptions {
  // This computer's device key: the jobs whose agent it hosts are its own.
  device: string
  host: Host
  // The work base, once this device can write there (null until then).
  work: () => WorkBase | null
}

// A job running here: its agent, and its turn while that runs (null
// before it starts, and once it's over); `canceled` ends the wait.
interface Running { agent: string, turn: number | null, canceled: boolean }

// How often a job waiting for its agent looks again.
const FREE_CHECK = 250

export class Worker {
  readonly #opts: WorkerOptions
  #running = new Map<string, Running>()
  // Jobs whose result is on its way: not running, and not to start again.
  #finishing = new Set<string>()
  // Runs this computer is saying are waiting for the person.
  #telling = new Set<string>()
  #stopped = false

  constructor (opts: WorkerOptions) {
    this.#opts = opts
  }

  // Looks for work: call when the work base changes.
  check (): void {
    const work = this.#opts.work()
    if (this.#stopped || work === null || !work.writable) return
    const ids = new Set(work.state.jobs.map((j) => j.id))
    // A job stopped elsewhere (from the phone): its turn stops, or its
    // wait for the agent ends.
    for (const [id, r] of this.#running) {
      if (ids.has(id) || r.canceled) continue
      r.canceled = true
      if (r.turn !== null) this.#opts.host.stop(r.agent)
    }
    // A run waiting for the person's OK: the first computer to say it
    // tells them.
    for (const run of work.state.runs) {
      if (run.state !== 'waiting' || run.told?.step === run.step || this.#telling.has(run.id)) continue
      this.#telling.add(run.id)
      void this.#tell(work, run.id, run.step).catch(() => {}).finally(() => { this.#telling.delete(run.id) })
    }
    for (const job of work.state.jobs) {
      if (job.agent.kind !== 'host' || job.agent.device !== this.#opts.device || this.#running.has(job.id) || this.#finishing.has(job.id)) continue
      if (job.state === 'claimed' && job.claim?.device === this.#opts.device) {
        // Claimed here, but not running: this computer stopped while it
        // ran. Sending it again could do its work twice.
        this.#finishing.add(job.id)
        void work.append({ type: 'job.fail', job: job.id, why: 'The computer stopped during this turn' }).catch(() => {}).finally(() => { this.#finishing.delete(job.id) })
        continue
      }
      if (job.state !== 'open') continue
      const r: Running = { agent: job.agent.agent, turn: null, canceled: false }
      this.#running.set(job.id, r)
      void this.#run(work, job, r).catch(() => {}).finally(() => { this.#running.delete(job.id) })
    }
  }

  async #tell (work: WorkBase, id: string, step: number): Promise<void> {
    await work.append({ type: 'run.told', run: id, step })
    const run = work.state.runs.find((r) => r.id === id)
    if (run?.told?.step !== step || run.told.by !== this.#opts.device) return
    await this.#opts.host.notify(`${run.name} needs your OK: ${run.steps[step]?.name ?? 'a step'}`)
  }

  // Stops taking jobs, and ends the waits of those not started.
  stop (): void {
    this.#stopped = true
    for (const r of this.#running.values()) r.canceled = true
  }

  async #run (work: WorkBase, job: Job, r: Running): Promise<void> {
    const host = this.#opts.host
    await work.append({ type: 'job.claim', job: job.id })
    if (!work.state.jobs.some((j) => j.id === job.id && j.claim?.device === this.#opts.device)) return
    // Its result goes out once it's no longer running here, so the change
    // it makes isn't taken for the job being stopped.
    const finish = async (op: Parameters<WorkBase['append']>[0]): Promise<void> => {
      this.#finishing.add(job.id)
      this.#running.delete(job.id)
      try {
        if (work.state.jobs.some((j) => j.id === job.id)) await work.append(op)
      } finally {
        this.#finishing.delete(job.id)
      }
    }
    const agent = host.agents().find((a) => a.id === job.agent.agent)
    if (agent === undefined) return await finish({ type: 'job.fail', job: job.id, why: `${job.agent.name} isn't on this computer any more` })
    let end: { ok: boolean, why: string | null, reply: string, changed: Array<{ path: string, patch: string }> } | null
    try {
      end = await this.#turn(agent.id, agent.harness !== 'local', job.text, r)
    } catch (err) {
      end = { ok: false, why: (err as Error).message, reply: '', changed: [] }
    }
    // Stopped while it waited: nothing ran, and its job is gone.
    if (end === null) return
    if (!end.ok) return await finish({ type: 'job.fail', job: job.id, why: (end.why ?? 'The turn failed').slice(0, 1000) })
    const diff = end.changed.map((c) => c.patch).join('\n')
    await finish({
      type: 'job.done',
      job: job.id,
      reply: end.reply.slice(0, MAX_REPLY),
      files: end.changed.map((c) => c.path).slice(0, MAX_FILES),
      ...(diff !== '' && diff.length <= MAX_DIFF ? { diff } : {})
    })
  }

  // One turn of the agent with `text`, once it's free: its last reply,
  // how it ended, and what it changed in the agent's folder (`folder`).
  // Null if the job was stopped before its turn began.
  async #turn (agent: string, folder: boolean, text: string, r: Running): Promise<{ ok: boolean, why: string | null, reply: string, changed: Array<{ path: string, patch: string }> } | null> {
    const host = this.#opts.host
    for (;;) {
      while (host.busy(agent)) {
        if (r.canceled) return null
        if (!host.agents().some((a) => a.id === agent)) throw new Error('The agent was removed')
        await new Promise((resolve) => setTimeout(resolve, FREE_CHECK))
      }
      if (r.canceled) return null
      // What the folder had before this turn, so only its own changes count.
      const before = folder ? await this.#patches(agent) : new Map<string, string>()
      if (r.canceled) return null
      let reply = ''
      let resolveEnd: (e: { ok: boolean, why: string | null }) => void = () => {}
      const ended = new Promise<{ ok: boolean, why: string | null }>((resolve) => { resolveEnd = resolve })
      const off = host.onEvent((e: HostEvent) => {
        if (e.agent !== agent || r.turn === null || e.seq <= r.turn) return
        if (e.kind === 'reply' && e.text.trim() !== '') reply = e.text
        if (e.kind === 'done') {
          // Over: stopping the job now mustn't stop a turn after it.
          r.turn = null
          resolveEnd({ ok: e.ok, why: e.why })
        }
      })
      try {
        try {
          r.turn = host.send(agent, text, { quiet: true })
        } catch (err) {
          // Another turn began meanwhile: wait for it again.
          if (err instanceof PaiRpcError && err.code === ErrorCodes.Busy) continue
          throw err
        }
        const end = await ended
        const changed = folder ? changes(before, await this.#patches(agent)) : []
        return { ...end, reply, changed }
      } finally {
        off()
      }
    }
  }

  // Each changed file's patch in the agent's folder, by path.
  async #patches (agent: string): Promise<Map<string, string>> {
    try {
      const d = await this.#opts.host.diff(agent)
      return new Map(d.files.map((f) => [f.path, f.patch]))
    } catch {
      return new Map()
    }
  }
}

// The files whose change is new or different after the turn.
function changes (before: Map<string, string>, after: Map<string, string>): Array<{ path: string, patch: string }> {
  const out: Array<{ path: string, patch: string }> = []
  for (const [path, patch] of after) {
    if (before.get(path) !== patch) out.push({ path, patch })
  }
  for (const path of before.keys()) {
    if (!after.has(path)) out.push({ path, patch: '' })
  }
  return out
}
