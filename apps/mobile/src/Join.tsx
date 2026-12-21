// Before anything else, the phone joins its person's identity as one more
// device: a pairing code from `pai device invite` on a computer of theirs
// that's running, scanned from its QR or typed.
import { useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ScrollView, StyleSheet, Text, View } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { CameraView, useCameraPermissions } from 'expo-camera'
import { pai } from './worklet'
import type { Status } from './types'
import { Body, Button, Card, Command, Field, KeyboardScreen, Note, Small, Wordmark, radius, space, type, useTheme } from './ui'

export function Join ({ onJoined }: { onJoined: (status: Status) => void }): ReactNode {
  const t = useTheme()
  const [name, setName] = useState('phone')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [scanning, setScanning] = useState(false)
  // Set at the first scan: the scanner fires on several frames before the
  // camera closes, and one scan is one join.
  const scanned = useRef(false)
  const [camera, askCamera] = useCameraPermissions()

  async function scan (): Promise<void> {
    setError(null)
    const allowed = camera?.granted === true || (await askCamera()).granted
    if (allowed) {
      scanned.current = false
      setScanning(true)
    }
    else setError('pai can’t use the camera: type the code instead, or allow the camera in the phone’s settings.')
  }

  async function join (given = code): Promise<void> {
    setBusy(true)
    setError(null)
    try {
      onJoined(await pai.join(given.trim(), name.trim()))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <KeyboardScreen>
      <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps='handled'>
        <Wordmark size={32} />
        <Body muted>Your coding agents run on your computers. This phone is where you start them, talk to them, and say yes or no to what they ask.</Body>

        <Card style={{ marginTop: space.lg }}>
          <Text style={[styles.step, { color: t.text }]}>1. On a computer that runs your pai</Text>
          <Command>pai device invite</Command>
          <Small>It prints a pairing code and its QR. Keep pai daemon running there while this phone joins.</Small>
        </Card>

        <Card>
          <Text style={[styles.step, { color: t.text }]}>2. Join as a device of yours</Text>
          <Field value={name} onChangeText={setName} placeholder='This phone’s name' autoCapitalize='none' accessibilityLabel='Phone name' />
          <Field value={code} onChangeText={setCode} placeholder='Pairing code (7KQ2-…)' autoCapitalize='characters' autoCorrect={false} accessibilityLabel='Invite code' />
          {scanning && (
            <View style={styles.camera}>
              <CameraView
                style={{ flex: 1 }}
                facing='back'
                barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                // A scanned code is whole: join with it at once.
                onBarcodeScanned={({ data }) => {
                  if (scanned.current) return
                  scanned.current = true
                  setScanning(false)
                  setCode(data.trim())
                  join(data).catch(() => {})
                }}
              />
            </View>
          )}
          <View style={styles.row}>
            <Button kind='plain' icon={scanning ? 'close' : 'scan-outline'} label={scanning ? 'Stop scanning' : 'Scan'} disabled={!scanning && (busy || name.trim() === '')} onPress={() => { scanning ? setScanning(false) : void scan() }} />
            <Button kind='plain' icon='clipboard-outline' label='Paste' onPress={() => { Clipboard.getStringAsync().then((s) => { setCode(s.trim()) }, () => {}) }} />
            <Button label={busy ? 'Looking for your device…' : 'Join'} busy={busy} disabled={code.trim() === '' || name.trim() === ''} onPress={() => { join().catch(() => {}) }} />
          </View>
          {busy && <Small>Finding your other device over the network. This can take a minute.</Small>}
          {error !== null && <Note color={t.danger}>{error}</Note>}
        </Card>
      </ScrollView>
    </KeyboardScreen>
  )
}

const styles = StyleSheet.create({
  page: { padding: space.xl, paddingTop: space.xxl, gap: space.md },
  step: type.headline,
  row: { flexDirection: 'row', gap: space.sm, flexWrap: 'wrap' },
  camera: { height: 260, borderRadius: radius.md, overflow: 'hidden' }
})
