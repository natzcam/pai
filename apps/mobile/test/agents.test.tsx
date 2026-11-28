import { fireEvent, render, screen, waitFor } from '@testing-library/react-native'
import { cloudBusy, cloudItems, hostItems, stages } from '../src/chat'
import type { ChatActions, HostEvent } from '../src/chat'
import { Chat } from '../src/Chat'

jest.mock('../src/worklet', () => ({
  pai: {
    call: jest.fn(),
    members: jest.fn(async () => [{ id: 'b'.repeat(64), name: 'boss', roles: ['admin'] }]),
    status: jest.fn(async () => ({ identity: 'a'.repeat(64), groups: [] })),
    startFlow: jest.fn(async () => ({ id: 'f1' }))
  }
}))

const ev = (seq: number, e: Record<string, unknown>): HostEvent => ({ seq, epoch: 'e1', agent: 'a', at: seq, ...e } as HostEvent)

describe('chat items', () => {
  it('folds a host agent\'s events: streamed replies, tools, approvals', () => {
    const events: HostEvent[] = [
      ev(1, { kind: 'user', text: 'clean up' }),
      ev(2, { kind: 'delta', text: 'Let me ' }),
      ev(3, { kind: 'delta', text: 'look.' }),
      ev(4, { kind: 'reply', text: 'Let me look.' }),
      ev(5, { kind: 'tool', toolId: 't1', name: 'Bash', summary: 'rm -rf build', input: '{}' }),
      ev(6, { kind: 'approval', approvalId: 'p1', tool: 'Bash', summary: 'rm -rf build', input: '{}' })
    ]
    // Mid-stream, the reply so far is live.
    expect(hostItems(events.slice(0, 3)).map((i) => i.kind === 'reply' && [i.text, i.live])).toEqual([false, ['Let me look.', true]])
    let items = hostItems(events)
    expect(items.map((i) => i.kind)).toEqual(['user', 'reply', 'tool', 'approval'])
    expect(items[1]).toMatchObject({ text: 'Let me look.', live: false })
    expect(items[3]).toMatchObject({ state: 'waiting' })
    items = hostItems([ev(7, { kind: 'decided', approvalId: 'p1', allow: true, always: false }), ev(8, { kind: 'toolResult', toolId: 't1', ok: true, text: 'gone' }), ev(9, { kind: 'done', ok: true, why: null, cost: 0.1 })], items)
    expect(items[2]).toMatchObject({ result: { ok: true, text: 'gone' } })
    expect(items[3]).toMatchObject({ state: 'allowed' })
    expect(items.at(-1)).toMatchObject({ kind: 'done', cost: 0.1 })
    // One nobody answered went with its turn.
    expect(hostItems([ev(1, { kind: 'approval', approvalId: 'p2', tool: 'Bash', summary: 'x', input: '{}' }), ev(2, { kind: 'done', ok: false, why: 'Stopped', cost: null })])[0]).toMatchObject({ state: 'expired' })
  })

  it('folds a workflow an agent wrote, and the host\'s own message to fix it', () => {
    const spec = { name: 'review', steps: [{ name: 'draft', to: 'role:writer', text: 'x' }, { name: 'check', to: null, text: 'y', after: ['draft'] }, { name: 'lint', to: null, text: 'z', after: ['draft'] }, { name: 'ship', to: null, text: 'w', after: ['check', 'lint'] }] }
    const items = hostItems([
      ev(1, { kind: 'flow', group: 'g1', groupName: 'team', spec: { steps: 'nope' }, problems: ['bad'], warnings: [], fixing: true }),
      ev(2, { kind: 'user', text: 'pai checked the workflow and found…', auto: true }),
      ev(3, { kind: 'flow', group: 'g1', groupName: 'team', spec, problems: [], warnings: [], fixing: false })
    ])
    expect(items.map((i) => i.kind)).toEqual(['flow', 'note', 'flow'])
    expect(items[0]).toMatchObject({ spec: null, problems: ['bad'] })
    expect(items[2]).toMatchObject({ spec: { name: 'review' }, group: 'g1' })
    expect(stages(spec).map((s) => s.map((x) => x.name))).toEqual([['draft'], ['check', 'lint'], ['ship']])
  })

  it('folds a Managed Agents session\'s events', () => {
    const events = [
      { id: 'e1', type: 'user.message', content: [{ type: 'text', text: 'fix it' }] },
      { id: 'e2', type: 'session.status_running' },
      { id: 'e3', type: 'agent.message', content: [{ type: 'text', text: 'On it.' }] },
      { id: 'e4', type: 'agent.tool_use', name: 'bash', input: { command: 'npm test' }, evaluated_permission: 'ask' },
      { id: 'e5', type: 'session.status_idle', stop_reason: { type: 'requires_action' } }
    ]
    expect(cloudItems(events).map((i) => i.kind)).toEqual(['user', 'reply', 'tool', 'approval'])
    expect(cloudItems(events)[3]).toMatchObject({ id: 'e4', summary: 'npm test', state: 'waiting' })
    expect(cloudBusy(events)).toBe(false)
    const after = [...events, { id: 'e6', type: 'user.tool_confirmation', tool_use_id: 'e4', result: 'allow' }, { id: 'e7', type: 'session.status_running' }, { id: 'e8', type: 'agent.tool_result', tool_use_id: 'e4', content: [{ type: 'text', text: 'ok' }] }]
    expect(cloudItems(after)[3]).toMatchObject({ state: 'allowed' })
    expect(cloudItems(after)[2]).toMatchObject({ result: { ok: true, text: 'ok' } })
    expect(cloudBusy(after)).toBe(true)
    expect(cloudItems([...after, { id: 'e9', type: 'session.status_idle', stop_reason: { type: 'end_turn' } }]).at(-1)).toMatchObject({ kind: 'done', ok: true })
  })
})

describe('the chat screen', () => {
  const actions = (): jest.Mocked<ChatActions> => ({ send: jest.fn(async (_text: string) => {}), stop: jest.fn(async () => {}), approve: jest.fn(async (_id: string, _allow: boolean, _always?: boolean) => {}), newChat: jest.fn(async () => {}) })

  it('sends, and answers what the agent asks', async () => {
    const a = actions()
    const items = hostItems([ev(1, { kind: 'user', text: 'clean up' }), ev(2, { kind: 'approval', approvalId: 'p1', tool: 'Bash', summary: 'rm -rf build', input: '{}' })])
    await render(<Chat title='coder' subtitle='desk' items={items} busy error={null} actions={a} onBack={() => {}} canAlways />)
    expect(screen.getByText('waiting for you')).toBeTruthy()
    expect(screen.getByText('rm -rf build')).toBeTruthy()
    await fireEvent.press(screen.getByLabelText('Deny'))
    await waitFor(() => { expect(a.approve).toHaveBeenCalledWith('p1', false, undefined) })
    await fireEvent.press(screen.getByLabelText('Always allow Bash for this agent'))
    await waitFor(() => { expect(a.approve).toHaveBeenCalledWith('p1', true, true) })
    // While it works, you can stop it.
    await fireEvent.press(screen.getByLabelText('Stop'))
    await waitFor(() => { expect(a.stop).toHaveBeenCalled() })
  })

  it('sends a message when the agent is idle', async () => {
    const a = actions()
    await render(<Chat title='coder' subtitle='desk' items={[]} busy={false} error={null} actions={a} onBack={() => {}} />)
    await fireEvent.changeText(screen.getByLabelText('Message'), 'add a test')
    await fireEvent.press(screen.getByLabelText('Send'))
    await waitFor(() => { expect(a.send).toHaveBeenCalledWith('add a test') })
    // No "always" for a cloud agent, and no changes view without a host.
    expect(screen.queryByLabelText('Changes')).toBeNull()
  })

  it('asks for a workflow in a group, and starts the one it wrote', async () => {
    const a = { ...actions(), write: jest.fn(async (_text: string, _group: string) => {}) }
    const spec = { name: 'review', steps: [{ name: 'draft', to: 'role:writer', text: 'x' }, { name: 'approve', to: 'a'.repeat(64), text: 'y', after: ['draft'] }] }
    const items = hostItems([ev(1, { kind: 'flow', group: 'g1', groupName: 'team', spec, problems: [], warnings: ['a warning'], fixing: false })])
    await render(<Chat title='coder' subtitle='desk' items={items} busy={false} error={null} actions={a} onBack={() => {}} groups={[{ id: 'g1', name: 'team' }, { id: 'g2', name: 'home' }]} />)
    // The graph: who does each step (you, for your own id).
    await waitFor(() => { expect(screen.getByLabelText('Step approve, for you')).toBeTruthy() })
    expect(screen.getByLabelText('Step draft, for writer')).toBeTruthy()
    expect(screen.getByText('a warning')).toBeTruthy()
    // Workflow mode goes through your groups, then off.
    await fireEvent.press(screen.getByLabelText('Workflow'))
    await fireEvent.press(screen.getByLabelText('Workflow: team'))
    expect(screen.getByLabelText('Workflow: home')).toBeTruthy()
    await fireEvent.changeText(screen.getByLabelText('Message'), 'a weekly digest')
    await fireEvent.press(screen.getByLabelText('Send'))
    await waitFor(() => { expect(a.write).toHaveBeenCalledWith('a weekly digest', 'g2') })
    expect(a.send).not.toHaveBeenCalled()
    // Start it on some input.
    const { pai } = jest.requireMock('../src/worklet')
    await fireEvent.changeText(screen.getByLabelText('Workflow input'), 'the launch post')
    await fireEvent.press(screen.getByLabelText('Start in team'))
    await waitFor(() => { expect(pai.startFlow).toHaveBeenCalledWith(spec, 'the launch post', 'g1', expect.stringMatching(/^draft-e1-1-15-[0-9a-f]+$/)) })
    await waitFor(() => { expect(screen.getByText('Started. Follow it under Workflows.')).toBeTruthy() })
  })

  it('offers no Start for a workflow with problems', async () => {
    const items = hostItems([ev(1, { kind: 'flow', group: 'g1', groupName: 'team', spec: { steps: [{ name: 'a', to: null, text: 'x', depends: ['b'] }] }, problems: ['step a has a field pai doesn\'t know: "depends"'], warnings: [], fixing: false })])
    await render(<Chat title='coder' subtitle='desk' items={items} busy={false} error={null} actions={actions()} onBack={() => {}} />)
    await waitFor(() => { expect(screen.getByText('step a has a field pai doesn\'t know: "depends"')).toBeTruthy() })
    expect(screen.queryByLabelText('Start in team')).toBeNull()
    // Without groups (or a host that can't write them), no workflow mode.
    expect(screen.queryByLabelText('Workflow')).toBeNull()
  })

  it('shows what a host agent changed', async () => {
    const diff = jest.fn(async () => ({ git: true, truncated: false, files: [{ path: 'src/a.ts', status: 'M', patch: 'diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-one\n+two' }] }))
    await render(<Chat title='coder' subtitle='desk' items={[]} busy={false} error={null} actions={actions()} onBack={() => {}} diff={diff} />)
    await fireEvent.press(screen.getByLabelText('Changes'))
    await waitFor(() => { expect(screen.getByText('src/a.ts')).toBeTruthy() })
    await fireEvent.press(screen.getByLabelText('src/a.ts'))
    expect(screen.getByText('+two')).toBeTruthy()
    expect(screen.getByText('-one')).toBeTruthy()
  })
})
