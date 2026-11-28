// A workflow an agent wrote, in its chat: its steps as a graph by stage
// (the steps on one stage run side by side), what pai's check found, and,
// once it passes, Start in its group. Its steps then run on the group's
// board; the ones for you come to the Inbox.
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { pai } from './worklet'
import { stages } from './chat'
import type { ChatItem, FlowDraftStep } from './chat'
import { Button, Chip, Field, Note, Row, Small, useTheme } from './ui'

type Draft = Extract<ChatItem, { kind: 'flow' }>
type Test = NonNullable<FlowDraftStep['if']>

export function FlowDraft ({ item }: { item: Draft }): ReactNode {
  const t = useTheme()
  const [names, setNames] = useState<{ me: string | null, of: Map<string, string> }>({ me: null, of: new Map() })
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [started, setStarted] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    Promise.all([pai.members(), pai.status()]).then(([members, status]) => {
      setNames({ me: status.identity, of: new Map(members.map((m) => [m.id, m.name ?? `${m.id.slice(0, 8)}…`])) })
    }, () => {})
  }, [])

  const who = (s: FlowDraftStep): string => {
    if (s.flow !== undefined) return typeof s.flow === 'string' ? `a workflow ${s.flow.slice(6)} plans` : 'a workflow'
    const to = s.to ?? null
    if (to === null) return 'anyone'
    if (to.startsWith('role:')) return to.slice(5)
    return to === names.me ? 'you' : names.of.get(to) ?? `${to.slice(0, 8)}…`
  }

  const start = async (): Promise<void> => {
    if (!item.spec) return
    setBusy(true)
    setError(null)
    try {
      // Keyed by the draft and its input: Start again (a second tap, or
      // this chat opened again) is the run already going.
      const said = input.trim()
      const flow = await pai.startFlow(item.spec, said, item.group, `draft-${item.key}-${said.length}-${hash(said)}`)
      setStarted(flow.id)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const ok = item.spec !== null && item.problems.length === 0
  return (
    <View style={[styles.card, { borderColor: ok ? t.accent : t.warn, backgroundColor: t.card }]} accessibilityLabel={`The workflow it wrote${item.spec?.name ? `: ${item.spec.name}` : ''}`}>
      <Row>
        <Chip label={ok ? 'workflow' : item.fixing ? 'being fixed' : 'has problems'} color={ok ? t.accent : t.warn} />
        <Text style={[styles.title, { color: t.text }]} numberOfLines={1}>{item.spec?.name ?? 'Workflow'}</Text>
      </Row>
      <Small>for {item.groupName}{item.spec ? ` · ${item.spec.steps.length} step${item.spec.steps.length === 1 ? '' : 's'}` : ''}</Small>
      {item.spec !== null && stages(item.spec).map((stage, i) => (
        <View key={i} style={{ gap: 4 }}>
          {i > 0 && <Text style={[styles.arrow, { color: t.muted }]}>↓</Text>}
          <View style={styles.stage}>
            {stage.map((s) => (
              <View key={s.name} style={[styles.step, { borderColor: t.line, backgroundColor: t.field }]} accessibilityLabel={`Step ${s.name}, for ${who(s)}`}>
                <Text style={[styles.name, { color: t.text }]}>{s.name}</Text>
                <Small>{who(s)}</Small>
                {how(s).map((h) => <Small key={h} color={t.accent}>{h}</Small>)}
              </View>
            ))}
          </View>
        </View>
      ))}
      {item.problems.map((p) => <Note key={p} color={t.danger}>{p}</Note>)}
      {item.warnings.map((w) => <Note key={w} color={t.warn}>{w}</Note>)}
      {item.fixing && <Small>pai sent the problems back to the agent to fix.</Small>}
      {ok && started === null && (
        <>
          <Field value={input} onChangeText={setInput} placeholder='Its input: what to run it on' multiline accessibilityLabel='Workflow input' />
          <Button label={`Start in ${item.groupName}`} busy={busy} disabled={input.trim() === ''} onPress={() => { void start() }} />
          <Small>It posts real jobs to the group. Steps for you come to your Inbox.</Small>
        </>
      )}
      {started !== null && <Note color={t.ok}>Started. Follow it under Workflows.</Note>}
      {error !== null && <Note color={t.danger}>{error}</Note>}
    </View>
  )
}

// FNV-1a, in hex: short, and the same for the same text.
function hash (s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0
  return h.toString(16)
}

// How a step runs, in a few words each.
function how (s: FlowDraftStep): string[] {
  const out: string[] = []
  if (s.if) out.push(`if ${test(s.if)}`)
  if (s.map) out.push(`for each item of ${s.map === 'input' ? 'the input' : s.map.slice(6)}`)
  if (s.copies) out.push(`${s.copies} copies`)
  if (s.settle && s.settle !== 'all') out.push(s.settle === 'first' ? 'first done wins' : `done when ${s.settle.agree} agree`)
  if (s.repeat) out.push(`↻ from ${s.repeat.from} until ${test(s.repeat.until)}, up to ${s.repeat.max}×`)
  return out
}

function test (c: Test): string {
  if (c.failed) return `${c.step} ${c.not ? 'didn’t fail' : 'failed'}`
  if (c.equals !== undefined) return `${c.step} is ${c.not ? 'not ' : ''}“${c.equals}”`
  return `${c.step} ${c.not ? 'lacks' : 'has'} “${c.contains ?? ''}”`
}

const styles = StyleSheet.create({
  card: { borderWidth: 1.5, borderRadius: 12, padding: 12, gap: 8 },
  title: { fontSize: 15, fontWeight: '700', flexShrink: 1 },
  stage: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  step: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6, gap: 2, minWidth: 96 },
  name: { fontSize: 14, fontWeight: '700', fontFamily: 'monospace' },
  arrow: { fontSize: 14, textAlign: 'center' }
})
