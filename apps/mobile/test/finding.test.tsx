import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react-native'
import { Alert } from 'react-native'
import { Agents } from '../src/Agents'
import { Chat } from '../src/Chat'
import { useHostChat } from '../src/hosts'
import { useFollow } from '../src/ui'

jest.mock('../src/worklet', () => ({ pai: { call: jest.fn(), onWork: () => () => {} } }))
jest.mock('../src/notifications', () => ({ clearAgent: () => {}, ensureNotificationPermission: async () => {}, giveToken: () => {}, onOpen: () => () => {}, opening: () => {} }))

const { pai } = jest.requireMock('../src/worklet')
const desk = { device: 'd1', name: 'desk', info: { name: 'desk', home: '/home/me', harnesses: [{ name: 'claude', installed: true }] } }
let up: unknown[] = []
beforeEach(() => {
  up = []
  pai.call.mockImplementation(async (method: string, p: { method?: string, params?: { path?: string } }) => {
    if (method === 'hosts') return up
    if (method === 'work') return null
    if (p.method === 'Agents') return { agents: [] }
    if (p.method === 'Folders') {
      if (p.params?.path === '/nope') throw new Error('/nope isn\'t a folder on this host')
      if (p.params?.path === '/home/me/shut') throw new Error('/home/me/shut can\'t be read')
      return { path: '/home/me', parent: '/home', dirs: ['/home/me/shut'], more: 0 }
    }
    throw new Error(`Not mocked: ${method}`)
  })
})

const list = (peers: number) => <Agents status='phone' statusDot={null} peers={peers} onNested={() => {}} />

describe('your computers', () => {
  it('a chat stops saying its computer is away once it reads the chat again, not with the next event', async () => {
    let away = true
    pai.call.mockImplementation(async (_method: string, p: { method?: string }) => {
      if (away) throw new Error('desk isn\'t connected')
      if (p.method === 'History') return { epoch: 'e', seq: 0, events: [] }
      if (p.method === 'Agents') return { agents: [] }
      return await new Promise(() => {})
    })
    const { result } = await renderHook(() => useHostChat('d1', 'a1'))
    await waitFor(() => { expect(result.current.error).toBe('desk isn\'t connected') })
    away = false
    await waitFor(() => { expect(result.current.error).toBeNull() }, { timeout: 5000 })
  })

  it('says it is still looking while none is connected, and to run pai init only when what is connected hosts none', async () => {
    await render(list(0))
    expect(await screen.findByText('Not connected to a computer')).toBeTruthy()
    expect(screen.queryByText('pai init')).toBeNull()
    expect(screen.queryByText(/No agents yet/)).toBeNull()
    await screen.rerender(list(1))
    expect(await screen.findByText('pai init')).toBeTruthy()
    up = [desk]
    await screen.rerender(list(2))
    expect(await screen.findByText(/No agents yet/)).toBeTruthy()
    expect(screen.queryByText('pai init')).toBeNull()
  })

  it('a new agent finds a computer that connects meanwhile, and says why a folder can\'t be opened where you typed it', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _text, buttons) => { buttons?.find((b) => b.text === 'Agent')?.onPress?.() })
    await render(list(0))
    await fireEvent.press(screen.getByLabelText('New agent, group or workflow'))
    alert.mockRestore()
    expect(await screen.findByText(/No computer of yours is connected/)).toBeTruthy()
    up = [desk]
    await fireEvent.press(await screen.findByLabelText('desk', {}, { timeout: 8000 }))
    await fireEvent.changeText(await screen.findByLabelText('Folder path'), '/nope')
    // What it would use is the folder shown, not the one typed.
    expect(screen.getByLabelText('Use this folder')).toBeDisabled()
    await fireEvent.press(screen.getByLabelText('Go'))
    await waitFor(() => { expect(screen.getByText('/nope isn\'t a folder on this host')).toBeTruthy() })
    await fireEvent.changeText(screen.getByLabelText('Folder path'), '')
    expect(screen.getByLabelText('Use this folder')).toBeEnabled()
    // A tapped one's shows over the list, where you tapped.
    await fireEvent.press(screen.getByLabelText('Open /home/me/shut'))
    expect(await screen.findByText('/home/me/shut can\'t be read')).toBeTruthy()
    const drawn = JSON.stringify(screen.toJSON())
    expect(drawn.indexOf('can\'t be read')).toBeLessThan(drawn.indexOf('Open /home/me/shut'))
  }, 15_000)
})

describe('a thread', () => {
  const at = (y: number): any => ({ nativeEvent: { contentOffset: { y }, contentSize: { height: 2000 }, layoutMeasurement: { height: 500 } } })

  it('stays at its end as it grows, unless you scrolled up or opened something', async () => {
    const scrollToEnd = jest.fn()
    const { result, rerender } = await renderHook(({ n }: { n: number }) => useFollow([n]), { initialProps: { n: 1 } })
    result.current.scroll.ref.current = { scrollToEnd } as any
    const grew = (): number => { scrollToEnd.mockClear(); result.current.scroll.onContentSizeChange(); return scrollToEnd.mock.calls.length }
    expect(grew()).toBe(1)
    result.current.scroll.onTouchStart()
    expect(grew()).toBe(0)
    await rerender({ n: 2 })
    expect(grew()).toBe(1)
    // Scrolled up to read.
    result.current.scroll.onScrollBeginDrag()
    result.current.scroll.onScrollEndDrag(at(300))
    await rerender({ n: 3 })
    expect(grew()).toBe(0)
    // Back at the end, or you sent something.
    result.current.scroll.onMomentumScrollEnd(at(1490))
    expect(grew()).toBe(1)
    result.current.scroll.onScrollBeginDrag()
    result.current.follow()
    expect(grew()).toBe(1)
  })

  it('a turn you stopped says so once', async () => {
    const actions = { send: async () => {}, stop: async () => {}, approve: async () => {}, answer: async () => {}, newChat: async () => {} }
    await render(<Chat title='coder' subtitle='desk' items={[{ kind: 'done', key: 'd', ok: false, why: 'Stopped', cost: null }]} busy={false} error={null} actions={actions} onBack={() => {}} />)
    expect(screen.getByText('Stopped')).toBeTruthy()
  })
})
