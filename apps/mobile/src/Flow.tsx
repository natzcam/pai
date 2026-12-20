// Workflows: your agents working in a chain. Each step is an agent's turn
// with a prompt and the step before's work (its reply and what it
// changed); a review step sends an earlier step back with its notes until
// it approves (a few rounds at most); an "ask me" step waits for your
// yes. Each step runs on the computer that hosts its agent.
import { useState } from 'react'
import type { ReactNode } from 'react'
import { Alert, ScrollView, StyleSheet, View } from 'react-native'
import { placeOf, useMembers } from './Group'
import { change, newId, sameMember } from './work'
import type { Flow, Member, Run, Step } from './work'
import { Body, Button, Card, Chip, Choice, Empty, Field, Header, KeyboardScreen, List, ListRow, Note, Row, Section, Small, ago, space, useTheme } from './ui'

// A workflow and its runs: start one, or open one.
export function FlowView ({ flow, runs, onBack, onEdit, onRun }: { flow: Flow, runs: Run[], onBack: () => void, onEdit: () => void, onRun: (id: string) => void }): ReactNode {
  const t = useTheme()
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const start = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const id = newId()
      await change({ type: 'run.start', id, flow: flow.id, input: input.trim() })
      setInput('')
      onRun(id)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const mine = runs.filter((r) => r.flow === flow.id)
  const usesInput = flow.steps.some((s) => s.prompt.includes('{{input}}'))
  return (
    <KeyboardScreen>
      <Header title={flow.name} subtitle={`${flow.steps.length} step${flow.steps.length === 1 ? '' : 's'}`} onBack={onBack} backLabel='Back to agents' right={<Button kind='plain' small label='Edit' onPress={onEdit} />} />
      <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps='handled'>
        <Section title='Steps'>
          <List>
            {flow.steps.map((s, i) => <ListRow key={i} title={`${i + 1}. ${s.name}`} detail={describe(s, flow.steps)} icon={s.kind === 'ask' ? 'hand-left-outline' : s.kind === 'review' ? 'checkmark-done-outline' : 'sparkles-outline'} />)}
          </List>
        </Section>
        <Section title='Run it'>
          {usesInput && <Field value={input} onChangeText={setInput} placeholder='Its input ({{input}} in the prompts)' accessibilityLabel='Input' multiline />}
          {error !== null && <Note color={t.danger}>{error}</Note>}
          <Row><Button icon='play' label='Start a run' busy={busy} onPress={() => { void start() }} /></Row>
        </Section>
        <Section title='Runs' count={mine.length}>
          {mine.length === 0 && <Empty>None yet.</Empty>}
          <List>
            {mine.map((r) => <ListRow key={r.id} title={stateLabel(r)} detail={`${ago(r.at)}${r.input ? ` · ${r.input.slice(0, 60)}` : ''}`} chevron right={<RunChip run={r} />} onPress={() => { onRun(r.id) }} />)}
          </List>
        </Section>
      </ScrollView>
    </KeyboardScreen>
  )
}

function describe (s: Step, steps: Step[]): string {
  if (s.kind === 'ask') return 'Asks you before going on'
  if (s.kind === 'review') return `${s.agent.name} reviews “${steps[s.of]?.name ?? '?'}”, up to ${s.rounds} round${s.rounds === 1 ? '' : 's'} of changes`
  return `${s.agent.name}: ${s.prompt.slice(0, 80)}`
}

function stateLabel (r: Run): string {
  const step = r.steps[r.step]
  switch (r.state) {
    case 'running': return `Running: ${step?.name ?? ''}`
    case 'waiting': return `Waiting for you: ${step?.name ?? ''}`
    case 'done': return 'Done'
    case 'failed': return `Failed: ${r.why ?? ''}`
    case 'canceled': return `Stopped: ${r.why ?? ''}`
  }
}

function RunChip ({ run }: { run: Run }): ReactNode {
  if (run.state === 'waiting') return <Chip label='Needs you' tone='warn' />
  if (run.state === 'running') return <Chip label='Running' tone='accent' />
  return null
}

// One run: each step's result in order, and the yes or no an ask step
// waits for.
export function RunView ({ run, onBack }: { run: Run | null, onBack: () => void }): ReactNode {
  const t = useTheme()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (run === null) {
    return <View style={{ flex: 1 }}><Header title='Run' onBack={onBack} /><View style={styles.page}><Small>Starting…</Small></View></View>
  }
  const act = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      setNote('')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const asking = run.state === 'waiting' ? run.steps[run.step] : undefined
  const live = run.state === 'running' || run.state === 'waiting'
  return (
    <KeyboardScreen>
      <Header title={run.name} subtitle={stateLabel(run)} onBack={onBack} backLabel='Back to the workflow' right={live ? <Button kind='plain' small label='Stop' onPress={() => { void act(async () => { await change({ type: 'run.cancel', id: run.id }) }) }} /> : undefined} />
      <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps='handled'>
        {run.input !== '' && <Card><Small>Input</Small><Body>{run.input}</Body></Card>}
        {run.results.map((r, i) => {
          const step = run.steps[r.step]
          return (
            <Card key={i}>
              <Row>
                <Body>{step?.name ?? `Step ${r.step + 1}`}{r.round > 1 ? ` · round ${r.round}` : ''}</Body>
                {r.approved === true && <Chip label={step?.kind === 'ask' ? 'You said yes' : 'Approved'} tone='accent' />}
                {r.approved === false && <Chip label={step?.kind === 'ask' ? 'You said no' : 'Changes asked'} tone='warn' />}
                {!r.ok && <Chip label='Failed' tone='warn' />}
              </Row>
              {r.agent !== null && <Small>{r.agent}</Small>}
              {r.reply !== '' && <Body>{r.reply}</Body>}
              {r.files.length > 0 && <Small>Changed: {r.files.join(', ')}</Small>}
            </Card>
          )
        })}
        {run.state === 'running' && <Small>{run.steps[run.step]?.name ?? ''} is working…</Small>}
        {asking?.kind === 'ask' && (
          <Card>
            <Body>{asking.prompt || 'Go on?'}</Body>
            <Field value={note} onChangeText={setNote} placeholder='A note for the next step (optional)' accessibilityLabel='Note' multiline />
            <Row>
              <Button kind='danger' label='No' busy={busy} onPress={() => { void act(async () => { await change({ type: 'ask.answer', run: run.id, step: run.step, yes: false, ...(note.trim() ? { note: note.trim() } : {}) }) }) }} />
              <Button label='Yes, go on' busy={busy} onPress={() => { void act(async () => { await change({ type: 'ask.answer', run: run.id, step: run.step, yes: true, ...(note.trim() ? { note: note.trim() } : {}) }) }) }} />
            </Row>
          </Card>
        )}
        {run.why !== null && !live && <Note color={run.state === 'done' ? t.ok : t.warn}>{run.why}</Note>}
        {error !== null && <Note color={t.danger}>{error}</Note>}
      </ScrollView>
    </KeyboardScreen>
  )
}

// A step being edited: an agent's prompt, a review, or an ask.
type Draft = { kind: Step['kind'], name: string, agent: Member | null, prompt: string, of: number, rounds: number }

const draftOf = (s: Step): Draft => ({ kind: s.kind, name: s.name, agent: s.kind === 'ask' ? null : s.agent, prompt: s.prompt, of: s.kind === 'review' ? s.of : 0, rounds: s.kind === 'review' ? s.rounds : 3 })

function stepOf (d: Draft): Step | null {
  const name = d.name.trim()
  if (name === '') return null
  if (d.kind === 'ask') return { kind: 'ask', name, prompt: d.prompt.trim() }
  if (d.agent === null) return null
  if (d.kind === 'review') return { kind: 'review', name, agent: d.agent, prompt: d.prompt.trim(), of: d.of, rounds: d.rounds }
  return { kind: 'agent', name, agent: d.agent, prompt: d.prompt.trim() }
}

// The steps without step `i`: a review of a later step points one step
// earlier, a review of the removed step at the one before it, and a
// review left first becomes an agent step.
function without (steps: Draft[], i: number): Draft[] {
  return steps.filter((_, j) => j !== i).map((s, j) => {
    if (s.kind !== 'review') return s
    if (j === 0) return { ...s, kind: 'agent' }
    const of = s.of > i ? s.of - 1 : s.of === i ? i - 1 : s.of
    return { ...s, of: Math.max(0, Math.min(of, j - 1)) }
  })
}

// Makes a workflow, or changes or removes one.
export function EditFlow ({ flow, onDone }: { flow: Flow | null, onDone: (removed?: boolean) => void }): ReactNode {
  const t = useTheme()
  const { members, where } = useMembers()
  const [name, setName] = useState(flow?.name ?? '')
  const [steps, setSteps] = useState<Draft[]>(flow?.steps.map(draftOf) ?? [{ kind: 'agent', name: 'draft', agent: null, prompt: '{{input}}', of: 0, rounds: 3 }])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const set = (i: number, d: Partial<Draft>): void => { setSteps((now) => now.map((s, j) => j === i ? { ...s, ...d } : s)) }
  const made = steps.map(stepOf)
  const ready = name.trim() !== '' && made.every((s) => s !== null)

  const save = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await change({ type: 'flow.put', flow: { id: flow?.id ?? newId(), name: name.trim(), steps: made as Step[] } })
      onDone()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <KeyboardScreen>
      <Header title={flow ? 'Edit workflow' : 'New workflow'} onBack={() => { onDone() }} backIcon='close' backLabel='Cancel' />
      <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps='handled'>
        <Section title='The workflow'>
          <Field value={name} onChangeText={setName} placeholder='Name (say, draft and review)' accessibilityLabel='Workflow name' />
          <Small>Each step gets the step before’s reply and what it changed. Write {'{{input}}'} in a prompt for what you give a run when you start it.</Small>
        </Section>
        {steps.map((d, i) => (
          <Section key={i} title={`Step ${i + 1}`}>
            <Row>
              <Choice label='Agent' selected={d.kind === 'agent'} onPress={() => { set(i, { kind: 'agent' }) }} />
              {i > 0 && <Choice label='Review' selected={d.kind === 'review'} onPress={() => { set(i, { kind: 'review', of: Math.min(d.of, i - 1) }) }} />}
              <Choice label='Ask me' selected={d.kind === 'ask'} onPress={() => { set(i, { kind: 'ask' }) }} />
            </Row>
            <Field value={d.name} onChangeText={(v) => { set(i, { name: v }) }} placeholder='Step name' accessibilityLabel={`Step ${i + 1} name`} autoCapitalize='none' />
            {d.kind !== 'ask' && (
              <>
                <Small>Agent</Small>
                {members === null && <Small>Looking for your agents…</Small>}
                <Row>
                  {(members ?? []).map((m) => <Choice key={`${m.kind}:${m.kind === 'host' ? m.device : ''}:${m.agent}`} label={`${m.name} · ${placeOf(where, m)}`} selected={d.agent !== null && sameMember(d.agent, m)} onPress={() => { set(i, { agent: m }) }} />)}
                </Row>
              </>
            )}
            {d.kind === 'review' && (
              <>
                <Small>Reviews</Small>
                <Row>{steps.slice(0, i).map((s, j) => <Choice key={j} label={`${j + 1}. ${s.name || 'step'}`} selected={d.of === j} onPress={() => { set(i, { of: j }) }} />)}</Row>
                <Small>Rounds of changes at most</Small>
                <Row>{[1, 2, 3, 5].map((n) => <Choice key={n} label={String(n)} selected={d.rounds === n} onPress={() => { set(i, { rounds: n }) }} />)}</Row>
              </>
            )}
            <Field value={d.prompt} onChangeText={(v) => { set(i, { prompt: v }) }} placeholder={d.kind === 'ask' ? 'What to ask you (say, Ship it?)' : d.kind === 'review' ? 'What to check' : 'What to do'} accessibilityLabel={`Step ${i + 1} prompt`} multiline />
            {steps.length > 1 && <Row><Button kind='plain' small icon='trash-outline' label='Remove this step' grow={false} onPress={() => { setSteps((now) => without(now, i)) }} /></Row>}
          </Section>
        ))}
        {steps.length < 20 && <Row><Button kind='plain' icon='add' label='Add a step' grow={false} onPress={() => { setSteps((now) => [...now, { kind: 'review', name: now.length === 1 ? 'review' : `step ${now.length + 1}`, agent: null, prompt: '', of: now.length - 1, rounds: 3 }]) }} /></Row>}
        {error !== null && <Note color={t.danger}>{error}</Note>}
        <View style={{ marginTop: space.xl, gap: space.md }}>
          <Button label={flow ? 'Save' : 'Make the workflow'} busy={busy} disabled={!ready} onPress={() => { void save() }} />
          {flow !== null && <Button kind='danger' label='Remove the workflow' onPress={() => {
            Alert.alert(`Remove ${flow.name}?`, 'Runs already going finish; it can’t be started again.', [
              { text: 'Cancel', style: 'cancel' },
              { text: 'Remove', style: 'destructive', onPress: () => { change({ type: 'flow.remove', id: flow.id }).then(() => { onDone(true) }, (err: Error) => { setError(err.message) }) } }
            ])
          }} />}
        </View>
      </ScrollView>
    </KeyboardScreen>
  )
}

const styles = StyleSheet.create({
  page: { paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space.xxl, gap: space.md }
})
