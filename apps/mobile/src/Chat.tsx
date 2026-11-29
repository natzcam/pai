// A chat with one agent: what you said, what it said and did (each tool
// call, folded), what it asks your permission for, and, for an agent on
// one of your computers, what it changed there.
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import type { ScrollViewInstance } from 'react-native'
import type { ChatActions, ChatItem } from './chat'
import type { Diff } from './hosts'
import { Body, Button, Chip, Field, Header, Icon, IconButton, KeyboardScreen, Note, Row, Small, TOUCH, radius, space, type, useTheme } from './ui'

export interface ChatProps {
  title: string
  subtitle: string
  items: ChatItem[]
  busy: boolean
  error: string | null
  actions: ChatActions
  onBack: () => void
  // Only an agent on a pai host can show what it changed.
  diff?: () => Promise<Diff>
  // "Always allow" is a host agent's (a cloud agent's policy is set when it's made).
  canAlways?: boolean
}

export function Chat ({ title, subtitle, items, busy, error, actions, onBack, diff, canAlways }: ChatProps): ReactNode {
  const t = useTheme()
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const [showDiff, setShowDiff] = useState(false)
  const scroll = useRef<ScrollViewInstance>(null)
  const waiting = items.filter((i) => i.kind === 'approval' && i.state === 'waiting').length

  useEffect(() => { scroll.current?.scrollToEnd({ animated: true }) }, [items.length])

  const act = async (fn: () => Promise<void>): Promise<void> => {
    setFailed(null)
    try {
      await fn()
    } catch (err) {
      setFailed((err as Error).message)
    }
  }

  const send = async (): Promise<void> => {
    const said = text.trim()
    if (!said) return
    setSending(true)
    await act(async () => { await actions.send(said); setText('') })
    setSending(false)
  }

  if (showDiff && diff) return <DiffView title={title} load={diff} onBack={() => { setShowDiff(false) }} />

  return (
    <KeyboardScreen>
      <Header
        title={title}
        subtitle={busy ? (waiting > 0 ? 'waiting for you' : 'working…') : subtitle}
        onBack={onBack}
        backLabel='Back to agents'
        right={diff && <Button kind='plain' icon='difference' label='Changes' grow={false} onPress={() => { setShowDiff(true) }} />}
      />
      <ScrollView ref={scroll} contentContainerStyle={styles.items} keyboardShouldPersistTaps='handled'>
        {items.length === 0 && <Small>Say what you want done. It works in its folder, asks you before anything that needs your yes, and you can stop it any time.</Small>}
        {items.map((item) => <Item key={item.key} item={item} canAlways={canAlways === true} onAnswer={(allow, always) => { void act(async () => { await actions.approve(item.kind === 'approval' ? item.id : '', allow, always) }) }} />)}
        {error !== null && <Note color={t.warn}>{error}</Note>}
        {failed !== null && <Note color={t.danger}>{failed}</Note>}
      </ScrollView>
      <View style={[styles.composer, { borderColor: t.line, backgroundColor: t.card }]}>
        <Field value={text} onChangeText={setText} placeholder={busy ? 'It’s working: stop it, or wait' : 'Message'} multiline accessibilityLabel='Message' style={styles.input} editable={!busy} />
        <Row>
          {busy
            ? <Button kind='danger' icon='stop' label='Stop' onPress={() => { void act(actions.stop) }} />
            : <Button icon='send' label='Send' busy={sending} disabled={text.trim() === ''} onPress={() => { void send() }} />}
          {!busy && items.length > 0 && <Button kind='plain' icon='add-comment' label='New chat' onPress={() => { void act(actions.newChat) }} />}
        </Row>
      </View>
    </KeyboardScreen>
  )
}

function Item ({ item, canAlways, onAnswer }: { item: ChatItem, canAlways: boolean, onAnswer: (allow: boolean, always?: boolean) => void }): ReactNode {
  const t = useTheme()
  const [open, setOpen] = useState(false)
  switch (item.kind) {
    case 'user':
      return <View style={[styles.bubble, styles.mine, { backgroundColor: t.accent }]}><Text selectable style={[styles.text, { color: t.onAccent }]}>{item.text}</Text></View>
    case 'reply':
      return <View style={[styles.bubble, { backgroundColor: t.card }]}><Body>{item.text}{item.live ? ' ▍' : ''}</Body></View>
    case 'tool':
      return (
        <Pressable onPress={() => { setOpen(!open) }} accessibilityRole='button' accessibilityLabel={`${item.name}: ${item.summary}`} style={[styles.tool, { borderColor: t.line }]}>
          <View style={styles.toolHead}>
            <Icon name={item.result === null ? 'more-horiz' : item.result.ok ? 'check-circle' : 'error'} size={18} color={item.result === null ? t.muted : item.result.ok ? t.ok : t.danger} />
            <Text style={[styles.toolName, { color: t.text }]}>{item.name}</Text>
            <Text style={[styles.toolSummary, { color: t.muted }]} numberOfLines={open ? undefined : 1}>{item.summary}</Text>
            <Icon name={open ? 'expand-less' : 'expand-more'} size={18} />
          </View>
          {open && <Body mono>{item.input}</Body>}
          {open && item.result !== null && item.result.text !== '' && <Body mono muted>{item.result.text}</Body>}
        </Pressable>
      )
    case 'approval':
      return (
        <View style={[styles.approval, { borderColor: item.state === 'waiting' ? t.warn : t.line, backgroundColor: t.card }]}>
          <Row><Chip label={item.state === 'waiting' ? 'needs your yes' : item.state} color={item.state === 'waiting' ? t.warn : item.state === 'allowed' ? t.ok : t.muted} /><Text style={[styles.toolName, { color: t.text }]}>{item.tool}</Text></Row>
          <Body mono>{item.summary}</Body>
          {item.state === 'waiting' && (
            <>
              <Pressable onPress={() => { setOpen(!open) }} accessibilityRole='button' hitSlop={space.md}><Small color={t.accent}>{open ? 'Hide details' : 'Show details'}</Small></Pressable>
              {open && <Body mono muted>{item.input}</Body>}
              <Row>
                <Button icon='check' label='Allow' onPress={() => { onAnswer(true) }} />
                <Button kind='danger' icon='block' label='Deny' onPress={() => { onAnswer(false) }} />
              </Row>
              {canAlways && <Button kind='plain' label={`Always allow ${item.tool} for this agent`} onPress={() => { onAnswer(true, true) }} />}
            </>
          )}
        </View>
      )
    case 'done':
      return <Small color={item.ok ? t.muted : t.danger}>{item.ok ? `Done${item.cost !== null ? ` · $${item.cost.toFixed(2)}` : ''}` : `Stopped: ${item.why ?? 'it failed'}`}</Small>
    case 'note':
      return <Small>{item.text}</Small>
  }
}

function DiffView ({ title, load, onBack }: { title: string, load: () => Promise<Diff>, onBack: () => void }): ReactNode {
  const t = useTheme()
  const [diff, setDiff] = useState<Diff | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const reload = (): void => { setError(null); load().then(setDiff, (err: Error) => { setError(err.message) }) }
  useEffect(reload, [load])
  return (
    <View style={{ flex: 1 }}>
      <Header title='Changes' subtitle={title} onBack={onBack} backLabel='Back to the chat' right={<IconButton icon='refresh' label='Refresh' onPress={reload} />} />
      <ScrollView contentContainerStyle={styles.items}>
        {error !== null && <Note color={t.danger}>{error}</Note>}
        {diff === null && error === null && <Small>Reading the folder…</Small>}
        {diff !== null && !diff.git && <Small>This folder isn’t a git repository, so there’s nothing to compare against.</Small>}
        {diff !== null && diff.git && diff.files.length === 0 && <Small>No changes in this folder.</Small>}
        {diff?.files.map((f) => (
          <View key={f.path} style={[styles.tool, { borderColor: t.line }]}>
            <Pressable onPress={() => { setOpen(open === f.path ? null : f.path) }} accessibilityRole='button' accessibilityLabel={f.path}>
              <View style={styles.toolHead}><Chip label={f.status} /><Text style={[styles.toolName, { color: t.text, flex: 1 }]}>{f.path}</Text><Icon name={open === f.path ? 'expand-less' : 'expand-more'} size={18} /></View>
            </Pressable>
            {open === f.path && <Patch patch={f.patch} />}
          </View>
        ))}
        {diff?.truncated === true && <Small>More changed than fits here; the rest is on the computer.</Small>}
      </ScrollView>
    </View>
  )
}

function Patch ({ patch }: { patch: string }): ReactNode {
  const t = useTheme()
  const lines = patch.split('\n').filter((l) => !l.startsWith('diff --git') && !l.startsWith('index ') && !l.startsWith('--- ') && !l.startsWith('+++ '))
  return (
    <ScrollView horizontal>
      <View>
        {lines.map((l, i) => (
          <Text key={i} selectable style={[styles.patch, { color: l.startsWith('+') ? t.ok : l.startsWith('-') ? t.danger : l.startsWith('@@') ? t.accent : t.muted }]}>{l || ' '}</Text>
        ))}
      </View>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  items: { padding: space.md, gap: space.sm, paddingBottom: space.xl },
  bubble: { maxWidth: '88%', borderRadius: radius.lg, borderCurve: 'continuous', paddingHorizontal: space.md, paddingVertical: space.sm, alignSelf: 'flex-start' },
  mine: { alignSelf: 'flex-end' },
  text: type.body,
  tool: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, borderCurve: 'continuous', paddingHorizontal: space.md, paddingVertical: space.sm, gap: space.sm },
  toolHead: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 32 },
  toolName: { fontSize: 13, fontWeight: '700' },
  toolSummary: { ...type.mono, flex: 1 },
  approval: { borderWidth: 1.5, borderRadius: radius.lg, borderCurve: 'continuous', padding: space.md, gap: space.sm },
  composer: { borderTopWidth: StyleSheet.hairlineWidth, padding: space.md, gap: space.sm },
  input: { minHeight: TOUCH, maxHeight: 140 },
  patch: { fontFamily: 'monospace', fontSize: 12, lineHeight: 17 }
})
