// Your agents, in one place: those on your computers (each running `pai
// daemon`: Claude Code, Codex, or a local model) and those in
// Anthropic's cloud. From here you make one, open its chat, and change or
// remove it. A notification's tap opens its agent's chat here.
import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { Alert, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native'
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
import { Body, Button, Card, Chip, Choice, Empty, Field, Header, IconButton, KeyboardScreen, List, ListRow, Note, Row, Section, Small, radius, space, type, useTheme } from './ui'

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

function AgentList ({ open, status, statusDot, work }: { open: (s: Screen) => void, status: string, statusDot: ReactNode, work: Work | null }): ReactNode {
  const t = useTheme()
  const [found, setFound] = useState<Array<{ host: Host, agents: HostAgent[] | null, error: string | null }> | null>(null)
  const [inCloud, setInCloud] = useState<CloudAgent[]>([])
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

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

  return (
    <View style={{ flex: 1 }}>
    <Header title='Agents' subtitle={status} lead={statusDot} right={<><IconButton icon='settings-outline' label='Cloud settings' onPress={() => { open({ at: 'settings' }) }} /><IconButton icon='add' label='New agent' fill={t.accent} onPress={() => { open({ at: 'new' }) }} /></>} />
    <ScrollView contentContainerStyle={styles.page} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load().finally(() => { setRefreshing(false) }) }} />}>
      {error !== null && <Note color={t.danger}>{error}</Note>}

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
      {found?.map(({ host, agents, error: failed }) => (
        <Section key={host.device} title={host.info.name || host.name || 'computer'} count={agents?.length}>
          {failed !== null && <Note color={t.danger}>{failed}</Note>}
          {agents?.length === 0 && <Empty>No agents here yet.</Empty>}
          <List>
            {agents?.map((a) => (
              <AgentRow key={a.id} name={a.name} icon={a.harness === 'local' ? 'hardware-chip-outline' : a.harness === 'codex' ? 'terminal-outline' : 'sparkles-outline'} detail={a.harness === 'local' ? `Local model · ${a.model ?? ''}` : `${a.harness === 'codex' ? 'Codex' : 'Claude Code'}${a.model ? ` · ${a.model}` : ''} · ${short(a.cwd)}`} busy={a.busy} waiting={a.waiting} onPress={() => { open({ at: 'host-chat', host, agent: a }) }} />
            ))}
          </List>
        </Section>
      ))}

      <Section title='In the cloud' count={inCloud.length}>
        {inCloud.length === 0 && <Empty>Agents that run in Anthropic’s cloud on your API key, with no computer on.</Empty>}
        <List>
          {inCloud.map((a) => (
            <AgentRow key={a.id} name={a.name} icon='cloud-outline' detail={`Cloud agent · ${a.model}${a.repo ? ` · ${short(a.repo)}` : ''}`} busy={false} waiting={0} onPress={() => { open({ at: 'cloud-chat', agent: a }) }} />
          ))}
        </List>
      </Section>

      <Section title='Groups' count={work?.groups.length} action={{ label: 'New', a11y: 'New group', onPress: () => { open({ at: 'edit-group', id: null }) } }}>
        {work !== null && work.groups.length === 0 && <Empty>A chat with several agents: @mention one to ask it, and they hand work to each other.</Empty>}
        <List>
          {work?.groups.map((g) => {
            const busy = work.jobs.some((j) => j.group?.id === g.id)
            return <ListRow key={g.id} title={g.name} detail={g.members.map((m) => m.name).join(', ')} icon='chatbubbles-outline' chevron right={busy ? <Chip label='Working' tone='accent' /> : undefined} onPress={() => { open({ at: 'group', id: g.id }) }} />
          })}
        </List>
      </Section>

      <Section title='Workflows' count={work?.flows.length} action={{ label: 'New', a11y: 'New workflow', onPress: () => { open({ at: 'edit-flow', id: null }) } }}>
        {work !== null && work.flows.length === 0 && <Empty>Agents in a chain: one drafts, another reviews until it approves, then it asks you.</Empty>}
        <List>
          {work?.flows.map((f) => {
            const runs = work.runs.filter((r) => r.flow === f.id)
            const needs = runs.some((r) => r.state === 'waiting')
            const running = runs.some((r) => r.state === 'running')
            return <ListRow key={f.id} title={f.name} detail={`${f.steps.length} step${f.steps.length === 1 ? '' : 's'}${runs.length > 0 ? ` · ${runs.length} run${runs.length === 1 ? '' : 's'}` : ''}`} icon='git-network-outline' chevron right={needs ? <Chip label='Needs you' tone='warn' /> : running ? <Chip label='Running' tone='accent' /> : undefined} onPress={() => { open({ at: 'flow', id: f.id }) }} />
          })}
        </List>
      </Section>
    </ScrollView>
    </View>
  )
}

// An agent: what runs it as its icon (a local model's plain), and a pill
// when it needs you or is working.
function AgentRow ({ name, icon, detail, busy, waiting, onPress }: { name: string, icon: 'sparkles-outline' | 'terminal-outline' | 'hardware-chip-outline' | 'cloud-outline', detail: string, busy: boolean, waiting: number, onPress: () => void }): ReactNode {
  return (
    <ListRow
      title={name}
      detail={detail}
      icon={icon}
      iconTone={icon === 'hardware-chip-outline' ? 'plain' : 'accent'}
      onPress={onPress}
      label={`${name}${waiting > 0 ? `, ${waiting} waiting for you` : busy ? ', working' : ''}`}
      right={waiting > 0 ? <Chip label={waiting === 1 ? 'Needs you' : `${waiting} for you`} tone='warn' /> : busy ? <Chip label='Working' tone='accent' /> : undefined}
    />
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
  return <Chat title={agent.name} subtitle={`${host.info.name} · ${local ? agent.model ?? 'local' : short(agent.cwd)}`} {...chat} actions={actions} onBack={onBack} onRemove={remove} {...(uses !== undefined ? { uses } : {})} {...(local ? {} : { diff, canAlways: true })} />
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
  command: { borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm, alignSelf: 'flex-start' }
})
