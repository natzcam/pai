import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { Alert, Pressable, ScrollView, StyleSheet, Text, View, useColorScheme } from 'react-native'
import { StatusBar } from 'expo-status-bar'
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'
import { pai } from './worklet'
import type { Status } from './types'
import { Join } from './Join'
import { Device } from './Device'
import { onOpen, startNotifications } from './notifications'
import { Agents } from './Agents'
import { Lock } from './Lock'
import { BackSwipe, Button, DARK, Header, IOS, Icon, LIGHT, Note, Small, TOUCH, ThemeContext, radius, space, type, useBack, useTheme } from './ui'
import type { IconName } from './ui'
import { forgetSecrets } from './secrets'

type Tab = 'agents' | 'device'

export default function App (): ReactNode {
  const theme = useColorScheme() === 'dark' ? DARK : LIGHT
  return (
    <ThemeContext.Provider value={theme}>
      <SafeAreaProvider>
        <SafeAreaView style={{ flex: 1, backgroundColor: theme.bg }} edges={['top', 'left', 'right']}>
          <StatusBar style={theme === DARK ? 'light' : 'dark'} />
          <BackSwipe><Root /></BackSwipe>
        </SafeAreaView>
      </SafeAreaProvider>
    </ThemeContext.Provider>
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
          <Header title='This phone' subtitle={line} right={dot} />
          <ScrollView contentContainerStyle={styles.page}><Device status={status} onLeft={onLeft} /></ScrollView>
        </View>
      )}
      {!nested && (
        <SafeAreaView edges={['bottom']} style={[styles.tabs, { borderColor: t.line, backgroundColor: t.card }]}>
          <TabButton label='Agents' icon='smart-toy' active={tab === 'agents'} onPress={() => { setTab('agents') }} />
          <TabButton label='This phone' icon='smartphone' active={tab === 'device'} onPress={() => { setTab('device') }} />
        </SafeAreaView>
      )}
    </View>
  )
}

// Material's navigation bar (an indicator behind the icon) on Android;
// iOS's tab bar (the icon and label tinted) on iOS.
function TabButton ({ label, icon, active, onPress }: { label: string, icon: IconName, active: boolean, onPress: () => void }): ReactNode {
  const t = useTheme()
  if (IOS) {
    return (
      <Pressable onPress={onPress} style={styles.tab} accessibilityRole='tab' accessibilityState={{ selected: active }} accessibilityLabel={label}>
        <Icon name={icon} color={active ? t.accent : t.muted} size={26} />
        <Text style={{ fontSize: 10, fontWeight: '500', color: active ? t.accent : t.muted }}>{label}</Text>
      </Pressable>
    )
  }
  return (
    <Pressable onPress={onPress} style={styles.tab} accessibilityRole='tab' accessibilityState={{ selected: active }} accessibilityLabel={label}>
      <View style={[styles.pill, { backgroundColor: active ? t.accentSoft : 'transparent' }]}>
        <Icon name={icon} color={active ? t.accent : t.muted} size={24} />
      </View>
      <Text style={[type.label, { fontSize: 12, color: active ? t.text : t.muted }]}>{label}</Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: space.xl },
  banner: { paddingHorizontal: space.lg, paddingTop: space.md },
  dot: { width: 10, height: 10, borderRadius: 5, marginRight: space.lg },
  page: { paddingHorizontal: space.lg, paddingBottom: space.xxl },
  tabs: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, paddingTop: IOS ? space.xs : space.md, paddingBottom: IOS ? 0 : space.sm },
  tab: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: IOS ? 2 : space.xs, minHeight: TOUCH },
  pill: { width: 64, height: 32, borderRadius: radius.full, alignItems: 'center', justifyContent: 'center' }
})
