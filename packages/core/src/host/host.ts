// A host: this device runs agents for its person, who starts, configures,
// talks to and approves them from another device of the same identity,
// the phone. Only this identity's other devices may call its methods
// (node.ts lets only them in), so there is no other auth:
// everything here is the person's own.
//
// An agent is a config this host keeps (a harness, a folder, a model,
// instructions, how much it may do on its own) with one chat: Claude
// Code's session, Codex's thread or Antigravity's conversation, resumed
// turn after turn, or, for a local model, the chat's own history. Each
// harness has a driver (claude.ts, codex.ts, antigravity.ts, local.ts) that runs a turn and turns what it does
// into events: the person's message, the reply as it streams, each tool
// call and its result, permission requests, and the end of the turn.
// Permission requests wait for the person's answer, however long that
// takes.
//
// The phone reads events with a long poll (pai/host/Events): every event
// has a sequence number, live ones included (the reply as it streams);
// the lasting ones are also kept per agent (pai/host/History). Reading
// on from an event tells the host the phone has seen it; one that needs
// the person and goes unseen is pushed to the phones (push.ts).

import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { appendFile, mkdir, open, readFile, readdir, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import type { Server, Socket } from 'node:net'
import { homedir, hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PaiRpcError } from '../errors.js'
import { atomicWrite, onPath, readJson } from '../util/files.js'
import { killGroup } from '../util/spawn.js'
import { APPROVER_SCRIPT } from './approver.js'
import { antigravityTurn } from './antigravity.js'
import { writeGate } from './antigravity-gate.js'
import { claudeTurn } from './claude.js'
import { codexTurn } from './codex.js'
import { localServers, localTurn, localUrl } from './local.js'
import { HOST_METHODS, HOST_PREFIX } from './methods.js'
import { EXPO_PUSH, isPushToken, push } from './push.js'
import type { Note } from './push.js'
import { AGENT_HARNESSES, AGENT_MODES, ENV_KEEP, MAX_FIELD, clip, summarize } from './turn.js'
import { SAID_NO_BUT, answerText, askOf, isPaiTool, suggestionsOf } from './pai-tools.js'
import type { Ask, Option, PaiToolName, Suggestion } from './pai-tools.js'
import type { AgentHarness, AgentMode, HostAgent, TurnContext, TurnResult, Verdict } from './turn.js'

export { AGENT_HARNESSES, AGENT_MODES, HOST_METHODS, HOST_PREFIX, summarize }
export type { AgentHarness, AgentMode, HostAgent }

// The harnesses a host runs, and the command each needs (none: a local
// model's server is found by Models).
const HARNESSES = [
  { name: 'claude', bin: 'claude' },
  { name: 'codex', bin: 'codex' },
  { name: 'antigravity', bin: 'agy' },
  { name: 'local', bin: null }
] as const

const DRIVERS: Record<AgentHarness, (ctx: TurnContext) => Promise<TurnResult>> = { claude: claudeTurn, codex: codexTurn, antigravity: antigravityTurn, local: localTurn }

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
  // `once`: it asks every time, so it can't be always allowed.
  | { kind: 'approval', approvalId: string, tool: string, summary: string, input: string, once?: boolean }
  | { kind: 'decided', approvalId: string, allow: boolean, always: boolean, gone?: boolean }
  // A question for the person (pai-tools.ts): pick an option, or go ahead
  // with a plan's steps; `answered` says what they said (null: nobody
  // answered, as its turn ended).
  | { kind: 'question', questionId: string, form: Ask['form'], text: string, options: Option[], other: boolean, steps: string[] }
  | { kind: 'answered', questionId: string, text: string | null }
  // Next steps the agent offers, as buttons that fill the message box.
  | { kind: 'suggest', items: Suggestion[] }
  | { kind: 'done', ok: boolean, why: string | null, cost: number | null }
  | { kind: 'cleared' }
)
type NewEvent = HostEvent extends infer E ? E extends HostEvent ? Omit<E, 'seq' | 'epoch' | 'at'> : never : never

// The most folders one Folders call lists.
const MAX_DIRS = 500

export interface HostOptions {
  // The agent's storage folder; the host keeps its files in host/.
  storage: string
  // Where the phone's folder browsing starts, and a local agent's folder
  // (default: the home folder). Agents may work in any folder here.
  home?: string
  // The environment harnesses get theirs from (only ENV_KEEP passes).
  env?: NodeJS.ProcessEnv
  // Claude Code's config folder for the agents (CLAUDE_CONFIG_DIR), so
  // they don't pick up the person's own settings, hooks and CLAUDE.md.
  claudeConfigDir?: string
  // What the phone shows for this host (default: the machine's name).
  name?: string
  // This device's key, which a notification names so a tap opens the
  // agent's chat on the right computer.
  device?: string
  // Whether a device is still one of the identity's: a phone removed or
  // gone gets no more notifications.
  isDevice?: (device: string) => boolean
  // How long an event that needs the person waits to be seen before it's
  // pushed (default 15 s), and where pushes go (default Expo Push; tests).
  notifyAfter?: number
  pushUrl?: string
  // Commands for the harnesses (tests).
  bins?: Partial<Record<Exclude<AgentHarness, 'local'>, string>>
}

const MAX_AGENTS = 100
const RING = 4000
const HISTORY = 400
const MAX_WAIT = 25_000
const MAX_TEXT = 100_000
const MAX_DIFF = 400_000
const MAX_UNTRACKED = 40_000
const NOTIFY_AFTER = 15_000
const MAX_PHONES = 16

// A file an agent changed.
interface ChangedFile { path: string, status: string, patch: string, added: number | null, removed: number | null }

// The lines one file's git patch adds and removes.
function countLines (patch: string): { added: number | null, removed: number | null } {
  let added = 0
  let removed = 0
  let inHunk = false
  for (const l of patch.split('\n')) {
    if (l.startsWith('@@')) inHunk = true
    else if (!inHunk) {
      if (l.startsWith('Binary files ')) return { added: null, removed: null }
    } else if (l.startsWith('+')) added++
    else if (l.startsWith('-')) removed++
  }
  return { added, removed }
}

interface Pending { agent: string, tool: string, once: boolean, resolve: (v: Verdict) => void }
interface Question { agent: string, resolve: (text: string | null) => void }
// What the list shows of an agent's chat: its latest message.
export interface Last { at: number, text: string }
// `quiet`: a turn of a group or a workflow (work/worker.ts), whose end
// isn't the person's to hear about (its group or run tells them).
// `ahead`: answers to what pai's tools ask, for when the agent calls them.
interface Running { abort: AbortController, token: string, mcp: string, quiet: boolean, ahead: Map<string, { ok: boolean, text: string }>, ended?: Promise<void> }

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
  #questions = new Map<string, Question>()
  #last = new Map<string, Last>()
  #pids = new Set<number>()
  #server: Server | null = null
  #saving: Promise<void> = Promise.resolve()
  #closed = false
  #home = ''
  // Each phone's Expo push token, by its device key.
  #phones = new Map<string, string>()
  // Per agent, the last event the phone has read on from.
  #seen = new Map<string, number>()
  #timers = new Set<NodeJS.Timeout>()
  // Agents whose new chat waits for the running turn to end, so nothing
  // of that turn comes after it.
  #clearing = new Set<string>()
  // In-process listeners to every event (work/worker.ts).
  #listeners = new Set<(e: HostEvent) => void>()
  // Agents whose quiet turn just ended: its done isn't pushed.
  #quietDone = new Set<string>()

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
    // No home folder (a service user's, deleted): browsing starts at the top.
    this.#home = await realpath(resolve(this.#opts.home ?? homedir())).catch(() => resolve('/'))
    await writeFile(join(this.#dir, 'approver.cjs'), APPROVER_SCRIPT)
    await writeGate(join(this.#dir, 'antigravity'))
    const saved = await readJson<{ agents?: HostAgent[] }>(join(this.#dir, 'agents.json'))
    for (const a of saved?.agents ?? []) this.#agents.set(a.id, { ...a, url: a.url ?? null, allowed: a.allowed ?? [] })
    await Promise.all([...this.#agents.keys()].map(async (id) => { await this.#loadLast(id) }))
    for (const [device, token] of Object.entries((await readJson<{ phones?: Record<string, string> }>(join(this.#dir, 'phones.json')))?.phones ?? {})) {
      if (isPushToken(token)) this.#phones.set(device, token)
    }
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
    const turns = [...this.#running.values()]
    for (const r of turns) r.abort.abort()
    for (const pid of this.#pids) killGroup(pid)
    for (const p of this.#pending.values()) p.resolve({ allow: false, message: 'The host is shutting down' })
    this.#pending.clear()
    for (const q of this.#questions.values()) q.resolve(null)
    this.#questions.clear()
    for (const w of this.#waiters) w()
    await new Promise<void>((resolve) => { this.#server ? this.#server.close(() => { resolve() }) : resolve() })
    // Each stopped turn keeps its session and says it's done before the end.
    await Promise.all(turns.map(async (r) => { await r.ended?.catch(() => {}) }))
    await this.#saving
  }

  // ---- the methods (Pai.addService) ----

  serves (method: string): boolean {
    return method.startsWith(HOST_PREFIX) && (HOST_METHODS as readonly string[]).includes(method.slice(HOST_PREFIX.length))
  }

  // `device`: the calling device (another of this identity's).
  async serve (method: string, params: unknown, device = ''): Promise<unknown> {
    const p = (typeof params === 'object' && params !== null ? params : {}) as Record<string, unknown>
    switch (method.slice(HOST_PREFIX.length)) {
      case 'Info': return await this.info()
      case 'Folders': return await this.folders(optString(p, 'path'))
      case 'Models': return await this.models(optString(p, 'url', 2048))
      case 'Agents': return { agents: this.agents().map((a) => this.#view(a)) }
      case 'CreateAgent': return this.#view(await this.createAgent(p))
      case 'UpdateAgent': return this.#view(await this.updateAgent(str(p, 'id'), p))
      case 'DeleteAgent': await this.deleteAgent(str(p, 'id')); return {}
      case 'Send': this.send(str(p, 'agent'), str(p, 'text', MAX_TEXT)); return {}
      case 'Stop': this.stop(str(p, 'agent')); return {}
      case 'NewChat': await this.newChat(str(p, 'agent')); return {}
      case 'History': return await this.historyAt(str(p, 'agent'))
      case 'Events': return await this.events(num(p, 'after'), optNum(p, 'wait') ?? MAX_WAIT, optString(p, 'epoch'), optString(p, 'watching'))
      case 'Approve': this.approve(str(p, 'approvalId'), p.allow === true, { always: p.always === true, ...(optString(p, 'message') !== undefined ? { message: optString(p, 'message')! } : {}) }); return {}
      case 'Answer': this.answer(str(p, 'questionId'), str(p, 'text', MAX_TEXT)); return {}
      case 'Diff': return await this.diff(str(p, 'agent'))
      case 'DiffSize': return await this.diffSize(str(p, 'agent'))
      case 'SetPush': await this.setPush(device, p.token === null ? null : str(p, 'token', 200)); return {}
    }
    throw PaiRpcError.unsupported(method)
  }

  // ---- what's here ----

  async info (): Promise<{ name: string, epoch: string, home: string, harnesses: Array<{ name: string, installed: boolean }> }> {
    const harnesses = await Promise.all(HARNESSES.map(async (h) => ({ name: h.name, installed: h.bin === null || await onPath(this.#opts.bins?.[h.name] ?? h.bin, this.#env.PATH) })))
    return { name: this.#name, epoch: this.epoch, home: this.#home, harnesses }
  }

  // The folders inside `path` (default: the home folder; links to folders
  // too, hidden ones and node_modules left out, the first MAX_DIRS of
  // them and how many more), and the one above it (null at the top). A
  // folder left out can still be gone to by its path.
  async folders (path?: string): Promise<{ path: string, parent: string | null, dirs: string[], more: number }> {
    const dir = await this.#folder(path ?? this.#home)
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => { throw PaiRpcError.invalidParams(`${dir} can't be read`, 'path') })
    const shown = entries.filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules' && (e.isDirectory() || e.isSymbolicLink()))
    const found = await Promise.all(shown.map(async (e) => e.isDirectory() || await stat(join(dir, e.name)).then((s) => s.isDirectory(), () => false) ? join(dir, e.name) : null))
    const all = found.filter((d) => d !== null).sort()
    const dirs = all.slice(0, MAX_DIRS)
    const up = dirname(dir)
    const parent = up === dir ? null : up
    return { path: dir, parent, dirs, more: all.length - dirs.length }
  }

  // The local model servers that are up here (and `url`'s), with their models.
  async models (url?: string): Promise<{ servers: Array<{ name: string, url: string, up: boolean, models: string[] }> }> {
    return { servers: await localServers(url === undefined ? [] : [asLocalUrl(url)]) }
  }

  agents (): HostAgent[] {
    return [...this.#agents.values()]
  }

  // Whether the agent is in a turn now.
  busy (id: string): boolean {
    return this.#running.has(id)
  }

  // What the phone gets of an agent: also whether it's working, how many
  // things wait for the person, its latest message, and the command that
  // goes on with its conversation on this computer (null: none yet).
  #view (a: HostAgent): HostAgent & { busy: boolean, waiting: number, last: Last | null, resume: string | null } {
    const waiting = [...this.#pending.values(), ...this.#questions.values()].filter((p) => p.agent === a.id).length
    return { ...a, busy: this.#running.has(a.id), waiting, last: this.#last.get(a.id) ?? null, resume: this.#resume(a) }
  }

  #resume (a: HostAgent): string | null {
    if (a.session === null || a.harness === 'local') return null
    const dir = this.#opts.claudeConfigDir
    const run = a.harness === 'claude' ? `${dir ? `CLAUDE_CONFIG_DIR=${quote(dir)} ` : ''}claude --resume ${quote(a.session)}` : a.harness === 'codex' ? `codex resume ${quote(a.session)}` : `agy --conversation ${quote(a.session)}`
    return `cd ${quote(a.cwd)} && ${run}`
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
      cwd: local ? this.#home : await this.#folder(str(p, 'cwd', 4096)),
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
    if (p.cwd !== undefined && !local) change.cwd = await this.#folder(str(p, 'cwd', 4096))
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
    this.#seen.delete(id)
    this.#last.delete(id)
    await this.#save()
    await rm(this.#chatFile(id), { force: true })
  }

  // ---- chats ----

  // Starts a turn: the agent's next message. One turn at a time. Returns
  // the `user` event's sequence number (the turn's events come after it).
  send (id: string, text: string, opts: { quiet?: boolean } = {}): number {
    const a = this.#agent(id)
    if (this.#closed) throw new Error('The host is shutting down')
    if (this.#running.has(id)) throw PaiRpcError.busy(`${a.name} is still working: wait, or stop it`)
    if (!text.trim()) throw PaiRpcError.invalidParams('Say something', 'text')
    const run: Running = { abort: new AbortController(), token: randomBytes(16).toString('hex'), mcp: join(this.#dir, `mcp-${randomBytes(6).toString('hex')}.json`), quiet: opts.quiet === true, ahead: new Map() }
    this.#running.set(a.id, run)
    this.#tokens.set(run.token, a.id)
    const user = this.#emit({ agent: a.id, kind: 'user', text })
    run.ended = (async () => {
      let end: { error: string | null, cost: number | null }
      try {
        end = await this.#turn(a, text, run, user.seq)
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
      for (const [qid, q] of this.#questions) {
        if (q.agent !== a.id) continue
        this.#questions.delete(qid)
        q.resolve(null)
        this.#emit({ agent: a.id, kind: 'answered', questionId: qid, text: null })
      }
      void unlink(run.mcp).catch(() => {})
      if (run.quiet) this.#quietDone.add(a.id)
      this.#emit({ agent: a.id, kind: 'done', ok: end.error === null, why: end.error, cost: end.cost })
      if (this.#clearing.delete(a.id)) this.#emit({ agent: a.id, kind: 'cleared' })
    })()
    return user.seq
  }

  // Calls `fn` with each event as it happens; returns how to stop.
  onEvent (fn: (e: HostEvent) => void): () => void {
    this.#listeners.add(fn)
    return () => { this.#listeners.delete(fn) }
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
    const always = allow && opts.always === true && !p.once
    if (always) {
      const a = this.#agents.get(p.agent)
      if (a && !a.allowed.includes(p.tool)) {
        a.allowed.push(p.tool)
        void this.#save()
      }
    }
    p.resolve(allow ? { allow: true } : { allow: false, message: opts.message === undefined ? 'The person said no' : `${SAID_NO_BUT}\n${opts.message}` })
    this.#emit({ agent: p.agent, kind: 'decided', approvalId, allow, always })
  }

  // The person's answer to a question (an option's label, their own words,
  // or what they said to a plan).
  answer (questionId: string, text: string): void {
    const q = this.#questions.get(questionId)
    if (!q) throw PaiRpcError.invalidParams('That question was already answered, or its turn ended', 'questionId')
    const said = text.trim()
    if (!said) throw PaiRpcError.invalidParams('Say something', 'text')
    this.#questions.delete(questionId)
    q.resolve(said)
    this.#emit({ agent: q.agent, kind: 'answered', questionId, text: said })
  }

  // What the agent changed in its folder: git's view of the working tree
  // (changes against HEAD, and new files), per file, with how many lines
  // each adds and removes (null: nothing to count, as in a binary file).
  async diff (id: string): Promise<{ git: boolean, files: ChangedFile[], truncated: boolean }> {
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
    const files: ChangedFile[] = []
    let size = 0
    let truncated = false
    for (const chunk of patch.split(/^(?=diff --git )/m)) {
      if (!chunk.startsWith('diff --git ')) continue
      const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk)
      const path = m?.[2] ?? '?'
      if (size + chunk.length > MAX_DIFF) { truncated = true; break }
      size += chunk.length
      files.push({ path, status: status.get(path) ?? 'M', patch: chunk, ...countLines(chunk) })
    }
    for (const [path, st] of status) {
      if (st !== '??' || truncated) continue
      let body = ''
      let added: number | null = null
      try {
        const file = join(a.cwd, path)
        if ((await stat(file)).size > MAX_UNTRACKED) body = '(too big to show)\n'
        else {
          const lines = (await readFile(file, 'utf-8')).split('\n')
          body = lines.map((l) => `+${l}`).join('\n')
          // What follows the last newline is a line only if there's any.
          added = lines.at(-1) === '' ? lines.length - 1 : lines.length
        }
      } catch {
        body = '(unreadable)\n'
      }
      const chunk = `new file ${path}\n${body}`
      if (size + chunk.length > MAX_DIFF) { truncated = true; break }
      size += chunk.length
      files.push({ path, status: 'new', patch: chunk, added, removed: added === null ? null : 0 })
    }
    return { git: true, files, truncated }
  }

  // How much it changed, without the patches: null when that can't be
  // said in full (some of it can't be counted, or doesn't fit in a diff).
  async diffSize (id: string): Promise<{ size: { added: number, removed: number } | null }> {
    const d = await this.diff(id)
    if (!d.git || d.truncated) return { size: null }
    const size = { added: 0, removed: 0 }
    for (const f of d.files) {
      if (f.added === null || f.removed === null) return { size: null }
      size.added += f.added
      size.removed += f.removed
    }
    return { size }
  }

  // ---- notifications ----

  // The calling phone's Expo push token (null: none any more). Only this
  // identity's devices can set one, so only they get notifications.
  async setPush (device: string, token: string | null): Promise<void> {
    if (token !== null && !isPushToken(token)) throw PaiRpcError.invalidParams('That isn\'t an Expo push token', 'token')
    if (!device) throw PaiRpcError.invalidParams('Only a device can get notifications', 'token')
    this.#phones.delete(device)
    if (token !== null) {
      // One phone, one entry: a phone that joined again under a new key
      // hands over the same token.
      for (const [other, t] of this.#phones) if (t === token) this.#phones.delete(other)
      this.#phones.set(device, token)
      // The latest few phones, if one ever sets many.
      while (this.#phones.size > MAX_PHONES) this.#phones.delete(this.#phones.keys().next().value!)
    }
    await this.#savePhones()
  }

  async #savePhones (): Promise<void> {
    const data = JSON.stringify({ phones: Object.fromEntries(this.#phones) })
    this.#saving = this.#saving.then(async () => { await atomicWrite(join(this.#dir, 'phones.json'), data) }).catch(() => {})
    await this.#saving
  }

  #saw (agent: string, seq: number): void {
    if (seq > (this.#seen.get(agent) ?? 0)) this.#seen.set(agent, seq)
  }

  // An event that needs the person (a request for their yes, the end of a
  // turn they didn't stop) becomes a notification unless the phone has
  // read on past it by then.
  #notable (e: HostEvent): void {
    if (e.kind === 'done' && this.#quietDone.delete(e.agent)) return
    if (this.#phones.size === 0 || this.#closed) return
    if (e.kind !== 'approval' && e.kind !== 'question' && !(e.kind === 'done' && e.why !== 'Stopped')) return
    const timer = setTimeout(() => {
      this.#timers.delete(timer)
      void this.#push(e).catch(() => {})
    }, this.#opts.notifyAfter ?? NOTIFY_AFTER)
    timer.unref()
    this.#timers.add(timer)
  }

  // Tells the phones something that needs the person, now (a workflow
  // waiting for their yes: work/worker.ts).
  async notify (body: string): Promise<void> {
    if (this.#phones.size === 0 || this.#closed) return
    await this.#send({ body })
  }

  async #push (e: HostEvent): Promise<void> {
    const a = this.#agents.get(e.agent)
    if (this.#phones.size === 0 || !a || (this.#seen.get(e.agent) ?? 0) >= e.seq) return
    let note: Note
    if (e.kind === 'approval') {
      // Answered meanwhile, or its turn is over.
      if (!this.#pending.has(e.approvalId)) return
      note = { body: `${a.name} on ${this.#name} wants to use ${e.tool}`, agent: a.id }
    } else if (e.kind === 'question') {
      if (!this.#questions.has(e.questionId)) return
      // What it asks stays off the push service, as a command does.
      note = { body: e.form === 'plan' ? `${a.name} on ${this.#name} has a plan for you` : `${a.name} on ${this.#name} is asking you something`, agent: a.id }
    } else if (e.kind === 'done') {
      // Another turn has started since (the host's own, or the person's).
      if (this.#running.has(e.agent)) return
      note = { body: e.ok ? `${a.name} on ${this.#name} is done` : `${a.name} on ${this.#name} stopped: open pai to see why`, agent: a.id }
    } else return
    await this.#send(note)
  }

  async #send (note: Note): Promise<void> {
    // Phones no longer the identity's are forgotten first.
    let changed = false
    for (const device of [...this.#phones.keys()]) {
      if (this.#opts.isDevice?.(device) === false) { this.#phones.delete(device); changed = true }
    }
    const tokens = [...new Set(this.#phones.values())]
    const gone = tokens.length === 0 ? [] : await push(this.#opts.pushUrl ?? EXPO_PUSH, tokens, { ...note, ...(this.#opts.device ? { host: this.#opts.device } : {}) })
    // Phones that uninstalled pai, or turned it off: no more for them.
    for (const [device, token] of this.#phones) if (gone.includes(token)) { this.#phones.delete(device); changed = true }
    if (changed) await this.#savePhones()
  }

  // ---- a turn ----

  // Runs the turn; the caller says it's done.
  async #turn (a: HostAgent, text: string, run: Running, userSeq: number): Promise<{ error: string | null, cost: number | null }> {
    const gen = generation(a)
    if (!(await stat(a.cwd).then((st) => st.isDirectory(), () => false))) return { error: `Its folder ${a.cwd} isn't there any more`, cost: null }
    const ctx: TurnContext = {
      agent: { ...a, allowed: [...a.allowed] },
      text,
      bin: a.harness === 'local' ? '' : this.#opts.bins?.[a.harness] ?? HARNESSES.find((h) => h.name === a.harness)!.bin!,
      env: this.#env,
      signal: run.abort.signal,
      pids: { add: (pid) => this.#pids.add(pid), delete: (pid) => this.#pids.delete(pid) },
      emit: (e) => { this.#emit({ agent: a.id, ...e }) },
      ask: async (tool, input, opts) => await this.#ask(a.id, tool, input, opts?.gone, opts?.always === false),
      // A group's or a workflow's turn, which nobody follows live, asks
      // nobody: its questions go unanswered.
      question: run.quiet ? async () => null : async (ask) => await this.#question(a.id, ask),
      paiTool: run.quiet ? null : async (tool, args) => await this.#paiTool(a.id, tool, args),
      askAhead: async (tool, args, gone) => {
        if (run.quiet) return
        let withdrawn = false
        const said = await this.#paiTool(a.id, tool, args, (cancel) => { gone(() => { withdrawn = true; cancel() }) })
        if (!withdrawn) run.ahead.set(aheadKey(tool, args), said)
      },
      history: async () => await this.#conversation(a.id, userSeq),
      approver: { mcp: run.mcp, script: join(this.#dir, 'approver.cjs'), socket: this.socket, token: run.token },
      gate: join(this.#dir, 'antigravity')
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
  async #ask (agent: string, tool: string, input: unknown, gone?: (cancel: () => void) => void, once = false): Promise<Verdict> {
    const a = this.#agents.get(agent)
    if (!a || this.#closed) return { allow: false, message: 'Not a turn this host is running' }
    if (!once && a.allowed.includes(tool)) return { allow: true }
    return await new Promise<Verdict>((resolve) => {
      const approvalId = randomBytes(8).toString('hex')
      this.#pending.set(approvalId, { agent, tool, once, resolve })
      // Withdrawn: the phone stops asking.
      gone?.(() => {
        if (!this.#pending.delete(approvalId)) return
        resolve({ allow: false, message: 'The request went away' })
        this.#emit({ agent, kind: 'decided', approvalId, allow: false, always: false, gone: true })
      })
      this.#emit({ agent, kind: 'approval', approvalId, tool, summary: summarize(tool, input), input: clip(JSON.stringify(input ?? {}, null, 2)), ...(once ? { once } : {}) })
    })
  }

  // Asks the person a question, and waits for their answer (null: the
  // turn ended first, or `gone` cancelled it).
  async #question (agent: string, ask: Ask, gone?: (cancel: () => void) => void): Promise<string | null> {
    if (!this.#agents.has(agent) || this.#closed || !this.#running.has(agent)) return null
    return await new Promise<string | null>((resolve) => {
      const questionId = randomBytes(8).toString('hex')
      this.#questions.set(questionId, { agent, resolve })
      gone?.(() => {
        if (!this.#questions.delete(questionId)) return
        resolve(null)
        this.#emit({ agent, kind: 'answered', questionId, text: null })
      })
      this.#emit({ agent, kind: 'question', questionId, form: ask.form, text: ask.text, options: ask.form === 'question' ? ask.options : [], other: ask.form === 'question' ? ask.other : true, steps: ask.form === 'plan' ? ask.steps : [] })
    })
  }

  // One of pai's own tools, for an agent in a turn.
  async #paiTool (agent: string, tool: PaiToolName, args: unknown, gone?: (cancel: () => void) => void): Promise<{ ok: boolean, text: string }> {
    if (tool === 'suggest_next') {
      const items = suggestionsOf(args)
      if (items.length === 0) return { ok: false, text: 'Give at least one suggestion, each with a label' }
      this.#emit({ agent, kind: 'suggest', items })
      return { ok: true, text: 'Shown to the person as buttons. End your turn now.' }
    }
    const ask = askOf(tool, args)
    if (ask === null) return { ok: false, text: tool === 'ask_user' ? 'Give a question (and options)' : 'Give a title and steps' }
    return { ok: true, text: answerText(ask, await this.#question(agent, ask, gone)) }
  }

  // A call from a Claude Code or Antigravity turn's MCP server (approver.ts): a
  // permission request, or one of pai's own tools.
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
      let req: { token?: unknown, tool?: unknown, input?: unknown, call?: unknown, args?: unknown }
      try {
        req = JSON.parse(buf.slice(0, nl))
      } catch {
        conn.destroy()
        return
      }
      buf = ''
      const reply = (verdict: object): void => { if (!conn.destroyed) conn.end(JSON.stringify(verdict) + '\n') }
      const agentId = typeof req.token === 'string' ? this.#tokens.get(req.token) : undefined
      if (typeof req.call === 'string') {
        const run = agentId === undefined ? undefined : this.#running.get(agentId)
        if (agentId === undefined || run === undefined || run.quiet || !isPaiTool(req.call)) return reply({ ok: false, text: 'Not a turn this host is running' })
        const key = aheadKey(req.call, req.args)
        const ahead = run.ahead.get(key)
        if (ahead !== undefined) { run.ahead.delete(key); return reply(ahead) }
        void this.#paiTool(agentId, req.call, req.args, (cancel) => { conn.on('close', cancel) }).then(reply)
        return
      }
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
    const said = lastOf(event)
    if (said !== null) this.#last.set(event.agent, { at: event.at, text: said })
    this.#ring.push(event)
    if (this.#ring.length > RING) this.#ring.splice(0, this.#ring.length - RING)
    if (event.kind !== 'delta' && this.#agents.has(event.agent)) {
      const file = this.#chatFile(event.agent)
      this.#saving = this.#saving.then(async () => { await appendFile(file, JSON.stringify(event) + '\n') }).catch(() => {})
    }
    for (const w of [...this.#waiters]) w()
    for (const fn of [...this.#listeners]) {
      try {
        fn(event)
      } catch {}
    }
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

  // The latest message in an agent's kept chat (the end of its file).
  async #loadLast (id: string): Promise<void> {
    const lines = (await tail(this.#chatFile(id), 64_000)).split('\n').reverse()
    for (const line of lines) {
      let e: HostEvent
      try {
        e = JSON.parse(line)
      } catch {
        continue
      }
      const said = lastOf(e)
      if (said !== null) { this.#last.set(id, { at: e.at, text: said }); return }
    }
  }

  #agent (id: string): HostAgent {
    const a = this.#agents.get(id)
    if (!a) throw PaiRpcError.invalidParams('No such agent on this host', 'agent')
    return a
  }

  // A folder on this computer (a relative path is from the home folder),
  // resolved (links followed).
  async #folder (path: string): Promise<string> {
    try {
      const real = await realpath(resolve(this.#home, path))
      if (!(await stat(real)).isDirectory()) throw new Error('not a folder')
      return real
    } catch {
      throw PaiRpcError.invalidParams(`${path} isn't a folder on this host`, 'cwd')
    }
  }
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

// What the list shows for an event (null: it shows the one before).
function lastOf (e: HostEvent): string | null {
  switch (e.kind) {
    case 'user': return clip(`You: ${e.text}`, 200)
    case 'reply': return e.text.trim() === '' ? null : clip(e.text, 200)
    case 'question': return clip(e.form === 'plan' ? `Plan: ${e.text}` : e.text, 200)
    case 'approval': return clip(`Wants to use ${e.tool}: ${e.summary}`, 200)
    case 'done': return e.ok || e.why === 'Stopped' ? null : clip(`Stopped: ${e.why ?? 'it failed'}`, 200)
    case 'cleared': return 'New chat'
  }
  return null
}

// The same question, however its arguments are written.
function aheadKey (tool: PaiToolName, args: unknown): string {
  return JSON.stringify([tool, askOf(tool, args)])
}

// A shell word for `s`.
function quote (s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

// The last `bytes` of a file ('' if it can't be read).
async function tail (path: string, bytes: number): Promise<string> {
  let fh
  try {
    fh = await open(path, 'r')
    const size = (await fh.stat()).size
    const start = Math.max(0, size - bytes)
    const buf = Buffer.alloc(size - start)
    await fh.read(buf, 0, buf.length, start)
    return buf.toString('utf-8')
  } catch {
    return ''
  } finally {
    await fh?.close()
  }
}
