import { execFileSync } from 'node:child_process'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Host } from '../src/host/host.js'
import type { FlowTools, HostEvent, HostOptions } from '../src/host/host.js'
import { checkFlow } from '../src/group/flow-guide.js'
import { GroupIdentity, createIdentity, joinDevice } from '../src/identity/group.js'
import { loadKeyPair } from '../src/store/key-file.js'
import { useTestnet, waitFor } from './helpers.js'

// A stand-in for claude -p (see its top comment).
const FAKE_CLAUDE = new URL('./fake-claude.cjs', import.meta.url)
// And for codex app-server.
const FAKE_CODEX = new URL('./fake-codex.cjs', import.meta.url)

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
  const { agent, tempdir, bootstrap } = useTestnet()

  async function host (opts: Partial<HostOptions> = {}): Promise<{ host: Host, root: string, storage: string }> {
    const storage = await tempdir('host')
    const root = await tempdir('work')
    const bins: Record<string, string> = {}
    for (const [name, from] of [['claude', FAKE_CLAUDE], ['codex', FAKE_CODEX]] as const) {
      bins[name] = join(storage, name)
      await writeFile(bins[name], await readFile(from))
      await chmod(bins[name], 0o755)
    }
    const h = new Host({ storage, roots: [root], name: 'desk', bins, ...opts })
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
      expect(info.harnesses.find((x) => x.name === 'claude')).toMatchObject({ installed: true, chat: true })
      await mkdir(join(root, 'app'))
      expect((await h.folders(root)).dirs).toEqual([join(root, 'app')])
      await expect(h.createAgent({ name: 'x', cwd: '/' })).rejects.toThrow(/outside the folders/)
      await expect(h.createAgent({ name: 'x', cwd: root, harness: 'agy' })).rejects.toThrow(/runs one of claude, codex, local/)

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
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: 'I was told no: not today' })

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
      expect(history.filter((e) => e.kind === 'user').map((e) => e.kind === 'user' && e.text)).toEqual(['hi', 'more', 'bash', 'bash', 'bash', 'sleep', 'flags', 'write'])
      await h.newChat(a.id)
      expect(h.agents()[0]!.session).toBeNull()
    } finally {
      await h.close()
    }

    // A restart keeps the agents; the events start over (a new epoch).
    const again = new Host({ storage: (h as any).socket.split('/host/')[0], roots: [root] })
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
      expect((await h.info()).harnesses.find((x) => x.name === 'codex')).toMatchObject({ installed: true, chat: true })
      const a = await h.createAgent({ name: 'cx', harness: 'codex', cwd: root, instructions: 'Be brief.' })
      expect(a).toMatchObject({ harness: 'codex', mode: 'ask', url: null })

      // Instructions start the thread; the reply streams, then stands whole.
      h.send(a.id, 'hi')
      let events = await until(h, 0, (e) => e.kind === 'done')
      expect(events.map((e) => e.kind)).toEqual(['user', 'delta', 'delta', 'reply', 'done'])
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: 'said: Be brief. / hi' })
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

  it('has an agent write a workflow: the guide, the check, and its problems sent back to fix', async () => {
    const flows: FlowTools = {
      group: (ref) => { if (ref !== undefined && ref !== 'team') throw new Error(`No group named ${ref}`); return { id: 'g1', name: 'team' } },
      guide: async () => '## This group\n\nYou are me.\n',
      check: async (_group, spec) => checkFlow(spec)
    }
    const { host: h, root } = await host({ flows })
    try {
      expect((await h.info()).flows).toBe(true)
      const a = await h.createAgent({ name: 'coder', cwd: root })
      expect(() => { h.send(a.id, 'x', { flow: { group: 'other' } }) }).toThrow(/No group named other/)

      // Asked with the guide; its workflow passes and is shown.
      h.send(a.id, 'a review loop', { flow: {} })
      let events = await until(h, 0, (e) => e.kind === 'flow')
      expect(events.find((e) => e.kind === 'user')).toMatchObject({ text: 'a review loop' })
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: expect.stringMatching(/^guided/) })
      expect(events.at(-1)).toMatchObject({ kind: 'flow', group: 'g1', groupName: 'team', spec: { name: 'w', steps: [{ name: 'a' }] }, problems: [], fixing: false })

      // In the same session, a reminder instead of the guide; a workflow
      // with problems goes back to the agent, which fixes it.
      h.send(a.id, 'now write it badly', { flow: { group: 'team' } })
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'flow' && e.problems.length === 0)
      expect(events.find((e) => e.kind === 'reply')).toMatchObject({ text: expect.stringMatching(/^reminded/) })
      const bad = events.find((e) => e.kind === 'flow')!
      expect(bad).toMatchObject({ problems: [expect.stringContaining('"depends"')], fixing: true })
      expect(events.find((e) => e.kind === 'user' && e.auto === true)).toMatchObject({ text: expect.stringContaining('Fix these') })
      expect(events.filter((e) => e.kind === 'done')).toHaveLength(2)
      await until(h, events.at(-1)!.seq - 1, (e) => e.kind === 'done')
      expect(h.agents()[0]!.session).toMatch(/^s-/)

      // Without groups, no workflows.
      const plain = await host()
      try {
        const b = await plain.host.createAgent({ name: 'b', cwd: plain.root })
        expect(() => { plain.host.send(b.id, 'x', { flow: {} }) }).toThrow(/can't read your groups/)
      } finally {
        await plain.host.close()
      }
    } finally {
      await h.close()
    }
  }, 60_000)

  it('notifies through ntfy what needs the person and goes unseen', async () => {
    const notes: Array<{ topic: string, title: string, message: string, priority: number }> = []
    const ntfy = await serve((req, body, res) => {
      if (req.method !== 'POST' || req.url !== '/') { res.statusCode = 404; return res.end() }
      notes.push(JSON.parse(body))
      res.end('{}')
    })
    const { host: h, root, storage } = await host({ notifyAfter: 300 })
    try {
      expect(await h.serve('pai/host/Notify', {})).toEqual({ url: null })
      await expect(h.serve('pai/host/SetNotify', { url: `${ntfy.url}/a/b?x` })).rejects.toThrow(/nothing else/)
      await expect(h.serve('pai/host/SetNotify', { url: 'http://127.0.0.1:1/topic' })).rejects.toThrow(/Couldn't send a test/)
      // A new topic: long and random, tested once.
      const made = await h.serve('pai/host/SetNotify', { server: ntfy.url }) as { url: string }
      expect(made.url).toMatch(new RegExp(`^${ntfy.url}/pai-[A-Za-z0-9]{20,}$`))
      const topic = made.url.split('/').pop()!
      expect(notes).toEqual([expect.objectContaining({ topic, title: 'pai on desk' })])
      expect(JSON.parse(await readFile(join(storage, 'host', 'notify.json'), 'utf-8'))).toEqual({ url: made.url })

      const a = await h.createAgent({ name: 'coder', cwd: root })
      // A request for the person's yes nobody reads: a notification.
      h.send(a.id, 'bash')
      let events = await until(h, 0, (e) => e.kind === 'approval')
      await waitFor(() => notes.length === 2, 5000)
      expect(notes[1]).toMatchObject({ topic, title: 'coder needs your yes', message: expect.stringContaining('Bash'), priority: 4 })
      expect(JSON.stringify(notes[1])).not.toContain('rm -rf')
      const ask = events.find((e) => e.kind === 'approval')!
      if (ask.kind !== 'approval') throw new Error()
      h.approve(ask.approvalId, true)
      events = await until(h, ask.seq, (e) => e.kind === 'done')
      await waitFor(() => notes.length === 3, 5000)
      expect(notes[2]).toMatchObject({ title: 'coder is done' })

      // The phone reads on past an event in its chat: no notification.
      h.send(a.id, 'hi')
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      await h.events(events.at(-1)!.seq, 0, h.epoch, a.id)
      // Nor for a turn the person stopped.
      h.send(a.id, 'sleep')
      await until(h, events.at(-1)!.seq, (e) => e.kind === 'user')
      h.stop(a.id)
      events = await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      await new Promise((resolve) => setTimeout(resolve, 800))
      expect(notes).toHaveLength(3)

      // Off.
      expect(await h.serve('pai/host/SetNotify', { url: null })).toEqual({ url: null })
      h.send(a.id, 'hi')
      await until(h, events.at(-1)!.seq, (e) => e.kind === 'done')
      await new Promise((resolve) => setTimeout(resolve, 800))
      expect(notes).toHaveLength(3)
    } finally {
      await h.close()
      await ntfy.close()
    }
  }, 60_000)

  it('keeps its socket short, and leaves another running host\'s alone', async () => {
    const deep = join(await tempdir('d'), 'a-folder-with-a-long-name'.repeat(4))
    await mkdir(deep, { recursive: true })
    const root = await tempdir('work')
    const one = new Host({ storage: deep, roots: [root] })
    await one.open()
    try {
      expect(Buffer.byteLength(one.socket)).toBeLessThan(108)
      const two = new Host({ storage: deep, roots: [root] })
      await expect(two.open()).rejects.toThrow(/Another pai host is running/)
      await two.close()
      // The first still answers its approver.
      await expect(new Promise((resolve, reject) => { const c = connect(one.socket); c.once('connect', () => { c.destroy(); resolve(true) }); c.once('error', reject) })).resolves.toBe(true)
    } finally {
      await one.close()
    }
  })

  it('answers only this identity\'s other devices', async () => {
    const storage = await tempdir('desk')
    const keyPair = await loadKeyPair(storage)
    const keys = await createIdentity({ storage, keyPair, name: 'me' })
    const identity = new GroupIdentity({ storage, keys, groups: [] })
    const root = await tempdir('work')
    const h = new Host({ storage, roots: [root], name: 'desk' })
    await h.open()
    identity.addService(h)
    try {
      await agent('desk', { storage, identity })
      const { code } = await identity.inviteDevice()
      const phoneDir = await tempdir('phone')
      const phoneKeys = await joinDevice({ storage: phoneDir, keyPair: await loadKeyPair(phoneDir), code, name: 'phone', bootstrap: bootstrap(), timeout: 20_000 })
      const phone = new GroupIdentity({ storage: phoneDir, keys: phoneKeys, groups: [] })
      await agent('phone', { storage: phoneDir, identity: phone })
      await waitFor(() => phone.ownDevices().length === 1, 20_000)
      const device = phone.ownDevices()[0]!
      expect(device).toBe(identity.device)
      expect(await phone.requestOwn(device, 'pai/host/Info', {})).toMatchObject({ name: 'desk', roots: [expect.any(String)] })
      const made = await phone.requestOwn(device, 'pai/host/CreateAgent', { name: 'coder', cwd: root }) as { id: string }
      expect(await phone.requestOwn(device, 'pai/host/Agents', {})).toMatchObject({ agents: [{ id: made.id, name: 'coder', busy: false }] })

      // Anyone else (a device it doesn't list) is refused before the host sees it.
      expect(identity.serves('pai/host/Agents')).toBe(true)
      await expect(identity.serve('pai/host/Agents', {}, 'ab'.repeat(32))).rejects.toThrow(/Only another device of this identity/)
    } finally {
      await h.close()
    }
  }, 90_000)
})
