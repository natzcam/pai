import { Alert } from 'react-native'
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native'
import { Join } from '../src/Join'
import { Device } from '../src/Device'
import type { Status } from '../src/types'

// The worklet isn't there in a test: its client is a set of mocks.
jest.mock('../src/worklet', () => ({
  pai: {
    join: jest.fn(),
    leave: jest.fn(),
    wipe: jest.fn(async () => ({ joined: false }))
  }
}))
jest.mock('../src/secrets', () => ({ lockWanted: async () => true, setLockWanted: async () => {} }))
jest.mock('../src/Lock', () => ({ canLock: async () => true }))

const { pai } = jest.requireMock('../src/worklet')
beforeEach(() => { jest.clearAllMocks() })

describe('Join', () => {
  it('joins with the code and name, and shows why a join failed', async () => {
    pai.join.mockRejectedValueOnce(new Error('Nobody answered the invite'))
    const onJoined = jest.fn()
    await render(<Join onJoined={onJoined} />)
    await fireEvent.changeText(screen.getByLabelText('Invite code'), '  CODE  ')
    await fireEvent.press(screen.getByText('Join'))
    expect(await screen.findByText('Nobody answered the invite')).toBeTruthy()
    expect(pai.join).toHaveBeenCalledWith('CODE', 'phone')
    expect(onJoined).not.toHaveBeenCalled()
  })
})

describe('Device', () => {
  const status: Status = { joined: true, running: true, name: 'pocket', identity: 'me', device: 'd'.repeat(64), devices: [{ device: 'd'.repeat(64), name: 'pocket', connected: false }, { device: 'e'.repeat(64), name: 'desk', connected: true }], peers: 1, problem: null }

  it('leaves, and offers a wipe when no other device confirms', async () => {
    // Confirms each dialog with its destructive button.
    jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, buttons) => { buttons?.find((b) => b.style === 'destructive')?.onPress?.() })
    pai.leave.mockRejectedValueOnce(new Error('Your other devices didn\'t get the removal in time'))
    const onLeft = jest.fn()
    await render(<Device status={status} onLeft={onLeft} />)
    expect(screen.getByText('pocket')).toBeTruthy()
    expect(screen.getByText('desk')).toBeTruthy()
    expect(screen.getByText(/^connected · eeeeeeee/)).toBeTruthy()
    await fireEvent.press(screen.getByText('Leave this identity'))
    expect(await screen.findByText(/didn't get the removal/)).toBeTruthy()
    await fireEvent.press(screen.getByText('Wipe this phone anyway'))
    await waitFor(() => { expect(onLeft).toHaveBeenCalledWith({ joined: false }) })
  })
})
