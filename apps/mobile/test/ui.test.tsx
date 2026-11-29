import { Platform } from 'react-native'
import { fireEvent, render, screen } from '@testing-library/react-native'
import { Header, List, ListRow, MONO, TOUCH } from '../src/ui'

// jest-expo renders as iOS.
describe('the UI kit on iOS', () => {
  it('runs as iOS here', () => {
    expect(Platform.OS).toBe('ios')
    expect(TOUCH).toBe(44)
    expect(MONO).toBe('Menlo')
  })

  it('a screen with back has a ‹ Back in text, and Cancel for a close', async () => {
    const back = jest.fn()
    await render(<Header title='Changes' onBack={back} backLabel='Back to the chat' />)
    expect(screen.getByText('Back')).toBeTruthy()
    await fireEvent.press(screen.getByLabelText('Back to the chat'))
    expect(back).toHaveBeenCalledTimes(1)
    await screen.unmount()

    await render(<Header title='New agent' onBack={back} backIcon='close' backLabel='Cancel' />)
    expect(screen.getByText('Cancel')).toBeTruthy()
    expect(screen.getByRole('header').props.children).toBe('New agent')
  })

  it('a choice is announced as checked', async () => {
    await render(<List><ListRow title='Ask me' selected onPress={() => {}} /><ListRow title='Read only' selected={false} onPress={() => {}} /></List>)
    expect(screen.getByRole('radio', { name: 'Ask me' }).props.accessibilityState).toMatchObject({ checked: true })
    expect(screen.getByRole('radio', { name: 'Read only' }).props.accessibilityState).toMatchObject({ checked: false })
  })
})
