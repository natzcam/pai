// Your agents, in one place: those on your computers (each running `pai
// daemon`: Claude Code, Codex, or a local model) and those in
// Anthropic's cloud. From here you make one, open its chat, and change or
// remove it. A notification's tap opens its agent's chat here.
import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native'
import * as hosts from './hosts'
import type { AgentMode, Folders, Harness, Host, HostAgent, LocalServer } from './hosts'
import { clearAgent, ensureNotificationPermission, giveToken, onOpen, opening } from './notifications'
import * as cloud from './cloud'
import type { CloudAgent } from './cloud'
import { Chat } from './Chat'
import { EditGroup, GroupChat } from './Group'
import { EditFlow, FlowView, RunView } from './Flow'
import { useWork } from './work'
import type { Member, Work } from './work'
import { Body, Button, Card, Chip, Choice, Empty, Field, Header, IOS, Icon, IconButton, KeyboardScreen, List, ListRow, Note, Row, Section, Small, ago, radius, space, type, useTheme } from './ui'
import type { IconName } from './ui'

type Screen =
  | { at: 'list' }
  | { at: 'host-chat', host: Host, agent: HostAgent }
  | { at: 'cloud-chat', agent: CloudAgent }
  | { at: 'new' }
  | { at: 'settings' }
  | { at: 'group', id: string }
  | { at: 'edit-group', id: string | null }
  | { at: 'flow', id: string }
  | { at: 'edit-flow', id: string | null }
  | { at: 'run', id: string, flow: string }

const MODES: Array<{ mode: AgentMode, label: string, about: string }> = [
  { mode: 'ask', label: 'Ask me', about: 'Anything that changes things waits for your yes.' },
  { mode: 'edits', label: 'Edits are fine', about: 'File edits go ahead; commands and the rest still ask.' },
  { mode: 'read', label: 'Read only', about: 'It reads and answers; it can’t change anything.' }
]

const HARNESSES: Array<{ harness: Harness, label: string, about: string }> = [
  { harness: 'claude', label: 'Claude Code', about: 'Works in a folder, with its tools.' },
  { harness: 'codex', label: 'Codex', about: 'Works in a folder, in Codex’s sandbox.' },
  { harness: 'local', label: 'Local model', about: 'A model on the computer (Ollama, LM Studio): it only talks, with no tools.' }
]

export function Agents ({ status, statusDot, onNested }: { status: string, statusDot: ReactNode, onNested: (nested: boolean) => void }): ReactNode {
  const [screen, setScreen] = useState<Screen>({ at: 'list' })
  const back = useCallback((): void => { setScreen({ at: 'list' }) }, [])
  useEffect(() => { onNested(screen.at !== 'list') }, [screen.at, onNested])
  // A notification tapped: its agent's chat, once its computer is found.
  useEffect(() => {
    const alive = { current: true }
    const off = onOpen((o) => {
      // Claimed at once: a remount meanwhile doesn't look for it again.
      opening(o)
      void (async () => {
        for (let tries = 0; tries < 10 && alive.current; tries++) {
          const host = (await hosts.hosts().catch(() => [])).find((h) => h.device === o.host)
          const agent = host ? (await hosts.agents(host.device).catch(() => [])).find((a) => a.id === o.agent) : undefined
          if (!alive.current) return
          if (host && agent) {
            setScreen({ at: 'host-chat', host, agent })
            return
          }
          await new Promise((resolve) => setTimeout(resolve, 3000))
        }
      })()
    })
    return () => { alive.current = false; off() }
  }, [])
  if (screen.at === 'host-chat') return <HostChat host={screen.host} agent={screen.agent} onBack={back} />
  if (screen.at === 'cloud-chat') return <CloudChat agent={screen.agent} onBack={back} />
  if (screen.at === 'new') return <NewAgent onDone={back} />
  if (screen.at === 'settings') return <CloudSettings onDone={back} />
  return <WorkScreens screen={screen} open={setScreen} back={back} status={status} statusDot={statusDot} />
}

// The list, and the screens of your groups and workflows (which follow
// the work as it changes).
function WorkScreens ({ screen, open, back, status, statusDot }: { screen: Screen, open: (s: Screen) => void, back: () => void, status: string, statusDot: ReactNode }): ReactNode {
  const { work } = useWork()
  const group = (id: string | null) => work?.groups.find((g) => g.id === id) ?? null
  const flow = (id: string | null) => work?.flows.find((f) => f.id === id) ?? null
  // A group or workflow removed meanwhile (from another device): back to
  // the list.
  const gone = work !== null && ((screen.at === 'group' && group(screen.id) === null) || (screen.at === 'flow' && flow(screen.id) === null))
  useEffect(() => { if (gone) back() }, [gone, back])
  switch (screen.at) {
    case 'group': {
      const g = group(screen.id)
      if (g === null) break
      return <GroupChat group={g} jobs={work?.jobs ?? []} onBack={back} onEdit={() => { open({ at: 'edit-group', id: g.id }) }} />
    }
    case 'edit-group':
      return <EditGroup group={group(screen.id)} onDone={(removed) => { screen.id !== null && removed !== true ? open({ at: 'group', id: screen.id }) : back() }} />
    case 'flow': {
      const f = flow(screen.id)
      if (f === null) break
      return <FlowView flow={f} runs={work?.runs ?? []} onBack={back} onEdit={() => { open({ at: 'edit-flow', id: f.id }) }} onRun={(id) => { open({ at: 'run', id, flow: f.id }) }} />
    }
    case 'edit-flow':
      return <EditFlow flow={flow(screen.id)} onDone={(removed) => { screen.id !== null && removed !== true ? open({ at: 'flow', id: screen.id }) : back() }} />
    case 'run':
      return <RunView run={work?.runs.find((r) => r.id === screen.id) ?? null} onBack={() => { flow(screen.flow) !== null ? open({ at: 'flow', id: screen.flow }) : back() }} />
  }
  return <AgentList open={open} status={status} statusDot={statusDot} work={work} />
}

// What the inbox lists: an agent on a computer or in the cloud, a group,
// or a workflow, and where it stands.
interface Entry {
  key: string
  name: string
  // What it is, and where: "Claude · natz", "Cloud", "Group".
  tag: string
  // Its latest message, or what it is.
  detail: string
  state: 'needs' | 'working' | 'idle'
  at: number
  icon: IconName
  source: string
  open: () => void
}

const HARNESS_LABEL: Record<Harness, string> = { claude: 'Claude', codex: 'Codex', local: 'Local' }

// Every agent in one list, whichever computer or cloud it's on, sorted by
// what needs you: then what's working, then the rest, latest first.
function AgentList ({ open, status, statusDot, work }: { open: (s: Screen) => void, status: string, statusDot: ReactNode, work: Work | null }): ReactNode {
  const t = useTheme()
  const [found, setFound] = useState<Array<{ host: Host, agents: HostAgent[] | null, error: string | null }> | null>(null)
  const [inCloud, setInCloud] = useState<CloudAgent[]>([])
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  // 'all', a computer's device key, 'cloud' or 'groups'.
  const [filter, setFilter] = useState('all')

  const load = useCallback(async () => {
    setInCloud(await cloud.cloudAgents().catch(() => []))
    try {
      const list = await hosts.hosts()
      for (const h of list) giveToken(h.device)
      setFound(await Promise.all(list.map(async (host) => {
        try {
          return { host, agents: await hosts.agents(host.device), error: null }
        } catch (err) {
          return { host, agents: null, error: (err as Error).message }
        }
      })))
      setError(null)
    } catch (err) {
      setError((err as Error).message)
    }
  }, [])

  useEffect(() => {
    void load()
    const every = setInterval(() => { void load() }, 8000)
    return () => { clearInterval(every) }
  }, [load])

  const hostName = (h: Host): string => h.info.name || h.name || 'computer'
  const entries: Entry[] = [
    ...(found ?? []).flatMap(({ host, agents }) => (agents ?? []).map((a): Entry => ({
      key: `${host.device}-${a.id}`,
      name: a.name,
      tag: `${HARNESS_LABEL[a.harness]} · ${hostName(host)}`,
      detail: a.last?.text ?? (a.harness === 'local' ? a.model ?? 'Local model' : short(a.cwd)),
      state: a.waiting > 0 ? 'needs' : a.busy ? 'working' : 'idle',
      at: a.last?.at ?? 0,
      icon: a.harness === 'local' ? 'hardware-chip-outline' : a.harness === 'codex' ? 'terminal-outline' : 'sparkles-outline',
      source: host.device,
      open: () => { open({ at: 'host-chat', host, agent: a }) }
    }))),
    ...inCloud.map((a): Entry => ({ key: `cloud-${a.id}`, name: a.name, tag: 'Cloud', detail: `${a.model}${a.repo ? ` · ${short(a.repo)}` : ''}`, state: 'idle', at: 0, icon: 'cloud-outline', source: 'cloud', open: () => { open({ at: 'cloud-chat', agent: a }) } })),
    ...(work?.groups ?? []).map((g): Entry => ({ key: `group-${g.id}`, name: g.name, tag: 'Group', detail: g.members.map((m) => m.name).join(', '), state: work?.jobs.some((j) => j.group?.id === g.id) === true ? 'working' : 'idle', at: 0, icon: 'chatbubbles-outline', source: 'groups', open: () => { open({ at: 'group', id: g.id }) } })),
    ...(work?.flows ?? []).map((f): Entry => {
      const runs = work?.runs.filter((r) => r.flow === f.id) ?? []
      return { key: `flow-${f.id}`, name: f.name, tag: 'Workflow', detail: `${f.steps.length} step${f.steps.length === 1 ? '' : 's'}`, state: runs.some((r) => r.state === 'waiting') ? 'needs' : runs.some((r) => r.state === 'running') ? 'working' : 'idle', at: 0, icon: 'git-network-outline', source: 'groups', open: () => { open({ at: 'flow', id: f.id }) } }
    })
  ]
  const filters = [
    { key: 'all', label: 'All' },
    ...(found ?? []).map(({ host }) => ({ key: host.device, label: hostName(host) })),
    ...(inCloud.length > 0 ? [{ key: 'cloud', label: 'Cloud' }] : []),
    ...((work?.groups.length ?? 0) + (work?.flows.length ?? 0) > 0 ? [{ key: 'groups', label: 'Groups' }] : [])
  ]
  // A filter whose agents are all gone shows everything again.
  const active = filters.some((f) => f.key === filter) ? filter : 'all'
  const shown = entries.filter((e) => active === 'all' || e.source === active).sort((x, y) => y.at - x.at || x.name.localeCompare(y.name))
  const needs = shown.filter((e) => e.state === 'needs')
  const working = shown.filter((e) => e.state === 'working')
  const rest = shown.filter((e) => e.state === 'idle')
  const make = (): void => {
    Alert.alert('New', undefined, [
      { text: 'Agent', onPress: () => { open({ at: 'new' }) } },
      { text: 'Group', onPress: () => { open({ at: 'edit-group', id: null }) } },
      { text: 'Workflow', onPress: () => { open({ at: 'edit-flow', id: null }) } },
      ...(IOS ? [{ text: 'Cancel', style: 'cancel' as const }] : [])
    ], { cancelable: true })
  }

  return (
    <View style={{ flex: 1 }}>
    <Header title='Agents' subtitle={status} lead={statusDot} right={<><IconButton icon='settings-outline' label='Cloud settings' onPress={() => { open({ at: 'settings' }) }} /><IconButton icon='add' label='New agent, group or workflow' fill={t.accent} onPress={make} /></>} />
    {filters.length > 2 && (
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={styles.filters}>
        {filters.map((f) => <Choice key={f.key} label={f.label} selected={active === f.key} onPress={() => { setFilter(f.key) }} />)}
      </ScrollView>
    )}
    <ScrollView contentContainerStyle={styles.page} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load().finally(() => { setRefreshing(false) }) }} />}>
      {error !== null && <Note color={t.danger}>{error}</Note>}
      {found?.map(({ host, error: failed }) => failed !== null && <Note key={host.device} color={t.danger}>{hostName(host)}: {failed}</Note>)}

      {found === null && <Small>Looking for your computers…</Small>}
      {found !== null && found.length === 0 && (
        <Section title='Your computers'>
          <Card>
            <Text style={[type.headline, { color: t.text }]}>No computer is hosting agents</Text>
            <Small>On a computer of yours, run this, and it shows up here within a minute:</Small>
            <View style={[styles.command, { backgroundColor: t.bg }]}><Body mono>pai init</Body></View>
          </Card>
        </Section>
      )}
      {found !== null && entries.length === 0 && <Empty>No agents yet. Tap + to make one on a computer or in the cloud, or a group or workflow of them.</Empty>}

      {needs.length > 0 && <Section title='Needs you' count={needs.length}><List>{needs.map((e) => <EntryRow key={e.key} entry={e} />)}</List></Section>}
      {working.length > 0 && <Section title='Working' count={working.length}><List>{working.map((e) => <EntryRow key={e.key} entry={e} />)}</List></Section>}
      {rest.length > 0 && <Section title={needs.length + working.length > 0 ? 'Recent' : 'Agents'}><List>{rest.map((e) => <EntryRow key={e.key} entry={e} />)}</List></Section>}
    </ScrollView>
    </View>
  )
}

// One row of the inbox: what it is, its latest message, and when, or a
// dot for what needs you or is working.
function EntryRow ({ entry: e }: { entry: Entry }): ReactNode {
  const t = useTheme()
  const dot = e.state === 'needs' ? t.warn : e.state === 'working' ? t.accent : null
  const label = `${e.name}, ${e.tag}${e.state === 'needs' ? ', needs you' : e.state === 'working' ? ', working' : ''}. ${e.detail}`
  return (
    <Pressable onPress={e.open} accessibilityRole='button' accessibilityLabel={label} style={({ pressed }) => [styles.entry, pressed && { backgroundColor: t.pressed }]}>
      <View style={styles.entryIcon}>
        <Icon name={e.icon} size={22} color={t.accent} />
        {dot !== null && <View style={[styles.dot, { backgroundColor: dot, borderColor: t.card }]} />}
      </View>
      <View style={{ flex: 1, gap: 2 }}>
        <View style={styles.entryHead}>
          <Text style={[type.headline, { color: t.text, flexShrink: 1 }]} numberOfLines={1}>{e.name}</Text>
          <Text style={[type.caption, { color: t.muted, flexShrink: 0 }]}>{e.tag}</Text>
          <View style={{ flex: 1 }} />
          {e.state === 'needs' ? <Chip label='Needs you' tone='warn' /> : e.state === 'working' ? <Chip label='Working' tone='accent' /> : e.at > 0 ? <Text style={[type.caption, { color: t.muted }]}>{ago(e.at)}</Text> : null}
        </View>
        <Text style={[type.caption, { color: t.muted }]} numberOfLines={2}>{e.detail}</Text>
      </View>
    </Pressable>
  )
}

function HostChat ({ host, agent, onBack }: { host: Host, agent: HostAgent, onBack: () => void }): ReactNode {
  const remove = useCallback(async () => { await hosts.deleteAgent(host.device, agent.id); onBack() }, [host.device, agent.id, onBack])
  // The groups and workflows that have it, which stop working with it gone.
  const { work } = useWork()
  const isIt = (m: Member): boolean => m.kind === 'host' && m.device === host.device && m.agent === agent.id
  const using = [
    ...(work?.groups.filter((g) => g.members.some(isIt)).map((g) => `the group ${g.name}`) ?? []),
    ...(work?.flows.filter((f) => f.steps.some((s) => 'agent' in s && isIt(s.agent))).map((f) => `the workflow ${f.name}`) ?? [])
  ]
  const uses = using.length > 0 ? `It's in ${using.join(', ')}: they'll need another agent.` : undefined
  const chat = hosts.useHostChat(host.device, agent.id)
  const diff = useCallback(async () => await hosts.diff(host.device, agent.id), [host.device, agent.id])
  // What its notifications said is on screen now.
  useEffect(() => { clearAgent(agent.id) }, [agent.id, chat.items.length])
  // The first message is when notifications start to matter.
  const actions = { ...chat.actions, send: async (text: string) => { await chat.actions.send(text); void ensureNotificationPermission() } }
  const local = agent.harness === 'local'
  // How to go on with it on the computer: its conversation, after a turn.
  // (A no with what to do instead reaches Claude Code; Codex takes a plain no.)
  const [resume, setResume] = useState(agent.resume)
  useEffect(() => {
    if (chat.busy || local) return
    hosts.agents(host.device).then((list) => { setResume(list.find((a) => a.id === agent.id)?.resume ?? null) }, () => {})
  }, [chat.busy, host.device, agent.id, local])
  return <Chat title={agent.name} subtitle={`${host.info.name} · ${local ? agent.model ?? 'local' : short(agent.cwd)}`} {...chat} actions={actions} onBack={onBack} onRemove={remove} {...(uses !== undefined ? { uses } : {})} {...(local ? {} : { diff, canAlways: true, resume })} canSayWhy={agent.harness === 'claude'} />
}

function CloudChat ({ agent, onBack }: { agent: CloudAgent, onBack: () => void }): ReactNode {
  const chat = cloud.useCloudChat(agent)
  return <Chat title={agent.name} subtitle={`cloud · ${agent.model}`} {...chat} onBack={onBack} />
}

// A new agent: on one of your computers (in a folder you pick there), or
// in the cloud.
function NewAgent ({ onDone }: { onDone: () => void }): ReactNode {
  const t = useTheme()
  const [where, setWhere] = useState<Host | 'cloud' | null>(null)
  const [harness, setHarness] = useState<Harness>('claude')
  const [server, setServer] = useState<string | null>(null)
  const [list, setList] = useState<Host[] | null>(null)
  const [name, setName] = useState('')
  const [model, setModel] = useState('')
  const [instructions, setInstructions] = useState('')
  const [mode, setMode] = useState<AgentMode>('ask')
  const [cwd, setCwd] = useState<string | null>(null)
  const [repo, setRepo] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => { hosts.hosts().then(setList, () => { setList([]) }) }, [])

  const make = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      if (where === 'cloud') {
        await cloud.createCloudAgent({ name: name.trim(), model: model.trim() || cloud.DEFAULT_MODEL, mode, instructions: instructions.trim() || null, repo: repo.trim() || null })
      } else if (where !== null && harness === 'local' && server !== null) {
        await hosts.createAgent(where.device, { name: name.trim(), harness, url: server, model: model.trim(), mode: 'read', ...(instructions.trim() ? { instructions: instructions.trim() } : {}) })
      } else if (where !== null && cwd !== null) {
        await hosts.createAgent(where.device, { name: name.trim(), harness, cwd, mode, ...(model.trim() ? { model: model.trim() } : {}), ...(instructions.trim() ? { instructions: instructions.trim() } : {}) })
      }
      if (where !== 'cloud') void ensureNotificationPermission()
      onDone()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <KeyboardScreen>
    <Header title='New agent' onBack={onDone} backIcon='close' backLabel='Cancel' />
    <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps='handled'>
      <Section title='Where it runs'>
        {list === null && <Small>Looking for your computers…</Small>}
        <Row>
          {list?.map((h) => <Choice key={h.device} icon='desktop-outline' selected={where !== 'cloud' && where?.device === h.device} label={h.info.name || h.name || 'computer'} onPress={() => { setWhere(h); setCwd(null); setServer(null) }} />)}
          <Choice icon='cloud-outline' selected={where === 'cloud'} label='Cloud' onPress={() => { setWhere('cloud') }} />
        </Row>
      </Section>

      {where !== null && where !== 'cloud' && (
        <Section title='What runs it'>
          <List>
            {HARNESSES.filter((h) => where.info.harnesses.some((x) => x.name === h.harness)).map((h) => (
              <ListRow key={h.harness} title={h.label} detail={h.about} selected={harness === h.harness} onPress={() => { setHarness(h.harness); setModel('') }} />
            ))}
          </List>
          {harness !== 'local' && !where.info.harnesses.some((h) => h.name === harness && h.installed) && <Note color={t.warn}>{harness === 'codex' ? 'Codex' : 'Claude Code'} isn’t installed on {where.info.name} (or isn’t on its PATH).</Note>}
        </Section>
      )}

      {where !== null && where !== 'cloud' && harness !== 'local' && <FolderPicker key={where.device} host={where} picked={cwd} onPick={setCwd} />}
      {where !== null && where !== 'cloud' && harness === 'local' && <LocalPicker key={where.device} host={where} server={server} model={model} onPick={(url, m) => { setServer(url); setModel(m) }} />}

      {where !== null && (
        <>
          <Section title='The agent'>
            <Field value={name} onChangeText={setName} placeholder='Name (say, coder)' accessibilityLabel='Agent name' autoCapitalize='none' />
            {(where === 'cloud' || harness !== 'local') && <Field value={model} onChangeText={setModel} placeholder={where === 'cloud' ? `Model (default ${cloud.DEFAULT_MODEL})` : harness === 'codex' ? 'Model (default: Codex’s own)' : 'Model (default: Claude Code’s own)'} accessibilityLabel='Model' autoCapitalize='none' autoCorrect={false} />}
            <Field value={instructions} onChangeText={setInstructions} placeholder='Instructions, said at the start of each chat (optional)' accessibilityLabel='Instructions' multiline />
            {where === 'cloud' && (
              <Field value={repo} onChangeText={setRepo} placeholder='GitHub repo to work on (https://github.com/you/repo, optional)' accessibilityLabel='Repository' autoCapitalize='none' autoCorrect={false} />
            )}
          </Section>
          {(where === 'cloud' || harness !== 'local') && <Section title='What it may do on its own'>
            <List>
              {MODES.map((m) => (
                <ListRow key={m.mode} title={m.label} detail={m.about} selected={mode === m.mode} onPress={() => { setMode(m.mode) }} />
              ))}
            </List>
          </Section>}
          {error !== null && <Note color={t.danger}>{error}</Note>}
          <View style={{ marginTop: space.xl }}>
            <Button label='Make the agent' busy={busy} disabled={name.trim() === '' || (where !== 'cloud' && (harness === 'local' ? server === null || model.trim() === '' : cwd === null))} onPress={() => { void make() }} />
          </View>
        </>
      )}
    </ScrollView>
    </KeyboardScreen>
  )
}

// Whether `path` is the host's home folder or above it: an agent there
// reaches all of it.
function wide (path: string, home: string): boolean {
  return path === home || home.startsWith(path.endsWith('/') ? path : path + '/')
}

// Picks a folder on a host: any folder there, browsing from its home
// folder, or gone to by its path (a hidden one, say).
function FolderPicker ({ host, picked, onPick }: { host: Host, picked: string | null, onPick: (path: string) => void }): ReactNode {
  const t = useTheme()
  const [at, setAt] = useState<Folders | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [typed, setTyped] = useState('')
  const go = useCallback((path?: string) => {
    setError(null)
    hosts.folders(host.device, path).then((f) => { setAt(f); setTyped('') }, (err: Error) => { setError(err.message) })
  }, [host.device])
  const home = host.info.home
  const [browsing, setBrowsing] = useState(true)
  useEffect(() => { go() }, [go])
  return (
    <Section title='Its folder'>
      {picked !== null && !browsing && (
        <List>
          <ListRow icon='folder-outline' title={picked.split('/').pop() || picked} detail={picked} label={`Folder ${picked}, change`} onPress={() => { setBrowsing(true) }} right={<Small color={t.accent}>Change</Small>} />
        </List>
      )}
      {picked !== null && !browsing && wide(picked, home) && <Note color={t.warn}>The agent can reach everything in {picked}. A project's own folder keeps it to that project.</Note>}
      {error !== null && <Note color={t.danger}>{error}</Note>}
      {at !== null && browsing && (
        <>
          <Small>{at.path}</Small>
          <List>
            {at.parent !== null && <ListRow key='..' icon='arrow-up' title='Up' label='Up a folder' onPress={() => { go(at.parent!) }} />}
            {at.dirs.map((d) => (
              <ListRow key={d} icon='folder-outline' chevron title={d.split('/').pop() ?? d} label={`Open ${d}`} onPress={() => { go(d) }} />
            ))}
          </List>
          {at.dirs.length === 0 && <Empty>No folders in here.</Empty>}
          {at.more > 0 && <Small>And {at.more} more: go to one by its path.</Small>}
          <Row>
            <View style={{ flex: 1 }}>
              <Field value={typed} onChangeText={setTyped} placeholder='Or a path, like ~/code/app' accessibilityLabel='Folder path' autoCapitalize='none' autoCorrect={false} returnKeyType='go' onSubmitEditing={() => { if (typed.trim() !== '') go(typed.trim().replace(/^~(?=\/|$)/, home)) }} />
            </View>
            <Button kind='plain' label='Go' grow={false} disabled={typed.trim() === ''} onPress={() => { go(typed.trim().replace(/^~(?=\/|$)/, home)) }} />
          </Row>
          <Row><Button icon='checkmark' label='Use this folder' onPress={() => { onPick(at.path); setBrowsing(false) }} /></Row>
        </>
      )}
    </Section>
  )
}

// A local model on a host: a server that's up there (Ollama, LM Studio,
// or one at an address you give) and one of its models.
function LocalPicker ({ host, server, model, onPick }: { host: Host, server: string | null, model: string, onPick: (url: string, model: string) => void }): ReactNode {
  const t = useTheme()
  const [servers, setServers] = useState<LocalServer[] | null>(null)
  const [url, setUrl] = useState('')
  const [error, setError] = useState<string | null>(null)
  const look = useCallback((extra?: string) => {
    setError(null)
    hosts.models(host.device, extra).then(setServers, (err: Error) => { setError(err.message) })
  }, [host.device])
  useEffect(() => { look() }, [look])
  const up = servers?.filter((s) => s.up) ?? []
  return (
    <Section title='Its model'>
      {servers === null && error === null && <Small>Looking for model servers on {host.info.name}…</Small>}
      {servers !== null && up.length === 0 && <Empty>No model server is running on {host.info.name}. Start Ollama (ollama serve) or LM Studio’s server, or give its address.</Empty>}
      {up.map((s) => (
        <Card key={s.url}>
          <View>
            <Body>{s.name}</Body>
            <Small>{s.url}</Small>
          </View>
          {s.models.length === 0 && <Small>No models yet (ollama pull, or load one in LM Studio).</Small>}
          <Row>
            {s.models.map((m) => <Choice key={m} selected={server === s.url && model === m} label={m} onPress={() => { onPick(s.url, m) }} />)}
          </Row>
        </Card>
      ))}
      <Field value={url} onChangeText={setUrl} placeholder='Another server (http://127.0.0.1:8080/v1)' accessibilityLabel='Server address' autoCapitalize='none' autoCorrect={false} />
      <Row><Button kind='plain' icon='search' label='Look there' grow={false} disabled={url.trim() === ''} onPress={() => { look(url.trim()) }} /></Row>
      {error !== null && <Note color={t.danger}>{error}</Note>}
    </Section>
  )
}

// The keys a cloud agent needs: your Anthropic API key, and a GitHub token
// for agents that mount a repo. Both stay in this phone's key store.
function CloudSettings ({ onDone }: { onDone: () => void }): ReactNode {
  const t = useTheme()
  const [key, setKey] = useState('')
  const [github, setGithub] = useState('')
  const [has, setHas] = useState<{ key: boolean, github: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const check = (): void => { Promise.all([cloud.apiKey(), cloud.githubToken()]).then(([k, g]) => { setHas({ key: k !== null, github: g !== null }) }, () => {}) }
  useEffect(check, [])
  const keep = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn()
      setKey('')
      setGithub('')
      check()
    } catch (err) {
      setError((err as Error).message)
    }
  }
  return (
    <KeyboardScreen>
    <Header title='Cloud settings' onBack={onDone} />
    <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps='handled'>
      <Section title='Anthropic API key'>
        <Small>Cloud agents run on Claude Managed Agents and bill to this key: tokens, plus the time a session runs. It stays in this phone’s key store and goes only to Anthropic.</Small>
        <Small>{has === null ? '' : has.key ? 'A key is saved.' : 'No key saved.'}</Small>
        <Field value={key} onChangeText={setKey} placeholder='sk-ant-…' secureTextEntry autoCapitalize='none' autoCorrect={false} accessibilityLabel='API key' />
        <Row>
          <Button label='Save key' disabled={key.trim() === ''} onPress={() => { void keep(async () => { await cloud.setApiKey(key) }) }} />
          {has?.key === true && <Button kind='danger' label='Remove' onPress={() => { void keep(async () => { await cloud.setApiKey(null) }) }} />}
        </Row>
      </Section>
      <Section title='GitHub token'>
        <Small>For cloud agents that work on a repo: it lets their container clone it (and push, if the token may).</Small>
        <Small>{has === null ? '' : has.github ? 'A token is saved.' : 'No token saved.'}</Small>
        <Field value={github} onChangeText={setGithub} placeholder='github_pat_…' secureTextEntry autoCapitalize='none' autoCorrect={false} accessibilityLabel='GitHub token' />
        <Row>
          <Button label='Save token' disabled={github.trim() === ''} onPress={() => { void keep(async () => { await cloud.setGithubToken(github) }) }} />
          {has?.github === true && <Button kind='danger' label='Remove' onPress={() => { void keep(async () => { await cloud.setGithubToken(null) }) }} />}
        </Row>
      </Section>
      <Section title='Cloud agents'>
        <ForgetCloud />
      </Section>
      {error !== null && <Note color={t.danger}>{error}</Note>}
    </ScrollView>
    </KeyboardScreen>
  )
}

function ForgetCloud (): ReactNode {
  const [list, setList] = useState<CloudAgent[]>([])
  const load = (): void => { cloud.cloudAgents().then(setList, () => {}) }
  useEffect(load, [])
  const t = useTheme()
  if (list.length === 0) return <Empty>None.</Empty>
  return (
    <List>
      {list.map((a) => (
        <ListRow key={a.id} icon='cloud-outline' title={a.name} label={`Forget ${a.name}`} right={<Small color={t.danger}>Forget</Small>} onPress={() => {
          Alert.alert(`Forget ${a.name}?`, 'This phone stops listing it. Its sessions stay in your Anthropic Console.', [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Forget', style: 'destructive', onPress: () => { cloud.forgetCloudAgent(a.id).then(load, () => {}) } }
          ])
        }} />
      ))}
    </List>
  )
}

// The end of a path, for a small label.
function short (path: string): string {
  const parts = path.replace(/\/$/, '').split('/')
  return parts.slice(-2).join('/')
}

const styles = StyleSheet.create({
  page: { paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space.xxl, gap: space.xs },
  command: { borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm, alignSelf: 'flex-start' },
  filters: { gap: space.sm, paddingHorizontal: space.lg, paddingBottom: space.sm },
  entry: { flexDirection: 'row', alignItems: 'flex-start', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md, minHeight: 64 },
  entryIcon: { width: 24, paddingTop: 1 },
  entryHead: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 24 },
  dot: { position: 'absolute', right: -3, top: -2, width: 10, height: 10, borderRadius: 5, borderWidth: 2 }
})
