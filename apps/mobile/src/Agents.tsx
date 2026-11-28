// Your agents, in one place: those on your computers (each running `pai
// daemon --host`: Claude Code, Codex, or a local model) and those in
// Anthropic's cloud. From here you make one, open its chat, and change or
// remove it, and set where a computer's notifications go.
import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import * as hosts from './hosts'
import type { AgentMode, Harness, Host, HostAgent, LocalServer } from './hosts'
import { pai } from './worklet'
import * as cloud from './cloud'
import type { CloudAgent } from './cloud'
import { Chat } from './Chat'
import { Body, Button, Card, Chip, Empty, Field, Note, Row, Section, Small, useTheme } from './ui'

type Screen =
  | { at: 'list' }
  | { at: 'host-chat', host: Host, agent: HostAgent }
  | { at: 'cloud-chat', agent: CloudAgent }
  | { at: 'new' }
  | { at: 'settings' }
  | { at: 'notify', host: Host }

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

export function Agents (): ReactNode {
  const [screen, setScreen] = useState<Screen>({ at: 'list' })
  const back = (): void => { setScreen({ at: 'list' }) }
  if (screen.at === 'host-chat') return <HostChat host={screen.host} agent={screen.agent} onBack={back} />
  if (screen.at === 'cloud-chat') return <CloudChat agent={screen.agent} onBack={back} />
  if (screen.at === 'new') return <NewAgent onDone={back} />
  if (screen.at === 'settings') return <CloudSettings onDone={back} />
  if (screen.at === 'notify') return <HostNotify host={screen.host} onDone={back} />
  return <AgentList open={setScreen} />
}

function AgentList ({ open }: { open: (s: Screen) => void }): ReactNode {
  const t = useTheme()
  const [found, setFound] = useState<Array<{ host: Host, agents: HostAgent[] | null, error: string | null }> | null>(null)
  const [inCloud, setInCloud] = useState<CloudAgent[]>([])
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const load = useCallback(async () => {
    setInCloud(await cloud.cloudAgents().catch(() => []))
    try {
      const list = await hosts.hosts()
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
    <ScrollView contentContainerStyle={styles.page} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load().finally(() => { setRefreshing(false) }) }} />}>
      <Row>
        <Button label='New agent' onPress={() => { open({ at: 'new' }) }} />
        <Button kind='plain' label='Cloud settings' onPress={() => { open({ at: 'settings' }) }} />
      </Row>
      {error !== null && <Note color={t.danger}>{error}</Note>}

      {found === null && <Small>Looking for your computers…</Small>}
      {found !== null && found.length === 0 && (
        <Card style={{ marginTop: 12 }}>
          <Body>No computer is hosting agents right now.</Body>
          <Small>On a computer of yours, run your daemon as a host, in the folder its agents may work in:</Small>
          <Body mono>pai daemon --host</Body>
          <Small>It shows up here within a minute. Cloud agents work without one.</Small>
        </Card>
      )}
      {found?.map(({ host, agents, error: failed }) => (
        <Section key={host.device} title={host.info.name || host.name || 'computer'} count={agents?.length}>
          {failed !== null && <Note color={t.danger}>{failed}</Note>}
          {agents?.length === 0 && <Empty>No agents here yet.</Empty>}
          {agents?.map((a) => (
            <AgentRow key={a.id} name={a.name} detail={a.harness === 'local' ? `local · ${a.model ?? ''}` : `${a.harness}${a.model ? ` · ${a.model}` : ''} · ${short(a.cwd)}`} busy={a.busy} waiting={a.waiting} onPress={() => { open({ at: 'host-chat', host, agent: a }) }} />
          ))}
          <Row><Button kind='plain' label='Notifications' onPress={() => { open({ at: 'notify', host }) }} /></Row>
        </Section>
      ))}

      <Section title='In the cloud' count={inCloud.length}>
        {inCloud.length === 0 && <Empty>None yet. A cloud agent runs in Anthropic’s cloud on your API key, with no computer of yours on.</Empty>}
        {inCloud.map((a) => (
          <AgentRow key={a.id} name={a.name} detail={`${a.model}${a.repo ? ` · ${short(a.repo)}` : ''}`} busy={false} waiting={0} onPress={() => { open({ at: 'cloud-chat', agent: a }) }} />
        ))}
      </Section>
    </ScrollView>
  )
}

function AgentRow ({ name, detail, busy, waiting, onPress }: { name: string, detail: string, busy: boolean, waiting: number, onPress: () => void }): ReactNode {
  const t = useTheme()
  return (
    <Pressable onPress={onPress} accessibilityRole='button' accessibilityLabel={`${name}${waiting > 0 ? `, ${waiting} waiting for you` : busy ? ', working' : ''}`}>
      <Card>
        <Row>
          <Text style={[styles.name, { color: t.text }]}>{name}</Text>
          {waiting > 0 && <Chip label={`${waiting} for you`} color={t.warn} />}
          {waiting === 0 && busy && <Chip label='working' color={t.accent} />}
        </Row>
        <Small>{detail}</Small>
      </Card>
    </Pressable>
  )
}

function HostChat ({ host, agent, onBack }: { host: Host, agent: HostAgent, onBack: () => void }): ReactNode {
  const chat = hosts.useHostChat(host.device, agent.id)
  const diff = useCallback(async () => await hosts.diff(host.device, agent.id), [host.device, agent.id])
  // The groups it can write workflows for: yours, as this phone has them.
  const [groups, setGroups] = useState<Array<{ id: string, name: string }>>([])
  useEffect(() => {
    if (host.info.flows !== true) return
    pai.status().then((s) => { setGroups(s.groups.map((g) => ({ id: g.id, name: g.name }))) }, () => {})
  }, [host.info.flows])
  const local = agent.harness === 'local'
  return <Chat title={agent.name} subtitle={`${host.info.name} · ${local ? agent.model ?? 'local' : short(agent.cwd)}`} {...chat} onBack={onBack} groups={groups} {...(local ? {} : { diff, canAlways: true })} />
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
      onDone()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps='handled'>
      <Row><Button kind='plain' label='Cancel' onPress={onDone} /></Row>
      <Section title='Where it runs'>
        {list === null && <Small>Looking for your computers…</Small>}
        <Row>
          {list?.map((h) => <Button key={h.device} kind={where !== 'cloud' && where?.device === h.device ? 'primary' : 'plain'} label={h.info.name || h.name || 'computer'} onPress={() => { setWhere(h); setCwd(null); setServer(null) }} />)}
          <Button kind={where === 'cloud' ? 'primary' : 'plain'} label='Cloud' onPress={() => { setWhere('cloud') }} />
        </Row>
      </Section>

      {where !== null && where !== 'cloud' && (
        <Section title='What runs it'>
          {HARNESSES.filter((h) => where.info.harnesses.some((x) => x.name === h.harness && x.chat)).map((h) => (
            <Pressable key={h.harness} onPress={() => { setHarness(h.harness); setModel('') }} accessibilityRole='radio' accessibilityState={{ selected: harness === h.harness }} accessibilityLabel={h.label}>
              <Card style={{ borderColor: harness === h.harness ? t.accent : t.line }}>
                <Text style={[styles.name, { color: harness === h.harness ? t.accent : t.text }]}>{h.label}</Text>
                <Small>{h.about}</Small>
              </Card>
            </Pressable>
          ))}
          {harness !== 'local' && !where.info.harnesses.some((h) => h.name === harness && h.installed) && <Note color={t.warn}>{harness === 'codex' ? 'Codex' : 'Claude Code'} isn’t installed on {where.info.name} (or isn’t on its PATH).</Note>}
        </Section>
      )}

      {where !== null && where !== 'cloud' && harness !== 'local' && <FolderPicker key={where.device} host={where} picked={cwd} onPick={setCwd} />}
      {where !== null && where !== 'cloud' && harness === 'local' && <LocalPicker key={where.device} host={where} server={server} model={model} onPick={(url, m) => { setServer(url); setModel(m) }} />}

      {where !== null && (
        <>
          <Section title='The agent'>
            <Field value={name} onChangeText={setName} placeholder='Name (say, coder)' accessibilityLabel='Agent name' autoCapitalize='none' />
            <View style={{ height: 8 }} />
            {(where === 'cloud' || harness !== 'local') && <Field value={model} onChangeText={setModel} placeholder={where === 'cloud' ? `Model (default ${cloud.DEFAULT_MODEL})` : harness === 'codex' ? 'Model (default: Codex’s own)' : 'Model (default: Claude Code’s own)'} accessibilityLabel='Model' autoCapitalize='none' autoCorrect={false} />}
            <View style={{ height: 8 }} />
            <Field value={instructions} onChangeText={setInstructions} placeholder='Instructions, said at the start of each chat (optional)' accessibilityLabel='Instructions' multiline />
            {where === 'cloud' && (
              <>
                <View style={{ height: 8 }} />
                <Field value={repo} onChangeText={setRepo} placeholder='GitHub repo to work on (https://github.com/you/repo, optional)' accessibilityLabel='Repository' autoCapitalize='none' autoCorrect={false} />
              </>
            )}
          </Section>
          {(where === 'cloud' || harness !== 'local') && <Section title='What it may do on its own'>
            {MODES.map((m) => (
              <Pressable key={m.mode} onPress={() => { setMode(m.mode) }} accessibilityRole='radio' accessibilityState={{ selected: mode === m.mode }} accessibilityLabel={m.label}>
                <Card style={{ borderColor: mode === m.mode ? t.accent : t.line }}>
                  <Text style={[styles.name, { color: mode === m.mode ? t.accent : t.text }]}>{m.label}</Text>
                  <Small>{m.about}</Small>
                </Card>
              </Pressable>
            ))}
          </Section>}
          {error !== null && <Note color={t.danger}>{error}</Note>}
          <Button label='Make the agent' busy={busy} disabled={name.trim() === '' || (where !== 'cloud' && (harness === 'local' ? server === null || model.trim() === '' : cwd === null))} onPress={() => { void make() }} />
        </>
      )}
    </ScrollView>
  )
}

// Picks a folder on a host, inside the folders it lets agents use.
function FolderPicker ({ host, picked, onPick }: { host: Host, picked: string | null, onPick: (path: string) => void }): ReactNode {
  const t = useTheme()
  const [at, setAt] = useState<{ path: string | null, parent: string | null, dirs: string[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const go = useCallback((path?: string) => {
    setError(null)
    hosts.folders(host.device, path).then(setAt, (err: Error) => { setError(err.message) })
  }, [host.device])
  const [browsing, setBrowsing] = useState(true)
  useEffect(() => { go() }, [go])
  return (
    <Section title='Its folder'>
      {picked !== null && <Body mono>{picked}</Body>}
      {picked !== null && !browsing && <Row><Button kind='plain' label='Change folder' onPress={() => { setBrowsing(true) }} /></Row>}
      {error !== null && <Note color={t.danger}>{error}</Note>}
      {at !== null && browsing && (
        <Card>
          {at.path !== null && (
            <Row>
              <Button kind='plain' label='‹ Up' onPress={() => { at.parent === null ? go() : go(at.parent) }} />
              <Button label='Use this folder' onPress={() => { onPick(at.path!); setBrowsing(false) }} />
            </Row>
          )}
          {at.path !== null && <Small>{at.path}</Small>}
          {at.dirs.length === 0 && <Empty>No folders in here.</Empty>}
          {at.dirs.map((d) => (
            <Pressable key={d} onPress={() => { go(d) }} accessibilityRole='button' accessibilityLabel={`Open ${d}`}>
              <Text style={[styles.folder, { color: t.text }]}>📁 {at.path === null ? d : d.split('/').pop()}</Text>
            </Pressable>
          ))}
        </Card>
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
          <Text style={[styles.name, { color: t.text }]}>{s.name}</Text>
          <Small>{s.url}</Small>
          {s.models.length === 0 && <Small>No models yet (ollama pull, or load one in LM Studio).</Small>}
          <Row>
            {s.models.map((m) => <Button key={m} kind={server === s.url && model === m ? 'primary' : 'plain'} label={m} onPress={() => { onPick(s.url, m) }} />)}
          </Row>
        </Card>
      ))}
      <Field value={url} onChangeText={setUrl} placeholder='Another server (http://127.0.0.1:8080/v1)' accessibilityLabel='Server address' autoCapitalize='none' autoCorrect={false} />
      <Row><Button kind='plain' label='Look there' disabled={url.trim() === ''} onPress={() => { look(url.trim()) }} /></Row>
      {error !== null && <Note color={t.danger}>{error}</Note>}
    </Section>
  )
}

// Where a computer's notifications go: an ntfy topic (ntfy.sh, or a
// server of yours), which the ntfy app on this phone subscribes to. The
// host posts there when an agent needs your yes or is done, and the app
// isn't showing it: which agent, never what it said.
function HostNotify ({ host, onDone }: { host: Host, onDone: () => void }): ReactNode {
  const t = useTheme()
  const [url, setUrl] = useState<string | null | undefined>(undefined)
  const [server, setServer] = useState('')
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => { hosts.notifyUrl(host.device).then(setUrl, (err: Error) => { setError(err.message) }) }, [host.device])
  const set = async (to: { url: string | null } | { server?: string }): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      setUrl(await hosts.setNotify(host.device, to))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps='handled'>
      <Row><Button kind='plain' label='Done' onPress={onDone} /></Row>
      <Section title={`Notifications from ${host.info.name || host.name || 'this computer'}`}>
        <Small>When an agent there needs your yes or is done and pai isn’t open on its chat, the computer posts to an ntfy topic. Install the ntfy app on this phone and subscribe to the topic to get them, even when pai is closed.</Small>
        <Small>A notification says which agent and what happened, never what it said or what it wants to run. On ntfy.sh, anyone who knows the topic can read it, so the computer makes a long random one.</Small>
        {url === undefined && error === null && <Small>Reading…</Small>}
        {url === null && (
          <>
            <Field value={server} onChangeText={setServer} placeholder='Your own ntfy server (optional; default ntfy.sh)' accessibilityLabel='ntfy server' autoCapitalize='none' autoCorrect={false} />
            <Button label='Turn on' busy={busy} onPress={() => { void set(server.trim() ? { server: server.trim() } : {}) }} />
          </>
        )}
        {typeof url === 'string' && (
          <Card>
            <Small>Subscribe to this in the ntfy app (it got a test notification just now):</Small>
            <Body mono>{url}</Body>
            <Row>
              <Button label={copied ? 'Copied' : 'Copy'} onPress={() => { Clipboard.setStringAsync(url).then(() => { setCopied(true) }, () => {}) }} />
              <Button kind='plain' label='New topic' busy={busy} onPress={() => { void set({ server: url.slice(0, url.lastIndexOf('/')) }) }} />
              <Button kind='danger' label='Turn off' busy={busy} onPress={() => { void set({ url: null }) }} />
            </Row>
          </Card>
        )}
        {error !== null && <Note color={t.danger}>{error}</Note>}
      </Section>
    </ScrollView>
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
    <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps='handled'>
      <Row><Button kind='plain' label='Done' onPress={onDone} /></Row>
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
  )
}

function ForgetCloud (): ReactNode {
  const [list, setList] = useState<CloudAgent[]>([])
  const load = (): void => { cloud.cloudAgents().then(setList, () => {}) }
  useEffect(load, [])
  if (list.length === 0) return <Empty>None.</Empty>
  return (
    <>
      {list.map((a) => (
        <Row key={a.id}>
          <Body>{a.name}</Body>
          <Button kind='danger' label='Forget' onPress={() => {
            Alert.alert(`Forget ${a.name}?`, 'This phone stops listing it. Its sessions stay in your Anthropic Console.', [
              { text: 'Cancel', style: 'cancel' },
              { text: 'Forget', style: 'destructive', onPress: () => { cloud.forgetCloudAgent(a.id).then(load, () => {}) } }
            ])
          }} />
        </Row>
      ))}
    </>
  )
}

// The end of a path, for a small label.
function short (path: string): string {
  const parts = path.replace(/\/$/, '').split('/')
  return parts.slice(-2).join('/')
}

const styles = StyleSheet.create({
  page: { padding: 16, paddingBottom: 40, gap: 4 },
  name: { fontSize: 16, fontWeight: '700' },
  folder: { fontSize: 15, paddingVertical: 8 }
})
