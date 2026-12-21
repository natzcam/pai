// Agents in Anthropic's cloud (Claude Managed Agents): for work when none
// of your computers is on, or you don't have one. Anthropic runs the agent
// and a container for its tools; the phone talks to the API directly with
// your API key (kept in the OS's key store), so nothing of pai's sits in
// between. A tool call the agent's permission policy holds for you comes
// back as an approval in the chat (user.tool_confirmation).
//
// The app keeps, per cloud agent: the Managed Agents agent (made once,
// reused), its current session, and a GitHub repo to mount, if any. One
// environment (the container's settings) serves them all.
import Anthropic from '@anthropic-ai/sdk'
import * as SecureStore from 'expo-secure-store'
import { File, Paths } from 'expo-file-system'
import { useCallback, useEffect, useRef, useState } from 'react'
import { cloudBusy, cloudItems } from './chat'
import type { ChatActions, ChatItem, CloudEvent } from './chat'
import type { AgentMode } from './hosts'

export const DEFAULT_MODEL = 'claude-opus-5-5'
export const MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']

export interface CloudAgent {
  id: string
  name: string
  model: string
  mode: AgentMode
  instructions: string | null
  repo: string | null
  agentId: string
  agentVersion: number
  sessionId: string | null
}

interface Saved { environmentId: string | null, agents: CloudAgent[] }

const KEY = 'pai.anthropic-key'
const GITHUB = 'pai.github-token'
const OPTS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }

export const apiKey = async (): Promise<string | null> => await SecureStore.getItemAsync(KEY, OPTS)
export const setApiKey = async (key: string | null): Promise<void> => { key ? await SecureStore.setItemAsync(KEY, key.trim(), OPTS) : await SecureStore.deleteItemAsync(KEY, OPTS) }
export const githubToken = async (): Promise<string | null> => await SecureStore.getItemAsync(GITHUB, OPTS)
export const setGithubToken = async (token: string | null): Promise<void> => { token ? await SecureStore.setItemAsync(GITHUB, token.trim(), OPTS) : await SecureStore.deleteItemAsync(GITHUB, OPTS) }

const file = (): File => new File(Paths.document, 'cloud-agents.json')

async function load (): Promise<Saved> {
  try {
    const f = file()
    if (!f.exists) return { environmentId: null, agents: [] }
    const saved = JSON.parse(await f.text()) as Partial<Saved>
    return { environmentId: saved.environmentId ?? null, agents: saved.agents ?? [] }
  } catch {
    return { environmentId: null, agents: [] }
  }
}

async function save (s: Saved): Promise<void> {
  file().write(JSON.stringify(s))
}

export async function cloudAgents (): Promise<CloudAgent[]> {
  return (await load()).agents
}

async function client (): Promise<Anthropic> {
  const key = await apiKey()
  if (!key) throw new Error('Add your Anthropic API key first (Agents → Cloud settings)')
  // The key is the person's own, on their own phone.
  return new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true })
}

// What the agent may do on its own. ask: anything that changes things
// waits for you; edits: the server lets safe calls run and holds the rest
// (auto); read: it can only read.
function tools (mode: AgentMode): Anthropic.Beta.AgentCreateParams['tools'] {
  const web = [{ name: 'web_fetch', enabled: false }, { name: 'web_search', enabled: false }]
  const reads = ['read', 'glob', 'grep'].map((name) => ({ name, enabled: true, permission_policy: { type: 'always_allow' as const } }))
  if (mode === 'read') return [{ type: 'agent_toolset_20260401', default_config: { enabled: false }, configs: [...reads, ...web] }] as Anthropic.Beta.AgentCreateParams['tools']
  return [{
    type: 'agent_toolset_20260401',
    default_config: { enabled: true, permission_policy: { type: mode === 'edits' ? 'auto' : 'always_ask' } },
    configs: [...reads, ...web]
  }] as Anthropic.Beta.AgentCreateParams['tools']
}

export async function createCloudAgent (a: { name: string, model: string, mode: AgentMode, instructions: string | null, repo: string | null }): Promise<CloudAgent> {
  const api = await client()
  const saved = await load()
  if (saved.environmentId === null) {
    // GitHub is reachable so an agent can push what it did to a mounted repo.
    const env = await api.beta.environments.create({ name: 'pai', config: { type: 'cloud', networking: { type: 'limited', allow_package_managers: true, allow_mcp_servers: false, allowed_hosts: ['github.com', 'api.github.com'] } } })
    saved.environmentId = env.id
  }
  const system = [
    'You are working for a person who reads and answers you on their phone: lead with what you did or found, keep replies short, and put detail after.',
    a.repo ? 'Their repository is mounted at /workspace/repo.' : null,
    a.instructions
  ].filter(Boolean).join('\n\n')
  const agent = await api.beta.agents.create({ name: a.name, model: a.model, system, tools: tools(a.mode) })
  const made: CloudAgent = { id: agent.id, name: a.name, model: a.model, mode: a.mode, instructions: a.instructions, repo: a.repo, agentId: agent.id, agentVersion: agent.version, sessionId: null }
  saved.agents.push(made)
  await save(saved)
  return made
}

export async function forgetCloudAgent (id: string): Promise<void> {
  const saved = await load()
  saved.agents = saved.agents.filter((a) => a.id !== id)
  await save(saved)
}

async function update (id: string, change: Partial<CloudAgent>): Promise<CloudAgent> {
  const saved = await load()
  const a = saved.agents.find((x) => x.id === id)
  if (!a) throw new Error('No such cloud agent')
  Object.assign(a, change)
  await save(saved)
  return a
}

async function ensureSession (a: CloudAgent): Promise<string> {
  if (a.sessionId) return a.sessionId
  const api = await client()
  const saved = await load()
  if (!saved.environmentId) throw new Error('No environment yet')
  const token = a.repo ? await githubToken() : null
  if (a.repo && !token) throw new Error('This agent mounts a GitHub repo: add a GitHub token first (Agents → Cloud settings)')
  const session = await api.beta.sessions.create({
    agent: { type: 'agent', id: a.agentId, version: a.agentVersion },
    environment_id: saved.environmentId,
    title: a.name,
    ...(a.repo && token ? { resources: [{ type: 'github_repository' as const, url: a.repo, mount_path: '/workspace/repo', authorization_token: token }] } : {})
  })
  await update(a.id, { sessionId: session.id })
  return session.id
}

// A cloud agent's chat: its session's events, polled while the screen is
// open (often while it works, now and then while it's idle).
export function useCloudChat (agent: CloudAgent): { items: ChatItem[], busy: boolean, error: string | null, actions: ChatActions } {
  const [events, setEvents] = useState<CloudEvent[]>([])
  const [error, setError] = useState<string | null>(null)
  const [session, setSession] = useState<string | null>(agent.sessionId)
  const kick = useRef<() => void>(() => {})

  useEffect(() => {
    // This run's own: a poll of an earlier session that ends after a new
    // chat started sees it's over.
    const alive = { current: true }
    if (session === null) { setEvents([]); return () => { alive.current = false } }
    const byId = new Map<string, CloudEvent>()
    let last: string | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    const poll = async (): Promise<void> => {
      timer = null
      try {
        const api = await client()
        const page = api.beta.sessions.events.list(session, last ? { 'created_at[gt]': last } : {})
        for await (const e of page) {
          const ev = e as unknown as CloudEvent
          byId.set(ev.id, ev)
          if (ev.processed_at && (last === null || ev.processed_at > last)) last = ev.processed_at
        }
        const all = [...byId.values()]
        if (alive.current) { setEvents(all); setError(null) }
      } catch (err) {
        if (alive.current) setError((err as Error).message)
      }
      if (alive.current) timer = setTimeout(() => { void poll() }, cloudBusy([...byId.values()]) ? 1500 : 6000)
    }
    kick.current = () => { if (timer) clearTimeout(timer); void poll() }
    void poll()
    return () => { alive.current = false; if (timer) clearTimeout(timer) }
  }, [session])

  const sendEvents = useCallback(async (list: Anthropic.Beta.Sessions.EventSendParams['events']) => {
    const id = await ensureSession({ ...agent, sessionId: session })
    if (id !== session) setSession(id)
    await (await client()).beta.sessions.events.send(id, { events: list })
    kick.current()
  }, [agent, session])

  const actions: ChatActions = {
    send: async (text) => { await sendEvents([{ type: 'user.message', content: [{ type: 'text', text }] }]) },
    stop: async () => { if (session) await sendEvents([{ type: 'user.interrupt' }]) },
    approve: async (id, allow) => { await sendEvents([{ type: 'user.tool_confirmation', tool_use_id: id, result: allow ? 'allow' : 'deny' }]) },
    answer: null,
    newChat: async () => { await update(agent.id, { sessionId: null }); setSession(null) }
  }
  return { items: cloudItems(events), busy: cloudBusy(events), error, actions }
}

// One turn of a cloud agent, run to its end: sends `text` in its current
// session (making one if it has none) and waits until the agent goes
// idle. A tool call it holds for you waits in its own chat, as any. For a
// group's or a workflow's job (cloud-worker.ts).
export async function cloudTurn (agentId: string, text: string, signal?: AbortSignal): Promise<{ ok: boolean, why: string | null, reply: string }> {
  const agent = (await load()).agents.find((a) => a.id === agentId)
  if (!agent) throw new Error('That cloud agent isn’t on this phone')
  const api = await client()
  const session = await ensureSession(agent)
  // What the session had before: only what comes after counts.
  const before = new Set<string>()
  let last: string | null = null
  const read = async (into: Map<string, CloudEvent>): Promise<void> => {
    for await (const e of api.beta.sessions.events.list(session, last ? { 'created_at[gt]': last } : {})) {
      const ev = e as unknown as CloudEvent
      into.set(ev.id, ev)
      if (ev.processed_at && (last === null || ev.processed_at > last)) last = ev.processed_at
    }
  }
  const old = new Map<string, CloudEvent>()
  await read(old)
  for (const id of old.keys()) before.add(id)
  await api.beta.sessions.events.send(session, { events: [{ type: 'user.message', content: [{ type: 'text', text }] }] })
  const seen = new Map<string, CloudEvent>()
  for (;;) {
    if (signal?.aborted) {
      await api.beta.sessions.events.send(session, { events: [{ type: 'user.interrupt' }] }).catch(() => {})
      return { ok: false, why: 'Stopped', reply: '' }
    }
    await read(seen)
    const all = [...seen.values()].filter((e) => !before.has(e.id))
    // The turn starts at its message, once that's listed.
    const from = all.findIndex((e) => e.type === 'user.message')
    const after = from === -1 ? [] : all.slice(from + 1)
    const end = after.find((e) => e.type === 'session.error' || e.type === 'session.status_terminated' || (e.type === 'session.status_idle' && e.stop_reason?.type !== 'requires_action'))
    if (end !== undefined) {
      const replies = after.filter((e) => e.type === 'agent.message').map((e) => (e.content ?? []).map((c) => c.type === 'text' ? c.text ?? '' : '').join('')).filter((t) => t.trim() !== '')
      if (end.type === 'session.status_idle') return { ok: true, why: null, reply: replies.at(-1) ?? '' }
      return { ok: false, why: end.type === 'session.error' ? end.error?.message ?? 'The session hit an error' : 'The session ended', reply: '' }
    }
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
}
