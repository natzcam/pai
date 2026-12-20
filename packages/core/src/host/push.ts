// Notifications to the person's phones while pai is closed, through Expo
// Push: each phone hands its Expo push token to its identity's computers
// (pai/host/SetPush, over the identity's own authenticated connections,
// so only its own devices ever hold it), and a computer posts to Expo
// itself, with no server of pai's in between. Tapping one opens the
// agent's chat (`data`). A push travels through Expo and Apple or Google
// in plaintext, so it names the agent, the computer and the tool it wants,
// never what it said or the command it wants to run.

export const EXPO_PUSH = 'https://exp.host/--/api/v2/push/send'

// What a notification says, and which chat a tap opens (none: a tap
// just opens the app).
export interface Note { body: string, agent?: string, host?: string }

export function isPushToken (v: unknown): v is string {
  return typeof v === 'string' && v.length <= 200 && /^(ExponentPushToken|ExpoPushToken)\[[^\]\s]+\]$/.test(v)
}

// Sends `note` to every token; returns the tokens Expo says are no longer
// registered (the app was uninstalled, or notifications turned off).
export async function push (url: string, tokens: string[], note: Note): Promise<string[]> {
  if (tokens.length === 0) return []
  const messages = tokens.map((to) => ({
    to,
    title: 'pai',
    body: note.body,
    sound: 'default',
    priority: 'high',
    channelId: 'agents',
    data: { ...(note.agent ? { agent: note.agent } : {}), ...(note.host ? { host: note.host } : {}) }
  }))
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(messages),
    signal: AbortSignal.timeout(10_000)
  })
  if (!res.ok) throw new Error(`Expo Push said ${res.status}`)
  const tickets = ((await res.json().catch(() => null)) as { data?: Array<{ status?: string, details?: { error?: string } }> } | null)?.data ?? []
  return tokens.filter((_, i) => tickets[i]?.status === 'error' && tickets[i]?.details?.error === 'DeviceNotRegistered')
}
