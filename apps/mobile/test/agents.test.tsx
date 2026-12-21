import { fireEvent, render, screen, waitFor } from '@testing-library/react-native'
import { cloudBusy, cloudItems, hostItems } from '../src/chat'
import type { ChatActions, HostEvent } from '../src/chat'
import { Chat } from '../src/Chat'

jest.mock('../src/worklet', () => ({ pai: { call: jest.fn() } }))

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

describe('approvals nobody can answer any more', () => {
  it('a host request withdrawn is no longer waiting', () => {
    const items = hostItems([ev(1, { kind: 'approval', approvalId: 'p1', tool: 'Bash', summary: 'x', input: '{}' }), ev(2, { kind: 'decided', approvalId: 'p1', allow: false, always: false, gone: true })])
    expect(items[0]).toMatchObject({ state: 'expired' })
  })

  it('a cloud request left unanswered when the session moves on is no longer waiting', () => {
    const asked = [
      { id: 'e1', type: 'agent.tool_use', name: 'bash', input: { command: 'rm -rf build' }, evaluated_permission: 'ask' },
      { id: 'e2', type: 'session.status_idle', stop_reason: { type: 'requires_action' } }
    ]
    expect(cloudItems(asked)[1]).toMatchObject({ state: 'waiting' })
    expect(cloudItems([...asked, { id: 'e3', type: 'user.interrupt' }])[1]).toMatchObject({ state: 'expired' })
    expect(cloudItems([...asked, { id: 'e3', type: 'session.status_idle', stop_reason: { type: 'end_turn' } }])[1]).toMatchObject({ state: 'expired' })
  })
})

describe('the chat screen', () => {
  const actions = (): jest.Mocked<ChatActions> => ({ send: jest.fn(async (_text: string) => {}), stop: jest.fn(async () => {}), approve: jest.fn(async (_id: string, _allow: boolean, _always?: boolean, _message?: string) => {}), answer: jest.fn(async (_id: string, _text: string) => {}), newChat: jest.fn(async () => {}) })

  it('sends, and answers what the agent asks', async () => {
    const a = actions()
    const items = hostItems([ev(1, { kind: 'user', text: 'clean up' }), ev(2, { kind: 'approval', approvalId: 'p1', tool: 'Bash', summary: 'rm -rf build', input: '{}' })])
    await render(<Chat title='coder' subtitle='desk' items={items} busy error={null} actions={a} onBack={() => {}} canAlways />)
    expect(screen.getByText('waiting for you')).toBeTruthy()
    expect(screen.getByText('rm -rf build')).toBeTruthy()
    await fireEvent.press(screen.getByLabelText('Deny'))
    await waitFor(() => { expect(a.approve).toHaveBeenCalledWith('p1', false, undefined, undefined) })
    await fireEvent.press(screen.getByLabelText('Always allow Bash for this agent'))
    await waitFor(() => { expect(a.approve).toHaveBeenCalledWith('p1', true, true, undefined) })
    // While it works, you can stop it.
    await fireEvent.press(screen.getByLabelText('Stop'))
    await waitFor(() => { expect(a.stop).toHaveBeenCalled() })
  })

  it('answers a question with a tap, or in your own words, and a plan with a go-ahead', async () => {
    const a = actions()
    const asked = hostItems([ev(1, { kind: 'user', text: 'set up the stores' }), ev(2, { kind: 'question', questionId: 'q1', form: 'question', text: 'Which store first?', options: [{ label: 'TestFlight', detail: 'needs an Apple key' }, { label: 'Play internal', detail: null }], other: true, steps: [] })])
    await render(<Chat title='lahar' subtitle='desk' items={asked} busy error={null} actions={a} onBack={() => {}} />)
    expect(screen.getByText('waiting for you')).toBeTruthy()
    expect(screen.queryByLabelText('Message')).toBeNull()
    await fireEvent.press(screen.getByLabelText('Play internal'))
    await waitFor(() => { expect(a.answer).toHaveBeenCalledWith('q1', 'Play internal') })
    await fireEvent.press(screen.getByLabelText('Something else…'))
    await fireEvent.changeText(screen.getByLabelText('Your answer'), 'Both, Play first')
    await fireEvent.press(screen.getByLabelText('Send'))
    await waitFor(() => { expect(a.answer).toHaveBeenCalledWith('q1', 'Both, Play first') })
    // Answered, it's a line in the chat, and the composer is back.
    const answered = hostItems([ev(3, { kind: 'answered', questionId: 'q1', text: 'Play internal' })], asked)
    await screen.rerender(<Chat title='lahar' subtitle='desk' items={answered} busy error={null} actions={a} onBack={() => {}} />)
    expect(screen.getByText('You: Play internal')).toBeTruthy()
    expect(screen.getByLabelText('Message')).toBeTruthy()

    const planned = hostItems([ev(4, { kind: 'question', questionId: 'q2', form: 'plan', text: 'Fix the parser', options: [], other: true, steps: ['Add a test', 'Fix parse()'] })], answered)
    await screen.rerender(<Chat title='lahar' subtitle='desk' items={planned} busy error={null} actions={a} onBack={() => {}} />)
    expect(screen.getByText('Fix parse()')).toBeTruthy()
    await fireEvent.press(screen.getByLabelText('Go with this plan'))
    await waitFor(() => { expect(a.answer).toHaveBeenCalledWith('q2', 'Yes, go ahead with this plan.') })
    // Its turn ended first: no longer asked.
    await screen.rerender(<Chat title='lahar' subtitle='desk' items={hostItems([ev(5, { kind: 'done', ok: true, why: null, cost: null })], planned)} busy={false} error={null} actions={a} onBack={() => {}} />)
    expect(screen.getByText('Not answered')).toBeTruthy()
  })

  it('says no with what to do instead', async () => {
    const a = actions()
    const items = hostItems([ev(1, { kind: 'user', text: 'clean up' }), ev(2, { kind: 'approval', approvalId: 'p1', tool: 'Bash', summary: 'rm -rf build', input: '{}' })])
    await render(<Chat title='coder' subtitle='desk' items={items} busy error={null} actions={a} onBack={() => {}} canSayWhy />)
    await fireEvent.press(screen.getByLabelText('No, and say what to do instead…'))
    await fireEvent.changeText(screen.getByLabelText('What to do instead'), 'Only remove build/tmp')
    await fireEvent.press(screen.getByLabelText('Say no'))
    await waitFor(() => { expect(a.approve).toHaveBeenCalledWith('p1', false, undefined, 'Only remove build/tmp') })
  })

  it('shows the next steps the agent suggests, which fill the message box', async () => {
    const a = actions()
    const items = hostItems([ev(1, { kind: 'user', text: 'fix it' }), ev(2, { kind: 'reply', text: 'Fixed.' }), ev(3, { kind: 'suggest', items: [{ label: 'Run the tests', text: 'Run the tests, please.' }, { label: 'Commit', text: 'Commit this.' }] }), ev(4, { kind: 'done', ok: true, why: null, cost: null })])
    await render(<Chat title='coder' subtitle='desk' items={items} busy={false} error={null} actions={a} onBack={() => {}} />)
    await fireEvent.press(screen.getByLabelText('Run the tests'))
    expect(screen.getByLabelText('Message').props.value).toBe('Run the tests, please.')
    expect(a.send).not.toHaveBeenCalled()
    // Gone once you've said something new, and while it works.
    await screen.rerender(<Chat title='coder' subtitle='desk' items={hostItems([ev(5, { kind: 'user', text: 'commit' })], items)} busy error={null} actions={a} onBack={() => {}} />)
    expect(screen.queryByLabelText('Commit')).toBeNull()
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
