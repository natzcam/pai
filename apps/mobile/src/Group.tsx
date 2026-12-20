// A group chat: you and some of your agents in one thread. An agent
// answers only when it's @mentioned, and agents can mention each other to
// hand something on (a few times per message of yours). Each answer runs
// on the computer that hosts the agent (or, for a cloud agent, on this
// phone while the app is open).
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import type { ScrollViewInstance } from 'react-native'
import * as hosts from './hosts'
import * as cloud from './cloud'
import { change, newId, sameMember, useMessages } from './work'
import type { Group, Job, Member, Message } from './work'
import { Body, Button, Chip, Empty, Field, Header, IconButton, KeyboardScreen, List, ListRow, Note, Section, Small, radius, space, type, useTheme } from './ui'

export function GroupChat ({ group, jobs, onBack, onEdit }: { group: Group, jobs: Job[], onBack: () => void, onEdit: () => void }): ReactNode {
  const t = useTheme()
  const msgs = useMessages(group.id)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const scroll = useRef<ScrollViewInstance>(null)
  useEffect(() => { scroll.current?.scrollToEnd({ animated: true }) }, [msgs.length])
  const working = jobs.filter((j) => j.group?.id === group.id)

  const send = async (): Promise<void> => {
    const said = text.trim()
    if (!said) return
    setSending(true)
    setFailed(null)
    try {
      await change({ type: 'msg.post', group: group.id, text: said })
      setText('')
    } catch (err) {
      setFailed((err as Error).message)
    } finally {
      setSending(false)
    }
  }

  const mention = (m: Member): void => {
    const tag = `@${m.name} `
    setText((now) => now.includes(`@${m.name}`) ? now : (now === '' || now.endsWith(' ') ? now : now + ' ') + tag)
  }

  return (
    <KeyboardScreen>
      <Header
        title={group.name}
        subtitle={working.length > 0 ? `${[...new Set(working.map((j) => j.agent.name))].join(', ')} working…` : group.members.map((m) => m.name).join(', ')}
        onBack={onBack}
        backLabel='Back to agents'
        right={<IconButton icon='people-outline' label='Edit the group' onPress={onEdit} />}
      />
      <ScrollView ref={scroll} contentContainerStyle={styles.items} keyboardShouldPersistTaps='handled'>
        {msgs.length === 0 && <Small>Mention an agent with @ to ask it something: it answers here, and can mention another agent to hand it on.</Small>}
        {msgs.map((m) => <Said key={m.n} msg={m} />)}
        {working.map((j) => <View key={j.id} style={styles.line}><Chip label={`${j.agent.name} ${j.state === 'open' ? 'waiting to start' : 'working…'}`} tone='accent' /><Button kind='plain' small label='Stop' onPress={() => { change({ type: 'job.cancel', job: j.id }).catch(() => {}) }} /></View>)}
        {failed !== null && <Note color={t.danger}>{failed}</Note>}
      </ScrollView>
      <ScrollView horizontal keyboardShouldPersistTaps='handled' contentContainerStyle={styles.mentions}>
        {group.members.map((m) => (
          <Pressable key={`${m.kind}:${m.agent}`} onPress={() => { mention(m) }} accessibilityRole='button' accessibilityLabel={`Mention ${m.name}`} style={({ pressed }) => [styles.mention, { backgroundColor: pressed ? t.line : t.pressed }]}>
            <Text style={[type.label, { color: t.text, fontSize: 13 }]}>@{m.name}</Text>
          </Pressable>
        ))}
      </ScrollView>
      <View style={styles.composer}>
        <Field value={text} onChangeText={setText} placeholder={`Message ${group.name}`} multiline accessibilityLabel='Message' style={[styles.input, { borderWidth: 0, backgroundColor: t.card }]} />
        <IconButton icon='arrow-up' label='Send' fill={t.accent} busy={sending} disabled={text.trim() === ''} onPress={() => { void send() }} />
      </View>
    </KeyboardScreen>
  )
}

function Said ({ msg }: { msg: Message }): ReactNode {
  const t = useTheme()
  if (msg.from === null) {
    return <View style={[styles.mine, { backgroundColor: t.accent }]}><Text selectable style={[type.body, { color: t.onAccent }]}>{msg.text}</Text></View>
  }
  if (msg.note) return <View style={styles.centered}><Small color={t.danger}>{msg.text}</Small></View>
  return (
    <View style={styles.reply}>
      <Text style={[type.label, { color: t.accent }]}>{msg.from.name}</Text>
      <Body>{msg.text}</Body>
      {msg.files !== undefined && <Small>Changed: {msg.files.join(', ')}</Small>}
    </View>
  )
}

// Every agent that can be in a group or a workflow: those on the
// computers connected now, and the cloud agents this phone keeps.
export function useMembers (): { members: Member[] | null, where: Map<string, string> } {
  const [members, setMembers] = useState<Member[] | null>(null)
  const [where, setWhere] = useState(new Map<string, string>())
  useEffect(() => {
    let alive = true
    void (async () => {
      const found: Member[] = []
      const places = new Map<string, string>()
      for (const h of await hosts.hosts().catch(() => [])) {
        for (const a of await hosts.agents(h.device).catch(() => [])) {
          found.push({ kind: 'host', device: h.device, agent: a.id, name: a.name })
          places.set(`${h.device}:${a.id}`, h.info.name || h.name || 'computer')
        }
      }
      for (const a of await cloud.cloudAgents().catch(() => [])) {
        found.push({ kind: 'cloud', agent: a.id, name: a.name })
        places.set(`cloud:${a.id}`, 'cloud')
      }
      if (alive) {
        setMembers(found)
        setWhere(places)
      }
    })()
    return () => { alive = false }
  }, [])
  return { members, where }
}

export const placeOf = (where: Map<string, string>, m: Member): string => where.get(m.kind === 'host' ? `${m.device}:${m.agent}` : `cloud:${m.agent}`) ?? (m.kind === 'cloud' ? 'cloud' : 'a computer not connected now')

// Makes a group, or changes or removes one.
export function EditGroup ({ group, onDone }: { group: Group | null, onDone: (removed?: boolean) => void }): ReactNode {
  const t = useTheme()
  const { members, where } = useMembers()
  const [name, setName] = useState(group?.name ?? '')
  const [picked, setPicked] = useState<Member[]>(group?.members ?? [])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Members not found now (their computer is off) stay listed.
  const all = [...picked.filter((p) => !(members ?? []).some((m) => sameMember(m, p))), ...(members ?? [])]
  const toggle = (m: Member): void => { setPicked((now) => now.some((p) => sameMember(p, m)) ? now.filter((p) => !sameMember(p, m)) : [...now, m]) }
  const names = picked.map((m) => m.name.toLowerCase())
  const clash = names.find((n, i) => names.indexOf(n) !== i)

  const save = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await change({ type: 'group.put', group: { id: group?.id ?? newId(), name: name.trim(), members: picked } })
      onDone()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <KeyboardScreen>
      <Header title={group ? 'Edit group' : 'New group'} onBack={() => { onDone() }} backIcon='close' backLabel='Cancel' />
      <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps='handled'>
        <Section title='The group'>
          <Field value={name} onChangeText={setName} placeholder='Name (say, release team)' accessibilityLabel='Group name' />
        </Section>
        <Section title='Its agents' count={picked.length}>
          {members === null && <Small>Looking for your agents…</Small>}
          {members !== null && all.length === 0 && <Empty>No agents yet: make one first.</Empty>}
          <List>
            {all.map((m) => <ListRow key={`${m.kind}:${m.kind === 'host' ? m.device : ''}:${m.agent}`} title={m.name} detail={placeOf(where, m)} icon={m.kind === 'cloud' ? 'cloud-outline' : 'sparkles-outline'} selected={picked.some((p) => sameMember(p, m))} onPress={() => { toggle(m) }} />)}
          </List>
          {clash !== undefined && <Note color={t.warn}>Two agents are named {clash}: a mention can only reach one of them. Rename one first.</Note>}
        </Section>
        {error !== null && <Note color={t.danger}>{error}</Note>}
        <View style={{ marginTop: space.xl, gap: space.md }}>
          <Button label={group ? 'Save' : 'Make the group'} busy={busy} disabled={name.trim() === '' || picked.length === 0 || clash !== undefined} onPress={() => { void save() }} />
          {group !== null && <Button kind='danger' label='Remove the group' onPress={() => {
            Alert.alert(`Remove ${group.name}?`, 'Its messages go from all your devices. The agents stay.', [
              { text: 'Cancel', style: 'cancel' },
              { text: 'Remove', style: 'destructive', onPress: () => { change({ type: 'group.remove', id: group.id }).then(() => { onDone(true) }, (err: Error) => { setError(err.message) }) } }
            ])
          }} />}
        </View>
      </ScrollView>
    </KeyboardScreen>
  )
}

const styles = StyleSheet.create({
  page: { paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space.xxl, gap: space.xs },
  items: { paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space.xl, gap: space.md },
  mine: { alignSelf: 'flex-end', maxWidth: '80%', paddingHorizontal: space.md + 2, paddingVertical: space.sm + 2, borderRadius: radius.xl, borderBottomRightRadius: 6, borderCurve: 'continuous' },
  reply: { paddingHorizontal: space.xs, gap: 2 },
  centered: { alignItems: 'center' },
  line: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  mentions: { gap: space.sm, paddingHorizontal: space.md, paddingTop: space.xs },
  mention: { minHeight: 36, justifyContent: 'center', paddingHorizontal: space.md, borderRadius: radius.full },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: space.sm, paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: space.md },
  input: { flex: 1, minHeight: 48, maxHeight: 140, borderRadius: 24, paddingTop: 13, paddingBottom: 13, paddingHorizontal: space.lg + 2 }
})
