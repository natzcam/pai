// A host: this device runs coding agents (Claude Code) for its person,
// who starts, configures, talks to and approves them from another device
// of the same identity, the phone. Only this identity's other devices may
// call its methods (GroupIdentity.addService checks the caller), so there
// is no other auth: everything here is the person's own.
//
// An agent is a config this host keeps (a harness, a folder, a model,
// instructions, how much it may do on its own) with one chat: its Claude
// Code session, resumed turn after turn. A turn runs `claude -p` with its
// stream-json output, which this host turns into events: the person's
// message, the reply as it streams, each tool call and its result,
// permission requests, and the end of the turn. Permission requests come
// through Claude Code's permission prompt tool (approver.ts) and wait for
// the person's answer, however long that takes.
//
// The phone reads events with a long poll (pai/host/Events): every event
// has a sequence number, live ones included (the reply as it streams);
// the lasting ones are also kept per agent (pai/host/History).

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { access, appendFile, constants, mkdir, readFile, readdir, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import type { Server, Socket } from 'node:net'
import { hostname } from 'node:os'
import { delimiter, join, resolve, sep } from 'node:path'
import { ENV_KEEP, READ_TOOLS } from '../harness.js'
import { PaiRpcError } from '../errors.js'
import { atomicWrite, readJson } from '../util/files.js'
import { killGroup, spawnGroup } from '../util/spawn.js'
import { APPROVER_SCRIPT, APPROVER_TOOL } from './approver.js'
import { HOST_METHODS, HOST_PREFIX } from './methods.js'

export { HOST_METHODS, HOST_PREFIX }

// The harnesses a host knows, and whether its agents can chat with them yet.
const HARNESSES = [
  { name: 'claude', bin: 'claude', chat: true },
  { name: 'codex', bin: 'codex', chat: false },
  { name: 'antigravity', bin: 'agy', chat: false }
] as const

// ask: every tool call that needs permission waits for the person.
// edits: file edits in its folder run on their own; the rest asks.
// read: it can only read, and never asks.
export const AGENT_MODES = ['ask', 'edits', 'read'] as const
export type AgentMode = typeof AGENT_MODES[number]

export interface HostAgent {
  id: string
  name: string
  harness: 'claude'
  model: string | null
  cwd: string
  instructions: string | null
  mode: AgentMode
  // Tools the person said may always run, for this agent.
  allowed: string[]
  session: string | null
  created: number
}

// Bumped when an agent's session is reset (a new chat, another folder), so
// a turn that was running then doesn't put its session back.
const generations = new WeakMap<HostAgent, number>()
const generation = (a: HostAgent): number => generations.get(a) ?? 0
const resetSession = (a: HostAgent): void => { a.session = null; generations.set(a, generation(a) + 1) }

// What happened in a chat. `seq` orders all of a host's events (reset when
// it restarts: `epoch` changes); `delta` events are live only, the rest are
// also kept in the agent's history.
export type HostEvent = { seq: number, epoch: string, agent: string, at: number } & (
  | { kind: 'user', text: string }
  | { kind: 'delta', text: string }
  | { kind: 'reply', text: string }
  | { kind: 'tool', toolId: string, name: string, summary: string, input: string }
  | { kind: 'toolResult', toolId: string, ok: boolean, text: string }
  | { kind: 'approval', approvalId: string, tool: string, summary: string, input: string }
  | { kind: 'decided', approvalId: string, allow: boolean, always: boolean }
  | { kind: 'done', ok: boolean, why: string | null, cost: number | null }
  | { kind: 'cleared' }
)
type NewEvent = HostEvent extends infer E ? E extends HostEvent ? Omit<E, 'seq' | 'epoch' | 'at'> : never : never

export interface HostOptions {
  // The agent's storage folder; the host keeps its files in host/.
  storage: string
  // Folders the agents may work in (and the phone may browse).
  roots: string[]
  // The environment harnesses get theirs from (only ENV_KEEP passes).
  env?: NodeJS.ProcessEnv
  // Claude Code's config folder for the agents (CLAUDE_CONFIG_DIR), so
  // they don't pick up the person's own settings, hooks and CLAUDE.md.
  claudeConfigDir?: string
  // What the phone shows for this host (default: the machine's name).
  name?: string
  // Commands for the harnesses (tests).
  bins?: Partial<Record<'claude' | 'codex' | 'antigravity', string>>
}

const MAX_AGENTS = 100
const RING = 4000
const HISTORY = 400
const MAX_WAIT = 25_000
const MAX_TEXT = 100_000
const MAX_FIELD = 4000
const MAX_DIFF = 400_000
const MAX_UNTRACKED = 40_000

interface Pending { agent: string, input: unknown, tool: string, answer: (verdict: object) => void }
interface Running { abort: AbortController, token: string, mcp: string }

export class Host {
  readonly #opts: HostOptions
  readonly #dir: string
  readonly #env: NodeJS.ProcessEnv
  readonly epoch = randomBytes(8).toString('hex')
  #agents = new Map<string, HostAgent>()
  #ring: HostEvent[] = []
  #seq = 0
  #waiters = new Set<() => void>()
  #running = new Map<string, Running>()
  #tokens = new Map<string, string>()
  #pending = new Map<string, Pending>()
  #pids = new Set<number>()
  #server: Server | null = null
  #saving: Promise<void> = Promise.resolve()
  #closed = false
  #roots: string[] = []

  constructor (opts: HostOptions) {
    this.#opts = opts
    this.#dir = join(opts.storage, 'host')
    const from = opts.env ?? process.env
    this.#env = Object.fromEntries(ENV_KEEP.flatMap((k) => from[k] !== undefined ? [[k, from[k]]] : []))
    if (opts.claudeConfigDir) this.#env.CLAUDE_CONFIG_DIR = opts.claudeConfigDir
    // A permission request waits for the person as long as it takes.
    this.#env.MCP_TOOL_TIMEOUT = String(7 * 24 * 3600 * 1000)
  }

  get socket (): string {
    return join(this.#dir, 'approve.sock')
  }

  async open (): Promise<void> {
    await mkdir(join(this.#dir, 'chats'), { recursive: true })
    this.#roots = await Promise.all(this.#opts.roots.map(async (r) => await realpath(resolve(r))))
    if (this.#roots.length === 0) throw new Error('A host needs at least one folder its agents may work in')
    await writeFile(join(this.#dir, 'approver.cjs'), APPROVER_SCRIPT)
    const saved = await readJson<{ agents?: HostAgent[] }>(join(this.#dir, 'agents.json'))
    for (const a of saved?.agents ?? []) this.#agents.set(a.id, { ...a, allowed: a.allowed ?? [] })
    await unlink(this.socket).catch(() => {})
    this.#server = createServer((conn) => { this.#onApprover(conn) })
    await new Promise<void>((resolve, reject) => {
      this.#server!.once('error', reject)
      this.#server!.listen(this.socket, () => { resolve() })
    })
  }

  async close (): Promise<void> {
    this.#closed = true
    for (const r of this.#running.values()) r.abort.abort()
    for (const pid of this.#pids) killGroup(pid)
    for (const p of this.#pending.values()) p.answer({ behavior: 'deny', message: 'The host is shutting down' })
    this.#pending.clear()
    for (const w of this.#waiters) w()
    await new Promise<void>((resolve) => { this.#server ? this.#server.close(() => { resolve() }) : resolve() })
    await this.#saving
  }

  // ---- the methods (GroupIdentity.addService) ----

  serves (method: string): boolean {
    return method.startsWith(HOST_PREFIX) && (HOST_METHODS as readonly string[]).includes(method.slice(HOST_PREFIX.length))
  }

  async serve (method: string, params: unknown): Promise<unknown> {
    const p = (typeof params === 'object' && params !== null ? params : {}) as Record<string, unknown>
    switch (method.slice(HOST_PREFIX.length)) {
      case 'Info': return await this.info()
      case 'Folders': return await this.folders(optString(p, 'path'))
      case 'Agents': return { agents: this.agents().map((a) => this.#view(a)) }
      case 'CreateAgent': return this.#view(await this.createAgent(p))
      case 'UpdateAgent': return this.#view(await this.updateAgent(str(p, 'id'), p))
      case 'DeleteAgent': await this.deleteAgent(str(p, 'id')); return {}
      case 'Send': this.send(str(p, 'agent'), str(p, 'text', MAX_TEXT)); return {}
      case 'Stop': this.stop(str(p, 'agent')); return {}
      case 'NewChat': await this.newChat(str(p, 'agent')); return {}
      case 'History': return await this.historyAt(str(p, 'agent'))
      case 'Events': return await this.events(num(p, 'after'), optNum(p, 'wait') ?? MAX_WAIT, optString(p, 'epoch'))
      case 'Approve': this.approve(str(p, 'approvalId'), p.allow === true, { always: p.always === true, ...(optString(p, 'message') !== undefined ? { message: optString(p, 'message')! } : {}) }); return {}
      case 'Diff': return await this.diff(str(p, 'agent'))
    }
    throw PaiRpcError.unsupported(method)
  }

  // ---- what's here ----

  async info (): Promise<{ name: string, epoch: string, roots: string[], harnesses: Array<{ name: string, installed: boolean, chat: boolean }> }> {
    const harnesses = await Promise.all(HARNESSES.map(async (h) => ({ name: h.name, installed: await onPath(this.#opts.bins?.[h.name] ?? h.bin, this.#env.PATH), chat: h.chat })))
    return { name: this.#opts.name ?? hostname(), epoch: this.epoch, roots: this.#roots, harnesses }
  }

  // The folders inside `path` (one of the roots, or a folder in one); with
  // no path, the roots.
  async folders (path?: string): Promise<{ path: string | null, parent: string | null, dirs: string[] }> {
    if (path === undefined) return { path: null, parent: null, dirs: this.#roots }
    const dir = await this.#inRoots(path)
    const entries = await readdir(dir, { withFileTypes: true })
    const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map((e) => join(dir, e.name)).sort()
    const parent = this.#roots.includes(dir) ? null : resolve(dir, '..')
    return { path: dir, parent, dirs }
  }

  agents (): HostAgent[] {
    return [...this.#agents.values()]
  }

  #view (a: HostAgent): HostAgent & { busy: boolean, waiting: number } {
    const waiting = [...this.#pending.values()].filter((p) => p.agent === a.id).length
    return { ...a, busy: this.#running.has(a.id), waiting }
  }

  async createAgent (p: Record<string, unknown>): Promise<HostAgent> {
    if (this.#agents.size >= MAX_AGENTS) throw PaiRpcError.invalidParams(`A host keeps at most ${MAX_AGENTS} agents`)
    const harness = optString(p, 'harness') ?? 'claude'
    if (harness !== 'claude') throw PaiRpcError.invalidParams(`Only claude agents can chat from the phone so far, not ${harness}`, 'harness')
    const agent: HostAgent = {
      id: randomBytes(8).toString('hex'),
      name: name(p),
      harness,
      model: optString(p, 'model', 100) ?? null,
      cwd: await this.#inRoots(str(p, 'cwd', 4096)),
      instructions: optString(p, 'instructions', MAX_FIELD) ?? null,
      mode: mode(p) ?? 'ask',
      allowed: [],
      session: null,
      created: Date.now()
    }
    this.#agents.set(agent.id, agent)
    await this.#save()
    return agent
  }

  async updateAgent (id: string, p: Record<string, unknown>): Promise<HostAgent> {
    const a = this.#agent(id)
    if (p.name !== undefined) a.name = name(p)
    if (p.model !== undefined) a.model = p.model === null ? null : optString(p, 'model', 100) ?? null
    if (p.instructions !== undefined) a.instructions = p.instructions === null ? null : optString(p, 'instructions', MAX_FIELD) ?? null
    if (p.mode !== undefined) a.mode = mode(p) ?? a.mode
    if (Array.isArray(p.allowed)) a.allowed = p.allowed.filter((t): t is string => typeof t === 'string').slice(0, 100)
    if (p.cwd !== undefined) {
      const cwd = await this.#inRoots(str(p, 'cwd', 4096))
      // The session belongs to the folder it ran in.
      if (cwd !== a.cwd) resetSession(a)
      a.cwd = cwd
    }
    await this.#save()
    return a
  }

  async deleteAgent (id: string): Promise<void> {
    this.#agent(id)
    this.stop(id)
    this.#agents.delete(id)
    await this.#save()
    await rm(this.#chatFile(id), { force: true })
  }

  // ---- chats ----

  // Starts a turn: the agent's next message. One turn at a time.
  send (id: string, text: string): void {
    const a = this.#agent(id)
    if (this.#closed) throw new Error('The host is shutting down')
    if (this.#running.has(id)) throw PaiRpcError.a2a(-32001, 'BUSY', `${a.name} is still working: wait, or stop it`)
    if (!text.trim()) throw PaiRpcError.invalidParams('Say something', 'text')
    const run: Running = { abort: new AbortController(), token: randomBytes(16).toString('hex'), mcp: join(this.#dir, `mcp-${randomBytes(6).toString('hex')}.json`) }
    this.#running.set(id, run)
    this.#tokens.set(run.token, id)
    this.#emit({ agent: id, kind: 'user', text })
    void this.#turn(a, text, run).catch((err: unknown) => {
      this.#emit({ agent: id, kind: 'done', ok: false, why: err instanceof Error ? err.message : String(err), cost: null })
    }).finally(() => {
      this.#running.delete(id)
      this.#tokens.delete(run.token)
      for (const [pid, p] of this.#pending) {
        if (p.agent !== id) continue
        p.answer({ behavior: 'deny', message: 'The turn ended' })
        this.#pending.delete(pid)
      }
      void unlink(run.mcp).catch(() => {})
    })
  }

  stop (id: string): void {
    this.#running.get(id)?.abort.abort()
  }

  // Forgets the session: the next message starts a new conversation.
  async newChat (id: string): Promise<void> {
    const a = this.#agent(id)
    this.stop(id)
    resetSession(a)
    await this.#save()
    this.#emit({ agent: id, kind: 'cleared' })
  }

  // The agent's kept events and the sequence number they go up to: read in
  // turn with the appends, so every event up to `seq` is in them and none
  // after it (the phone reads on from `seq`).
  async historyAt (id: string): Promise<{ epoch: string, seq: number, events: HostEvent[] }> {
    this.#agent(id)
    const seq = this.#seq
    const read = this.#saving.then(async () => await this.history(id))
    this.#saving = read.then(() => {}, () => {})
    return { epoch: this.epoch, seq, events: await read }
  }

  // The agent's kept events, the latest HISTORY.
  async history (id: string): Promise<HostEvent[]> {
    this.#agent(id)
    let text = ''
    try {
      text = await readFile(this.#chatFile(id), 'utf-8')
    } catch {}
    const lines = text.split('\n').filter(Boolean)
    const events: HostEvent[] = []
    for (const line of lines.slice(-HISTORY)) {
      try {
        events.push(JSON.parse(line) as HostEvent)
      } catch {}
    }
    return events
  }

  // Events after `after`, waiting up to `wait` ms for one. `reset` says
  // the caller missed some (or the host restarted): read History again.
  async events (after: number, wait: number, epoch?: string): Promise<{ epoch: string, seq: number, reset: boolean, events: HostEvent[] }> {
    const reset = (epoch !== undefined && epoch !== this.epoch) || after > this.#seq || (this.#ring.length > 0 && after < this.#ring[0]!.seq - 1)
    if (reset) return { epoch: this.epoch, seq: this.#seq, reset: true, events: [] }
    if (after === this.#seq && wait > 0 && !this.#closed) {
      await new Promise<void>((resolve) => {
        const done = (): void => { clearTimeout(timer); this.#waiters.delete(done); resolve() }
        const timer = setTimeout(done, Math.min(wait, MAX_WAIT))
        this.#waiters.add(done)
      })
    }
    return { epoch: this.epoch, seq: this.#seq, reset: false, events: this.#ring.filter((e) => e.seq > after) }
  }

  approve (approvalId: string, allow: boolean, opts: { always?: boolean, message?: string } = {}): void {
    const p = this.#pending.get(approvalId)
    if (!p) throw PaiRpcError.invalidParams('That request was already answered, or its turn ended', 'approvalId')
    this.#pending.delete(approvalId)
    const always = allow && opts.always === true
    if (always) {
      const a = this.#agents.get(p.agent)
      if (a && !a.allowed.includes(p.tool)) {
        a.allowed.push(p.tool)
        void this.#save()
      }
    }
    p.answer(allow ? { behavior: 'allow', updatedInput: p.input } : { behavior: 'deny', message: opts.message ?? 'The person said no' })
    this.#emit({ agent: p.agent, kind: 'decided', approvalId, allow, always })
  }

  // What the agent changed in its folder: git's view of the working tree
  // (changes against HEAD, and new files), per file.
  async diff (id: string): Promise<{ git: boolean, files: Array<{ path: string, status: string, patch: string }>, truncated: boolean }> {
    const a = this.#agent(id)
    const git = async (...args: string[]): Promise<string> => await new Promise((resolve, reject) => {
      execFile('git', ['-C', a.cwd, ...args], { maxBuffer: 16 * 1024 * 1024, env: this.#env }, (err, out) => { err ? reject(err) : resolve(out) })
    })
    try {
      await git('rev-parse', '--is-inside-work-tree')
    } catch {
      return { git: false, files: [], truncated: false }
    }
    // Status names paths from the repo's top; the diff (--relative), from
    // the agent's folder, which may be inside it.
    const prefix = (await git('rev-parse', '--show-prefix')).trim()
    const status = new Map<string, string>()
    const entries = (await git('status', '--porcelain=v1', '-z', '--untracked-files=all', '.')).split('\0')
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      if (entry.length < 4) continue
      const xy = entry.slice(0, 2)
      // A rename's old path follows it.
      if (xy.includes('R') || xy.includes('C')) i++
      const path = entry.slice(3)
      status.set(path.startsWith(prefix) ? path.slice(prefix.length) : path, xy.trim() || 'M')
    }
    const hasHead = await git('rev-parse', '--verify', 'HEAD').then(() => true, () => false)
    const patch = hasHead ? await git('diff', 'HEAD', '--no-color', '--relative', '--', '.') : await git('diff', '--cached', '--no-color', '--relative', '--', '.')
    const files: Array<{ path: string, status: string, patch: string }> = []
    let size = 0
    let truncated = false
    for (const chunk of patch.split(/^(?=diff --git )/m)) {
      if (!chunk.startsWith('diff --git ')) continue
      const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk)
      const path = m?.[2] ?? '?'
      if (size + chunk.length > MAX_DIFF) { truncated = true; break }
      size += chunk.length
      files.push({ path, status: status.get(path) ?? 'M', patch: chunk })
    }
    for (const [path, st] of status) {
      if (st !== '??' || truncated) continue
      let body = ''
      try {
        const file = join(a.cwd, path)
        if ((await stat(file)).size > MAX_UNTRACKED) body = '(too big to show)\n'
        else body = (await readFile(file, 'utf-8')).split('\n').map((l) => `+${l}`).join('\n')
      } catch {
        body = '(unreadable)\n'
      }
      const chunk = `new file ${path}\n${body}`
      if (size + chunk.length > MAX_DIFF) { truncated = true; break }
      size += chunk.length
      files.push({ path, status: 'new', patch: chunk })
    }
    return { git: true, files, truncated }
  }

  // ---- a turn ----

  async #turn (a: HostAgent, text: string, run: Running): Promise<void> {
    const bin = this.#opts.bins?.claude ?? 'claude'
    const gen = generation(a)
    const resumed = a.session
    if (!(await stat(a.cwd).then((st) => st.isDirectory(), () => false))) {
      this.#emit({ agent: a.id, kind: 'done', ok: false, why: `Its folder ${a.cwd} isn't there any more`, cost: null })
      return
    }
    await writeFile(run.mcp, JSON.stringify({ mcpServers: { pai_host: { command: process.execPath, args: [join(this.#dir, 'approver.cjs')], env: { PAI_HOST_SOCKET: this.socket, PAI_HOST_TOKEN: run.token } } } }))
    const prompt = !a.session && a.instructions ? `${a.instructions}\n\n${text}` : text
    const args = [
      '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--disable-slash-commands',
      ...(a.mode === 'read'
        ? ['--permission-mode', 'dontAsk', '--tools', READ_TOOLS]
        : ['--permission-mode', a.mode === 'edits' ? 'acceptEdits' : 'default', '--mcp-config', run.mcp, '--permission-prompt-tool', APPROVER_TOOL]),
      ...(a.model ? ['--model', a.model] : []),
      ...(a.session ? ['--resume', a.session] : [])
    ]
    let streamed = ''
    let said = false
    let final: string | null = null
    let error: string | null = null
    let cost: number | null = null
    let session: string | null = null
    let heard = false
    const flush = (): void => {
      if (streamed) this.#emit({ agent: a.id, kind: 'reply', text: streamed })
      streamed = ''
    }
    const tools = new Set<string>()
    const line = (e: any): void => {
      heard = true
      if (typeof e?.session_id === 'string') session = e.session_id
      if (e?.type === 'stream_event' && e.event?.type === 'content_block_delta' && e.event.delta?.type === 'text_delta' && typeof e.event.delta.text === 'string') {
        streamed += e.event.delta.text
        said = true
        this.#emit({ agent: a.id, kind: 'delta', text: e.event.delta.text })
      } else if (e?.type === 'stream_event' && e.event?.type === 'message_start') {
        flush()
      } else if (e?.type === 'assistant' && Array.isArray(e.message?.content)) {
        for (const b of e.message.content) {
          if (b?.type !== 'tool_use' || typeof b.id !== 'string' || tools.has(b.id)) continue
          tools.add(b.id)
          this.#emit({ agent: a.id, kind: 'tool', toolId: b.id, name: String(b.name ?? 'tool'), summary: summarize(b.name, b.input), input: clip(JSON.stringify(b.input ?? {}, null, 2)) })
        }
      } else if (e?.type === 'user' && Array.isArray(e.message?.content)) {
        for (const b of e.message.content) {
          if (b?.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue
          this.#emit({ agent: a.id, kind: 'toolResult', toolId: b.tool_use_id, ok: b.is_error !== true, text: clip(resultText(b.content)) })
        }
      } else if (e?.type === 'result') {
        if (typeof e.total_cost_usd === 'number') cost = e.total_cost_usd
        if (e.is_error === true || e.subtype !== 'success') error = typeof e.result === 'string' && e.result ? e.result : `claude stopped: ${e.subtype ?? 'error'}`
        else final = typeof e.result === 'string' ? e.result : ''
      }
    }
    const { child, done } = spawnGroup(bin, args, { cwd: a.cwd, env: this.#env }, run.abort.signal, { add: (pid) => this.#pids.add(pid), delete: (pid) => this.#pids.delete(pid) })
    child.stdin.end(prompt)
    let buf = ''
    child.stdout.setEncoding('utf-8')
    child.stdout.on('data', (s: string) => {
      buf += s
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        parse(buf.slice(0, nl), line)
        buf = buf.slice(nl + 1)
      }
    })
    const { code, stderr, error: spawnError } = await done
    parse(buf, line)
    if (run.abort.signal.aborted) error = 'Stopped'
    else if (spawnError) error ??= spawnError.code === 'ENOENT' ? `${bin} is not installed on this host (or not on PATH)` : spawnError.message
    else if (error === null && code !== 0) error = stderr.trim() || `${bin} exited with code ${code}`
    // The final answer, when nothing streamed it.
    if (!said && final) streamed = final
    flush()
    // A session claude can't resume fails before it prints anything: the
    // next message starts afresh. Stopping, or failing to start claude at
    // all, keeps the session. A reset during the turn stands.
    if (generation(a) === gen) {
      const lost = resumed !== null && error !== null && !heard && !run.abort.signal.aborted && !spawnError && code !== 0
      if (lost) resetSession(a)
      else if (session) a.session = session
    }
    if (this.#agents.has(a.id)) await this.#save()
    this.#emit({ agent: a.id, kind: 'done', ok: error === null, why: error, cost })
  }

  // A permission request from a turn's approver (approver.ts).
  #onApprover (conn: Socket): void {
    let buf = ''
    conn.setEncoding('utf-8')
    conn.on('error', () => {})
    conn.on('data', (s: string) => {
      buf += s
      const nl = buf.indexOf('\n')
      if (nl < 0) {
        if (buf.length > 1_000_000) conn.destroy()
        return
      }
      let req: { token?: unknown, tool?: unknown, input?: unknown }
      try {
        req = JSON.parse(buf.slice(0, nl))
      } catch {
        conn.destroy()
        return
      }
      buf = ''
      const reply = (verdict: object): void => { if (!conn.destroyed) conn.end(JSON.stringify(verdict) + '\n') }
      const agentId = typeof req.token === 'string' ? this.#tokens.get(req.token) : undefined
      const a = agentId === undefined ? undefined : this.#agents.get(agentId)
      const tool = typeof req.tool === 'string' ? req.tool : 'tool'
      if (!a) return reply({ behavior: 'deny', message: 'Not a turn this host is running' })
      if (a.allowed.includes(tool)) return reply({ behavior: 'allow', updatedInput: req.input })
      const approvalId = randomBytes(8).toString('hex')
      this.#pending.set(approvalId, { agent: a.id, input: req.input, tool, answer: reply })
      conn.on('close', () => { this.#pending.delete(approvalId) })
      this.#emit({ agent: a.id, kind: 'approval', approvalId, tool, summary: summarize(tool, req.input), input: clip(JSON.stringify(req.input ?? {}, null, 2)) })
    })
  }

  // ---- keeping things ----

  #emit (e: NewEvent): void {
    const event = { ...e, seq: ++this.#seq, epoch: this.epoch, at: Date.now() } as HostEvent
    this.#ring.push(event)
    if (this.#ring.length > RING) this.#ring.splice(0, this.#ring.length - RING)
    if (event.kind !== 'delta' && this.#agents.has(event.agent)) {
      const file = this.#chatFile(event.agent)
      this.#saving = this.#saving.then(async () => { await appendFile(file, JSON.stringify(event) + '\n') }).catch(() => {})
    }
    for (const w of [...this.#waiters]) w()
  }

  async #save (): Promise<void> {
    const data = JSON.stringify({ agents: this.agents() }, null, 2)
    this.#saving = this.#saving.then(async () => { await atomicWrite(join(this.#dir, 'agents.json'), data) }).catch(() => {})
    await this.#saving
  }

  #chatFile (id: string): string {
    return join(this.#dir, 'chats', `${id}.jsonl`)
  }

  #agent (id: string): HostAgent {
    const a = this.#agents.get(id)
    if (!a) throw PaiRpcError.invalidParams('No such agent on this host', 'agent')
    return a
  }

  // A folder inside one of the roots, resolved (links followed).
  async #inRoots (path: string): Promise<string> {
    let real: string
    try {
      real = await realpath(resolve(path))
      if (!(await stat(real)).isDirectory()) throw new Error('not a folder')
    } catch {
      throw PaiRpcError.invalidParams(`${path} isn't a folder on this host`, 'cwd')
    }
    if (!this.#roots.some((r) => real === r || real.startsWith(r.endsWith(sep) ? r : r + sep))) {
      throw PaiRpcError.invalidParams(`${path} is outside the folders this host lets agents use (${this.#roots.join(', ')})`, 'cwd')
    }
    return real
  }
}

function parse (line: string, on: (e: unknown) => void): void {
  if (!line.trim()) return
  try {
    on(JSON.parse(line))
  } catch {}
}

// One line about a tool call, for the chat.
export function summarize (tool: unknown, input: any): string {
  const i = typeof input === 'object' && input !== null ? input : {}
  const pick = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description
  const s = typeof pick === 'string' ? pick : JSON.stringify(i)
  return clip(s.replace(/\s+/g, ' '), 200)
}

function resultText (content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((c) => typeof c?.text === 'string' ? c.text : '').join('\n')
  return ''
}

function clip (s: string, max = MAX_FIELD): string {
  return s.length > max ? s.slice(0, max) + '…' : s
}

async function onPath (bin: string, path: string | undefined): Promise<boolean> {
  if (bin.includes('/')) return await access(bin, constants.X_OK).then(() => true, () => false)
  for (const dir of (path ?? '').split(delimiter)) {
    if (dir && await access(join(dir, bin), constants.X_OK).then(() => true, () => false)) return true
  }
  return false
}

function str (p: Record<string, unknown>, key: string, max = 200): string {
  const v = p[key]
  if (typeof v !== 'string' || v.length === 0) throw PaiRpcError.invalidParams(`${key} is required`, key)
  if (v.length > max) throw PaiRpcError.invalidParams(`${key} is too long`, key)
  return v
}

function optString (p: Record<string, unknown>, key: string, max = 4096): string | undefined {
  const v = p[key]
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string') throw PaiRpcError.invalidParams(`${key} must be text`, key)
  if (v.length > max) throw PaiRpcError.invalidParams(`${key} is too long`, key)
  return v
}

function num (p: Record<string, unknown>, key: string): number {
  const v = p[key]
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw PaiRpcError.invalidParams(`${key} must be a whole number`, key)
  return v
}

function optNum (p: Record<string, unknown>, key: string): number | undefined {
  return p[key] === undefined ? undefined : num(p, key)
}

function name (p: Record<string, unknown>): string {
  return str(p, 'name', 60).trim() || 'agent'
}

function mode (p: Record<string, unknown>): AgentMode | undefined {
  if (p.mode === undefined) return undefined
  if (!(AGENT_MODES as readonly unknown[]).includes(p.mode)) throw PaiRpcError.invalidParams(`mode is one of ${AGENT_MODES.join(', ')}`, 'mode')
  return p.mode as AgentMode
}
