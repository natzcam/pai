import { fireEvent, render, screen } from '@testing-library/react-native'
import { AppearanceContext, DARK, Header, LIGHT, List, ListRow, TOUCH, themeFor } from '../src/ui'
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

  it('folds a run of tool calls into steps, opened on a tap', async () => {
    const items = hostItems([
      ev(1, { kind: 'user', text: 'look around' }),
      ev(2, { kind: 'tool', toolId: 't1', name: 'Read', summary: 'src/a.ts', input: '{}' }),
      ev(3, { kind: 'toolResult', toolId: 't1', ok: true, text: '' }),
      ev(4, { kind: 'tool', toolId: 't2', name: 'Grep', summary: 'rateLimit', input: '{}' }),
      ev(5, { kind: 'toolResult', toolId: 't2', ok: true, text: '' }),
      ev(6, { kind: 'reply', text: 'Found it.' })
    ])
    await render(<Chat title='coder' subtitle='desk' items={items} busy={false} error={null} actions={actions} onBack={() => {}} />)
    expect(screen.queryByText('src/a.ts')).toBeNull()
    await fireEvent.press(screen.getByLabelText('2 steps · Read, Grep'))
    expect(screen.getByText('src/a.ts')).toBeTruthy()
    expect(screen.getByText('rateLimit')).toBeTruthy()
  })

  it('an approval waiting takes the composer\'s place until answered', async () => {
    const items = hostItems([ev(1, { kind: 'user', text: 'clean up' }), ev(2, { kind: 'approval', approvalId: 'p1', tool: 'Bash', summary: 'rm -rf build', input: '{}' })])
    await render(<Chat title='coder' subtitle='desk' items={items} busy error={null} actions={actions} onBack={() => {}} />)
    expect(screen.queryByLabelText('Message')).toBeNull()
    expect(screen.getByText('Needs you')).toBeTruthy()
    await screen.rerender(<Chat title='coder' subtitle='desk' items={hostItems([ev(3, { kind: 'decided', approvalId: 'p1', allow: true, always: false })], items)} busy error={null} actions={actions} onBack={() => {}} />)
    expect(screen.getByLabelText('Message')).toBeTruthy()
    expect(screen.getByText('Allowed Bash: rm -rf build')).toBeTruthy()
  })
})
