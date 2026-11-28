import { execFileSync } from 'node:child_process'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Host } from '../src/host/host.js'
import type { HostEvent } from '../src/host/host.js'
import { GroupIdentity, createIdentity, joinDevice } from '../src/identity/group.js'
import { loadKeyPair } from '../src/store/key-file.js'
import { useTestnet, waitFor } from './helpers.js'

// A stand-in for claude -p: it streams what the real one does. A prompt
// with "bash" asks for permission the way Claude Code does, through the
// --permission-prompt-tool's MCP server from --mcp-config (the host's real
// approver), and says what it was told. "sleep" runs until stopped; "write"
// writes a file; "flags" answers with its arguments.
const FAKE_CLAUDE = `#!/usr/bin/env node
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const args = process.argv.slice(2)
const flag = (f) => args.includes(f) ? args[args.indexOf(f) + 1] : null
const resume = flag('--resume')
let prompt = ''
process.stdin.on('data', (d) => { prompt += d })
process.stdin.on('end', async () => {
  const session = resume ?? 's-' + Math.random().toString(16).slice(2)
  const out = (e) => process.stdout.write(JSON.stringify({ ...e, session_id: session }) + '\\n')
  const say = (text) => { out({ type: 'stream_event', event: { type: 'message_start' } }); out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } }) }
  out({ type: 'system', subtype: 'init' })
  if (prompt.includes('sleep')) return setTimeout(() => {}, 60000)
  if (prompt.includes('flags')) { say(args.join(' ')); out({ type: 'result', subtype: 'success', result: args.join(' '), total_cost_usd: 0.01 }); return }
  if (prompt.includes('write')) fs.writeFileSync('made.txt', 'hello\\n')
  if (prompt.includes('bash')) {
    const input = { command: 'rm -rf build' }
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input }] } })
    const server = JSON.parse(fs.readFileSync(flag('--mcp-config'), 'utf-8')).mcpServers.pai_host
    const mcp = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'inherit'] })
    let buf = ''
    const verdict = await new Promise((resolve) => {
      mcp.stdout.on('data', (d) => {
        buf += d
        for (const line of buf.split('\\n').slice(0, -1)) { const m = JSON.parse(line); if (m.id === 2) resolve(JSON.parse(m.result.content[0].text)) }
        buf = buf.slice(buf.lastIndexOf('\\n') + 1)
      })
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\\n')
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'Bash', input, tool_use_id: 'tu1' } } }) + '\\n')
    })
    mcp.kill()
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: verdict.behavior === 'allow' ? 'removed' : verdict.message, is_error: verdict.behavior !== 'allow' } ] } })
    say(verdict.behavior === 'allow' ? 'I ran it.' : 'I was told no: ' + verdict.message)
  } else say('said: ' + prompt + (resume ? ' (resumed)' : ''))
  out({ type: 'result', subtype: 'success', result: 'ok', total_cost_usd: 0.02 })
})
`

describe('a host', () => {
  const { agent, tempdir, bootstrap } = useTestnet()

  async function host (): Promise<{ host: Host, root: string, storage: string }> {
    const storage = await tempdir('host')
    const root = await tempdir('work')
    const bin = join(storage, 'claude')
    await writeFile(bin, FAKE_CLAUDE)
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
