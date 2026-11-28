// Your computers that host agents (pai daemon --host), reached through
// pai's worklet as devices of your identity: their agents, and a live
// chat with each (packages/pai/src/host/host.ts has the methods).
import { useCallback, useEffect, useRef, useState } from 'react'
import { pai } from './worklet'
import { hostItems } from './chat'
import type { ChatActions, ChatItem, HostEvent } from './chat'

export interface HostInfo {
  name: string
  epoch: string
  roots: string[]
  harnesses: Array<{ name: string, installed: boolean, chat: boolean }>
}

export interface Host { device: string, name: string | null, info: HostInfo }

export type AgentMode = 'ask' | 'edits' | 'read'

export interface HostAgent {
  id: string
  name: string
  harness: string
  model: string | null
  cwd: string
  instructions: string | null
  mode: AgentMode
  allowed: string[]
  busy: boolean
  waiting: number
}

export interface Diff { git: boolean, files: Array<{ path: string, status: string, patch: string }>, truncated: boolean }

export async function hosts (): Promise<Host[]> {
  return await pai.call<Host[]>('hosts', {}, 30_000)
}

export async function call<T> (device: string, method: string, params: object = {}, timeout = 60_000): Promise<T> {
  return await pai.call<T>('host', { device, method, params }, timeout)
}

export const agents = async (device: string): Promise<HostAgent[]> => (await call<{ agents: HostAgent[] }>(device, 'Agents')).agents
export const folders = async (device: string, path?: string): Promise<{ path: string | null, parent: string | null, dirs: string[] }> => await call(device, 'Folders', path === undefined ? {} : { path })
export const createAgent = async (device: string, a: { name: string, cwd: string, model?: string, instructions?: string, mode: AgentMode }): Promise<HostAgent> => await call(device, 'CreateAgent', a)
export const updateAgent = async (device: string, id: string, change: Partial<Omit<HostAgent, 'id' | 'busy' | 'waiting'>>): Promise<HostAgent> => await call(device, 'UpdateAgent', { id, ...change })
export const deleteAgent = async (device: string, id: string): Promise<void> => { await call(device, 'DeleteAgent', { id }) }
export const diff = async (device: string, agent: string): Promise<Diff> => await call(device, 'Diff', { agent })

// A host agent's chat: its history, then its events as they come (a long
// poll on the host), while the screen is open.
export function useHostChat (device: string, agent: string): { items: ChatItem[], busy: boolean, error: string | null, actions: ChatActions } {
  const [items, setItems] = useState<ChatItem[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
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
          const res = await call<{ epoch: string, seq: number, reset: boolean, events: HostEvent[] }>(device, 'Events', { after: seq, wait: 25_000, ...(epoch ? { epoch } : {}) }, 45_000)
          if (!alive.current) return
          if (res.reset) { epoch = undefined; continue }
          seq = res.seq
          const mine = res.events.filter((e) => e.agent === agent)
          if (mine.length > 0) {
            show(hostItems(mine, shown))
            for (const e of mine) {
              if (e.kind === 'user') setBusy(true)
              if (e.kind === 'done') setBusy(false)
            }
          }
          setError(null)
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
    approve: useCallback(async (id: string, allow: boolean, always?: boolean) => { await call(device, 'Approve', { approvalId: id, allow, always: always === true }) }, [device]),
    newChat: useCallback(async () => { await call(device, 'NewChat', { agent }) }, [device, agent])
  }
  return { items, busy, error, actions }
}
