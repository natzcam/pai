import { execFileSync } from 'node:child_process'
import { chmod, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Host } from '../src/host/host.js'
import type { HostEvent, HostOptions } from '../src/host/host.js'
import { useTestnet, waitFor } from './helpers.js'

// A stand-in for claude -p (see its top comment).
const FAKE_CLAUDE = new URL('./fake-claude.cjs', import.meta.url)
// And for codex app-server.
const FAKE_CODEX = new URL('./fake-codex.cjs', import.meta.url)
const FAKE_AGY = new URL('./fake-agy.cjs', import.meta.url)

// A server that answers `handle`, on a free port, closed after the test.
async function serve (handle: (req: IncomingMessage, body: string, res: ServerResponse) => void): Promise<{ url: string, close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => { body += d })
    req.on('end', () => { handle(req, body, res) })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: async () => { await new Promise<void>((resolve) => { server.close(() => { resolve() }) }) } }
}

describe('a host', () => {
  const { tempdir } = useTestnet()

  async function host (opts: Partial<HostOptions> = {}): Promise<{ host: Host, root: string, storage: string }> {
    const storage = await tempdir('host')
    const root = await tempdir('work')
    const bins: Record<string, string> = {}
    for (const [name, from] of [['claude', FAKE_CLAUDE], ['codex', FAKE_CODEX], ['antigravity', FAKE_AGY]] as const) {
      bins[name] = join(storage, name)
      await writeFile(bins[name], await readFile(from))
      await chmod(bins[name], 0o755)
    }
    const h = new Host({ storage, home: root, name: 'desk', bins, ...opts })
    await h.open()
    return { host: h, root, storage }
  }

  // Every event after `after` until one matches.
  async function until (h: Host, after: number, match: (e: HostEvent) => boolean): Promise<HostEvent[]> {
    const seen: HostEvent[] = []
    let at = after
    const end = Date.now() + 20_000
    while (Date.now() < end) {
      const res = await h.events(at, 2000)
      seen.push(...res.events)
      at = res.seq
      if (res.events.some(match)) return seen
    }
    throw new Error(`No such event; saw ${seen.map((e) => e.kind).join(', ')}`)
  }

  it('runs a Claude Code agent: chat, resume, approvals from the phone, stop, diff', async () => {
    const { host: h, root } = await host()
    try {
      const info = await h.info()
      expect(info.name).toBe('desk')
      expect(info.harnesses.find((x) => x.name === 'claude')).toMatchObject({ installed: true })
      await mkdir(join(root, 'app'))
      // Browsing starts at the home folder; any folder on the computer will do.
      await mkdir(join(root, '.hidden'))
      const outside = await tempdir('elsewhere')
      await symlink(outside, join(root, 'linked'))
      await writeFile(join(root, 'file'), '')
      expect(await h.folders()).toEqual({ path: root, parent: dirname(root), dirs: [join(root, 'app'), join(root, 'linked')], more: 0 })
      expect((await h.folders(join(root, '.hidden'))).path).toBe(join(root, '.hidden'))
      expect((await h.folders('/')).parent).toBeNull()
      await expect(h.folders(join(root, 'nope'))).rejects.toThrow(/isn't a folder/)
      const anywhere = await h.createAgent({ name: 'anywhere', cwd: outside })
      expect(anywhere.cwd).toBe(await realpath(outside))
      const relative = await h.createAgent({ name: 'relative', cwd: 'app' })
      expect(relative.cwd).toBe(join(root, 'app'))
      await h.deleteAgent(anywhere.id)
      await h.deleteAgent(relative.id)
      await expect(h.createAgent({ name: 'x', cwd: root, harness: 'gemini' })).rejects.toThrow(/runs one of claude, codex, antigravity, local/)

      const a = await h.createAgent({ name: 'coder', cwd: join(root, 'app'), instructions: 'Be brief.' })
      expect(a).toMatchObject({ harness: 'claude', mode: 'ask', session: null })

      // A message, its streamed reply, and the end of the turn.
      let seq = (await h.events(0, 0)).seq
      h.send(a.id, 'hi')
      expect(() => { h.send(a.id, 'again') }).toThrow(/still working/)
      let events = await until(h, seq, (e) => e.kind === 'done')
      expect(events.map((e) => e.kind)).toEqual(['user', 'delta', 'reply', 'done'])
      // The instructions start a session.
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: 'said: Be brief.\n\nhi' })
      expect(events.at(-1)).toMatchObject({ ok: true, cost: 0.02 })
      expect(h.agents()[0]!.session).toMatch(/^s-/)

      // The next turn resumes the session.
      seq = events.at(-1)!.seq
      h.send(a.id, 'more')
      events = await until(h, seq, (e) => e.kind === 'done')
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: 'said: more (resumed)' })

      // A permission request waits for the person; a no goes back to claude.
      seq = events.at(-1)!.seq
      h.send(a.id, 'bash')
      events = await until(h, seq, (e) => e.kind === 'approval')
      const ask = events.find((e) => e.kind === 'approval')!
      expect(ask).toMatchObject({ tool: 'Bash', summary: 'rm -rf build' })
      expect(events.find((e) => e.kind === 'tool')).toMatchObject({ name: 'Bash', summary: 'rm -rf build' })
      await expect(h.serve('pai/host/Agents', {})).resolves.toMatchObject({ agents: [{ busy: true, waiting: 1 }] })
      if (ask.kind !== 'approval') throw new Error()
      h.approve(ask.approvalId, false, { message: 'not today' })
      expect(() => { h.approve(ask.approvalId, true) }).toThrow(/already answered/)
      events = await until(h, ask.seq, (e) => e.kind === 'done')
      expect(events.map((e) => e.kind)).toEqual(['decided', 'toolResult', 'delta', 'reply', 'done'])
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: 'I was told no: The person said no to this, and says to do this instead:\nnot today' })

      // Yes, always: that tool runs without asking from then on.
      h.send(a.id, 'bash')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'approval')
      const again = events.find((e) => e.kind === 'approval')!
      if (again.kind !== 'approval') throw new Error()
      h.approve(again.approvalId, true, { always: true })
      events = await until(h, again.seq, (e) => e.kind === 'done')
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: 'I ran it.' })
      expect(h.agents()[0]!.allowed).toEqual(['Bash'])
      h.send(a.id, 'bash')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(events.some((e) => e.kind === 'approval')).toBe(false)
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: 'I ran it.' })

      // Stopping a turn.
      h.send(a.id, 'sleep')
      seq = events.at(-1)!.seq
      await until(h, seq, (e) => e.kind === 'user')
      h.stop(a.id)
      events = await until(h, seq, (e) => e.kind === 'done')
      expect(events.at(-1)).toMatchObject({ ok: false, why: 'Stopped' })

      // In a group's turn too, it's told a no can carry the person's words.
      h.send(a.id, 'flags', { quiet: true })
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: expect.stringContaining('starts with "The person said no to this, and says to do this instead:"') })

      // Read only: no approvals asked, read tools only.
      await h.updateAgent(a.id, { mode: 'read' })
      h.send(a.id, 'flags')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      const flags = events.find((e) => e.kind === 'reply')
      expect(flags).toMatchObject({ text: expect.stringContaining('--permission-mode dontAsk --tools Read,Grep,Glob') })
      expect(flags).not.toMatchObject({ text: expect.stringContaining('--permission-prompt-tool') })

      // What it changed, from git.
      execFileSync('git', ['init', '-q'], { cwd: join(root, 'app') })
      await writeFile(join(root, 'app', 'kept.txt'), 'one\n')
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.'], { cwd: join(root, 'app') })
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x'], { cwd: join(root, 'app') })
      await writeFile(join(root, 'app', 'kept.txt'), 'two\n')
      await h.updateAgent(a.id, { mode: 'edits' })
      h.send(a.id, 'write')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      const diff = await h.diff(a.id)
      expect(diff.git).toBe(true)
      expect(diff.files.map((f) => [f.path, f.status])).toEqual([['kept.txt', 'M'], ['made.txt', 'new']])
      expect(diff.files[0]!.patch).toContain('-one\n+two')
      expect(diff.files[1]!.patch).toContain('+hello')

      // The chat's lasting events are kept; a new chat forgets the session.
      const history = await h.history(a.id)
      expect(history.some((e) => e.kind === 'delta')).toBe(false)
      expect(history.filter((e) => e.kind === 'user').map((e) => e.kind === 'user' && e.text)).toEqual(['hi', 'more', 'bash', 'bash', 'bash', 'sleep', 'flags', 'flags', 'write'])
      await h.newChat(a.id)
      expect(h.agents()[0]!.session).toBeNull()
    } finally {
      await h.close()
    }

    // A restart keeps the agents; the events start over (a new epoch).
    const again = new Host({ storage: (h as any).socket.split('/host/')[0], home: root })
    await again.open()
    try {
      expect(again.agents().map((a) => a.name)).toEqual(['coder'])
      expect(await again.events(50, 0, h.epoch)).toMatchObject({ reset: true })
      expect(JSON.parse(await readFile(join((again as any).socket.split('/approve.sock')[0], 'agents.json'), 'utf-8')).agents[0].allowed).toEqual(['Bash'])
    } finally {
      await again.close()
    }
  }, 60_000)

  it('keeps a session through a stop, forgets it on a new chat even mid-turn, and diffs a folder inside a repo', async () => {
    const { host: h, root } = await host()
    try {
      execFileSync('git', ['init', '-q'], { cwd: root })
      await mkdir(join(root, 'pkg', 'app'), { recursive: true })
      await writeFile(join(root, 'pkg', 'app', 'old.txt'), 'old\n')
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.'], { cwd: root })
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x'], { cwd: root })
      const a = await h.createAgent({ name: 'coder', cwd: join(root, 'pkg', 'app'), mode: 'edits' })
      h.send(a.id, 'hi')
      let events = await until(h, 0, (e) => e.kind === 'done')
      const session = h.agents()[0]!.session
      expect(session).toMatch(/^s-/)

      // Stopped at once, before claude says anything: the session stays.
      h.send(a.id, 'sleep')
      h.stop(a.id)
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(h.agents()[0]!.session).toBe(session)

      // A new chat while a turn runs: the turn doesn't bring the session back.
      h.send(a.id, 'sleep')
      await until(h, events.at(-1)!.seq, (e) => e.kind === 'user')
      await new Promise((resolve) => setTimeout(resolve, 300))
      await h.newChat(a.id)
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(h.agents()[0]!.session).toBeNull()

      // Paths in the diff are the agent folder's, statuses included.
      await rm(join(root, 'pkg', 'app', 'old.txt'))
      h.send(a.id, 'write')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect((await h.diff(a.id)).files.map((f) => [f.path, f.status])).toEqual([['old.txt', 'D'], ['made.txt', 'new']])
      expect((await h.diff(a.id)).files[1]!.patch).toContain('+hello')
      expect((await h.diff(a.id)).files[1]).toMatchObject({ added: 1, removed: 0 })
      const { size } = await h.diffSize(a.id)
      expect(size).toMatchObject({ added: 1 })
      // A file too big to read can't be counted: no size, not a wrong one.
      await writeFile(join(a.cwd, 'big.txt'), 'x\n'.repeat(30_000))
      expect(await h.diffSize(a.id)).toEqual({ size: null })

      // Its folder gone: said so, not "claude isn't installed".
      await rm(join(root, 'pkg', 'app'), { recursive: true })
      h.send(a.id, 'hi')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(events.at(-1)).toMatchObject({ ok: false, why: expect.stringContaining('isn\'t there any more') })

      // History and the sequence number it goes up to agree.
      const at = await h.historyAt(a.id)
      expect(at.events.at(-1)!.seq).toBe(at.seq)
      expect(at.events.every((e) => e.epoch === h.epoch)).toBe(true)

      // A deleted agent leaves no chat behind, even one deleted mid-turn.
      await mkdir(join(root, 'pkg', 'app'), { recursive: true })
      h.send(a.id, 'sleep')
      await until(h, events.at(-1)!.seq, (e) => e.kind === 'user')
      await h.deleteAgent(a.id)
      await new Promise((resolve) => setTimeout(resolve, 500))
      await expect(readFile(join((h as any).socket.split('/approve.sock')[0], 'chats', `${a.id}.jsonl`))).rejects.toThrow()
    } finally {
      await h.close()
    }
  }, 60_000)

  it('runs a Codex agent through its app-server: chat, resume, approvals, stop, modes', async () => {
    const { host: h, root } = await host()
    try {
      expect((await h.info()).harnesses.find((x) => x.name === 'codex')).toMatchObject({ installed: true })
      const a = await h.createAgent({ name: 'cx', harness: 'codex', cwd: root, instructions: 'Be brief.' })
      expect(a).toMatchObject({ harness: 'codex', mode: 'ask', url: null })

      // Instructions start the thread; the reply streams, then stands whole.
      h.send(a.id, 'hi')
      let events = await until(h, 0, (e) => e.kind === 'done')
      expect(events.map((e) => e.kind)).toEqual(['user', 'delta', 'delta', 'reply', 'done'])
      // pai's guide to its tools comes after the agent's instructions.
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: expect.stringMatching(/^said: Be brief\.\n\nThe person follows .* \/ hi$/s) })
      expect(events.at(-1)).toMatchObject({ ok: true, cost: null })
      const thread = h.agents()[0]!.session
      expect(thread).toMatch(/^t-/)

      // The next turn resumes the thread.
      h.send(a.id, 'more')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: 'said: more (resumed)' })
      expect(h.agents()[0]!.session).toBe(thread)

      // A command waits for the person: no, then yes always.
      h.send(a.id, 'shell')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'approval')
      const ask = events.find((e) => e.kind === 'approval')!
      expect(ask).toMatchObject({ tool: 'shell', summary: 'rm -rf build' })
      expect(events.find((e) => e.kind === 'tool')).toMatchObject({ name: 'shell', summary: 'rm -rf build' })
      if (ask.kind !== 'approval') throw new Error()
      h.approve(ask.approvalId, false)
      events = await until(h, ask.seq, (e) => e.kind === 'done')
      expect(events.find((e) => e.kind === 'toolResult')).toMatchObject({ ok: false })
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: 'I was told no.' })
      h.send(a.id, 'shell')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'approval')
      const again = events.find((e) => e.kind === 'approval')!
      if (again.kind !== 'approval') throw new Error()
      h.approve(again.approvalId, true, { always: true })
      events = await until(h, again.seq, (e) => e.kind === 'done')
      expect(events.find((e) => e.kind === 'toolResult')).toMatchObject({ ok: true, text: 'removed' })
      h.send(a.id, 'shell')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(events.some((e) => e.kind === 'approval')).toBe(false)
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: 'I ran it.' })

      // Stopping interrupts the turn; the thread stays.
      h.send(a.id, 'sleep')
      await until(h, events.at(-1)!.seq, (e) => e.kind === 'user')
      await new Promise((resolve) => setTimeout(resolve, 300))
      h.stop(a.id)
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(events.at(-1)).toMatchObject({ ok: false, why: 'Stopped' })
      expect(h.agents()[0]!.session).toBe(thread)

      // Modes are Codex's approval policy and sandbox.
      for (const [mode, policy, sandbox] of [['ask', 'untrusted', 'read-only'], ['edits', 'untrusted', 'workspace-write'], ['read', 'never', 'read-only']]) {
        await h.updateAgent(a.id, { mode })
        h.send(a.id, 'flags')
        events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
        const said = events.find((e) => e.kind === 'reply')
        expect(said?.kind === 'reply' && JSON.parse(said.text)).toMatchObject({ approvalPolicy: policy, sandbox, cwd: root })
      }

      // A failed turn says why; a thread Codex lost starts over.
      h.send(a.id, 'fail')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(events.at(-1)).toMatchObject({ ok: false, why: 'out of credits' })
      // A resume that fails for another reason keeps the thread.
      ;(h.agents()[0] as { session: string }).session = 'flaky'
      h.send(a.id, 'hi')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(events.at(-1)).toMatchObject({ ok: false, why: expect.stringContaining('stream disconnected') })
      expect(h.agents()[0]!.session).toBe('flaky')
      await h.updateAgent(a.id, { allowed: [] });
      (h.agents()[0] as { session: string }).session = 'gone'
      h.send(a.id, 'hi')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(events.at(-1)).toMatchObject({ ok: false, why: expect.stringContaining('next message starts a new one') })
      expect(h.agents()[0]!.session).toBeNull()
      h.send(a.id, 'hi')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(events.at(-1)).toMatchObject({ ok: true })
      expect(h.agents()[0]!.session).toMatch(/^t-/)
    } finally {
      await h.close()
    }
  }, 60_000)

  it('runs an Antigravity agent through agy acp: chat, resume, approvals, stop, modes', async () => {
    const { host: h, root } = await host()
    let seq = 0
    const turn = async (text: string, answer?: boolean, always = false): Promise<HostEvent[]> => {
      h.send(id, text)
      let events: HostEvent[] = []
      if (answer !== undefined) {
        events = await until(h, seq, (e) => e.kind === 'approval')
        const ask = events.find((e) => e.kind === 'approval')!
        if (ask.kind !== 'approval') throw new Error()
        h.approve(ask.approvalId, answer, { always })
        seq = events.at(-1)!.seq
      }
      events = [...events, ...await until(h, seq, (e) => e.kind === 'done')]
      seq = events.at(-1)!.seq
      return events
    }
    const reply = (events: HostEvent[]): string | undefined => events.flatMap((e) => e.kind === 'reply' ? [e.text] : []).at(-1)
    let id = ''
    try {
      expect((await h.info()).harnesses.find((x) => x.name === 'antigravity')).toMatchObject({ installed: true })
      id = (await h.createAgent({ name: 'ag', harness: 'antigravity', cwd: root, instructions: 'Be brief.' })).id

      // The reply streams, then stands whole; the next turn resumes.
      let events = await turn('hi')
      expect(events.map((e) => e.kind)).toEqual(['user', 'delta', 'delta', 'reply', 'done'])
      expect(reply(events)).toMatch(/^said: Be brief\.\n\nThe person follows .* \/ hi$/s)
      expect(events.at(-1)).toMatchObject({ ok: true, cost: null })
      const session = h.agents()[0]!.session
      expect(session).toMatch(/^c-/)
      expect(reply(await turn('more'))).toMatch(/more \(resumed\)$/)
      expect(h.agents()[0]!.session).toBe(session)

      // Commands and edits wait for the person; a look around doesn't.
      events = await turn('shell', false)
      expect(events.find((e) => e.kind === 'approval')).toMatchObject({ tool: 'shell', summary: 'rm -rf build' })
      expect(events.find((e) => e.kind === 'tool')).toMatchObject({ name: 'shell', summary: 'rm -rf build' })
      expect(events.find((e) => e.kind === 'toolResult')).toMatchObject({ ok: false })
      expect(reply(events)).toBe('I was told no.')
      expect(events.at(-1)).toMatchObject({ ok: true })
      events = await turn('edit', true)
      expect(events.find((e) => e.kind === 'approval')).toMatchObject({ tool: 'edit', summary: join(root, 'out.txt') })
      expect(reply(events)).toBe('Wrote out.txt.')
      events = await turn('look')
      expect(events.some((e) => e.kind === 'approval')).toBe(false)
      expect(reply(events)).toBe('saw: files')
      events = await turn('shell', true, true)
      expect(events.find((e) => e.kind === 'toolResult')).toMatchObject({ ok: true, text: 'removed\n' })
      events = await turn('shell')
      expect(events.some((e) => e.kind === 'approval')).toBe(false)
      expect(reply(events)).toBe('I ran it.')

      // A subagent's calls go the same way.
      expect(reply(await turn('helper'))).toBe('It ran it.')

      // What's always allowed doesn't cover an edit that changes what runs
      // later: it asks every time.
      await h.updateAgent(id, { allowed: ['shell', 'edit'] })
      expect((await turn('edit')).some((e) => e.kind === 'approval')).toBe(false)
      events = await turn('hooks', true, true)
      expect(events.find((e) => e.kind === 'approval')).toMatchObject({ tool: 'edit', once: true })
      expect(events.find((e) => e.kind === 'decided')).toMatchObject({ allow: true, always: false })
      expect(reply(await turn('hooks', false))).toBe('I was told no.')
      await h.updateAgent(id, { allowed: ['shell'] })

      // Stopping while it asks answers the request, so the turn ends well.
      const asking = until(h, seq, (e) => e.kind === 'approval')
      const ends = turn('edit')
      await asking
      const at = Date.now()
      h.stop(id)
      expect((await ends).at(-1)).toMatchObject({ ok: false, why: 'Stopped' })
      expect(Date.now() - at).toBeLessThan(3000)

      // Edits are fine: they go ahead. Read only: nothing changes, and
      // nothing asks.
      await h.updateAgent(id, { mode: 'edits', model: 'gemini' })
      events = await turn('edit')
      expect(events.some((e) => e.kind === 'approval')).toBe(false)
      expect(JSON.parse(reply(await turn('flags'))!)).toEqual({ mode: 'accept-edits', model: 'gemini', cwd: root, servers: ['pai_host'] })
      await h.updateAgent(id, { mode: 'read' })
      expect(reply(await turn('look'))).toBe('saw: files')
      for (const text of ['edit', 'shell', 'outside']) {
        events = await turn(text)
        expect(events.some((e) => e.kind === 'approval')).toBe(false)
        expect(reply(events)).toBe('I was told no.')
      }
      await h.updateAgent(id, { mode: 'ask' })
      expect(reply(await turn('outside', true))).toBe('I read it.')

      // A call the gate never saw stops the turn.
      events = await turn('sneak')
      expect(events.at(-1)).toMatchObject({ ok: false, why: expect.stringContaining('ran write_file without checking with pai') })

      // So does one that ran without the yes the gate wanted.
      events = await turn('deaf')
      expect(events.at(-1)).toMatchObject({ ok: false, why: expect.stringContaining('ran write_file without checking with pai') })

      // A request it gave up on stops asking.
      await h.updateAgent(id, { allowed: [] })
      events = await turn('hasty')
      const hasty = events.find((e) => e.kind === 'approval')
      expect(hasty?.kind === 'approval' && JSON.parse(hasty.input)).toEqual({ note: 'Runs in /elsewhere.', cwd: '/elsewhere', command: 'touch x' })
      expect(events.find((e) => e.kind === 'decided')).toMatchObject({ allow: false, gone: true })
      expect(reply(events)).toBe('Nobody said.')
      events = await turn('impatient')
      expect(events.find((e) => e.kind === 'answered')).toMatchObject({ text: null })
      expect(reply(events)).toBe('Nobody said.')

      // Stopping cancels the turn; the conversation stays.
      const stopped = turn('sleep')
      await new Promise((resolve) => setTimeout(resolve, 500))
      h.stop(id)
      expect((await stopped).at(-1)).toMatchObject({ ok: false, why: 'Stopped' })
      expect(h.agents()[0]!.session).toBe(session)

      // What fails says why; a conversation that's gone starts over.
      expect((await turn('fail')).at(-1)).toMatchObject({ ok: false, why: 'out of quota' })
      await h.updateAgent(id, { model: 'nope' })
      expect((await turn('hi')).at(-1)).toMatchObject({ ok: false, why: 'Unknown model ID: nope' })
      await h.updateAgent(id, { model: null })
      ;(h.agents()[0] as { session: string }).session = 'flaky'
      expect((await turn('hi')).at(-1)).toMatchObject({ ok: false, why: 'disk trouble' })
      expect(h.agents()[0]!.session).toBe('flaky')
      ;(h.agents()[0] as { session: string }).session = 'gone'
      expect((await turn('hi')).at(-1)).toMatchObject({ ok: false, why: expect.stringContaining('next message starts a new one') })
      expect(h.agents()[0]!.session).toBeNull()
      // A conversation that never got its first message isn't kept.
      await h.serve('pai/host/NewChat', { agent: id })
      await h.updateAgent(id, { model: 'nope' })
      expect((await turn('hi')).at(-1)).toMatchObject({ ok: false, why: 'Unknown model ID: nope' })
      expect(h.agents()[0]!.session).toBeNull()
      await h.updateAgent(id, { model: null })
      seq = (await h.events(0, 0)).seq
      expect((await turn('hi')).at(-1)).toMatchObject({ ok: true })
    } finally {
      await h.close()
    }
  }, 60_000)

  it('won\'t run an agy too old to do what the gate says', async () => {
    const { host: h, root } = await host({ env: { PATH: process.env.PATH, HOME: '/old' } })
    try {
      const a = await h.createAgent({ name: 'ag', harness: 'antigravity', cwd: root })
      h.send(a.id, 'hi')
      expect((await until(h, 0, (e) => e.kind === 'done')).at(-1)).toMatchObject({ ok: false, why: expect.stringContaining('1.5.29 on this computer is too old') })
    } finally {
      await h.close()
    }
  }, 30_000)

  it('asks the person through pai\'s tools, whatever runs the agent, and offers next steps', async () => {
    const { host: h, root, storage } = await host()
    const view = async (id: string): Promise<any> => ((await h.serve('pai/host/Agents', {})) as { agents: any[] }).agents.find((x) => x.id === id)
    try {
      for (const harness of ['claude', 'codex', 'antigravity'] as const) {
        const a = await h.createAgent({ name: harness, harness, cwd: root })
        let seq = (await h.events(0, 0)).seq
        h.send(a.id, 'choose')
        // A question with options waits for the person, and counts as waiting.
        let events = await until(h, seq, (e) => e.kind === 'question')
        const q = events.find((e) => e.kind === 'question')!
        expect(q).toMatchObject({ form: 'question', text: 'Which one?', options: [{ label: 'A', detail: null }, { label: 'B' }], other: true, steps: [] })
        expect(await view(a.id)).toMatchObject({ waiting: 1, last: { text: 'Which one?' } })
        // pai's own tools aren't steps in the chat.
        expect(events.some((e) => e.kind === 'tool')).toBe(false)
        await expect(h.serve('pai/host/Answer', { questionId: 'nope', text: 'B' })).rejects.toThrow(/already answered/)
        await h.serve('pai/host/Answer', { questionId: q.kind === 'question' ? q.questionId : '', text: 'B' })
        if (harness === 'codex') {
          // Codex's own question comes the same way.
          events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'question')
          const own = events.filter((e) => e.kind === 'question').at(-1)!
          expect(own).toMatchObject({ text: 'Color: Pick one', options: [{ label: 'Red', detail: 'warm' }], other: true })
          h.answer(own.kind === 'question' ? own.questionId : '', 'Teal')
        }
        events = await until(h, seq, (e) => e.kind === 'done')
        expect(events.filter((e) => e.kind === 'answered').map((e) => e.kind === 'answered' && e.text)).toEqual(harness === 'codex' ? ['B', 'Teal'] : ['B'])
        expect(events.find((e) => e.kind === 'suggest')).toMatchObject({ items: [harness === 'claude' ? { label: 'Run the tests', text: 'Run the tests, please.' } : { label: 'Commit', text: 'Commit this.' }] })
        // A secret Codex asks for isn't asked on the phone.
        expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: `got: The person answered: B${harness === 'codex' ? ' / Teal / key: 0' : ''}` })
        const v = await view(a.id)
        expect(v).toMatchObject({ waiting: 0, last: { text: expect.stringMatching(/^got: /) } })
        expect(v.resume).toBe(`cd ${root} && ${{ claude: 'claude --resume', codex: 'codex resume', antigravity: 'agy --conversation' }[harness]} ${v.session}`)

        // A question still open when the turn stops goes unanswered.
        seq = events.at(-1)!.seq
        h.send(a.id, 'choose')
        events = await until(h, seq, (e) => e.kind === 'question')
        h.stop(a.id)
        events = await until(h, seq, (e) => e.kind === 'done')
        expect(events.find((e) => e.kind === 'answered')).toMatchObject({ text: null })
        expect(await view(a.id)).toMatchObject({ waiting: 0 })

        if (harness === 'codex') {
          // A group's or a workflow's turn asks nobody: no question waits.
          seq = (await h.events(0, 0)).seq
          h.send(a.id, 'wonder', { quiet: true })
          events = await until(h, seq, (e) => e.kind === 'done')
          expect(events.some((e) => e.kind === 'question')).toBe(false)
          expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: 'heard: 0' })
        }
      }
    } finally {
      await h.close()
    }
    // The latest message outlives a restart.
    const again = new Host({ storage, home: root, name: 'desk' })
    await again.open()
    try {
      const listed = ((await again.serve('pai/host/Agents', {})) as { agents: any[] }).agents
      expect(listed.map((x) => x.last?.text)).toEqual(['Which one?', 'heard: 0', 'Which one?'])
    } finally {
      await again.close()
    }
  }, 60_000)

  it('runs a local model over an OpenAI-compatible API, with the chat as its conversation', async () => {
    const seen: unknown[] = []
    let slow = false
    const server = await serve((req, body, res) => {
      if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'qwen3' }, { id: 'llama3.2' }] }))
      if (req.url !== '/v1/chat/completions') { res.statusCode = 404; return res.end('no') }
      const ask = JSON.parse(body) as { model: string, messages: Array<{ role: string, content: string }>, stream: boolean }
      seen.push(ask)
      if (ask.model === 'missing') { res.statusCode = 404; return res.end('{"error":{"message":"model not found"}}') }
      res.setHeader('content-type', 'text/event-stream')
      const text = `${ask.messages.length} messages; last: ${ask.messages.at(-1)!.content}`
      for (const part of [text.slice(0, 4), text.slice(4)]) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`)
      if (slow) { setTimeout(() => { res.end('data: [DONE]\n\n') }, 1000); return }
      res.end('data: [DONE]\n\n')
    })
    const { host: h } = await host()
    try {
      expect((await h.models(`${server.url}/v1`)).servers.find((s) => s.url === `${server.url}/v1`)).toMatchObject({ up: true, models: ['llama3.2', 'qwen3'] })
      await expect(h.createAgent({ name: 'l', harness: 'local', url: `${server.url}/v1` })).rejects.toThrow(/needs a model/)
      await expect(h.createAgent({ name: 'l', harness: 'local', url: 'ftp://x', model: 'm' })).rejects.toThrow(/http/)
      const a = await h.createAgent({ name: 'l', harness: 'local', url: `${server.url}/v1/`, model: 'qwen3', instructions: 'Be brief.' })
      expect(a).toMatchObject({ harness: 'local', url: `${server.url}/v1`, mode: 'read' })
      await expect(h.diff(a.id)).rejects.toThrow(/no folder/)

      h.send(a.id, 'hi')
      let events = await until(h, 0, (e) => e.kind === 'done')
      expect(events.map((e) => e.kind)).toEqual(['user', 'delta', 'delta', 'reply', 'done'])
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: '2 messages; last: hi' })
      expect(seen[0]).toMatchObject({ model: 'qwen3', stream: true, messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'hi' }] })

      // The next turn carries the chat so far; a new chat doesn't.
      h.send(a.id, 'more')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(seen[1]).toMatchObject({ messages: [{ role: 'system' }, { role: 'user', content: 'hi' }, { role: 'assistant', content: '2 messages; last: hi' }, { role: 'user', content: 'more' }] })
      await h.newChat(a.id)
      h.send(a.id, 'fresh')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: '2 messages; last: fresh' })

      // A new chat mid-turn comes after that turn, which isn't carried into it.
      slow = true
      h.send(a.id, 'slowly')
      await until(h, events.at(-1)!.seq, (e) => e.kind === 'delta')
      await h.newChat(a.id)
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'cleared')
      expect(events.map((e) => e.kind).slice(-2)).toEqual(['done', 'cleared'])
      slow = false
      h.send(a.id, 'after')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: '2 messages; last: after' })

      // A change that fails makes none.
      await expect(h.updateAgent(a.id, { name: 'renamed', url: 'ftp://x' })).rejects.toThrow(/http/)
      expect(h.agents()[0]!.name).toBe('l')

      // What the server says when it refuses; one that's gone.
      await h.updateAgent(a.id, { model: 'missing' })
      h.send(a.id, 'x')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(events.at(-1)).toMatchObject({ ok: false, why: expect.stringContaining('model not found') })
      await server.close()
      h.send(a.id, 'x')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      expect(events.at(-1)).toMatchObject({ ok: false, why: expect.stringContaining('Can\'t reach') })
    } finally {
      await h.close()
      await server.close().catch(() => {})
    }
  }, 60_000)

  it('pushes to the phones what needs the person and goes unseen', async () => {
    const pushes: Array<Array<{ to: string, title: string, body: string, data: { agent: string, host?: string } }>> = []
    let gone: string | null = null
    const expo = await serve((req, body, res) => {
      if (req.method !== 'POST') { res.statusCode = 404; return res.end() }
      const messages = JSON.parse(body) as Array<{ to: string }>
      pushes.push(messages as never)
      res.end(JSON.stringify({ data: messages.map((m) => m.to === gone ? { status: 'error', details: { error: 'DeviceNotRegistered' } } : { status: 'ok', id: 'x' }) }))
    })
    const listed = new Set(['a'.repeat(64), 'b'.repeat(64)])
    const { host: h, root, storage } = await host({ notifyAfter: 300, pushUrl: expo.url, device: 'd'.repeat(64), isDevice: (d) => listed.has(d) })
    try {
      const phone = 'a'.repeat(64)
      await expect(h.serve('pai/host/SetPush', { token: 'not a token' }, phone)).rejects.toThrow(/Expo push token/)
      await expect(h.serve('pai/host/SetPush', { token: 'ExponentPushToken[x]' })).rejects.toThrow(/Only a device/)
      await h.serve('pai/host/SetPush', { token: 'ExponentPushToken[phone1]' }, phone)
      await h.serve('pai/host/SetPush', { token: 'ExponentPushToken[phone2]' }, 'b'.repeat(64))
      expect(JSON.parse(await readFile(join(storage, 'host', 'phones.json'), 'utf-8')).phones).toEqual({ [phone]: 'ExponentPushToken[phone1]', ['b'.repeat(64)]: 'ExponentPushToken[phone2]' })

      const a = await h.createAgent({ name: 'coder', cwd: root })
      // A request for the person's yes nobody reads: pushed to every phone,
      // naming the agent, the computer and the tool, and which chat to open.
      h.send(a.id, 'bash')
      let events = await until(h, 0, (e) => e.kind === 'approval')
      await waitFor(() => pushes.length === 1, 5000)
      expect(pushes[0]!.map((m) => m.to)).toEqual(['ExponentPushToken[phone1]', 'ExponentPushToken[phone2]'])
      expect(pushes[0]![0]).toMatchObject({ title: 'pai', body: 'coder on desk wants to use Bash', data: { agent: a.id, host: 'd'.repeat(64) } })
      expect(JSON.stringify(pushes[0])).not.toContain('rm -rf')
      const ask = events.find((e) => e.kind === 'approval')!
      if (ask.kind !== 'approval') throw new Error()
      // A phone that's gone is dropped.
      gone = 'ExponentPushToken[phone2]'
      h.approve(ask.approvalId, true)
      events = await until(h, ask.seq, (e) => e.kind === 'done')
      await waitFor(() => pushes.length === 2, 5000)
      expect(pushes[1]![0]).toMatchObject({ body: 'coder on desk is done' })
      await waitFor(async () => Object.keys(JSON.parse(await readFile(join(storage, 'host', 'phones.json'), 'utf-8')).phones).length === 1, 5000)

      // The phone reads on past an event in its chat: no push.
      h.send(a.id, 'hi')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      await h.events(events.at(-1)!.seq, 0, h.epoch, a.id)
      // Nor for a turn the person stopped.
      h.send(a.id, 'sleep')
      await until(h, events.at(-1)!.seq, (e) => e.kind === 'user')
      h.stop(a.id)
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      await new Promise((resolve) => setTimeout(resolve, 800))
      expect(pushes).toHaveLength(2)

      // One phone joined again under a new key: still one push.
      await h.serve('pai/host/SetPush', { token: 'ExponentPushToken[phone1]' }, 'c'.repeat(64))
      listed.add('c'.repeat(64))
      h.send(a.id, 'bash')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'approval')
      await waitFor(() => pushes.length === 3, 5000)
      expect(pushes[2]!.map((m) => m.to)).toEqual(['ExponentPushToken[phone1]'])
      const third = events.find((e) => e.kind === 'approval')!
      if (third.kind !== 'approval') throw new Error()
      h.approve(third.approvalId, true)
      events = await until(h, third.seq, (e) => e.kind === 'done')
      await waitFor(() => pushes.length === 4, 5000)

      // A phone the identity no longer lists gets none, and is forgotten.
      listed.delete('c'.repeat(64))
      h.send(a.id, 'hi')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      await new Promise((resolve) => setTimeout(resolve, 800))
      expect(pushes).toHaveLength(4)
      expect(JSON.parse(await readFile(join(storage, 'host', 'phones.json'), 'utf-8')).phones).toEqual({})

      // A phone that turns them off.
      await h.serve('pai/host/SetPush', { token: 'ExponentPushToken[phone1]' }, phone)
      await h.serve('pai/host/SetPush', { token: null }, phone)
      h.send(a.id, 'hi')
      await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      await new Promise((resolve) => setTimeout(resolve, 800))
      expect(pushes).toHaveLength(4)
    } finally {
      await h.close()
      await expo.close()
    }
  }, 60_000)

  it('closing mid-turn keeps the turn\'s session, and says it\'s done', async () => {
    const { host: h, root, storage } = await host()
    const a = await h.createAgent({ name: 'coder', cwd: root })
    h.send(a.id, 'sleep')
    await until(h, 0, (e) => e.kind === 'user')
    await new Promise((resolve) => setTimeout(resolve, 500))
    await h.close()
    const again = new Host({ storage, home: root })
    await again.open()
    try {
      expect(again.agents()[0]!.session).toMatch(/^s-/)
      expect((await again.history(a.id)).at(-1)).toMatchObject({ kind: 'done', ok: false })
    } finally {
      await again.close()
    }
  }, 30_000)

  it('keeps its socket short, and leaves another running host\'s alone', async () => {
    const deep = join(await tempdir('d'), 'a-folder-with-a-long-name'.repeat(4))
    await mkdir(deep, { recursive: true })
    const root = await tempdir('work')
    const one = new Host({ storage: deep, home: root })
    await one.open()
    try {
      expect(Buffer.byteLength(one.socket)).toBeLessThan(108)
      const two = new Host({ storage: deep, home: root })
      await expect(two.open()).rejects.toThrow(/Another pai host is running/)
      await two.close()
      // The first still answers its approver.
      await expect(new Promise((resolve, reject) => { const c = connect(one.socket); c.once('connect', () => { c.destroy(); resolve(true) }); c.once('error', reject) })).resolves.toBe(true)
    } finally {
      await one.close()
    }
  })
})
