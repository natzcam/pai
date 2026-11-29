// This phone: which device it is, your other devices, its lock, how it
// looks, and leaving.
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { Alert, Switch, Text, View } from 'react-native'
import { pai } from './worklet'
import { lockWanted, setLockWanted } from './secrets'
import { canLock } from './Lock'
import type { Status } from './types'
import { Body, Button, Card, List, ListRow, Note, Section, Small, space, type, useAppearance, useTheme } from './ui'
import type { Appearance } from './ui'

const APPEARANCES: Array<{ appearance: Appearance, label: string, detail: string }> = [
  { appearance: 'system', label: 'As the phone is set', detail: 'Light or dark with the phone' },
  { appearance: 'light', label: 'Light', detail: '' },
  { appearance: 'dark', label: 'Dark', detail: '' }
]

export function Device ({ status, onLeft }: { status: Status, onLeft: (s: Status) => void }): ReactNode {
  const t = useTheme()
  const { appearance, setAppearance } = useAppearance()
  const [lock, setLock] = useState<boolean | null>(null)
  const [lockable, setLockable] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    lockWanted().then(setLock, () => { setLock(true) })
    canLock().then(setLockable, () => { setLockable(false) })
  }, [])

  function leave (): void {
    Alert.alert('Leave this identity?', 'This phone stops acting as you, and its pai data is deleted. One of your other devices has to be running.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Leave',
        style: 'destructive',
        onPress: () => {
          setBusy('leave')
          setError(null)
          pai.leave().then(onLeft, (err: Error) => { setError(err.message) }).finally(() => { setBusy(null) })
        }
      }
    ])
  }

  function wipe (): void {
    Alert.alert('Wipe this phone?', `Its keys and pai data are deleted here, but your identity still lists it: remove it from another device with\n\npai device remove ${status.device ?? ''}`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Wipe', style: 'destructive', onPress: () => { pai.wipe().then(onLeft, (err: Error) => { setError(err.message) }) } }
    ])
  }

  return (
    <View>
      <Section title='This phone'>
        <Card>
          <Body>{status.name ?? 'phone'}</Body>
          <Small>Device</Small>
          <Body mono>{status.device ?? '…'}</Body>
          <Small>Identity</Small>
          <Body mono>{status.identity ?? '…'}</Body>
          <Small>{status.peers > 0 ? `Connected to ${status.peers} device${status.peers === 1 ? '' : 's'}` : 'Not connected to another device right now'}</Small>
        </Card>
      </Section>

      <Section title='Your devices' count={status.devices.length}>
        <List>
          {status.devices.map((d) => (
            <ListRow
              key={d.device}
              icon={d.device === status.device ? 'phone-portrait-outline' : 'laptop-outline'}
              title={`${d.name ?? 'device'}${d.device === status.device ? ' (this phone)' : ''}`}
              detail={`${d.device === status.device ? 'here' : d.connected ? 'connected' : 'not connected now'} · ${d.device.slice(0, 8)}…`}
              right={d.device !== status.device && <View accessibilityLabel={d.connected ? 'connected' : 'not connected'} style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: d.connected ? t.ok : t.line }} />}
            />
          ))}
        </List>
        <Small>Add another (a computer, a second phone) with `pai device invite` on a computer; remove one with `pai device remove`.</Small>
      </Section>

      <Section title='Lock'>
        <Card>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.md }}>
            <Text style={[type.headline, { flex: 1, color: t.text }]}>Ask for your unlock to open pai</Text>
            <Switch
              value={lock === true && lockable}
              disabled={!lockable || lock === null}
              onValueChange={(on) => { setLock(on); setLockWanted(on).catch(() => {}) }}
              accessibilityLabel='Ask for your unlock to open pai'
            />
          </View>
          {!lockable && <Note color={t.warn}>This phone has no screen lock, so pai can’t lock either: anyone holding it can act as you. Set a screen lock in the phone’s settings.</Note>}
        </Card>
      </Section>

      <Section title='Appearance'>
        <List>
          {APPEARANCES.map((a) => (
            <ListRow key={a.appearance} title={a.label} detail={a.detail} selected={appearance === a.appearance} onPress={() => { setAppearance(a.appearance) }} />
          ))}
        </List>
      </Section>

      <Section title='Leave'>
        <Card>
          <Small>Stop using this phone as you: it’s removed from your identity, and its keys and data are deleted.</Small>
          <Button kind='danger' icon='log-out-outline' label='Leave this identity' busy={busy === 'leave'} onPress={leave} />
          {error !== null && (
            <>
              <Note color={t.danger}>{error}</Note>
              <Button kind='plain' label='Wipe this phone anyway' onPress={wipe} />
            </>
          )}
        </Card>
      </Section>
    </View>
  )
}
