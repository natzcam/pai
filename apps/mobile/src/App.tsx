import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { Alert, Pressable, ScrollView, StyleSheet, Text, View, useColorScheme } from 'react-native'
import { StatusBar } from 'expo-status-bar'
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context'
import { pai } from './worklet'
import type { Status } from './types'
import { Join } from './Join'
import { Device } from './Device'
import { onOpen, startNotifications } from './notifications'
import { Agents } from './Agents'
import { Lock } from './Lock'
import { Button, DARK, LIGHT, Note, Small, ThemeContext, useTheme } from './ui'
import { forgetSecrets } from './secrets'

type Tab = 'agents' | 'device'

export default function App (): ReactNode {
  const theme = useColorScheme() === 'dark' ? DARK : LIGHT
  return (
    <ThemeContext.Provider value={theme}>
      <SafeAreaProvider>
        <SafeAreaView style={{ flex: 1, backgroundColor: theme.bg }} edges={['top', 'left', 'right']}>
          <StatusBar style={theme === DARK ? 'light' : 'dark'} />
          <Root />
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
      <View style={[styles.center, { gap: 12 }]}>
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

  return (
    <View style={{ flex: 1 }}>
      <View style={[styles.header, { borderColor: t.line }]}>
        <View style={{ flex: 1 }}>
          <Text style={[styles.name, { color: t.text }]}>{status.name ?? 'pai'}</Text>
          <Small>{status.devices.length > 1 ? `${status.devices.length - 1} other device${status.devices.length === 2 ? '' : 's'} of yours` : 'no other device yet'}</Small>
        </View>
        <View style={[styles.dot, { backgroundColor: status.peers === 0 ? t.warn : t.ok }]} />
        <Small>{status.peers === 0 ? 'connecting…' : `${status.peers} connected`}</Small>
      </View>
      {status.problem !== null && <Note color={t.danger}>{status.problem}</Note>}
      {!status.running && (
        <View style={{ gap: 8, padding: 16 }}>
          <Note color={t.warn}>pai isn’t running on this phone right now.</Note>
          <Button kind='plain' label='Start again' onPress={() => { pai.start().then(setStatus, () => {}) }} />
        </View>
      )}
      {tab === 'agents' && <View style={{ flex: 1 }}><Agents /></View>}
      {tab === 'device' && <ScrollView contentContainerStyle={styles.page}><Device status={status} onLeft={onLeft} /></ScrollView>}
      <SafeAreaView edges={['bottom']} style={[styles.tabs, { borderColor: t.line, backgroundColor: t.card }]}>
        <TabButton label='Agents' active={tab === 'agents'} onPress={() => { setTab('agents') }} />
        <TabButton label='This phone' active={tab === 'device'} onPress={() => { setTab('device') }} />
      </SafeAreaView>
    </View>
  )
}

function TabButton ({ label, badge, active, onPress }: { label: string, badge?: number, active: boolean, onPress: () => void }): ReactNode {
  const t = useTheme()
  return (
    <Pressable onPress={onPress} style={styles.tab} accessibilityRole='tab' accessibilityState={{ selected: active }} accessibilityLabel={badge ? `${label}, ${badge} waiting` : label}>
      <Text style={[styles.tabText, { color: active ? t.accent : t.muted }]}>{label}</Text>
      {badge !== undefined && badge > 0 && <Text style={[styles.badge, { backgroundColor: t.accent, color: t.onAccent }]}>{badge}</Text>}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 20, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  name: { fontSize: 20, fontWeight: '700' },
  dot: { width: 8, height: 8, borderRadius: 4 },
  page: { padding: 16, paddingBottom: 40 },
  tabs: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth },
  tab: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 12, flexDirection: 'row', gap: 6 },
  tabText: { fontSize: 14, fontWeight: '600' },
  badge: { fontSize: 11, fontWeight: '700', minWidth: 18, textAlign: 'center', borderRadius: 9, paddingHorizontal: 5, overflow: 'hidden' }
})
