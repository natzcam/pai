// A host: this device runs agents for its person, who starts, configures,
// talks to and approves them from another device of the same identity,
// the phone. Only this identity's other devices may call its methods
// (GroupIdentity.addService checks the caller), so there is no other auth:
// everything here is the person's own.
//
// An agent is a config this host keeps (a harness, a folder, a model,
// instructions, how much it may do on its own) with one chat: Claude
// Code's session or Codex's thread, resumed turn after turn, or, for a
// local model, the chat's own history. Each harness has a driver
// (claude.ts, codex.ts, local.ts) that runs a turn and turns what it does
// into events: the person's message, the reply as it streams, each tool
// call and its result, permission requests, and the end of the turn.
// Permission requests wait for the person's answer, however long that
// takes.
//
// The phone reads events with a long poll (pai/host/Events): every event
// has a sequence number, live ones included (the reply as it streams);
// the lasting ones are also kept per agent (pai/host/History). Reading
// on from an event tells the host the phone has seen it; one that needs
// the person and goes unseen gets a notification (notify.ts).
//
// An agent can also write a workflow for one of the identity's groups:
// a message sent with `flow` gets pai's workflow format and the group's
// members, and the workflow in the reply is checked as `pai flow check`
// would and shown to the person (a `flow` event) to start from the phone.
// One with problems goes back to the agent to fix, a few times.

import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { access, appendFile, constants, mkdir, readFile, readdir, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import type { Server, Socket } from 'node:net'
import { hostname, tmpdir } from 'node:os'
import { delimiter, join, resolve, sep } from 'node:path'
import { ENV_KEEP } from '../harness.js'
import { PaiRpcError } from '../errors.js'
import { FLOW_SPEC } from '../group/flow-guide.js'
import { atomicWrite, readJson } from '../util/files.js'
import { killGroup } from '../util/spawn.js'
import { APPROVER_SCRIPT } from './approver.js'
import { claudeTurn } from './claude.js'
import { codexTurn } from './codex.js'
import { localServers, localTurn, localUrl } from './local.js'
import { HOST_METHODS, HOST_PREFIX } from './methods.js'
import { NTFY, newTopic, publish, topicUrl } from './notify.js'
import type { Note } from './notify.js'
import { AGENT_HARNESSES, AGENT_MODES, MAX_FIELD, clip, summarize } from './turn.js'
import type { AgentHarness, AgentMode, HostAgent, TurnContext, TurnResult, Verdict } from './turn.js'

export { AGENT_HARNESSES, AGENT_MODES, HOST_METHODS, HOST_PREFIX, summarize }
export type { AgentHarness, AgentMode, HostAgent }

// The harnesses a host knows, and whether its agents can chat with them yet.
const HARNESSES = [
  { name: 'claude', bin: 'claude', chat: true },
  { name: 'codex', bin: 'codex', chat: true },
  { name: 'local', bin: null, chat: true },
  { name: 'antigravity', bin: 'agy', chat: false }
] as const

const DRIVERS: Record<AgentHarness, (ctx: TurnContext) => Promise<TurnResult>> = { claude: claudeTurn, codex: codexTurn, local: localTurn }

// Bumped when an agent's session is reset (a new chat, another folder), so
// a turn that was running then doesn't put its session back.
const generations = new WeakMap<HostAgent, number>()
const generation = (a: HostAgent): number => generations.get(a) ?? 0
const resetSession = (a: HostAgent): void => { a.session = null; generations.set(a, generation(a) + 1) }

// What happened in a chat. `seq` orders all of a host's events (reset when
// it restarts: `epoch` changes); `delta` events are live only, the rest are
// also kept in the agent's history. A `user` event that's `auto` is the
// host's own message to the agent (a workflow's problems to fix).
export type HostEvent = { seq: number, epoch: string, agent: string, at: number } & (
  | { kind: 'user', text: string, auto?: true }
  | { kind: 'delta', text: string }
  | { kind: 'reply', text: string }
  | { kind: 'tool', toolId: string, name: string, summary: string, input: string }
  | { kind: 'toolResult', toolId: string, ok: boolean, text: string }
  | { kind: 'approval', approvalId: string, tool: string, summary: string, input: string }
  | { kind: 'decided', approvalId: string, allow: boolean, always: boolean }
  | { kind: 'done', ok: boolean, why: string | null, cost: number | null }
  | { kind: 'cleared' }
  | { kind: 'flow', group: string, groupName: string, spec: unknown, problems: string[], warnings: string[], fixing: boolean }
)
type NewEvent = HostEvent extends infer E ? E extends HostEvent ? Omit<E, 'seq' | 'epoch' | 'at'> : never : never

// What the host needs of the identity's groups to help write a workflow
// (the daemon gives it): a group by name or id (default: the default
// group), its guide (the format's group part: roles, members, policy), and
// `pai flow check`'s findings for a workflow in it.
export interface FlowTools {
  group (ref?: string): { id: string, name: string }
  guide (group: string): Promise<string>
  check (group: string, spec: unknown): Promise<{ problems: string[], warnings: string[] }>
}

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
  // The identity's groups, for writing workflows (none: agents can't).
  flows?: FlowTools
  // How long an event that needs the person waits to be seen before it's
  // a notification (default 15 s).
  notifyAfter?: number
  // Commands for the harnesses (tests).
  bins?: Partial<Record<'claude' | 'codex' | 'antigravity', string>>
}

const MAX_AGENTS = 100
const RING = 4000
const HISTORY = 400
const MAX_WAIT = 25_000
const MAX_TEXT = 100_000
const MAX_DIFF = 400_000
const MAX_UNTRACKED = 40_000
const NOTIFY_AFTER = 15_000
// A workflow with problems goes back to its writer this many times.
const MAX_FIXES = 2
const MAX_BLOCK = 256 * 1024

interface Pending { agent: string, tool: string, resolve: (v: Verdict) => void }
interface Running { abort: AbortController, token: string, mcp: string }
// A chat turn that's writing a workflow: for which group, and how many
// times its problems went back to the agent.
interface Writing { group: string, name: string, fixes: number }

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
  // Where notifications go (an ntfy topic), if anywhere.
  #notify: string | null = null
  // Per agent, the last event the phone has read on from.
  #seen = new Map<string, number>()
  #timers = new Set<NodeJS.Timeout>()
  // Per agent, the session (and group) that has the workflow guide.
  #guided = new Map<string, { session: string, group: string }>()
  // Agents whose new chat waits for the running turn to end, so nothing
  // of that turn comes after it.
  #clearing = new Set<string>()

  constructor (opts: HostOptions) {
    this.#opts = opts
    this.#dir = join(opts.storage, 'host')
    const from = opts.env ?? process.env
    this.#env = Object.fromEntries(ENV_KEEP.flatMap((k) => from[k] !== undefined ? [[k, from[k]]] : []))
    if (opts.claudeConfigDir) this.#env.CLAUDE_CONFIG_DIR = opts.claudeConfigDir
    // A permission request waits for the person as long as it takes.
    this.#env.MCP_TOOL_TIMEOUT = String(7 * 24 * 3600 * 1000)
  }

  // In its folder, unless that path is too long for a socket (about 107
  // bytes): then in the temp folder, named for the folder.
  get socket (): string {
    const here = join(this.#dir, 'approve.sock')
    if (Buffer.byteLength(here) <= 100) return here
    return join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), `pai-host-${createHash('sha256').update(this.#dir).digest('hex').slice(0, 16)}.sock`)
  }

  get #name (): string {
    return this.#opts.name ?? hostname()
  }

  async open (): Promise<void> {
    await mkdir(join(this.#dir, 'chats'), { recursive: true })
    this.#roots = await Promise.all(this.#opts.roots.map(async (r) => await realpath(resolve(r))))
    if (this.#roots.length === 0) throw new Error('A host needs at least one folder its agents may work in')
    await writeFile(join(this.#dir, 'approver.cjs'), APPROVER_SCRIPT)
    const saved = await readJson<{ agents?: HostAgent[] }>(join(this.#dir, 'agents.json'))
    for (const a of saved?.agents ?? []) this.#agents.set(a.id, { ...a, url: a.url ?? null, allowed: a.allowed ?? [] })
    this.#notify = (await readJson<{ url?: string | null }>(join(this.#dir, 'notify.json')))?.url ?? null
    // Another host on this storage still answering: its socket stays.
    if (await answers(this.socket)) throw new Error('Another pai host is running on this agent\'s storage')
    await unlink(this.socket).catch(() => {})
    this.#server = createServer((conn) => { this.#onApprover(conn) })
    await new Promise<void>((resolve, reject) => {
      this.#server!.once('error', reject)
      this.#server!.listen(this.socket, () => { resolve() })
    })
  }

  async close (): Promise<void> {
    this.#closed = true
    for (const t of this.#timers) clearTimeout(t)
    this.#timers.clear()
    for (const r of this.#running.values()) r.abort.abort()
    for (const pid of this.#pids) killGroup(pid)
    for (const p of this.#pending.values()) p.resolve({ allow: false, message: 'The host is shutting down' })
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
      case 'Models': return await this.models(optString(p, 'url', 2048))
      case 'Agents': return { agents: this.agents().map((a) => this.#view(a)) }
      case 'CreateAgent': return this.#view(await this.createAgent(p))
      case 'UpdateAgent': return this.#view(await this.updateAgent(str(p, 'id'), p))
      case 'DeleteAgent': await this.deleteAgent(str(p, 'id')); return {}
      case 'Send': this.send(str(p, 'agent'), str(p, 'text', MAX_TEXT), { ...(p.flow !== undefined ? { flow: flowParam(p.flow) } : {}) }); return {}
      case 'Stop': this.stop(str(p, 'agent')); return {}
      case 'NewChat': await this.newChat(str(p, 'agent')); return {}
      case 'History': return await this.historyAt(str(p, 'agent'))
      case 'Events': return await this.events(num(p, 'after'), optNum(p, 'wait') ?? MAX_WAIT, optString(p, 'epoch'), optString(p, 'watching'))
      case 'Approve': this.approve(str(p, 'approvalId'), p.allow === true, { always: p.always === true, ...(optString(p, 'message') !== undefined ? { message: optString(p, 'message')! } : {}) }); return {}
      case 'Diff': return await this.diff(str(p, 'agent'))
      case 'Notify': return { url: this.#notify }
      case 'SetNotify': return { url: await this.setNotify(p.url === null ? null : optString(p, 'url', 2048), optString(p, 'server', 2048)) }
    }
    throw PaiRpcError.unsupported(method)
  }

  // ---- what's here ----

  async info (): Promise<{ name: string, epoch: string, roots: string[], harnesses: Array<{ name: string, installed: boolean, chat: boolean }>, flows: boolean }> {
    const harnesses = await Promise.all(HARNESSES.map(async (h) => ({ name: h.name, installed: h.bin === null || await onPath(this.#opts.bins?.[h.name] ?? h.bin, this.#env.PATH), chat: h.chat })))
    return { name: this.#name, epoch: this.epoch, roots: this.#roots, harnesses, flows: this.#opts.flows !== undefined }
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

  // The local model servers that are up here (and `url`'s), with their models.
  async models (url?: string): Promise<{ servers: Array<{ name: string, url: string, up: boolean, models: string[] }> }> {
    return { servers: await localServers(url === undefined ? [] : [asLocalUrl(url)]) }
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
    if (!(AGENT_HARNESSES as readonly string[]).includes(harness)) throw PaiRpcError.invalidParams(`An agent here runs one of ${AGENT_HARNESSES.join(', ')}, not ${harness}`, 'harness')
    const local = harness === 'local'
    const model = optString(p, 'model', 200) ?? null
    if (local && model === null) throw PaiRpcError.invalidParams('A local agent needs a model', 'model')
    const agent: HostAgent = {
      id: randomBytes(8).toString('hex'),
      name: name(p),
      harness: harness as AgentHarness,
      model,
      // A local model works in no folder.
      cwd: local ? this.#roots[0]! : await this.#inRoots(str(p, 'cwd', 4096)),
      url: local ? asLocalUrl(str(p, 'url', 2048)) : null,
      instructions: optString(p, 'instructions', MAX_FIELD) ?? null,
      mode: local ? 'read' : mode(p) ?? 'ask',
      allowed: [],
      session: null,
      created: Date.now()
    }
    this.#agents.set(agent.id, agent)
    await this.#save()
    return agent
  }

  // Every change is checked before any is made.
  async updateAgent (id: string, p: Record<string, unknown>): Promise<HostAgent> {
    const a = this.#agent(id)
    const local = a.harness === 'local'
    const change: Partial<HostAgent> = {}
    if (p.name !== undefined) change.name = name(p)
    if (p.model !== undefined) {
      const model = p.model === null ? null : optString(p, 'model', 200) ?? null
      if (local && model === null) throw PaiRpcError.invalidParams('A local agent needs a model', 'model')
      change.model = model
    }
    if (p.instructions !== undefined) change.instructions = p.instructions === null ? null : optString(p, 'instructions', MAX_FIELD) ?? null
    if (p.mode !== undefined && !local) change.mode = mode(p) ?? a.mode
    if (Array.isArray(p.allowed)) change.allowed = p.allowed.filter((t): t is string => typeof t === 'string').slice(0, 100)
    if (p.url !== undefined && local) change.url = asLocalUrl(str(p, 'url', 2048))
    if (p.cwd !== undefined && !local) change.cwd = await this.#inRoots(str(p, 'cwd', 4096))
    // The session belongs to the folder it ran in.
    if (change.cwd !== undefined && change.cwd !== a.cwd) resetSession(a)
    Object.assign(a, change)
    await this.#save()
    return a
  }

  async deleteAgent (id: string): Promise<void> {
    this.#agent(id)
    this.stop(id)
    this.#agents.delete(id)
    this.#guided.delete(id)
    this.#seen.delete(id)
    await this.#save()
    await rm(this.#chatFile(id), { force: true })
  }

  // ---- chats ----

  // Starts a turn: the agent's next message. One turn at a time. With
  // `flow`, the message asks for a workflow in that group (default: the
  // default group).
  send (id: string, text: string, opts: { flow?: { group?: string } } = {}): void {
    const a = this.#agent(id)
    if (this.#closed) throw new Error('The host is shutting down')
    if (this.#running.has(id)) throw PaiRpcError.a2a(-32001, 'BUSY', `${a.name} is still working: wait, or stop it`)
    if (!text.trim()) throw PaiRpcError.invalidParams('Say something', 'text')
    let writing: Writing | null = null
    if (opts.flow) {
      if (!this.#opts.flows) throw PaiRpcError.invalidParams('This host can\'t read your groups, so its agents can\'t write workflows', 'flow')
      let g: { id: string, name: string }
      try {
        g = this.#opts.flows.group(opts.flow.group)
      } catch (err) {
        throw PaiRpcError.invalidParams((err as Error).message, 'flow')
      }
      writing = { group: g.id, name: g.name, fixes: 0 }
    }
    this.#start(a, text, writing, false)
  }

  #start (a: HostAgent, text: string, writing: Writing | null, auto: boolean): void {
    const run: Running = { abort: new AbortController(), token: randomBytes(16).toString('hex'), mcp: join(this.#dir, `mcp-${randomBytes(6).toString('hex')}.json`) }
    this.#running.set(a.id, run)
    this.#tokens.set(run.token, a.id)
    const user = this.#emit({ agent: a.id, kind: 'user', text, ...(auto ? { auto: true as const } : {}) })
    void (async () => {
      let end: { error: string | null, cost: number | null }
      let next: { text: string, writing: Writing } | null = null
      try {
        const said = writing ? await this.#flowPrompt(a, text, writing, auto) : text
        const replies: string[] = []
        end = await this.#turn(a, said, run, user.seq, replies)
        if (writing && this.#agents.has(a.id)) {
          if (a.session) this.#guided.set(a.id, { session: a.session, group: writing.group })
          if (end.error === null && !run.abort.signal.aborted) next = await this.#draft(a, writing, replies)
        }
      } catch (err) {
        end = { error: err instanceof Error ? err.message : String(err), cost: null }
      }
      // Over before it says so: whoever reads "done" can send at once.
      this.#running.delete(a.id)
      this.#tokens.delete(run.token)
      for (const [pid, p] of this.#pending) {
        if (p.agent !== a.id) continue
        p.resolve({ allow: false, message: 'The turn ended' })
        this.#pending.delete(pid)
      }
      void unlink(run.mcp).catch(() => {})
      this.#emit({ agent: a.id, kind: 'done', ok: end.error === null, why: end.error, cost: end.cost })
      if (this.#clearing.delete(a.id)) {
        this.#emit({ agent: a.id, kind: 'cleared' })
        return
      }
      // A workflow with problems goes back to its writer, unless the
      // person has said something since.
      if (next && !this.#closed && this.#agents.get(a.id) === a && !this.#running.has(a.id)) this.#start(a, next.text, next.writing, true)
    })()
  }

  stop (id: string): void {
    this.#running.get(id)?.abort.abort()
  }

  // Forgets the session: the next message starts a new conversation.
  async newChat (id: string): Promise<void> {
    const a = this.#agent(id)
    this.stop(id)
    resetSession(a)
    this.#guided.delete(id)
    await this.#save()
    if (this.#running.has(id)) this.#clearing.add(id)
    else this.#emit({ agent: id, kind: 'cleared' })
  }

  // The agent's kept events and the sequence number they go up to: read in
  // turn with the appends, so every event up to `seq` is in them and none
  // after it (the phone reads on from `seq`, and has seen these).
  async historyAt (id: string): Promise<{ epoch: string, seq: number, events: HostEvent[] }> {
    this.#agent(id)
    const seq = this.#seq
    const read = this.#saving.then(async () => await this.history(id))
    this.#saving = read.then(() => {}, () => {})
    const events = await read
    this.#saw(id, seq)
    return { epoch: this.epoch, seq, events }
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
  // `watching`: the agent whose chat the caller shows, which has now seen
  // everything up to `after`.
  async events (after: number, wait: number, epoch?: string, watching?: string): Promise<{ epoch: string, seq: number, reset: boolean, events: HostEvent[] }> {
    const reset = (epoch !== undefined && epoch !== this.epoch) || after > this.#seq || (this.#ring.length > 0 && after < this.#ring[0]!.seq - 1)
    if (reset) return { epoch: this.epoch, seq: this.#seq, reset: true, events: [] }
    if (watching !== undefined && epoch === this.epoch) this.#saw(watching, after)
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
    p.resolve(allow ? { allow: true } : { allow: false, message: opts.message ?? 'The person said no' })
    this.#emit({ agent: p.agent, kind: 'decided', approvalId, allow, always })
  }

  // What the agent changed in its folder: git's view of the working tree
  // (changes against HEAD, and new files), per file.
  async diff (id: string): Promise<{ git: boolean, files: Array<{ path: string, status: string, patch: string }>, truncated: boolean }> {
    const a = this.#agent(id)
    if (a.harness === 'local') throw PaiRpcError.invalidParams('A local model works in no folder', 'agent')
    const git = async (...args: string[]): Promise<string> => await new Promise((resolve, reject) => {
      execFile('git', ['-C', a.cwd, '-c', 'core.quotePath=false', ...args], { maxBuffer: 16 * 1024 * 1024, env: this.#env }, (err, out) => { err ? reject(err) : resolve(out) })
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

  // ---- notifications ----

  // Where notifications go: `url`, an ntfy topic; null, nowhere; neither,
  // a new topic on `server` (default ntfy.sh). A test note goes there
  // first, so a topic that can't be reached isn't kept.
  async setNotify (url: string | null | undefined, server?: string): Promise<string | null> {
    let to: string | null
    try {
      to = url === null ? null : url !== undefined ? topicUrl(url).url : newTopic(server ?? NTFY)
    } catch (err) {
      throw PaiRpcError.invalidParams((err as Error).message, 'url')
    }
    if (to !== null) {
      try {
        await publish(to, { title: `pai on ${this.#name}`, message: 'Your agents here will tell you on this topic when they need you or are done.', tags: ['white_check_mark'], priority: 3 })
      } catch (err) {
        throw PaiRpcError.invalidParams(`Couldn't send a test notification to ${to}: ${(err as Error).message}`, 'url')
      }
    }
    this.#notify = to
    const data = JSON.stringify({ url: to })
    this.#saving = this.#saving.then(async () => { await atomicWrite(join(this.#dir, 'notify.json'), data) }).catch(() => {})
    await this.#saving
    return to
  }

  #saw (agent: string, seq: number): void {
    if (seq > (this.#seen.get(agent) ?? 0)) this.#seen.set(agent, seq)
  }

  // An event that needs the person (a request for their yes, the end of a
  // turn they didn't stop) becomes a notification unless the phone has
  // read on past it by then.
  #notable (e: HostEvent): void {
    if (this.#notify === null || this.#closed) return
    if (e.kind !== 'approval' && !(e.kind === 'done' && e.why !== 'Stopped')) return
    const timer = setTimeout(() => {
      this.#timers.delete(timer)
      void this.#push(e).catch(() => {})
    }, this.#opts.notifyAfter ?? NOTIFY_AFTER)
    timer.unref()
    this.#timers.add(timer)
  }

  async #push (e: HostEvent): Promise<void> {
    const to = this.#notify
    const a = this.#agents.get(e.agent)
    if (to === null || !a || (this.#seen.get(e.agent) ?? 0) >= e.seq) return
    let note: Note
    if (e.kind === 'approval') {
      // Answered meanwhile, or its turn is over.
      if (!this.#pending.has(e.approvalId)) return
      note = { title: `${a.name} needs your yes`, message: `It wants to use ${e.tool}, on ${this.#name}. Open pai to answer.`, tags: ['raised_hand'], priority: 4 }
    } else if (e.kind === 'done') {
      // Another turn has started since (the host's own, or the person's).
      if (this.#running.has(e.agent)) return
      note = e.ok
        ? { title: `${a.name} is done`, message: `On ${this.#name}. Open pai to read what it said.`, tags: ['white_check_mark'], priority: 3 }
        : { title: `${a.name} stopped`, message: `It failed, on ${this.#name}. Open pai to see why.`, tags: ['warning'], priority: 3 }
    } else return
    await publish(to, note)
  }

  // ---- writing a workflow ----

  // The turn's message: with the format and the group's guide, unless the
  // agent's session already has them; a fix request (auto) goes as it is.
  async #flowPrompt (a: HostAgent, text: string, w: Writing, auto: boolean): Promise<string> {
    // A fix goes as it is to a session that has the guide; a local
    // model's conversation keeps only what was said, so it gets it again.
    if (auto && a.session !== null) return text
    const guided = this.#guided.get(a.id)
    if (a.session !== null && guided?.session === a.session && guided.group === w.group) {
      return `(About the workflow for ${w.name}: whenever it changes, reply with the whole of it in a pai-flow block.)\n\n${text}`
    }
    const group = await this.#opts.flows!.guide(w.group)
    return `${FLOW_SPEC}\n${group}\n${FLOW_TASK}\n\n${auto ? text : `What they want:\n\n${text}`}`
  }

  // The workflow in a turn's replies, if any, checked and shown to the
  // person; with problems, the message that sends it back to the agent.
  async #draft (a: HostAgent, w: Writing, replies: string[]): Promise<{ text: string, writing: Writing } | null> {
    const block = lastFlowBlock(replies.join('\n\n'))
    if (block === null) return null
    let spec: unknown = null
    let problems: string[] = []
    let warnings: string[] = []
    if (block.length > MAX_BLOCK) problems = ['It\'s far bigger than a workflow can be']
    else {
      try {
        spec = JSON.parse(block)
      } catch (err) {
        problems = [`It isn't valid JSON: ${(err as Error).message}`]
      }
    }
    if (spec !== null) ({ problems, warnings } = await this.#opts.flows!.check(w.group, spec))
    const fixing = problems.length > 0 && w.fixes < MAX_FIXES
    this.#emit({ agent: a.id, kind: 'flow', group: w.group, groupName: w.name, spec, problems, warnings, fixing })
    if (!fixing) return null
    const text = `pai checked the workflow and found:\n${problems.map((p) => `- ${p}`).join('\n')}\n\nFix these, and reply with the whole workflow again in a pai-flow block.`
    return { text, writing: { ...w, fixes: w.fixes + 1 } }
  }

  // ---- a turn ----

  // Runs the turn; the caller says it's done.
  async #turn (a: HostAgent, text: string, run: Running, userSeq: number, replies: string[]): Promise<{ error: string | null, cost: number | null }> {
    const gen = generation(a)
    if (!(await stat(a.cwd).then((st) => st.isDirectory(), () => false))) return { error: `Its folder ${a.cwd} isn't there any more`, cost: null }
    const ctx: TurnContext = {
      agent: { ...a, allowed: [...a.allowed] },
      text,
      bin: a.harness === 'local' ? '' : this.#opts.bins?.[a.harness] ?? a.harness,
      env: this.#env,
      signal: run.abort.signal,
      pids: { add: (pid) => this.#pids.add(pid), delete: (pid) => this.#pids.delete(pid) },
      emit: (e) => {
        if (e.kind === 'reply') replies.push(e.text)
        this.#emit({ agent: a.id, ...e })
      },
      ask: async (tool, input) => await this.#ask(a.id, tool, input),
      history: async () => await this.#conversation(a.id, userSeq),
      approver: { mcp: run.mcp, script: join(this.#dir, 'approver.cjs'), socket: this.socket, token: run.token }
    }
    const r = await DRIVERS[a.harness](ctx)
    // A reset during the turn stands.
    if (generation(a) === gen) {
      if (r.lost) resetSession(a)
      else if (r.session) a.session = r.session
    }
    if (this.#agents.has(a.id)) await this.#save()
    return { error: r.error, cost: r.cost }
  }

  // The chat so far as messages, since its last new chat and before the
  // event `before` (this turn's message).
  async #conversation (id: string, before: number): Promise<Array<{ role: 'user' | 'assistant', content: string }>> {
    await this.#saving
    const events = await this.history(id)
    let from = events.length
    while (from > 0 && events[from - 1]!.kind !== 'cleared') from--
    const out: Array<{ role: 'user' | 'assistant', content: string }> = []
    for (const e of events.slice(from)) {
      if (e.epoch === this.epoch && e.seq >= before) break
      if (e.kind !== 'user' && e.kind !== 'reply') continue
      const role = e.kind === 'user' ? 'user' : 'assistant'
      const content = e.text
      const last = out.at(-1)
      if (last?.role === role) last.content += `\n\n${content}`
      else out.push({ role, content })
    }
    return out
  }

  // Asks the person whether `tool` may run, and waits. `gone` registers
  // what to do if the asker goes away first.
  async #ask (agent: string, tool: string, input: unknown, gone?: (cancel: () => void) => void): Promise<Verdict> {
    const a = this.#agents.get(agent)
    if (!a || this.#closed) return { allow: false, message: 'Not a turn this host is running' }
    if (a.allowed.includes(tool)) return { allow: true }
    return await new Promise<Verdict>((resolve) => {
      const approvalId = randomBytes(8).toString('hex')
      this.#pending.set(approvalId, { agent, tool, resolve })
      gone?.(() => {
        if (this.#pending.delete(approvalId)) resolve({ allow: false, message: 'The request went away' })
      })
      this.#emit({ agent, kind: 'approval', approvalId, tool, summary: summarize(tool, input), input: clip(JSON.stringify(input ?? {}, null, 2)) })
    })
  }

  // A permission request from a Claude Code turn's approver (approver.ts).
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
      if (agentId === undefined || !this.#agents.has(agentId)) return reply({ behavior: 'deny', message: 'Not a turn this host is running' })
      const tool = typeof req.tool === 'string' ? req.tool : 'tool'
      void this.#ask(agentId, tool, req.input, (cancel) => { conn.on('close', cancel) }).then((v) => {
        reply(v.allow ? { behavior: 'allow', updatedInput: req.input } : { behavior: 'deny', message: v.message ?? 'The person said no' })
      })
    })
  }

  // ---- keeping things ----

  #emit (e: NewEvent): HostEvent {
    const event = { ...e, seq: ++this.#seq, epoch: this.epoch, at: Date.now() } as HostEvent
    this.#ring.push(event)
    if (this.#ring.length > RING) this.#ring.splice(0, this.#ring.length - RING)
    if (event.kind !== 'delta' && this.#agents.has(event.agent)) {
      const file = this.#chatFile(event.agent)
      this.#saving = this.#saving.then(async () => { await appendFile(file, JSON.stringify(event) + '\n') }).catch(() => {})
    }
    for (const w of [...this.#waiters]) w()
    this.#notable(event)
    return event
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

// What an agent asked for a workflow is told to do.
const FLOW_TASK = `## What to do

The person, on their phone, wants a workflow for the group above. Write
it, then reply with a line or two on what it does and the whole workflow
in one fenced block marked pai-flow:

\`\`\`pai-flow
{ "name": "...", "steps": [ ... ] }
\`\`\`

pai checks what you write and shows it to the person, who starts it from
the phone: don't run pai or start anything yourself. If something
essential is unclear (who does a step, what counts as done, what a person
has to approve), ask instead, with no block. Use only the roles and
members above in "to"; a step for the person (their id is under "You are"
above) comes to their phone's inbox, which is how they approve or answer
a step. Whenever a later reply changes the workflow, it has the whole of
it in a pai-flow block again.`

// The last pai-flow block's contents in `text`, or null.
export function lastFlowBlock (text: string): string | null {
  let last: string | null = null
  for (const m of text.matchAll(/```pai-flow[^\S\n]*\n([\s\S]*?)```/g)) last = m[1]!
  return last
}

function flowParam (v: unknown): { group?: string } {
  if (v === true || v === null) return {}
  if (typeof v !== 'object' || Array.isArray(v)) throw PaiRpcError.invalidParams('flow is { group? }', 'flow')
  const group = (v as Record<string, unknown>).group
  if (group !== undefined && (typeof group !== 'string' || group.length > 200)) throw PaiRpcError.invalidParams('flow.group is a group\'s name or id', 'flow')
  return group === undefined ? {} : { group }
}

function asLocalUrl (url: string): string {
  try {
    return localUrl(url)
  } catch (err) {
    throw PaiRpcError.invalidParams((err as Error).message, 'url')
  }
}

// Whether something listens on the socket at `path`.
async function answers (path: string): Promise<boolean> {
  return await new Promise((resolve) => {
    const conn = connect(path)
    conn.once('connect', () => { conn.destroy(); resolve(true) })
    conn.once('error', () => { resolve(false) })
  })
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
