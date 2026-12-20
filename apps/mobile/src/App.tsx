import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Alert, Appearance as NativeAppearance, Pressable, ScrollView, StyleSheet, Text, View, useColorScheme } from 'react-native'
import { StatusBar } from 'expo-status-bar'
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'
import { pai } from './worklet'
import type { Status } from './types'
import { Join } from './Join'
import { Device } from './Device'
import { onOpen, startNotifications } from './notifications'
import { Agents } from './Agents'
import { useCloudWorker } from './cloud-worker'
import { Lock } from './Lock'
import { AppearanceContext, BackSwipe, Button, Header, Icon, Note, Small, TOUCH, ThemeContext, radius, space, themeFor, type, useBack, useTheme } from './ui'
import type { Appearance, IconName } from './ui'
import { forgetSecrets, saveAppearance, savedAppearance } from './secrets'

type Tab = 'agents' | 'device'

// The native parts (alerts, switches, the keyboard) follow it too.
function applyNative (a: Appearance): void {
  NativeAppearance.setColorScheme(a === 'system' ? 'unspecified' : a)
}

export default function App (): ReactNode {
  const scheme = useColorScheme()
  // Until the saved choice is read, nothing's drawn: no flash of the
  // other theme.
  const [appearance, setAppearance] = useState<Appearance | null>(null)
  const chosen = useRef(false)
  useEffect(() => {
    savedAppearance().catch((): Appearance => 'system').then((a) => {
      if (chosen.current) return
      applyNative(a)
      setAppearance(a)
    })
  }, [])
  const choose = useCallback((a: Appearance) => {
    chosen.current = true
    applyNative(a)
    setAppearance(a)
    saveAppearance(a).catch(() => {})
  }, [])
  if (appearance === null) return null
  const theme = themeFor(appearance, scheme)
  return (
    <AppearanceContext.Provider value={{ appearance, setAppearance: choose }}>
      <ThemeContext.Provider value={theme}>
        <SafeAreaProvider>
          <SafeAreaView style={{ flex: 1, backgroundColor: theme.bg }} edges={['top', 'left', 'right']}>
            <StatusBar style={theme.dark ? 'light' : 'dark'} />
            <BackSwipe><Root /></BackSwipe>
          </SafeAreaView>
        </SafeAreaProvider>
      </ThemeContext.Provider>
    </AppearanceContext.Provider>
  )
}

function Root (): ReactNode {
  const t = useTheme()
  const [status, setStatus] = useState<Status | null>(null)
  const [error, setError] = useState<string | null>(null)

  const start = useCallback(() => {
    setError(null)
    pai.init().then(setStatus, (err: Error) => { setError(err.message) })
  }, [])

  useEffect(() => {
    startNotifications()
    start()
    return pai.onChange(setStatus)
  }, [start])

  // A start that fails every time (say, keys the OS can no longer read)
  // must not leave the app stuck: starting over forgets them.
  if (error !== null) {
    return (
      <View style={[styles.center, { gap: space.md }]}>
        <Note color={t.danger}>pai couldn’t start: {error}</Note>
        <Button label='Try again' onPress={start} />
        <Button kind='danger' label='Forget this phone’s keys and start over' onPress={() => {
          Alert.alert('Start over?', 'This phone forgets its keys and joins again from scratch. Remove the old device from a computer with pai device remove.', [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Start over', style: 'destructive', onPress: () => { forgetSecrets().finally(start) } }
          ])
        }} />
      </View>
    )
  }
  if (status === null) return <View style={styles.center}><Small>Starting pai…</Small></View>
  if (!status.joined) return <Join onJoined={setStatus} />
  return <Lock><Home status={status} onLeft={setStatus} /></Lock>
}

function Home ({ status: given, onLeft }: { status: Status, onLeft: (s: Status) => void }): ReactNode {
  const t = useTheme()
  const [tab, setTab] = useState<Tab>('agents')
  // An agent's chat, or a form, is open under Agents: the tabs make way.
  const [nested, setNested] = useState(false)
  // With the tabs gone, the screen keeps clear of the gesture bar itself.
  const insets = useSafeAreaInsets()
  // Change events carry the status; a timer refreshes it too (devices
  // come and go without one).
  const [status, setStatus] = useState<Status>(given)
  useEffect(() => { setStatus(given) }, [given])
  // This phone runs its cloud agents' turns in groups and workflows.
  useCloudWorker(status.running ? status.device : null)
  useEffect(() => {
    const off = pai.onChange(setStatus)
    const every = setInterval(() => { pai.status().then(setStatus, () => {}) }, 15_000)
    return () => { off(); clearInterval(every) }
  }, [])
  // A notification tapped: its chat is under Agents.
  useEffect(() => onOpen(() => { setTab('agents') }), [])
  // Android's back from This phone goes to Agents, not out of the app
  // (iOS has no back between tabs).
  useBack(tab === 'device' ? () => { setTab('agents') } : undefined, { swipe: false })

  const others = status.devices.length - 1
  const line = `${status.name ?? 'phone'} · ${status.peers === 0 ? 'connecting…' : `${status.peers} connected`}${others > 0 ? '' : ' · no other device yet'}`
  const dot = <View accessibilityLabel={status.peers === 0 ? 'Connecting' : 'Connected'} style={[styles.dot, { backgroundColor: status.peers === 0 ? t.warn : t.ok }]} />

  return (
    <View style={{ flex: 1 }}>
      {status.problem !== null && <View style={styles.banner}><Note color={t.danger}>{status.problem}</Note></View>}
      {!status.running && (
        <View style={[styles.banner, { gap: space.sm }]}>
          <Note color={t.warn}>pai isn’t running on this phone right now.</Note>
          <Button kind='plain' label='Start again' onPress={() => { pai.start().then(setStatus, () => {}) }} />
        </View>
      )}
      {tab === 'agents' && <View style={{ flex: 1, paddingBottom: nested ? insets.bottom : 0 }}><Agents status={line} statusDot={dot} onNested={setNested} /></View>}
      {tab === 'device' && (
        <View style={{ flex: 1 }}>
          <Header title='This phone' subtitle={line} lead={dot} />
          <ScrollView contentContainerStyle={styles.page}><Device status={status} onLeft={onLeft} /></ScrollView>
        </View>
      )}
      {!nested && (
        <SafeAreaView edges={['bottom']} style={styles.tabs}>
          <View accessibilityRole='tablist' style={[styles.pillBar, { backgroundColor: t.card, borderColor: t.line }, !t.dark && styles.lifted]}>
            <TabButton label='Agents' icon='sparkles-outline' active={tab === 'agents'} onPress={() => { setTab('agents') }} />
            <TabButton label='This phone' icon='phone-portrait-outline' active={tab === 'device'} onPress={() => { setTab('device') }} />
          </View>
        </SafeAreaView>
      )}
    </View>
  )
}

// One of the tabs, on the bar's pill: the current one filled.
function TabButton ({ label, icon, active, onPress }: { label: string, icon: IconName, active: boolean, onPress: () => void }): ReactNode {
  const t = useTheme()
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.tab, { backgroundColor: active ? t.accent : pressed ? t.pressed : 'transparent' }]} accessibilityRole='tab' accessibilityState={{ selected: active }} accessibilityLabel={label}>
      <Icon name={icon} color={active ? t.onAccent : t.muted} size={20} />
      <Text style={[type.label, { color: active ? t.onAccent : t.muted }]}>{label}</Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: space.xl },
  banner: { paddingHorizontal: space.lg, paddingTop: space.md },
  dot: { width: 8, height: 8, borderRadius: 4 },
  page: { paddingHorizontal: space.lg, paddingBottom: space.xxl },
  tabs: { alignItems: 'center', paddingTop: space.sm, paddingBottom: space.md },
  pillBar: { flexDirection: 'row', gap: space.xs, padding: 6, borderRadius: radius.full, borderWidth: StyleSheet.hairlineWidth },
  lifted: { boxShadow: '0 6px 24px rgba(28, 27, 25, 0.10)' },
  tab: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.sm, minHeight: TOUCH, paddingHorizontal: space.lg + 2, borderRadius: radius.full }
})
