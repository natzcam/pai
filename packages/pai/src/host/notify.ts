// Notifications to the person's phone while the app is closed, through
// ntfy (https://ntfy.sh, or a server of their own): the host publishes to
// a topic, and the ntfy app on the phone, subscribed to it, shows them.
// Neither pai nor the host holds push credentials. A topic on a public
// server is as private as its name, so a host makes a long random one,
// and says only which agent and what happened (never what it said or
// which command it wants to run).

import { randomBytes } from 'node:crypto'

export const NTFY = 'https://ntfy.sh'

export interface Note { title: string, message: string, tags: string[], priority: 1 | 2 | 3 | 4 | 5 }

// A topic URL: http(s), with the topic as its last path segment.
export function topicUrl (url: string): { server: string, topic: string, url: string } {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new Error(`${url} isn't a URL`)
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('A notification topic is an http(s) URL')
  if (u.search || u.hash || u.username || u.password) throw new Error('A topic URL is the server and the topic, nothing else')
  const parts = u.pathname.split('/').filter(Boolean)
  const topic = parts.pop()
  if (!topic || !/^[-_A-Za-z0-9]{1,64}$/.test(topic)) throw new Error('The URL ends in the topic: letters, digits, - and _, up to 64')
  const server = `${u.origin}${parts.length ? '/' + parts.join('/') : ''}`
  return { server, topic, url: `${server}/${topic}` }
}

// A new topic on `server`, hard to guess.
export function newTopic (server = NTFY): string {
  const base = topicUrl(`${server.replace(/\/+$/, '')}/x`).server
  return `${base}/pai-${randomBytes(18).toString('base64url').replace(/[^A-Za-z0-9]/g, '')}`
}

// Publishes one note (ntfy's JSON form, so titles needn't be ASCII).
export async function publish (url: string, note: Note): Promise<void> {
  const { server, topic } = topicUrl(url)
  const res = await fetch(server, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ topic, ...note }),
    signal: AbortSignal.timeout(10_000)
  })
  if (!res.ok) throw new Error(`${server} said ${res.status}`)
}
