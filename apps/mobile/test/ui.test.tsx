import { fireEvent, render, screen } from '@testing-library/react-native'
import { patchLines } from '../src/patch'
import { AppearanceContext, blocks, DARK, Header, LIGHT, List, ListRow, Prose, TOUCH, themeFor } from '../src/ui'
import type { Appearance } from '../src/ui'
import { Chat } from '../src/Chat'
import { hostItems } from '../src/chat'
import type { HostEvent } from '../src/chat'

jest.mock('../src/worklet', () => ({ pai: { call: jest.fn() } }))
jest.mock('../src/secrets', () => ({ lockWanted: async () => true, setLockWanted: async () => {}, savedAppearance: async () => 'system', saveAppearance: async () => {} }))
jest.mock('../src/Lock', () => ({ canLock: async () => true }))

describe('the UI kit', () => {
  it('has targets of at least 48', () => {
    expect(TOUCH).toBe(48)
  })

  it('a screen you came into has a round back (or close) button', async () => {
    const back = jest.fn()
    await render(<Header title='Changes' onBack={back} backLabel='Back to the chat' />)
    await fireEvent.press(screen.getByLabelText('Back to the chat'))
    expect(back).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('header').props.children).toBe('Changes')
    await screen.unmount()

    await render(<Header title='New agent' onBack={back} backIcon='close' backLabel='Cancel' />)
    await fireEvent.press(screen.getByLabelText('Cancel'))
    expect(back).toHaveBeenCalledTimes(2)
  })

  it('a choice is announced as checked', async () => {
    await render(<List><ListRow title='Ask me' selected onPress={() => {}} /><ListRow title='Read only' selected={false} onPress={() => {}} /></List>)
    expect(screen.getByRole('radio', { name: 'Ask me' }).props.accessibilityState).toMatchObject({ checked: true })
    expect(screen.getByRole('radio', { name: 'Read only' }).props.accessibilityState).toMatchObject({ checked: false })
  })
})

describe('what agents write', () => {
  it('splits fenced code from prose, a block still open included', () => {
    expect(blocks('Run:\n\n```sh\npnpm test\n```\nThen look.')).toEqual([{ code: false, text: 'Run:' }, { code: true, text: 'pnpm test' }, { code: false, text: 'Then look.' }])
    expect(blocks('So:\n```\nhalf')).toEqual([{ code: false, text: 'So:' }, { code: true, text: 'half' }])
    expect(blocks('')).toEqual([])
  })

  it('a fence that just closed is closed while more is coming', async () => {
    await render(<Prose live>{'Run:\n```sh\npnpm test\n```'}</Prose>)
    expect(screen.getByText('pnpm test ▍')).toBeTruthy()
  })
})

describe('a patch', () => {
  it('numbers its lines, and keeps changed lines that look like headers', () => {
    const lines = patchLines('diff --git a/q.sql b/q.sql\nindex 1..2 100644\n--- a/q.sql\n+++ b/q.sql\n@@ -4,3 +4,2 @@ x\n a\n--- old\n-b\n+c\n')
    expect(lines.map((l) => [l.kind, l.n])).toEqual([['hunk', null], ['same', 4], ['del', 5], ['del', 6], ['add', 5]])
  })

  it('reads a new file whole', () => {
    expect(patchLines('new file a.ts\n+one\n+two\n+')).toEqual([{ kind: 'add', n: 1, text: '+one' }, { kind: 'add', n: 2, text: '+two' }])
  })
})

describe('appearance', () => {
  it('follows the phone unless set light or dark', () => {
    expect(themeFor('system', 'dark')).toBe(DARK)
    expect(themeFor('system', 'light')).toBe(LIGHT)
    expect(themeFor('system', null)).toBe(LIGHT)
    expect(themeFor('light', 'dark')).toBe(LIGHT)
    expect(themeFor('dark', 'light')).toBe(DARK)
  })

  it('This phone picks it', async () => {
    const { Device } = jest.requireActual('../src/Device')
    const set = jest.fn((_a: Appearance) => {})
    const status = { joined: true, running: true, name: 'pocket', identity: 'me', device: 'd'.repeat(64), devices: [{ device: 'd'.repeat(64), name: 'pocket', connected: false }], peers: 0, problem: null }
    await render(<AppearanceContext.Provider value={{ appearance: 'system', setAppearance: set }}><Device status={status} onLeft={() => {}} /></AppearanceContext.Provider>)
    expect(screen.getByRole('radio', { name: 'As the phone is set' }).props.accessibilityState).toMatchObject({ checked: true })
    await fireEvent.press(screen.getByRole('radio', { name: 'Dark' }))
    expect(set).toHaveBeenCalledWith('dark')
  })
})

describe('the chat', () => {
  const ev = (seq: number, e: Record<string, unknown>): HostEvent => ({ seq, epoch: 'e1', agent: 'a', at: seq, ...e } as HostEvent)
  const actions = { send: jest.fn(async () => {}), stop: jest.fn(async () => {}), approve: jest.fn(async () => {}), answer: jest.fn(async () => {}), newChat: jest.fn(async () => {}) }

  const calls = (n: number): HostEvent[] => Array.from({ length: n }, (_, i) => [
    ev(i * 2 + 2, { kind: 'tool', toolId: `t${i}`, name: 'Read', summary: `src/${i}.ts`, input: `{"n":${i}}` }),
    ev(i * 2 + 3, { kind: 'toolResult', toolId: `t${i}`, ok: i > 0, text: '' })
  ]).flat()

  it('lists tool calls a line each, opened on a tap', async () => {
    await render(<Chat title='coder' subtitle='desk' items={hostItems([ev(1, { kind: 'user', text: 'look around' }), ...calls(2)])} busy={false} error={null} actions={actions} onBack={() => {}} />)
    expect(screen.getByText('src/0.ts')).toBeTruthy()
    expect(screen.queryByText('{"n":1}')).toBeNull()
    await fireEvent.press(screen.getByLabelText('Read: src/1.ts, done'))
    expect(screen.getByText('{"n":1}')).toBeTruthy()
  })

  it('a long run of tool calls shows its latest, and the rest on a tap', async () => {
    await render(<Chat title='coder' subtitle='desk' items={hostItems(calls(10))} busy={false} error={null} actions={actions} onBack={() => {}} />)
    expect(screen.queryByText('src/0.ts')).toBeNull()
    expect(screen.getByText('src/9.ts')).toBeTruthy()
    await fireEvent.press(screen.getByLabelText('6 earlier steps, 1 failed'))
    expect(screen.getByText('src/0.ts')).toBeTruthy()
  })

  it('a tool call opened stays open and in sight as the run grows', async () => {
    const chat = (n: number) => <Chat title='coder' subtitle='desk' items={hostItems(calls(n))} busy error={null} actions={actions} onBack={() => {}} />
    await render(chat(2))
    await fireEvent.press(screen.getByLabelText('Read: src/1.ts, done'))
    await screen.rerender(chat(10))
    expect(screen.getByText('{"n":1}')).toBeTruthy()
    expect(screen.getByLabelText('5 earlier steps, 1 failed')).toBeTruthy()
  })

  it('an approval waiting takes the composer\'s place until answered', async () => {
    const items = hostItems([ev(1, { kind: 'user', text: 'clean up' }), ev(2, { kind: 'approval', approvalId: 'p1', tool: 'Bash', summary: 'rm -rf build', input: '{}' })])
    await render(<Chat title='coder' subtitle='desk' items={items} busy error={null} actions={actions} onBack={() => {}} />)
    expect(screen.queryByLabelText('Message')).toBeNull()
    expect(screen.getByText('Run this command?')).toBeTruthy()
    await screen.rerender(<Chat title='coder' subtitle='desk' items={hostItems([ev(3, { kind: 'decided', approvalId: 'p1', allow: true, always: false })], items)} busy error={null} actions={actions} onBack={() => {}} />)
    expect(screen.getByLabelText('Message')).toBeTruthy()
    expect(screen.getByText('Allowed Bash: rm -rf build')).toBeTruthy()
  })
})
