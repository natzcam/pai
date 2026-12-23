// A chat with one agent: what you said, what it said and did (its tool
// calls, a line each), what it waits on you for (a permission, a
// question, its plan: a panel at the bottom, in place of the composer,
// until you answer), the next steps it suggests (buttons over the
// composer that fill it), and, for an agent on one of your computers, what
// it changed there and how to go on with it there.
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import type { ChatActions, ChatItem, Suggestion } from './chat'
import type { Diff, DiffSize } from './hosts'
import { patchLines } from './patch'
import { Body, Button, Command, Field, Header, Icon, IconButton, KeyboardScreen, Mine, Note, Prose, Small, StateDot, TOUCH, radius, space, type, useFollow, useTheme } from './ui'

export interface ChatProps {
  title: string
  subtitle: string
  items: ChatItem[]
  busy: boolean
  error: string | null
  actions: ChatActions
  onBack: () => void
  // What the agent changed in its folder (a local model has none).
  diff?: () => Promise<Diff>
  // How much that is (null: it can't say).
  diffSize?: () => Promise<DiffSize | null>
  // Whether "Always allow" is offered.
  canAlways?: boolean
  // Removes the agent, after asking, and while it isn't
  // working; `uses` says what else has it (groups, workflows).
  onRemove?: () => Promise<void>
  uses?: string
  // A no can say what to do instead (a host agent's).
  canSayWhy?: boolean
  // The command that goes on with this conversation on the computer.
  resume?: string | null
}

type Tool = Extract<ChatItem, { kind: 'tool' }>
type Approval = Extract<ChatItem, { kind: 'approval' }>
type Question = Extract<ChatItem, { kind: 'question' }>
// What the transcript shows: an item, or a run of tool calls.
type Shown = { kind: 'item', item: ChatItem } | { kind: 'steps', key: string, tools: Tool[] }

// Runs of tool calls go together; what still waits is the panel's, and
// suggestions are the composer's.
function shown (items: ChatItem[]): Shown[] {
  const out: Shown[] = []
  for (const item of items) {
    if ((item.kind === 'approval' || item.kind === 'question') && item.state === 'waiting') continue
    if (item.kind === 'suggest') continue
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

// The next steps the agent suggested since your last message (none while
// it works).
function suggested (items: ChatItem[], busy: boolean): Suggestion[] {
  if (busy) return []
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind === 'user') return []
    if (item.kind === 'suggest') return item.items
  }
  return []
}

export function Chat ({ title, subtitle, items, busy, error, actions, onBack, diff, diffSize, canAlways, onRemove, uses, canSayWhy, resume }: ChatProps): ReactNode {
  const t = useTheme()
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const [showDiff, setShowDiff] = useState(false)
  // Busy now, for a confirm that was opened before a turn started.
  const working = useRef(busy)
  working.current = busy
  const waiting = items.filter((i): i is Approval => i.kind === 'approval' && i.state === 'waiting')
  const asking = items.filter((i): i is Question => i.kind === 'question' && i.state === 'waiting')
  const next = suggested(items, busy)

  const { follow, scroll } = useFollow([items, error, failed, showDiff])

  // How much it has changed so far, for the bar: read once it's idle.
  const [size, setSize] = useState<DiffSize | null>(null)
  useEffect(() => {
    if (!diffSize || busy) return
    let alive = true
    diffSize().then((d) => { if (alive) setSize(d !== null && d.added + d.removed > 0 ? d : null) }, () => { if (alive) setSize(null) })
    return () => { alive = false }
  }, [diffSize, busy])

  // What you do shows at the end: the message, or why it failed.
  const act = async (fn: () => Promise<void>): Promise<void> => {
    follow()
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
        mono={!busy}
        subtitle={busy ? (waiting.length + asking.length > 0 ? 'waiting for you' : 'working…') : subtitle}
        onBack={onBack}
        backLabel='Back to agents'
        right={(
          <>
            {diff && (
              <Pressable onPress={() => { setShowDiff(true) }} hitSlop={6} accessibilityRole='button' accessibilityLabel={size === null ? 'Changes' : `Changes: ${size.added} added, ${size.removed} removed`} style={({ pressed }) => [styles.changes, { borderColor: t.line, backgroundColor: pressed ? t.pressed : 'transparent' }]}>
                {size === null ? <Text style={[type.label, { fontSize: 13, color: t.accent }]}>Changes</Text> : <Size {...size} />}
              </Pressable>
            )}
            {resume && (
              <IconButton
                icon='desktop-outline'
                label='Go on with it on the computer'
                onPress={() => {
                  Alert.alert('Go on with it on the computer', `In a terminal there, run:\n\n${resume}\n\nStop it here first: the two would talk over each other.`, [
                    { text: 'Close', style: 'cancel' },
                    { text: 'Copy command', onPress: () => { void Clipboard.setStringAsync(resume) } }
                  ])
                }}
              />
            )}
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
      <ScrollView {...scroll} contentContainerStyle={styles.items} keyboardShouldPersistTaps='handled'>
        {items.length === 0 && <Small>Say what you want done. It works in its folder, asks you before anything that needs your yes, and you can stop it any time.</Small>}
        {shown(items).map((s) => s.kind === 'steps' ? <Steps key={s.key} tools={s.tools} /> : <Item key={s.item.key} item={s.item} />)}
        {error !== null && <Note color={t.warn}>{error}</Note>}
        {failed !== null && failed !== error && <Note color={t.danger}>{failed}</Note>}
      </ScrollView>
      {waiting.length > 0
        ? <Ask key={waiting[0]!.id} approval={waiting[0]!} more={waiting.length - 1} canAlways={canAlways === true} canSayWhy={canSayWhy === true} onStop={() => { void act(actions.stop) }} onAnswer={async (allow, always, message) => { await act(async () => { await actions.approve(waiting[0]!.id, allow, always, message) }) }} />
        : asking.length > 0
          ? <Asking key={asking[0]!.id} question={asking[0]!} title={title} onStop={() => { void act(actions.stop) }} onAnswer={async (said) => { await act(async () => { await actions.answer(asking[0]!.id, said) }) }} />
          : (
          <View>
          {next.length > 0 && (
            <View style={styles.next}>
              <Text style={[type.caption, { color: t.muted, paddingHorizontal: space.lg }]}>Suggested by {title} · a tap fills the box</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips} keyboardShouldPersistTaps='handled'>
                {next.map((s) => (
                  <Pressable key={s.label} onPress={() => { setText(s.text) }} accessibilityRole='button' accessibilityLabel={s.label} accessibilityHint={`Puts “${s.text}” in the message box`} style={({ pressed }) => [styles.chip, { borderColor: t.line, backgroundColor: pressed ? t.pressed : t.card }]}>
                    <Text style={[type.label, { color: t.text, fontWeight: '500' }]}>{s.label}</Text>
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          )}
          <View style={styles.composer}>
            <Field value={text} onChangeText={setText} placeholder={busy ? 'It’s working: stop it, or wait' : `Message ${title}`} multiline accessibilityLabel='Message' style={styles.input} editable={!busy} />
            {busy
              ? <IconButton icon='stop' label='Stop' fill={t.danger} onPress={() => { void act(actions.stop) }} />
              : <IconButton icon='arrow-up' label='Send' fill={t.accent} busy={sending} disabled={text.trim() === ''} onPress={() => { void send() }} />}
          </View>
          </View>
            )}
    </KeyboardScreen>
  )
}

function Item ({ item }: { item: ChatItem }): ReactNode {
  const t = useTheme()
  switch (item.kind) {
    case 'user':
      return <Mine>{item.text}</Mine>
    case 'reply':
      return <Prose live={item.live}>{item.text}</Prose>
    case 'approval':
      // Answered (or gone with its turn): a line in the transcript.
      return (
        <View style={styles.line}>
          <Icon name={item.state === 'allowed' ? 'checkmark-circle' : item.state === 'denied' ? 'close-circle' : 'time-outline'} size={16} color={item.state === 'allowed' ? t.ok : t.muted} />
          <Small shrink>{item.state === 'allowed' ? 'Allowed' : item.state === 'denied' ? 'Denied' : 'Not answered'} {item.tool}: {item.summary}</Small>
        </View>
      )
    case 'done':
      return <View style={styles.line}><Small shrink color={item.ok ? t.muted : t.danger}>{item.ok ? `Done${item.cost !== null ? ` · $${item.cost.toFixed(2)}` : ''}` : item.why === 'Stopped' ? 'Stopped' : `Stopped: ${item.why ?? 'it failed'}`}</Small></View>
    case 'note':
      return <View style={styles.line}><Small>{item.text}</Small></View>
    case 'question':
      // Answered (or gone with its turn): what was asked, and what you said.
      return (
        <View style={[styles.asked, { backgroundColor: t.card, borderColor: t.line }]}>
          <Text style={[type.overline, { color: t.muted }]}>{item.form === 'plan' ? 'Plan' : 'Asked'}</Text>
          <Body>{item.text}</Body>
          {item.steps.map((s, i) => <Small key={i}>{i + 1}. {s}</Small>)}
          <View style={styles.line}>
            <Icon name={item.state === 'answered' ? 'chatbubble-outline' : 'time-outline'} size={16} color={item.state === 'answered' ? t.accent : t.muted} />
            <Small shrink color={item.state === 'answered' ? t.text : t.muted}>{item.state === 'answered' ? `You: ${item.answer ?? ''}` : 'Not answered'}</Small>
          </View>
        </View>
      )
    case 'tool':
    case 'suggest':
      return null
  }
}

// How many of a run's calls show without a tap.
const RECENT = 4

// A run of tool calls, a line each (a long one's latest, the earlier ones
// on a tap); a line opened has its input and result.
function Steps ({ tools }: { tools: Tool[] }): ReactNode {
  const t = useTheme()
  const [all, setAll] = useState(false)
  // The ones opened stay in sight as the run grows.
  const [opened, setOpened] = useState<string[]>([])
  const toggle = (key: string): void => { setOpened((now) => now.includes(key) ? now.filter((k) => k !== key) : [...now, key]) }
  // Never a line to say there's one more: that one would fit.
  const old = tools.length > RECENT + 1 ? tools.length - RECENT : 0
  const earlier = tools.slice(0, old).filter((x) => !opened.includes(x.key))
  const hidden = earlier.length
  const failed = earlier.filter((x) => x.result?.ok === false).length
  const label = `${hidden} earlier step${hidden === 1 ? '' : 's'}${failed > 0 ? `, ${failed} failed` : ''}`
  return (
    <View style={[styles.stepList, { borderColor: t.line }]}>
      {hidden > 0 && (
        <Pressable onPress={() => { setAll(!all) }} accessibilityRole='button' accessibilityLabel={label} accessibilityState={{ expanded: all }} style={({ pressed }) => [styles.step, { backgroundColor: pressed ? t.pressed : t.card }]}>
          <View style={styles.stepHead}>
            <Icon name={all ? 'chevron-up' : 'chevron-down'} size={14} />
            <Text style={[type.monoSmall, { color: failed > 0 ? t.danger : t.muted }]}>{label}</Text>
          </View>
        </Pressable>
      )}
      {(all ? tools : tools.filter((x) => !earlier.includes(x))).map((x, i) => <Step key={x.key} tool={x} first={i === 0 && hidden === 0} open={opened.includes(x.key)} onToggle={() => { toggle(x.key) }} />)}
    </View>
  )
}

function Step ({ tool, first, open, onToggle }: { tool: Tool, first: boolean, open: boolean, onToggle: () => void }): ReactNode {
  const t = useTheme()
  const state = tool.result === null ? tool.stopped ? 'stopped' : 'running' : tool.result.ok ? 'done' : 'failed'
  return (
    <View style={[styles.step, !first && { borderTopWidth: LINE, borderColor: t.line }]}>
      <Pressable onPress={onToggle} hitSlop={{ top: 6, bottom: 6 }} accessibilityRole='button' accessibilityLabel={`${tool.name}: ${tool.summary}, ${state}`} accessibilityState={{ expanded: open }} style={styles.stepHead}>
        <Icon name={state === 'running' ? 'ellipsis-horizontal' : state === 'done' ? 'checkmark' : state === 'stopped' ? 'remove' : 'close'} size={14} color={state === 'running' || state === 'stopped' ? t.muted : state === 'done' ? t.ok : t.danger} />
        <Text style={[type.monoSmall, styles.stepName, { color: t.text }]} numberOfLines={1}>{tool.name}</Text>
        <Text style={[type.monoSmall, { color: t.muted, flex: 1 }]} numberOfLines={open ? undefined : 1}>{tool.summary}</Text>
      </Pressable>
      {open && <Body mono>{tool.input}</Body>}
      {open && tool.result !== null && tool.result.text !== '' && <Body mono muted>{tool.result.text}</Body>}
    </View>
  )
}

// What a request is about, in full. Its summary is one line, shortened: a
// command is read from the input instead, as it would run. An input too
// long to come whole isn't JSON any more: what came of it is shown, and
// `cut` says so.
// `note` is what else matters about it.
function wanted (a: Approval): { command: boolean, text: string, cut: boolean, note?: string } {
  const named = /^(bash|shell)$/i.test(a.tool)
  try {
    const input = JSON.parse(a.input) as { command?: unknown, note?: unknown } | null
    if (typeof input?.command === 'string') return { command: true, text: input.command, cut: false, ...(typeof input.note === 'string' ? { note: input.note } : {}) }
    return { command: named, text: a.summary, cut: false }
  } catch {
    const note = /^\{\s*"note": ("(?:[^"\\]|\\.)*")/.exec(a.input)?.[1]
    return { command: named, text: named ? a.input : a.summary, cut: true, ...(note !== undefined ? { note: JSON.parse(note) as string } : {}) }
  }
}

// What the agent waits on: a panel at the bottom, thumb's reach.
// One answer at a time: the buttons wait while it goes.
function Ask ({ approval, more, canAlways, canSayWhy, onAnswer, onStop }: { approval: Approval, more: number, canAlways: boolean, canSayWhy: boolean, onAnswer: (allow: boolean, always?: boolean, message?: string) => Promise<void>, onStop: () => void }): ReactNode {
  const t = useTheme()
  const [open, setOpen] = useState(false)
  const [answering, setAnswering] = useState<'allow' | 'deny' | 'always' | null>(null)
  const want = wanted(approval)
  // What to do instead, while you say it (null: not saying).
  const [instead, setInstead] = useState<string | null>(null)
  const answer = (which: 'allow' | 'deny' | 'always', message?: string): void => {
    if (answering !== null) return
    setAnswering(which)
    onAnswer(which !== 'deny', which === 'always' ? true : undefined, message).finally(() => { setAnswering(null) })
  }
  if (instead !== null) {
    return (
      <View style={[styles.ask, { backgroundColor: t.card, borderColor: t.line }]}>
        <Text style={[type.headline, { color: t.text }]}>No to {approval.tool}. What should it do instead?</Text>
        <Field value={instead} onChangeText={setInstead} placeholder='Say what to do instead' multiline autoFocus accessibilityLabel='What to do instead' style={[styles.input, { flex: 0 }]} />
        <View style={styles.askButtons}>
          <View style={{ flex: 1, flexDirection: 'row' }}><Button kind='plain' label='Back' disabled={answering !== null} onPress={() => { setInstead(null) }} /></View>
          <View style={{ flex: 2, flexDirection: 'row' }}><Button kind='danger' label='Say no' busy={answering === 'deny'} disabled={answering !== null || instead.trim() === ''} onPress={() => { answer('deny', instead.trim()) }} /></View>
        </View>
      </View>
    )
  }
  return (
    <View style={[styles.ask, { backgroundColor: t.card, borderColor: t.line }]}>
      <View style={styles.askHead}>
        <StateDot state='needs' />
        <Text accessibilityRole='header' style={[type.headline, { color: t.text, flex: 1 }]}>{want.command ? 'Run this command?' : `Allow ${approval.tool}?`}{more > 0 ? `  (${more} more after)` : ''}</Text>
        <Button kind='link' small label='Stop' onPress={onStop} />
      </View>
      <ScrollView style={[styles.command, { backgroundColor: t.bg, borderColor: t.line }]} contentContainerStyle={{ padding: space.md }}>
        {want.command && !want.cut ? <Command>{want.text}</Command> : <Body mono>{want.text}</Body>}
      </ScrollView>
      {want.note !== undefined && <Note color={t.warn}>{want.note}</Note>}
      {want.cut && <Note color={t.warn}>Only the start of this fits here. The rest isn’t shown.</Note>}
      {open && <ScrollView style={{ maxHeight: 160 }}><Body mono muted>{approval.input}</Body></ScrollView>}
      <View style={styles.askButtons}>
        <View style={{ flex: 1, flexDirection: 'row' }}><Button kind='danger' label='Deny' busy={answering === 'deny'} disabled={answering !== null} onPress={() => { answer('deny') }} /></View>
        <View style={{ flex: 2, flexDirection: 'row' }}><Button label='Allow' busy={answering === 'allow'} disabled={answering !== null} onPress={() => { answer('allow') }} /></View>
      </View>
      <View style={styles.askFoot}>
        <Button kind='link' small label={open ? 'Hide details' : 'Show details'} onPress={() => { setOpen(!open) }} />
        {canSayWhy && <Button kind='link' small label='Do something else…' disabled={answering !== null} onPress={() => { setInstead('') }} />}
        {canAlways && approval.once !== true && <Button kind='link' small label={`Always allow ${approval.tool} for this agent`} busy={answering === 'always'} disabled={answering !== null} onPress={() => { answer('always') }} />}
      </View>
    </View>
  )
}

// A question the agent waits on, or its plan: a panel at the bottom. One
// tap answers with an option (or goes ahead with the plan); otherwise you
// say it in your own words.
function Asking ({ question, title, onAnswer, onStop }: { question: Question, title: string, onAnswer: (text: string) => Promise<void>, onStop: () => void }): ReactNode {
  const t = useTheme()
  const plan = question.form === 'plan'
  const [own, setOwn] = useState<string | null>(null)
  const [answering, setAnswering] = useState<string | null>(null)
  const go = (said: string): void => {
    if (answering !== null) return
    setAnswering(said)
    onAnswer(said).finally(() => { setAnswering(null) })
  }
  return (
    <View style={[styles.ask, { backgroundColor: t.card, borderColor: t.line }]}>
      <View style={styles.askHead}>
        <StateDot state='needs' />
        <Text style={[type.overline, { color: t.warn, flex: 1 }]}>{plan ? `${title}’s plan` : `${title} is asking`}</Text>
        <Button kind='link' small label='Stop' onPress={onStop} />
      </View>
      <Text selectable accessibilityRole='header' style={[type.headline, { color: t.text }]}>{question.text}</Text>
      <ScrollView style={{ maxHeight: 320 }} contentContainerStyle={{ gap: space.sm }} keyboardShouldPersistTaps='handled'>
        {question.steps.map((s, i) => (
          <View key={i} style={styles.planStep}>
            <Text style={[type.mono, styles.stepNum, { color: t.muted }]}>{i + 1}</Text>
            <Text style={[type.body, { color: t.text, flex: 1 }]}>{s}</Text>
          </View>
        ))}
        {own === null && question.options.map((o) => (
          <Pressable key={o.label} disabled={answering !== null} onPress={() => { go(o.label) }} accessibilityRole='button' accessibilityLabel={o.detail ? `${o.label}: ${o.detail}` : o.label} style={({ pressed }) => [styles.option, { borderColor: t.line, backgroundColor: pressed || answering === o.label ? t.pressed : t.bg, opacity: answering !== null && answering !== o.label ? 0.5 : 1 }]}>
            <Text style={[type.body, { color: t.text, fontWeight: '500' }]}>{o.label}</Text>
            {o.detail !== null && <Text style={[type.caption, { color: t.muted }]}>{o.detail}</Text>}
          </Pressable>
        ))}
      </ScrollView>
      {own !== null
        ? (
          <>
            <Field value={own} onChangeText={setOwn} placeholder={plan ? 'What to change' : 'Your answer'} multiline autoFocus accessibilityLabel={plan ? 'What to change' : 'Your answer'} style={[styles.input, { flex: 0 }]} />
            <View style={styles.askButtons}>
              <View style={{ flex: 1, flexDirection: 'row' }}><Button kind='plain' label='Back' disabled={answering !== null} onPress={() => { setOwn(null) }} /></View>
              <View style={{ flex: 2, flexDirection: 'row' }}><Button label='Send' busy={answering !== null} disabled={answering !== null || own.trim() === ''} onPress={() => { go(own.trim()) }} /></View>
            </View>
          </>
          )
        : plan
          ? (
            <View style={styles.askButtons}>
              <View style={{ flex: 2, flexDirection: 'row' }}><Button label='Go with this plan' busy={answering !== null} disabled={answering !== null} onPress={() => { go('Yes, go ahead with this plan.') }} /></View>
              <View style={{ flex: 1, flexDirection: 'row' }}><Button kind='plain' label='Change it…' disabled={answering !== null} onPress={() => { setOwn('') }} /></View>
            </View>
            )
          : question.other && <Button kind='plain' label={question.options.length > 0 ? 'Something else…' : 'Answer'} disabled={answering !== null} onPress={() => { setOwn('') }} />}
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
          <View key={f.path} style={[styles.file, { borderColor: t.line }]}>
            <Pressable onPress={() => { setOpen(open === f.path ? null : f.path) }} accessibilityRole='button' accessibilityLabel={f.path} accessibilityValue={{ text: f.added === null || f.removed === null ? 'can’t be counted' : `${f.added} added, ${f.removed} removed` }} accessibilityState={{ expanded: open === f.path }} style={({ pressed }) => [styles.fileHead, { backgroundColor: pressed ? t.pressed : t.card }]}>
              <Text style={[type.monoSmall, { fontWeight: '700', color: f.status === 'new' || f.status === 'A' ? t.ok : f.status === 'D' ? t.danger : t.warn }]}>{f.status === 'new' ? 'A' : f.status}</Text>
              <Text style={[type.monoSmall, { color: t.text, flex: 1 }]} numberOfLines={open === f.path ? undefined : 1} ellipsizeMode='head'>{f.path}</Text>
              {f.added !== null && f.removed !== null && <Size added={f.added} removed={f.removed} />}
            </Pressable>
            {open === f.path && <Patch patch={f.patch} />}
          </View>
        ))}
        {diff?.truncated === true && <Small>More changed than fits here; the rest is on the computer.</Small>}
      </ScrollView>
    </View>
  )
}

// Lines added and removed: +12 -3.
function Size ({ added, removed }: { added: number, removed: number }): ReactNode {
  const t = useTheme()
  return <Text style={[type.monoSmall, { color: t.ok }]}>+{added} <Text style={{ color: t.danger }}>-{removed}</Text></Text>
}

// How many of a patch's lines show at first, and more on each tap: a lock
// file's thousands at once would stall the app.
const PAGE = 400

function Patch ({ patch }: { patch: string }): ReactNode {
  const t = useTheme()
  const all = useMemo(() => patchLines(patch), [patch])
  const [most, setMost] = useState(PAGE)
  const lines = all.slice(0, most)
  const left = all.length - lines.length
  const wide = String(lines.reduce((m, l) => Math.max(m, l.n ?? 0), 0)).length
  return (
    <>
    <ScrollView horizontal style={{ borderTopWidth: LINE, borderColor: t.line }} contentContainerStyle={styles.patch}>
      <View style={{ flexGrow: 1 }}>
        {lines.map((l, i) => (
          <View key={i} style={[styles.patchLine, l.kind === 'add' && { backgroundColor: t.added }, l.kind === 'del' && { backgroundColor: t.removed }]}>
            {l.kind !== 'hunk' && <Text style={[type.monoSmall, { color: t.muted }]}>{String(l.n ?? '').padStart(wide)}</Text>}
            <Text selectable style={[type.monoSmall, { color: l.kind === 'hunk' || l.kind === 'info' ? t.muted : t.text }]}>{l.text || ' '}</Text>
          </View>
        ))}
      </View>
    </ScrollView>
    {left > 0 && <View style={styles.moreLines}><Button kind='link' label={`Show ${Math.min(left, PAGE)} more of ${left} lines`} onPress={() => { setMost(most + PAGE) }} /></View>}
    </>
  )
}

const LINE = StyleSheet.hairlineWidth * 2

const styles = StyleSheet.create({
  items: { paddingHorizontal: space.lg, paddingTop: space.lg, paddingBottom: space.xl, gap: space.md },
  line: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  changes: { minHeight: 36, justifyContent: 'center', paddingHorizontal: space.sm + 2, borderRadius: radius.md, borderWidth: 1 },
  stepList: { borderRadius: radius.lg, borderWidth: LINE, overflow: 'hidden' },
  step: { paddingHorizontal: space.md, paddingVertical: space.xs + 2, gap: space.sm },
  stepHead: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 24 },
  stepName: { fontWeight: '700', maxWidth: '45%' },
  file: { borderRadius: radius.lg, borderWidth: LINE, overflow: 'hidden' },
  fileHead: { flexDirection: 'row', alignItems: 'center', gap: space.sm + 2, minHeight: TOUCH, paddingHorizontal: space.md, paddingVertical: space.sm },
  ask: { borderTopWidth: LINE, paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space.md, gap: space.sm + 2 },
  askHead: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 36 },
  command: { flexGrow: 0, maxHeight: 180, borderRadius: radius.md, borderWidth: 1 },
  askButtons: { flexDirection: 'row', gap: space.sm },
  askFoot: { flexDirection: 'row', alignItems: 'center', columnGap: space.lg, flexWrap: 'wrap' },
  asked: { borderRadius: radius.lg, borderWidth: LINE, paddingHorizontal: space.md, paddingVertical: space.sm + 2, gap: space.xs + 2 },
  option: { minHeight: TOUCH, justifyContent: 'center', paddingHorizontal: space.md, paddingVertical: space.sm + 2, borderRadius: radius.md, borderWidth: 1, gap: 2 },
  planStep: { flexDirection: 'row', gap: space.sm, alignItems: 'flex-start' },
  stepNum: { minWidth: 20, lineHeight: 22 },
  next: { gap: space.xs + 2, paddingTop: space.sm },
  chips: { gap: space.sm, paddingHorizontal: space.lg },
  chip: { minHeight: 40, justifyContent: 'center', paddingHorizontal: space.md, borderRadius: radius.md, borderWidth: 1 },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: space.sm, paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: space.md },
  input: { flex: 1, minHeight: TOUCH, maxHeight: 140 },
  moreLines: { flexDirection: 'row', paddingHorizontal: space.md },
  patch: { flexGrow: 1, paddingVertical: space.xs + 2 },
  patchLine: { flexDirection: 'row', gap: space.sm, paddingHorizontal: space.sm }
})
