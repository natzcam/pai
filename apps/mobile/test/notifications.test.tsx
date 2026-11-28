import { giveToken, onOpen, startNotifications } from '../src/notifications'

jest.mock('expo-notifications', () => ({
  setNotificationHandler: jest.fn(),
  getPermissionsAsync: jest.fn(async () => ({ granted: true, canAskAgain: true })),
  getExpoPushTokenAsync: jest.fn(async () => ({ data: 'ExponentPushToken[me]' })),
  getLastNotificationResponse: jest.fn(() => ({ notification: { request: { content: { data: { host: 'h'.repeat(64), agent: 'a1' } } } } })),
  addNotificationResponseReceivedListener: jest.fn(),
  getPresentedNotificationsAsync: jest.fn(async () => []),
  setNotificationChannelAsync: jest.fn(async () => {}),
  AndroidImportance: { HIGH: 4 }
}))
jest.mock('expo-constants', () => ({ expoConfig: { extra: { eas: { projectId: 'p' } } } }))
jest.mock('../src/hosts', () => ({ setPush: jest.fn(async () => {}) }))

const { setPush } = jest.requireMock('../src/hosts')

describe('notifications', () => {
  it('gives each computer the token once, and opens the chat a tap was for', async () => {
    // Found before the token: given once there is one.
    giveToken('d1')
    startNotifications()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(setPush).toHaveBeenCalledWith('d1', 'ExponentPushToken[me]')
    giveToken('d1')
    giveToken('d2')
    expect(setPush.mock.calls.map((c: string[]) => c[0])).toEqual(['d1', 'd2'])
    // The tap that opened the app reaches whoever listens.
    const opened = jest.fn()
    onOpen(opened)
    expect(opened).toHaveBeenCalledWith({ host: 'h'.repeat(64), agent: 'a1' })
  })
})
