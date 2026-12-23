// Before anything else, the phone joins its person's identity as one more
// device. It's the first screen after installing, so it starts from
// nothing: set up pai on a computer (`pai init`, which ends with a pairing
// code and its QR; `pai device invite` makes another), and scan the QR or
// type the code here.
import { useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ScrollView, StyleSheet, Text, View } from 'react-native'
import type { ScrollViewInstance } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { CameraView, useCameraPermissions } from 'expo-camera'
import { pai } from './worklet'
import type { Status } from './types'
import { Body, Button, Command, Field, Header, KeyboardScreen, Note, Rule, Small, StateDot, radius, space, type, useTheme } from './ui'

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
  // The last step's camera, wait and errors open at the bottom: kept in
  // sight as they come.
  const scroll = useRef<ScrollViewInstance>(null)
  const follow = scanning || busy || error !== null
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
      <Header title='Set up' subtitle='Not joined to a computer yet' lead={<StateDot state='idle' />} />
      <Rule />
      <ScrollView ref={scroll} onContentSizeChange={() => { if (follow) scroll.current?.scrollToEnd({ animated: true }) }} contentContainerStyle={{ paddingBottom: space.xxl }} keyboardShouldPersistTaps='handled'>
        <View style={[styles.intro, { borderColor: t.line }]}>
          <Body>Your coding agents run on your computers. This phone is where you start them, talk to them, and say yes or no to what they ask.</Body>
        </View>

        <Step n={1} title='Set up pai on your computer' detail='Install it from github.com/natzcam/pai, then run this. It ends with a pairing code and its QR. Keep pai running there: your agents live on it.'>
          <Command boxed>pai init</Command>
          <Small>No code there, or it’s used? This makes a new one (in another terminal if pai runs in one):</Small>
          <Command>pai device invite</Command>
        </Step>

        <Step n={2} title='Join with the code'>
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
          </View>
          <View style={styles.row}>
            <Button label={busy ? 'Looking for your device…' : 'Join'} busy={busy} disabled={code.trim() === '' || name.trim() === ''} onPress={() => { join().catch(() => {}) }} />
          </View>
          {busy && <Small>Finding your other device over the network. This can take a minute.</Small>}
          {error !== null && <Note color={t.danger}>{error}</Note>}
        </Step>
      </ScrollView>
    </KeyboardScreen>
  )
}

// One step, laid out as a row of the agents' list: its number where an
// agent's dot is.
function Step ({ n, title, detail, children }: { n: number, title: string, detail?: string, children: ReactNode }): ReactNode {
  const t = useTheme()
  return (
    <View style={[styles.step, { borderColor: t.line }]}>
      <Text style={[type.mono, styles.number, { color: t.muted }]}>{n}</Text>
      <View style={{ flex: 1, gap: space.sm + 2 }}>
        <View style={{ gap: 2 }}>
          <Text accessibilityRole='header' style={[type.headline, styles.title, { color: t.text }]}>{title}</Text>
          {detail !== undefined && <Small>{detail}</Small>}
        </View>
        {children}
      </View>
    </View>
  )
}

const LINE = StyleSheet.hairlineWidth * 2

const styles = StyleSheet.create({
  intro: { paddingHorizontal: space.lg, paddingVertical: space.md, borderBottomWidth: LINE },
  step: { flexDirection: 'row', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.lg, borderBottomWidth: LINE },
  number: { width: 10, lineHeight: 22 },
  title: { lineHeight: 22 },
  row: { flexDirection: 'row', gap: space.sm, flexWrap: 'wrap' },
  camera: { height: 260, borderRadius: radius.md, overflow: 'hidden' }
})
