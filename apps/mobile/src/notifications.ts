// Notifications, for one reason: pai runs only while the app is open, and
// an agent on one of your computers that needs your yes, or is done,
// shouldn't wait for you to look. The computer (packages/core/src/host)
// sends them itself through Expo Push, with no server of pai's in between:
// this phone hands its Expo push token to each of your computers it finds
// (pai/host/SetPush, over your identity's own connections, so only your
// own devices ever hold it). A computer pushes only what this phone hasn't
// seen in that agent's chat.
//
// No messages or commands in any of them: a push travels through Expo and
// Apple or Google in plaintext. It names the agent, the computer and the
// tool it wants, and tapping it opens that agent's chat.
import Constants from 'expo-constants'
import { File, Paths } from 'expo-file-system'
import * as Notifications from 'expo-notifications'
import { Alert, AppState, Platform } from 'react-native'
import { setPush } from './hosts'

// Android groups notifications by channel; the computers push on this one
// (`channelId` in push.ts), high importance so they show as a heads-up.
const CHANNEL = 'agents'

// A computer pushes only what the open chat hasn't shown, so whatever
// arrives while the app is open is news: shown as a banner too.
Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false })
})

// Asked once per install, the first time it matters (making an agent, or
// sending one a message), with a line on why first: iOS shows its own
// prompt only once ever, and asking cold gets a no that can't be undone
// from inside the app.
function promptShownFile (): File {
  return new File(Paths.document, 'notification-prompt-shown')
}

const REASON = 'pai runs only while it’s open. Notifications let your computers tell you when an agent needs your yes, or is done, so you don’t have to keep checking.'

let asking: Promise<boolean> | null = null

// Never throws, never asks twice at once. Resolves whether notifications are allowed.
export function ensureNotificationPermission (): Promise<boolean> {
  return (asking ??= ask().catch(() => false).finally(() => { asking = null }))
}

async function ask (): Promise<boolean> {
  const current = await Notifications.getPermissionsAsync()
  if (current.granted) {
    void loadToken()
    return true
  }
  const file = promptShownFile()
  if (file.exists || !current.canAskAgain) return false
  file.create()
  const proceed = await new Promise<boolean>((resolve) => {
    Alert.alert('Allow notifications?', REASON, [
      { text: 'Not now', style: 'cancel', onPress: () => { resolve(false) } },
      { text: 'Continue', onPress: () => { resolve(true) } }
    ], { cancelable: false })
  })
  if (!proceed) return false
  const result = await Notifications.requestPermissionsAsync()
  if (result.granted) void loadToken()
  return result.granted
}

// This phone's Expo push token, once it has one, and the computers given
// it since the app last came to the front (a computer may have dropped it
// meanwhile: notifications turned off and on, a computer started afresh).
let token: string | null = null
const given = new Set<string>()

// Fails quietly where there's no token to be had (no Firebase config in
// the build on Android, a simulator, offline, no EAS project): then the
// computers just never push here.
async function loadToken (): Promise<void> {
  try {
    const projectId = (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId
    const { data } = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : {})
    if (data !== token) given.clear()
    token = data
    for (const device of [...waiting]) giveToken(device)
  } catch {}
}

// Computers found before the token was.
const waiting = new Set<string>()

// Gives a computer (by its device key) this phone's token, once per run.
export function giveToken (device: string): void {
  if (token === null) {
    waiting.add(device)
    return
  }
  waiting.delete(device)
  if (given.has(device)) return
  given.add(device)
  setPush(device, token).catch(() => { given.delete(device) })
}

// The chat a notification's tap asks for.
export interface Opened { host: string, agent: string }

let opened: Opened | null = null
const listeners = new Set<(o: Opened) => void>()

function openFrom (response: Notifications.NotificationResponse | null): void {
  const data = response?.notification.request.content.data as { host?: unknown, agent?: unknown } | undefined
  if (typeof data?.host !== 'string' || typeof data.agent !== 'string') return
  opened = { host: data.host, agent: data.agent }
  for (const l of listeners) l(opened)
}

// Calls `listener` with each tap, and with the one that opened the app.
export function onOpen (listener: (o: Opened) => void): () => void {
  listeners.add(listener)
  if (opened) listener(opened)
  return () => { listeners.delete(listener) }
}

// The tap has been acted on.
export function opening (o: Opened): void {
  if (opened === o) opened = null
}

// The agent's chat is on screen: what it said is seen.
export function clearAgent (agent: string): void {
  void Notifications.getPresentedNotificationsAsync().then(async (presented) => {
    await Promise.all(presented
      .filter((n) => (n.request.content.data as { agent?: unknown } | undefined)?.agent === agent)
      .map(async (n) => { await Notifications.dismissNotificationAsync(n.request.identifier) }))
  }).catch(() => {})
}

let started = false

// From App.tsx, once: the channel, the token if already allowed, and taps.
export function startNotifications (): void {
  if (started) return
  started = true
  if (Platform.OS === 'android') {
    // eslint-disable-next-line import/namespace
    void Notifications.setNotificationChannelAsync(CHANNEL, { name: 'Agents', importance: Notifications.AndroidImportance.HIGH }).catch(() => {})
  }
  void Notifications.getPermissionsAsync().then((status) => { if (status.granted) void loadToken() }).catch(() => {})
  AppState.addEventListener('change', (state) => {
    if (state !== 'active') return
    given.clear()
    void Notifications.getPermissionsAsync().then((status) => { if (status.granted) void loadToken() }).catch(() => {})
  })
  openFrom(Notifications.getLastNotificationResponse())
  Notifications.addNotificationResponseReceivedListener(openFrom)
}
