import { chmod, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Host } from '../src/host/host.js'
import { createIdentity, joinDevice } from '../src/identity.js'
import type { IdentityKeys } from '../src/identity.js'
import { Pai } from '../src/node.js'
import { loadKeyPair } from '../src/store/key-file.js'
import { MAX_HOPS, mentioned, verdict } from '../src/work/state.js'
import type { Member } from '../src/work/state.js'
import { Worker } from '../src/work/worker.js'
import { useTestnet, waitFor } from './helpers.js'

// A stand-in for claude -p that answers with the reply of the first rule
// whose text is in the prompt (else `fallback`).
function fakeClaude (rules: Array<[string, string]>, fallback: string): string {
  return `#!/usr/bin/env node
const rules = ${JSON.stringify(rules)}
let prompt = ''
process.stdin.on('data', (d) => { prompt += d })
process.stdin.on('end', () => {
  const session = 's-' + Math.random().toString(16).slice(2)
  const out = (e) => process.stdout.write(JSON.stringify({ ...e, session_id: session }) + '\\n')
  const text = (rules.find(([k]) => prompt.includes(k)) ?? [null, ${JSON.stringify(fallback)}])[1]
  out({ type: 'system', subtype: 'init' })
  out({ type: 'stream_event', event: { type: 'message_start' } })
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } })
  out({ type: 'result', subtype: 'success', result: 'ok', total_cost_usd: 0 })
})
`
}

describe('group chats and workflows', () => {
  const { tempdir, bootstrap, later } = useTestnet()

  interface Computer { pai: Pai, host: Host, agent: Member, worker: Worker }

  // A computer of the identity (a new one, or one joining `of`), hosting
  // one agent named `name` that answers as `rules` say, and running jobs.
  async function computer (name: string, rules: Array<[string, string]>, fallback: string, of?: Pai): Promise<Computer & { keys: IdentityKeys }> {
    const storage = await tempdir(name)
    const keyPair = await loadKeyPair(storage)
    const keys = of
      ? await joinDevice({ storage, keyPair, code: (await of.inviteDevice()).code, name, bootstrap: bootstrap(), timeout: 20_000 })
      : await createIdentity({ storage, keyPair, name })
    const pai = new Pai({ storage, keys, bootstrap: bootstrap() })
    await pai.ready()
    later(async () => { await pai.close() })
    const bin = join(storage, 'claude')
    await writeFile(bin, fakeClaude(rules, fallback))
    await chmod(bin, 0o755)
    const root = await tempdir(`${name}-root`)
    const host = new Host({ storage, home: root, name, bins: { claude: bin } })
    await host.open()
    later(async () => { await host.close() })
    pai.addService(host)
    const worker = new Worker({ device: pai.device, host, work: () => pai.work })
    pai.on('work', () => { worker.check() })
    worker.check()
    later(async () => { worker.stop() })
    const made = await host.createAgent({ name, cwd: root })
    return { pai, host, keys, worker, agent: { kind: 'host', device: pai.device, agent: made.id, name } }
  }

  async function both (alpha: [Array<[string, string]>, string], beta: [Array<[string, string]>, string]): Promise<{ desk: Computer, lap: Computer }> {
    const desk = await computer('alpha', ...alpha)
    const lap = await computer('beta', ...beta, desk.pai)
    await desk.pai.workReady()
    await lap.pai.workReady()
    return { desk, lap }
  }

  const id = (): string => Math.random().toString(16).slice(2).padEnd(16, '0').slice(0, 16)

  it('reads mentions and verdicts', () => {
    const D = 'd'.repeat(64)
    const a: Member = { kind: 'host', device: D, agent: 'a', name: 'Code' }
    const b: Member = { kind: 'host', device: D, agent: 'b', name: 'Code Review' }
    const c: Member = { kind: 'host', device: D, agent: 'c', name: 'ops' }
    expect(mentioned('@code review this, then @Code fix it', [a, b, c])).toEqual([b, a])
    expect(mentioned('mail me at x@ops.com or @opsy', [a, b, c])).toEqual([])
    expect(mentioned('@ops, @ops!', [a, b, c])).toEqual([c])
    expect(mentioned('Over to you, @ops.', [a, b, c])).toEqual([c])
    expect(mentioned('see @ops.com', [a, b, c])).toEqual([])
    expect(verdict('Looks right.\n\nAPPROVED')).toBe(true)
    expect(verdict('**Approved** with thanks')).toBe(true)
    expect(verdict('APPROVED?\nCHANGES: rename x')).toBe(false)
    expect(verdict('')).toBe(false)
  })

  it('a group message gets an answer from each agent it mentions, on their own computers', async () => {
    const { desk, lap } = await both([[], 'alpha here'], [[], 'beta here'])
    const group = id()
    const work = lap.pai.work!
    await work.append({ type: 'group.put', group: { id: group, name: 'team', members: [desk.agent, lap.agent] } })
    await work.append({ type: 'msg.post', group, text: 'hi @alpha and @beta' })
    await waitFor(async () => (await desk.pai.work!.messages(group)).length === 3, 30_000, 'both answers')
    const msgs = await desk.pai.work!.messages(group)
    expect(msgs[0]).toMatchObject({ n: 1, from: null, text: 'hi @alpha and @beta' })
    expect(msgs.slice(1).map((m) => [m.from?.name, m.text]).sort()).toEqual([['alpha', 'alpha here'], ['beta', 'beta here']])
    // Each agent was told who's in the group and what was said.
    const sent = (await desk.host.history(desk.agent.agent)).find((e) => e.kind === 'user')
    expect(sent).toMatchObject({ text: expect.stringContaining('You: hi @alpha and @beta') })
    expect(sent).toMatchObject({ text: expect.stringContaining('you are alpha') })
    await waitFor(() => desk.pai.work!.state.jobs.length === 0, 10_000, 'no jobs left')
  }, 90_000)

  it('jobs for one agent take turns, and each gets its answer', async () => {
    const { desk, lap } = await both([[], 'alpha here.'], [[], 'beta here.'])
    const work = lap.pai.work!
    const groups = [id(), id(), id()]
    for (const [i, g] of groups.entries()) await work.append({ type: 'group.put', group: { id: g, name: `g${i}`, members: [desk.agent] } })
    for (const g of groups) await work.append({ type: 'msg.post', group: g, text: '@alpha, you there?' })
    for (const g of groups) {
      await waitFor(async () => (await work.messages(g)).length === 2, 30_000, 'an answer')
      expect((await work.messages(g))[1]).toMatchObject({ from: { name: 'alpha' }, text: 'alpha here.' })
    }
    await waitFor(() => work.state.jobs.length === 0, 10_000, 'no jobs left')
  }, 90_000)

  it('a job a computer claimed but didn\'t finish (it stopped) fails, rather than run twice', async () => {
    const { desk, lap } = await both([[], 'alpha here'], [[], 'beta here'])
    desk.worker.stop()
    const group = id()
    const work = desk.pai.work!
    await work.append({ type: 'group.put', group: { id: group, name: 'team', members: [desk.agent] } })
    await work.append({ type: 'msg.post', group, text: '@alpha hi' })
    const job = work.state.jobs[0]!
    await work.append({ type: 'job.claim', job: job.id })
    // The computer comes back: a new worker finds the job claimed here.
    const again = new Worker({ device: desk.pai.device, host: desk.host, work: () => desk.pai.work })
    later(async () => { again.stop() })
    desk.pai.on('work', () => { again.check() })
    again.check()
    await waitFor(async () => (await lap.pai.work!.messages(group)).length === 2, 20_000, 'the note')
    expect((await work.messages(group))[1]).toMatchObject({ note: true, text: expect.stringContaining('stopped during this turn') })
    expect((await desk.host.history(desk.agent.agent)).filter((e) => e.kind === 'user')).toHaveLength(0)
  }, 90_000)

  it('agents hand a message on by mentioning each other, up to the cap', async () => {
    const { desk, lap } = await both([[], 'your turn @beta'], [[], 'back to you @alpha'])
    const group = id()
    const work = desk.pai.work!
    await work.append({ type: 'group.put', group: { id: group, name: 'pingpong', members: [desk.agent, lap.agent] } })
    await work.append({ type: 'msg.post', group, text: '@alpha start' })
    // Your message, then one answer per hop: 0 to MAX_HOPS.
    const total = 1 + MAX_HOPS + 1
    await waitFor(async () => (await work.messages(group)).length === total && work.state.jobs.length === 0, 60_000, 'the chain')
    await new Promise((resolve) => setTimeout(resolve, 1500))
    const msgs = await work.messages(group)
    expect(msgs).toHaveLength(total)
    expect(msgs.slice(1).map((m) => m.from?.name)).toEqual(['alpha', 'beta', 'alpha', 'beta'])
  }, 120_000)

  it('runs a workflow: draft, review until approved, then asks you', async () => {
    const { desk, lap } = await both(
      [[['reviewer asked for changes', 'draft v2']], 'draft v1'],
      [[['draft v2', 'Good now.\nAPPROVED']], 'CHANGES: make it v2']
    )
    const flow = id()
    const run = id()
    const work = lap.pai.work!
    await work.append({
      type: 'flow.put',
      flow: {
        id: flow,
        name: 'ship',
        steps: [
          { kind: 'agent', name: 'draft', agent: desk.agent, prompt: 'Write {{input}}' },
          { kind: 'review', name: 'review', agent: lap.agent, prompt: 'Check it', of: 0, rounds: 2 },
          { kind: 'ask', name: 'ok?', prompt: 'Ship it?' },
          { kind: 'agent', name: 'publish', agent: desk.agent, prompt: 'Publish it' }
        ]
      }
    })
    await work.append({ type: 'run.start', id: run, flow, input: 'the notes' })
    const runOf = () => work.state.runs.find((r) => r.id === run)
    await waitFor(() => runOf()?.state === 'waiting', 60_000, 'the ask step')
    expect(runOf()).toMatchObject({ step: 2 })
    // One computer says it's waiting for you.
    await waitFor(() => runOf()?.told?.step === 2, 10_000, 'told')
    expect([desk.pai.device, lap.pai.device]).toContain(runOf()!.told!.by)
    expect(runOf()!.results.map((r) => [r.step, r.round, r.reply, r.approved])).toEqual([
      [0, 1, 'draft v1', undefined],
      [1, 1, 'CHANGES: make it v2', false],
      [0, 2, 'draft v2', undefined],
      [1, 2, 'Good now.\nAPPROVED', true]
    ])
    // The drafter got the input, then the reviewer's notes with its own draft.
    const told = (await desk.host.history(desk.agent.agent)).filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text)
    expect(told[0]).toContain('Write the notes')
    expect(told[1]).toContain('CHANGES: make it v2')
    expect(told[1]).toContain('draft v1')
    // Yes, with a note: the next step gets the work and the note.
    await desk.pai.work!.append({ type: 'ask.answer', run, step: 2, yes: true, note: 'add a title' })
    await waitFor(() => runOf()?.state === 'done', 20_000, 'done')
    const last = (await desk.host.history(desk.agent.agent)).filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text).at(-1)
    expect(last).toContain('Publish it')
    expect(last).toContain('draft v2')
    expect(last).toContain('add a title')
  }, 120_000)

  it('a device joins the work base as a writer, and leaves it when removed', async () => {
    const { desk, lap } = await both([[], 'a'], [[], 'b'])
    const writers = () => Object.values(desk.pai.work!.state.writers)
    expect(writers().sort()).toEqual([desk.pai.device, lap.pai.device].sort())
    await desk.pai.removeDevice(lap.pai.device)
    await waitFor(() => !writers().includes(lap.pai.device), 20_000, 'its writer gone')
  }, 90_000)

  it('a review that never approves ends the run once out of rounds', async () => {
    const { desk, lap } = await both([[], 'draft'], [[], 'CHANGES: no'])
    const flow = id()
    const run = id()
    const work = desk.pai.work!
    await work.append({ type: 'flow.put', flow: { id: flow, name: 'stuck', steps: [{ kind: 'agent', name: 'draft', agent: desk.agent, prompt: 'go' }, { kind: 'review', name: 'review', agent: lap.agent, prompt: 'check', of: 0, rounds: 1 }] } })
    await work.append({ type: 'run.start', id: run, flow, input: '' })
    const runOf = () => work.state.runs.find((r) => r.id === run)
    await waitFor(() => runOf()?.state === 'failed', 60_000, 'the run fails')
    expect(runOf()).toMatchObject({ why: 'Not approved after 1 round of changes' })
    expect(runOf()!.results).toHaveLength(4)
  }, 120_000)
})
