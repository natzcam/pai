// Runs, on this phone, the group and workflow jobs (work.ts) that are for
// your cloud agents: while the app is open, it claims each one this phone
// keeps the agent for, runs the turn in Anthropic's cloud (cloud.ts), and
// posts the reply. A computer's agents run on their computer instead.
import { useEffect, useRef } from 'react'
import * as cloud from './cloud'
import { change, work } from './work'
import type { Job } from './work'
import { pai } from './worklet'

// How long a claim holds before another phone may take the job (as in
// packages/core/src/work/state.ts).
const LEASE = 10 * 60_000

export function useCloudWorker (device: string | null): void {
  const running = useRef(new Map<string, AbortController>())
  useEffect(() => {
    if (device === null) return
    let alive = true
    // Jobs whose result is on its way.
    const finishing = new Set<string>()
    const check = async (): Promise<void> => {
      const w = await work().catch(() => null)
      if (!alive || w === null) return
      const ids = new Set(w.jobs.map((j) => j.id))
      // A job that ended elsewhere (stopped) stops here.
      for (const [id, stop] of running.current) if (!ids.has(id)) stop.abort()
      const mine = new Set((await cloud.cloudAgents().catch(() => [])).map((a) => a.id))
      for (const job of w.jobs) {
        if (job.agent.kind !== 'cloud' || !mine.has(job.agent.agent) || running.current.has(job.id) || finishing.has(job.id)) continue
        if (job.state === 'claimed' && job.claim?.device === device) {
          // Claimed here, but not running: the app closed while it ran.
          // Sending it again could do its work twice.
          if (finishing.has(job.id)) continue
          finishing.add(job.id)
          change({ type: 'job.fail', job: job.id, why: 'The app closed during this turn' }).catch(() => {}).finally(() => { finishing.delete(job.id) })
          continue
        }
        const lapsed = job.state === 'claimed' && job.claim !== null && Date.now() >= job.claim.at + LEASE
        if (job.state !== 'open' && !lapsed) continue
        const stop = new AbortController()
        running.current.set(job.id, stop)
        void run(job, stop.signal).catch(() => {}).finally(() => { running.current.delete(job.id) })
      }
    }
    const run = async (job: Job, signal: AbortSignal): Promise<void> => {
      await change({ type: 'job.claim', job: job.id })
      const now = await work()
      if (!now?.jobs.some((j) => j.id === job.id && j.claim?.device === device)) return
      let end: { ok: boolean, why: string | null, reply: string }
      try {
        end = await cloud.cloudTurn(job.agent.agent, job.text, signal)
      } catch (err) {
        end = { ok: false, why: (err as Error).message, reply: '' }
      }
      if (signal.aborted) return
      // Its result goes out once it's no longer running here.
      finishing.add(job.id)
      running.current.delete(job.id)
      try {
        await change(end.ok ? { type: 'job.done', job: job.id, reply: end.reply.slice(0, 20_000) } : { type: 'job.fail', job: job.id, why: (end.why ?? 'The turn failed').slice(0, 1000) })
      } finally {
        finishing.delete(job.id)
      }
    }
    void check()
    const off = pai.onWork(() => { void check() })
    const every = setInterval(() => { void check() }, 30_000)
    return () => {
      alive = false
      off()
      clearInterval(every)
    }
  }, [device])
}
