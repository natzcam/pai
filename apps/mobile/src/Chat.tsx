// A chat with one agent: what you said, what it said and did (each tool
// call, folded), what it asks your permission for, and, for an agent on
// one of your computers, what it changed there and the workflows it
// writes for your groups.
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import type { ScrollViewInstance } from 'react-native'
import type { ChatActions, ChatItem } from './chat'
import type { Diff } from './hosts'
import { FlowDraft } from './FlowDraft'
import { Body, Button, Chip, Field, Note, Row, Small, useTheme } from './ui'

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
  // The groups it can write a workflow for (with actions.write).
  groups?: Array<{ id: string, name: string }>
}

export function Chat ({ title, subtitle, items, busy, error, actions, onBack, diff, canAlways, groups }: ChatProps): ReactNode {
  const t = useTheme()
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const [showDiff, setShowDiff] = useState(false)
  // The group a message asks for a workflow in, or null: a plain message.
  const [writing, setWriting] = useState<{ id: string, name: string } | null>(null)
  const canWrite = actions.write !== undefined && (groups?.length ?? 0) > 0
  // Off, then each group in turn.
  const nextWriting = (): void => {
    const all = groups ?? []
    const at = writing === null ? -1 : all.findIndex((g) => g.id === writing.id)
    setWriting(all[at + 1] ?? null)
  }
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
    await act(async () => { await (writing !== null && actions.write ? actions.write(said, writing.id) : actions.send(said)); setText('') })
    setSending(false)
  }

  if (showDiff && diff) return <DiffView title={title} load={diff} onBack={() => { setShowDiff(false) }} />

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={Platform.OS === 'ios' ? 90 : 0}>
      <View style={[styles.bar, { borderColor: t.line }]}>
        <Pressable onPress={onBack} accessibilityRole='button' accessibilityLabel='Back to agents' hitSlop={12}><Text style={[styles.back, { color: t.accent }]}>‹ Agents</Text></Pressable>
        <View style={{ flex: 1 }}>
          <Text style={[styles.title, { color: t.text }]} numberOfLines={1}>{title}</Text>
          <Small>{busy ? (waiting > 0 ? 'waiting for you' : 'working…') : subtitle}</Small>
        </View>
        {diff && <Pressable onPress={() => { setShowDiff(true) }} accessibilityRole='button' accessibilityLabel='Changes' hitSlop={12}><Text style={[styles.back, { color: t.accent }]}>Changes</Text></Pressable>}
      </View>
      <ScrollView ref={scroll} contentContainerStyle={styles.items} keyboardShouldPersistTaps='handled'>
        {items.length === 0 && <Small>Say what you want done. It works in its folder, asks you before anything that needs your yes, and you can stop it any time.</Small>}
        {items.map((item) => <Item key={item.key} item={item} canAlways={canAlways === true} onAnswer={(allow, always) => { void act(async () => { await actions.approve(item.kind === 'approval' ? item.id : '', allow, always) }) }} />)}
        {error !== null && <Note color={t.warn}>{error}</Note>}
        {failed !== null && <Note color={t.danger}>{failed}</Note>}
      </ScrollView>
      <View style={[styles.composer, { borderColor: t.line, backgroundColor: t.card }]}>
        {writing !== null && <Small color={t.accent}>Writing a workflow for {writing.name}: say what it should do, who does each part, and what you approve.</Small>}
        <Field value={text} onChangeText={setText} placeholder={busy ? 'It’s working: stop it, or wait' : writing !== null ? 'Describe the workflow' : 'Message'} multiline accessibilityLabel='Message' style={styles.input} editable={!busy} />
        <Row>
          {busy
            ? <Button kind='danger' label='Stop' onPress={() => { void act(actions.stop) }} />
            : <Button label='Send' busy={sending} disabled={text.trim() === ''} onPress={() => { void send() }} />}
          {!busy && items.length > 0 && <Button kind='plain' label='New chat' onPress={() => { void act(actions.newChat) }} />}
          {!busy && canWrite && <Button kind='plain' label={writing === null ? 'Workflow' : `Workflow: ${writing.name}`} onPress={nextWriting} />}
        </Row>
      </View>
    </KeyboardAvoidingView>
  )
}

function Item ({ item, canAlways, onAnswer }: { item: ChatItem, canAlways: boolean, onAnswer: (allow: boolean, always?: boolean) => void }): ReactNode {
  const t = useTheme()
  const [open, setOpen] = useState(false)
  switch (item.kind) {
    case 'user':
      return <View style={[styles.bubble, styles.mine, { backgroundColor: t.accent }]}><Text selectable style={[styles.text, { color: t.onAccent }]}>{item.text}</Text></View>
    case 'reply':
      return <View style={[styles.bubble, { backgroundColor: t.card, borderColor: t.line }]}><Body>{item.text}{item.live ? ' ▍' : ''}</Body></View>
    case 'tool':
      return (
        <Pressable onPress={() => { setOpen(!open) }} accessibilityRole='button' accessibilityLabel={`${item.name}: ${item.summary}`} style={[styles.tool, { borderColor: t.line }]}>
          <Row gap={6}>
            <Text style={[styles.toolName, { color: item.result === null ? t.muted : item.result.ok ? t.ok : t.danger }]}>{item.result === null ? '…' : item.result.ok ? '✓' : '✗'} {item.name}</Text>
            <Text style={[styles.toolSummary, { color: t.muted }]} numberOfLines={open ? undefined : 1}>{item.summary}</Text>
          </Row>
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
              <Pressable onPress={() => { setOpen(!open) }}><Small color={t.accent}>{open ? 'Hide details' : 'Show details'}</Small></Pressable>
              {open && <Body mono muted>{item.input}</Body>}
              <Row>
                <Button label='Allow' onPress={() => { onAnswer(true) }} />
                <Button kind='danger' label='Deny' onPress={() => { onAnswer(false) }} />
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
    case 'flow':
      return <FlowDraft item={item} />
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
      <View style={[styles.bar, { borderColor: t.line }]}>
        <Pressable onPress={onBack} accessibilityRole='button' accessibilityLabel='Back to the chat' hitSlop={12}><Text style={[styles.back, { color: t.accent }]}>‹ Chat</Text></Pressable>
        <View style={{ flex: 1 }}><Text style={[styles.title, { color: t.text }]} numberOfLines={1}>Changes · {title}</Text></View>
        <Pressable onPress={reload} accessibilityRole='button' accessibilityLabel='Refresh' hitSlop={12}><Text style={[styles.back, { color: t.accent }]}>Refresh</Text></Pressable>
      </View>
      <ScrollView contentContainerStyle={styles.items}>
        {error !== null && <Note color={t.danger}>{error}</Note>}
        {diff === null && error === null && <Small>Reading the folder…</Small>}
        {diff !== null && !diff.git && <Small>This folder isn’t a git repository, so there’s nothing to compare against.</Small>}
        {diff !== null && diff.git && diff.files.length === 0 && <Small>No changes in this folder.</Small>}
        {diff?.files.map((f) => (
          <View key={f.path} style={[styles.tool, { borderColor: t.line }]}>
            <Pressable onPress={() => { setOpen(open === f.path ? null : f.path) }} accessibilityRole='button' accessibilityLabel={f.path}>
              <Row gap={6}><Chip label={f.status} /><Text style={[styles.toolName, { color: t.text, flexShrink: 1 }]}>{f.path}</Text></Row>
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
  bar: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { fontSize: 16, fontWeight: '600' },
  title: { fontSize: 17, fontWeight: '700' },
  items: { padding: 12, gap: 8, paddingBottom: 24 },
  bubble: { maxWidth: '88%', borderRadius: 14, paddingHorizontal: 12, paddingVertical: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: 'transparent', alignSelf: 'flex-start' },
  mine: { alignSelf: 'flex-end' },
  text: { fontSize: 15, lineHeight: 21 },
  tool: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 8, gap: 6 },
  toolName: { fontSize: 13, fontWeight: '700' },
  toolSummary: { fontSize: 13, flexShrink: 1, fontFamily: 'monospace' },
  approval: { borderWidth: 1.5, borderRadius: 12, padding: 12, gap: 8 },
  composer: { borderTopWidth: StyleSheet.hairlineWidth, padding: 10, gap: 8 },
  input: { minHeight: 44, maxHeight: 140 },
  patch: { fontFamily: 'monospace', fontSize: 12, lineHeight: 17 }
})
