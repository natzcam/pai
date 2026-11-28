import { execFileSync } from 'node:child_process'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Host } from '../src/host/host.js'
import type { HostEvent } from '../src/host/host.js'
import { GroupIdentity, createIdentity, joinDevice } from '../src/identity/group.js'
import { loadKeyPair } from '../src/store/key-file.js'
import { useTestnet, waitFor } from './helpers.js'

// A stand-in for claude -p (see its top comment).
const FAKE_CLAUDE = new URL('./fake-claude.cjs', import.meta.url)

describe('a host', () => {
  const { agent, tempdir, bootstrap } = useTestnet()

  async function host (): Promise<{ host: Host, root: string, storage: string }> {
    const storage = await tempdir('host')
    const root = await tempdir('work')
    const bin = join(storage, 'claude')
    await writeFile(bin, await readFile(FAKE_CLAUDE))
    await chmod(bin, 0o755)
    const h = new Host({ storage, roots: [root], name: 'desk', bins: { claude: bin } })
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
      await expect(h.createAgent({ name: 'x', cwd: root, harness: 'codex' })).rejects.toThrow(/Only claude/)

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
