// A chat with one agent: what you said, what it said and did (its tool
// calls, folded into steps), what it asks your permission for (a panel at
// the bottom, in place of the composer, until you answer), and, for an
// agent on one of your computers, what it changed there.
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import type { ScrollViewInstance } from 'react-native'
import type { ChatActions, ChatItem } from './chat'
import type { Diff } from './hosts'
import { Body, Button, Chip, Field, Header, Icon, IconButton, KeyboardScreen, MONO, Note, Small, TOUCH, radius, space, type, useTheme } from './ui'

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
  // Removes the agent (a host agent's), after asking, and while it isn't
  // working; `uses` says what else has it (groups, workflows).
  onRemove?: () => Promise<void>
  uses?: string
}

type Tool = Extract<ChatItem, { kind: 'tool' }>
type Approval = Extract<ChatItem, { kind: 'approval' }>
// What the transcript shows: an item, or a run of tool calls as one step.
type Shown = { kind: 'item', item: ChatItem } | { kind: 'steps', key: string, tools: Tool[] }

// Runs of tool calls fold into one; approvals still waiting are the panel's.
function shown (items: ChatItem[]): Shown[] {
  const out: Shown[] = []
  for (const item of items) {
    if (item.kind === 'approval' && item.state === 'waiting') continue
    const last = out.at(-1)
    if (item.kind === 'tool') {
      if (last?.kind === 'steps') last.tools.push(item)
      else out.push({ kind: 'steps', key: item.key, tools: [item] })
    } else {
      out.push({ kind: 'item', item })
    }
  }
  return out
}

export function Chat ({ title, subtitle, items, busy, error, actions, onBack, diff, canAlways, onRemove, uses }: ChatProps): ReactNode {
  const t = useTheme()
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const [showDiff, setShowDiff] = useState(false)
  const scroll = useRef<ScrollViewInstance>(null)
  // Busy now, for a confirm that was opened before a turn started.
  const working = useRef(busy)
  working.current = busy
  const waiting = items.filter((i): i is Approval => i.kind === 'approval' && i.state === 'waiting')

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
        subtitle={busy ? (waiting.length > 0 ? 'waiting for you' : 'working…') : subtitle}
        onBack={onBack}
        backLabel='Back to agents'
        right={(
          <>
            {diff && <Button kind='plain' small label='Changes' onPress={() => { setShowDiff(true) }} />}
            {!busy && items.length > 0 && <IconButton icon='create-outline' label='New chat' onPress={() => { void act(actions.newChat) }} />}
            {onRemove && !busy && (
              <IconButton
                icon='trash-outline'
                label={`Remove ${title}`}
                onPress={() => {
                  Alert.alert(`Remove ${title}?`, `The agent and its chat go from the computer. Its folder and files stay.${uses ? `\n\n${uses}` : ''}`, [
                    { text: 'Cancel', style: 'cancel' },
                    {
                      text: 'Remove',
                      style: 'destructive',
                      onPress: () => {
                        if (working.current) setFailed(`${title} started working: stop it first, or remove it once it's done.`)
                        else void act(onRemove)
                      }
                    }
                  ])
                }}
              />
            )}
          </>
        )}
      />
      <ScrollView ref={scroll} contentContainerStyle={styles.items} keyboardShouldPersistTaps='handled'>
        {items.length === 0 && <Small>Say what you want done. It works in its folder, asks you before anything that needs your yes, and you can stop it any time.</Small>}
        {shown(items).map((s) => s.kind === 'steps' ? <Steps key={s.key} tools={s.tools} /> : <Item key={s.item.key} item={s.item} />)}
        {error !== null && <Note color={t.warn}>{error}</Note>}
        {failed !== null && <Note color={t.danger}>{failed}</Note>}
      </ScrollView>
      {waiting.length > 0
        ? <Ask key={waiting[0]!.id} approval={waiting[0]!} more={waiting.length - 1} canAlways={canAlways === true} onStop={() => { void act(actions.stop) }} onAnswer={async (allow, always) => { await act(async () => { await actions.approve(waiting[0]!.id, allow, always) }) }} />
        : (
          <View style={styles.composer}>
            <Field value={text} onChangeText={setText} placeholder={busy ? 'It’s working: stop it, or wait' : `Message ${title}`} multiline accessibilityLabel='Message' style={[styles.input, { borderWidth: 0, backgroundColor: t.card }]} editable={!busy} />
            {busy
              ? <IconButton icon='stop' label='Stop' fill={t.danger} onPress={() => { void act(actions.stop) }} />
              : <IconButton icon='arrow-up' label='Send' fill={t.accent} busy={sending} disabled={text.trim() === ''} onPress={() => { void send() }} />}
          </View>
          )}
    </KeyboardScreen>
  )
}

function Item ({ item }: { item: ChatItem }): ReactNode {
  const t = useTheme()
  switch (item.kind) {
    case 'user':
      return <View style={[styles.mine, { backgroundColor: t.accent }]}><Text selectable style={[type.body, { color: t.onAccent }]}>{item.text}</Text></View>
    case 'reply':
      return <View style={styles.reply}><Body>{item.text}{item.live ? ' ▍' : ''}</Body></View>
    case 'approval':
      // Answered (or gone with its turn): a line in the transcript.
      return (
        <View style={styles.line}>
          <Icon name={item.state === 'allowed' ? 'checkmark-circle' : item.state === 'denied' ? 'close-circle' : 'time-outline'} size={16} color={item.state === 'allowed' ? t.ok : t.muted} />
          <Small>{item.state === 'allowed' ? 'Allowed' : item.state === 'denied' ? 'Denied' : 'Not answered'} {item.tool}: {item.summary}</Small>
        </View>
      )
    case 'done':
      return <View style={styles.centered}><Small color={item.ok ? t.muted : t.danger}>{item.ok ? `Done${item.cost !== null ? ` · $${item.cost.toFixed(2)}` : ''}` : `Stopped: ${item.why ?? 'it failed'}`}</Small></View>
    case 'note':
      return <View style={styles.centered}><Small>{item.text}</Small></View>
    case 'tool':
      return null
  }
}

// A run of tool calls as one pill ("3 steps · Read, Grep, Bash"); opened,
// each call, and opened in turn, its input and result.
function Steps ({ tools }: { tools: Tool[] }): ReactNode {
  const t = useTheme()
  const [open, setOpen] = useState(false)
  const failed = tools.some((x) => x.result?.ok === false)
  const running = tools.some((x) => x.result === null)
  const names = [...new Set(tools.map((x) => x.name))].join(', ')
  const label = `${tools.length} step${tools.length === 1 ? '' : 's'} · ${names}`
  return (
    <View style={{ gap: space.sm }}>
      <Pressable onPress={() => { setOpen(!open) }} accessibilityRole='button' accessibilityLabel={label} accessibilityState={{ expanded: open }} hitSlop={4} style={({ pressed }) => [styles.steps, { backgroundColor: pressed ? t.line : t.pressed }]}>
        <Icon name={failed ? 'alert-circle' : running ? 'ellipsis-horizontal' : 'checkmark'} size={16} color={failed ? t.danger : running ? t.muted : t.ok} />
        <Text style={[type.label, { fontSize: 13, color: t.text, flexShrink: 1 }]} numberOfLines={1}>{label}</Text>
        <Icon name={open ? 'chevron-up' : 'chevron-down'} size={16} />
      </Pressable>
      {open && (
        <View style={[styles.stepList, { backgroundColor: t.card }]}>
          {tools.map((x, i) => <Step key={x.key} tool={x} first={i === 0} />)}
        </View>
      )}
    </View>
  )
}

function Step ({ tool, first }: { tool: Tool, first: boolean }): ReactNode {
  const t = useTheme()
  const [open, setOpen] = useState(false)
  return (
    <Pressable onPress={() => { setOpen(!open) }} accessibilityRole='button' accessibilityLabel={`${tool.name}: ${tool.summary}`} style={[styles.step, !first && { borderTopWidth: StyleSheet.hairlineWidth * 2, borderColor: t.pressed }]}>
      <View style={styles.stepHead}>
        <Icon name={tool.result === null ? 'ellipsis-horizontal' : tool.result.ok ? 'checkmark' : 'alert-circle'} size={16} color={tool.result === null ? t.muted : tool.result.ok ? t.ok : t.danger} />
        <Text style={[styles.stepName, { color: t.text }]}>{tool.name}</Text>
        <Text style={[styles.stepSummary, { color: t.muted }]} numberOfLines={open ? undefined : 1}>{tool.summary}</Text>
      </View>
      {open && <Body mono>{tool.input}</Body>}
      {open && tool.result !== null && tool.result.text !== '' && <Body mono muted>{tool.result.text}</Body>}
    </Pressable>
  )
}

// What the agent waits on: a panel at the bottom, thumb's reach.
// One answer at a time: the buttons wait while it goes.
function Ask ({ approval, more, canAlways, onAnswer, onStop }: { approval: Approval, more: number, canAlways: boolean, onAnswer: (allow: boolean, always?: boolean) => Promise<void>, onStop: () => void }): ReactNode {
  const t = useTheme()
  const [open, setOpen] = useState(false)
  const [answering, setAnswering] = useState<'allow' | 'deny' | 'always' | null>(null)
  const answer = (which: 'allow' | 'deny' | 'always'): void => {
    if (answering !== null) return
    setAnswering(which)
    onAnswer(which !== 'deny', which === 'always' ? true : undefined).finally(() => { setAnswering(null) })
  }
  return (
    <View style={[styles.ask, { backgroundColor: t.card, borderColor: t.line }]}>
      <View style={styles.askHead}>
        <View style={[styles.askBadge, { backgroundColor: t.warnSoft }]}><Icon name='hand-left-outline' color={t.onWarnSoft} size={20} /></View>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[type.headline, { color: t.text }]}>{approval.tool}{more > 0 ? `  ·  ${more} more after` : ''}</Text>
          <Text selectable style={[type.mono, { color: t.muted }]} numberOfLines={open ? undefined : 2}>{approval.summary}</Text>
        </View>
        <Chip label='Needs you' tone='warn' />
      </View>
      <Pressable onPress={() => { setOpen(!open) }} accessibilityRole='button' accessibilityState={{ expanded: open }} style={styles.details}><Small color={t.accent}>{open ? 'Hide details' : 'Show details'}</Small></Pressable>
      {open && <ScrollView style={{ maxHeight: 160 }}><Body mono muted>{approval.input}</Body></ScrollView>}
      <View style={styles.askButtons}>
        <View style={{ flex: 1, flexDirection: 'row' }}><Button kind='danger' label='Deny' busy={answering === 'deny'} disabled={answering !== null} onPress={() => { answer('deny') }} /></View>
        <View style={{ flex: 2, flexDirection: 'row' }}><Button label='Allow' busy={answering === 'allow'} disabled={answering !== null} onPress={() => { answer('allow') }} /></View>
      </View>
      <View style={styles.askFoot}>
        {canAlways ? <Button kind='plain' small label={`Always allow ${approval.tool} for this agent`} busy={answering === 'always'} disabled={answering !== null} onPress={() => { answer('always') }} /> : <View />}
        <Button kind='plain' small icon='stop' label='Stop' onPress={onStop} />
      </View>
    </View>
  )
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
          <View key={f.path} style={[styles.file, { backgroundColor: t.card }]}>
            <Pressable onPress={() => { setOpen(open === f.path ? null : f.path) }} accessibilityRole='button' accessibilityLabel={f.path}>
              <View style={styles.stepHead}><Chip label={f.status} /><Text style={[styles.stepName, { color: t.text, flex: 1 }]}>{f.path}</Text><Icon name={open === f.path ? 'chevron-up' : 'chevron-down'} size={18} /></View>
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
  items: { paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space.xl, gap: space.md },
  mine: { alignSelf: 'flex-end', maxWidth: '80%', paddingHorizontal: space.md + 2, paddingVertical: space.sm + 2, borderRadius: radius.xl, borderBottomRightRadius: 6, borderCurve: 'continuous' },
  reply: { paddingHorizontal: space.xs },
  line: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.xs },
  centered: { alignItems: 'center' },
  steps: { alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 40, maxWidth: '100%', paddingHorizontal: space.md, borderRadius: radius.full },
  stepList: { borderRadius: radius.lg, borderCurve: 'continuous', overflow: 'hidden' },
  step: { paddingHorizontal: space.md + 2, paddingVertical: space.sm + 2, gap: space.sm },
  stepHead: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 28 },
  stepName: { fontSize: 13, fontWeight: '600' },
  stepSummary: { ...type.mono, fontSize: 12, flex: 1 },
  file: { borderRadius: radius.lg, borderCurve: 'continuous', paddingHorizontal: space.md + 2, paddingVertical: space.sm + 2, gap: space.sm },
  ask: { borderTopLeftRadius: 28, borderTopRightRadius: 28, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, borderBottomWidth: 0, paddingHorizontal: space.lg, paddingTop: space.lg + 2, paddingBottom: space.md, gap: space.md },
  askHead: { flexDirection: 'row', alignItems: 'flex-start', gap: space.md },
  askBadge: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  askButtons: { flexDirection: 'row', gap: space.sm + 2 },
  details: { alignSelf: 'flex-start', minHeight: TOUCH, justifyContent: 'center', marginVertical: -space.md },
  askFoot: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm, flexWrap: 'wrap' },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: space.sm, paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: space.md },
  input: { flex: 1, minHeight: 48, maxHeight: 140, borderRadius: 24, paddingTop: 13, paddingBottom: 13, paddingHorizontal: space.lg + 2 },
  patch: { fontFamily: MONO, fontSize: 12, lineHeight: 17 }
})
