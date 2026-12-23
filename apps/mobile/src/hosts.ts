// Your computers that host agents (pai daemon), reached through
// pai's worklet as devices of your identity: their agents, and a live
// chat with each (packages/core/src/host/host.ts has the methods).
import { useCallback, useEffect, useState } from 'react'
import { pai } from './worklet'
import { hostItems } from './chat'
import type { ChatActions, ChatItem, HostEvent } from './chat'

export interface HostInfo {
  name: string
  epoch: string
  // Where folder browsing starts.
  home: string
  harnesses: Array<{ name: string, installed: boolean }>
}

export interface Host { device: string, name: string | null, info: HostInfo }

// A folder on a host: the folders in it (the first few hundred, and how
// many more), and the one above it (null at the top).
export interface Folders { path: string, parent: string | null, dirs: string[], more: number }

export type AgentMode = 'ask' | 'edits' | 'read'
// Claude Code, Codex, Antigravity, or a local model (Ollama, LM Studio) with no tools.
export type Harness = 'claude' | 'codex' | 'antigravity' | 'local'

export interface HostAgent {
  id: string
  name: string
  harness: Harness
  model: string | null
  cwd: string
  // A local agent's server.
  url: string | null
  instructions: string | null
  mode: AgentMode
  allowed: string[]
  // Its conversation on the computer (null: none yet).
  session: string | null
  busy: boolean
  // What waits for you: permission requests and questions.
  waiting: number
  // Its chat's latest message.
  last: { at: number, text: string } | null
  // The command that goes on with its conversation on the computer.
  resume: string | null
}

// What an agent changed, per file: `added` and `removed` lines are null
// when there's nothing to count (a binary file, one too big to show).
export interface Diff { git: boolean, files: Array<{ path: string, status: string, patch: string, added: number | null, removed: number | null }>, truncated: boolean }

export async function hosts (): Promise<Host[]> {
  return await pai.call<Host[]>('hosts', {}, 30_000)
}

export async function call<T> (device: string, method: string, params: object = {}, timeout = 60_000): Promise<T> {
  return await pai.call<T>('host', { device, method, params }, timeout)
}

export const agents = async (device: string): Promise<HostAgent[]> => (await call<{ agents: HostAgent[] }>(device, 'Agents')).agents
export const folders = async (device: string, path?: string): Promise<Folders> => await call(device, 'Folders', path === undefined ? {} : { path })
export const createAgent = async (device: string, a: { name: string, harness: Harness, cwd?: string, url?: string, model?: string, instructions?: string, mode: AgentMode }): Promise<HostAgent> => await call(device, 'CreateAgent', a)
export const updateAgent = async (device: string, id: string, change: Partial<Omit<HostAgent, 'id' | 'busy' | 'waiting' | 'last' | 'resume' | 'session'>>): Promise<HostAgent> => await call(device, 'UpdateAgent', { id, ...change })
export const deleteAgent = async (device: string, id: string): Promise<void> => { await call(device, 'DeleteAgent', { id }) }
export const diff = async (device: string, agent: string): Promise<Diff> => await call(device, 'Diff', { agent })
// How much it changed (null: it can't say in full), without the patches.
export interface DiffSize { added: number, removed: number }
export const diffSize = async (device: string, agent: string): Promise<DiffSize | null> => (await call<{ size: DiffSize | null }>(device, 'DiffSize', { agent })).size

export interface LocalServer { name: string, url: string, up: boolean, models: string[] }
// The local model servers up on the host (and `url`'s), with their models.
export const models = async (device: string, url?: string): Promise<LocalServer[]> => (await call<{ servers: LocalServer[] }>(device, 'Models', url ? { url } : {}, 20_000)).servers

// This phone's Expo push token, for the host's notifications (null: none).
export const setPush = async (device: string, token: string | null): Promise<void> => { await call(device, 'SetPush', { token }) }

// A host agent's chat: its history, then its events as they come (a long
// poll on the host), while the screen is open.
export function useHostChat (device: string, agent: string): { items: ChatItem[], busy: boolean, error: string | null, actions: ChatActions } {
  const [items, setItems] = useState<ChatItem[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    const alive = { current: true }
    let seq = 0
    let epoch: string | undefined
    let shown: ChatItem[] = []
    const show = (next: ChatItem[]): void => { shown = next; if (alive.current) setItems(next) }
    const reload = async (): Promise<void> => {
      const h = await call<{ epoch: string, seq: number, events: HostEvent[] }>(device, 'History', { agent })
      epoch = h.epoch
      seq = h.seq
      show(hostItems(h.events))
      const me = (await agents(device)).find((a) => a.id === agent)
      if (alive.current) setBusy(me?.busy === true)
    }
    void (async () => {
      while (alive.current) {
        try {
          if (epoch === undefined) await reload()
          // Reached again: the poll below can wait a while with nothing to say.
          if (!alive.current) return
          setError(null)
          // Reading on from `seq` tells the host this chat has seen it all
          // (what it hasn't, it notifies about).
          const res = await call<{ epoch: string, seq: number, reset: boolean, events: HostEvent[] }>(device, 'Events', { after: seq, wait: 25_000, watching: agent, ...(epoch ? { epoch } : {}) }, 45_000)
          if (!alive.current) return
          if (res.reset) { epoch = undefined; continue }
          const mine = res.events.filter((e) => e.agent === agent && e.seq > seq)
          seq = res.seq
          if (mine.length > 0) {
            show(hostItems(mine, shown))
            for (const e of mine) {
              if (e.kind === 'user') setBusy(true)
              if (e.kind === 'done') setBusy(false)
            }
          }
        } catch (err) {
          if (!alive.current) return
          setError((err as Error).message)
          epoch = undefined
          await new Promise((resolve) => setTimeout(resolve, 3000))
        }
      }
    })()
    return () => { alive.current = false }
  }, [device, agent])

  const actions: ChatActions = {
    send: useCallback(async (text: string) => { await call(device, 'Send', { agent, text }) }, [device, agent]),
    stop: useCallback(async () => { await call(device, 'Stop', { agent }) }, [device, agent]),
    approve: useCallback(async (id: string, allow: boolean, always?: boolean, message?: string) => { await call(device, 'Approve', { approvalId: id, allow, always: always === true, ...(message ? { message } : {}) }) }, [device]),
    answer: useCallback(async (id: string, text: string) => { await call(device, 'Answer', { questionId: id, text }) }, [device]),
    newChat: useCallback(async () => { await call(device, 'NewChat', { agent }) }, [device, agent])
  }
  return { items, busy, error, actions }
}
