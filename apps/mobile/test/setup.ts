// Screens render here without the app's SafeAreaProvider: the library's
// own mock gives them insets.
import mockSafeAreaContext from 'react-native-safe-area-context/jest/mock'

jest.mock('react-native-safe-area-context', () => mockSafeAreaContext)
