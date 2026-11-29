// The app's look: a light and a dark palette, the scales every size comes
// from, and the few pieces every screen is made of. Each piece follows its
// platform: Material on Android, iOS's own conventions on iOS (SF-style
// icons, a centered title with a ‹ Back button, checkmarks for a choice,
// 44 pt targets, an edge swipe for back).
import { Children, Fragment, createContext, isValidElement, useContext, useEffect, useRef, useState } from 'react'
import type { ComponentProps, ReactNode } from 'react'
import { ActivityIndicator, BackHandler, KeyboardAvoidingView, PanResponder, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { TextInputProps, TextStyle, ViewInstance, ViewStyle } from 'react-native'
import Ionicons from '@expo/vector-icons/Ionicons'
import MaterialIcons from '@expo/vector-icons/MaterialIcons'

export const IOS = Platform.OS === 'ios'

export interface Theme {
  bg: string
  card: string
  text: string
  muted: string
  line: string
  accent: string
  onAccent: string
  // A light wash of the accent: what's picked, the current tab.
  accentSoft: string
  // A row while a finger is on it.
  pressed: string
  danger: string
  ok: string
  warn: string
  field: string
}

export const LIGHT: Theme = { bg: '#F4F2EE', card: '#FFFFFF', text: '#1C1B19', muted: '#6E6A63', line: '#E3DFD8', accent: '#2F5D50', onAccent: '#FFFFFF', accentSoft: '#DCE8E3', pressed: '#ECE9E3', danger: '#B3261E', ok: '#2E7D4F', warn: '#A86B00', field: '#F8F7F4' }
export const DARK: Theme = { bg: '#121211', card: '#1D1C1A', text: '#EDEAE4', muted: '#A39E95', line: '#2E2C29', accent: '#7FC4AE', onAccent: '#0F1F1A', accentSoft: '#22362F', pressed: '#2A2826', danger: '#F2B8B5', ok: '#8FD3A8', warn: '#F0C060', field: '#171615' }

export const ThemeContext = createContext<Theme>(LIGHT)
export const useTheme = (): Theme => useContext(ThemeContext)

// Spacing on a 4-point grid: rows < groups < sections.
export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const
export const radius = { sm: 8, md: 12, lg: 16, full: 999 } as const
// Touch targets are at least this tall (48dp on Android, 44pt on iOS).
export const TOUCH = IOS ? 44 : 48

// A fixed-width face: iOS has no font named monospace.
export const MONO = IOS ? 'Menlo' : 'monospace'

export const type = {
  title: { fontSize: 26, fontWeight: '700', letterSpacing: -0.3 },
  heading: { fontSize: 20, fontWeight: '700' },
  headline: { fontSize: 16, fontWeight: '600' },
  body: { fontSize: 15, lineHeight: 21 },
  label: { fontSize: 14, fontWeight: '600' },
  caption: { fontSize: 13, lineHeight: 18 },
  overline: { fontSize: 12, fontWeight: '600', letterSpacing: 0.8 },
  mono: { fontFamily: MONO, fontSize: 13, lineHeight: 18 }
} as const satisfies Record<string, TextStyle>

// Icons are named as Material's; on iOS each is its Ionicons (SF-style)
// counterpart.
export type IconName = ComponentProps<typeof MaterialIcons>['name']
type IosIcon = ComponentProps<typeof Ionicons>['name']

const IOS_ICONS: Partial<Record<IconName, IosIcon>> = {
  'add': 'add',
  'add-comment': 'create-outline',
  'arrow-back': 'chevron-back',
  'arrow-upward': 'arrow-up',
  'block': 'ban-outline',
  'check': 'checkmark',
  'check-circle': 'checkmark-circle',
  'chevron-right': 'chevron-forward',
  'close': 'close',
  'cloud-queue': 'cloud-outline',
  'computer': 'desktop-outline',
  'content-paste': 'clipboard-outline',
  'devices': 'laptop-outline',
  'difference': 'git-compare-outline',
  'error': 'alert-circle',
  'expand-less': 'chevron-up',
  'expand-more': 'chevron-down',
  'folder': 'folder-outline',
  'logout': 'log-out-outline',
  'memory': 'hardware-chip-outline',
  'more-horiz': 'ellipsis-horizontal',
  'qr-code-scanner': 'scan-outline',
  'refresh': 'refresh',
  'search': 'search',
  'send': 'send',
  'settings': 'settings-outline',
  'smart-toy': 'sparkles-outline',
  'smartphone': 'phone-portrait-outline',
  'stop': 'stop',
  'terminal': 'terminal-outline'
}

export function Icon ({ name, color, size = 22 }: { name: IconName, color?: string, size?: number }): ReactNode {
  const t = useTheme()
  const ios = IOS ? IOS_ICONS[name] : undefined
  if (ios !== undefined) return <Ionicons name={ios} size={size} color={color ?? t.muted} />
  return <MaterialIcons name={name} size={size} color={color ?? t.muted} />
}

// The back handlers mounted, newest last: iOS's edge swipe runs the newest,
// unless something covering the app (the lock) has turned it off.
const swipeBacks: Array<() => void> = []
let swipeOff = 0

// While `off`, iOS's edge swipe does nothing.
export function useNoSwipeBack (off: boolean): void {
  useEffect(() => {
    if (!off) return
    swipeOff++
    return () => { swipeOff-- }
  }, [off])
}

// Back runs `onBack` while this is mounted; the newest one mounted wins.
// On Android that's the back key and gesture; on iOS, a swipe from the
// left edge (BackSwipe), unless `swipe` is false: iOS has no back between
// tabs.
// It registers once, while `onBack` is given, and calls the latest one: a
// new function each render doesn't move it ahead of handlers mounted since.
export function useBack (onBack: (() => void) | undefined, { swipe = true }: { swipe?: boolean } = {}): void {
  const latest = useRef(onBack)
  latest.current = onBack
  const on = onBack !== undefined
  useEffect(() => {
    if (!on) return
    const run = (): void => { latest.current?.() }
    if (IOS) {
      if (!swipe) return
      swipeBacks.push(run)
      return () => {
        const i = swipeBacks.lastIndexOf(run)
        if (i >= 0) swipeBacks.splice(i, 1)
      }
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { run(); return true })
    return () => { sub.remove() }
  }, [on, swipe])
}

// A swipe starts within EDGE of the left edge and goes back once it has
// come SWIPE across, or half that fast.
const EDGE = 20
const SWIPE = 72

// On iOS, a swipe right from the screen's left edge goes back, as in a
// navigation stack: around the whole app, once.
export function BackSwipe ({ children }: { children: ReactNode }): ReactNode {
  const [responder] = useState(() => PanResponder.create({
    onMoveShouldSetPanResponderCapture: (e, g) => swipeOff === 0 && swipeBacks.length > 0 && e.nativeEvent.pageX - g.dx <= EDGE && g.dx > 12 && Math.abs(g.dy) * 2 < g.dx,
    onPanResponderRelease: (_e, g) => {
      if (swipeOff === 0 && (g.dx > SWIPE || (g.dx > SWIPE / 2 && g.vx > 0.5))) swipeBacks[swipeBacks.length - 1]?.()
    },
    onPanResponderTerminationRequest: () => true
  }))
  if (!IOS) return children
  return <View style={{ flex: 1 }} {...responder.panHandlers}>{children}</View>
}

// A screen's bar: back, its title, and what it offers on the right. On
// iOS a screen with back has a centered title and a ‹ Back (or a Cancel)
// in text; one without has a large title.
export function Header ({ title, subtitle, onBack, backIcon = 'arrow-back', backLabel = 'Back', right }: { title: string, subtitle?: string, onBack?: () => void, backIcon?: 'arrow-back' | 'close', backLabel?: string, right?: ReactNode }): ReactNode {
  const t = useTheme()
  useBack(onBack)
  if (IOS && onBack !== undefined) {
    // A close is a text button alone; a back, the chevron and "Back".
    const text = backIcon === 'close' ? backLabel : 'Back'
    return (
      <View style={[styles.header, styles.iosBar, { borderColor: t.line }]}>
        <View style={styles.iosSide}>
          <Pressable onPress={onBack} accessibilityRole='button' accessibilityLabel={backLabel} hitSlop={8} style={({ pressed }) => [styles.iosBack, { opacity: pressed ? 0.4 : 1 }]}>
            {backIcon !== 'close' && <Icon name='arrow-back' color={t.accent} size={28} />}
            <Text style={[styles.iosBackText, { color: t.accent }]}>{text}</Text>
          </Pressable>
        </View>
        <View style={styles.iosTitle}>
          <Text accessibilityRole='header' style={[type.headline, { fontSize: 17, color: t.text }]} numberOfLines={1}>{title}</Text>
          {subtitle !== undefined && <Text style={[type.caption, { fontSize: 12, color: t.muted }]} numberOfLines={1}>{subtitle}</Text>}
        </View>
        <View style={[styles.iosSide, styles.iosRight]}>{right}</View>
      </View>
    )
  }
  return (
    <View style={[styles.header, { borderColor: t.line }]}>
      {onBack !== undefined && <IconButton icon={backIcon} label={backLabel} onPress={onBack} color={t.text} />}
      <View style={{ flex: 1, paddingLeft: onBack === undefined ? space.sm : 0 }}>
        <Text accessibilityRole='header' style={[IOS ? type.title : type.heading, { color: t.text }]} numberOfLines={1}>{title}</Text>
        {subtitle !== undefined && <Text style={[type.caption, { color: t.muted }]} numberOfLines={1}>{subtitle}</Text>}
      </View>
      {right}
    </View>
  )
}

// A screen with fields: the keyboard pushes it up instead of covering
// them. KeyboardAvoidingView places itself within its parent but the
// keyboard on the screen, so the offset is where this screen starts on
// the screen (below the status bar, and any banner above it).
export function KeyboardScreen ({ children }: { children: ReactNode }): ReactNode {
  const box = useRef<ViewInstance>(null)
  const [top, setTop] = useState(0)
  return (
    <View ref={box} style={{ flex: 1 }} onLayout={() => { box.current?.measureInWindow((_x: number, y: number) => { setTop(y) }) }}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior='padding' keyboardVerticalOffset={top}>{children}</KeyboardAvoidingView>
    </View>
  )
}

export function IconButton ({ icon, label, onPress, color, disabled }: { icon: IconName, label: string, onPress: () => void, color?: string, disabled?: boolean }): ReactNode {
  const t = useTheme()
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole='button'
      accessibilityLabel={label}
      accessibilityState={{ disabled: disabled === true }}
      style={({ pressed }) => [styles.iconButton, { backgroundColor: pressed ? t.pressed : 'transparent', opacity: disabled === true ? 0.4 : 1 }]}
    >
      <Icon name={icon} color={color ?? t.accent} size={24} />
    </Pressable>
  )
}

export function Card ({ children, style }: { children: ReactNode, style?: ViewStyle }): ReactNode {
  return <View style={[styles.card, { backgroundColor: useTheme().card }, style]}>{children}</View>
}

export function Title ({ children }: { children: ReactNode }): ReactNode {
  return <Text accessibilityRole='header' style={[type.title, { color: useTheme().text }]}>{children}</Text>
}

export function Section ({ title, count, children }: { title: string, count?: number, children: ReactNode }): ReactNode {
  const t = useTheme()
  return (
    <View style={styles.section}>
      <Text accessibilityRole='header' style={[type.overline, styles.sectionTitle, { color: t.muted }]}>{title.toUpperCase()}{count !== undefined ? `  ${count}` : ''}</Text>
      {children}
    </View>
  )
}

// Rows grouped on one surface, a hairline between each.
export function List ({ children }: { children: ReactNode }): ReactNode {
  const t = useTheme()
  const rows = Children.toArray(children).filter(isValidElement)
  if (rows.length === 0) return null
  return (
    <View style={[styles.list, { backgroundColor: t.card }]}>
      {rows.map((row, i) => (
        <Fragment key={row.key ?? i}>
          {i > 0 && <View style={[styles.separator, { backgroundColor: t.line }]} />}
          {row}
        </Fragment>
      ))}
    </View>
  )
}

// One row of a List: a title, a line under it, and what sits either side.
// With `selected` it's one of a set to pick from (a radio).
export function ListRow ({ title, detail, icon, right, onPress, selected, label, chevron }: { title: string, detail?: string, icon?: IconName, right?: ReactNode, onPress?: () => void, selected?: boolean, label?: string, chevron?: boolean }): ReactNode {
  const t = useTheme()
  const radio = selected !== undefined
  // A choice: a radio on Android; on iOS, a checkmark on the one picked.
  const lead = radio && !IOS ? (selected ? 'radio-button-checked' : 'radio-button-unchecked') : icon
  return (
    <Pressable
      onPress={onPress}
      disabled={onPress === undefined}
      accessibilityRole={radio ? 'radio' : onPress !== undefined ? 'button' : undefined}
      accessibilityState={radio ? { checked: selected } : undefined}
      accessibilityLabel={label ?? title}
      style={({ pressed }) => [styles.row, { backgroundColor: pressed ? t.pressed : 'transparent' }]}
    >
      {lead !== undefined && <Icon name={lead} color={radio && selected === true && !IOS ? t.accent : t.muted} />}
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={[type.headline, { color: t.text }]} numberOfLines={2}>{title}</Text>
        {detail !== undefined && detail !== '' && <Text style={[type.caption, { color: t.muted }]}>{detail}</Text>}
      </View>
      {right}
      {radio && IOS && selected === true && <Icon name='check' color={t.accent} />}
      {chevron === true && <Icon name='chevron-right' />}
    </Pressable>
  )
}

// One of a few to pick from, side by side (a filter chip).
export function Choice ({ label, selected, onPress, icon }: { label: string, selected: boolean, onPress: () => void, icon?: IconName }): ReactNode {
  const t = useTheme()
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole='radio'
      accessibilityState={{ checked: selected }}
      accessibilityLabel={label}
      style={({ pressed }) => [styles.choice, { backgroundColor: selected ? t.accentSoft : pressed ? t.pressed : 'transparent', borderColor: selected ? t.accentSoft : t.line }]}
    >
      {selected ? <Icon name='check' color={t.accent} size={18} /> : icon !== undefined ? <Icon name={icon} size={18} /> : null}
      <Text style={[type.label, { color: selected ? t.accent : t.text }]}>{label}</Text>
    </Pressable>
  )
}

export function Body ({ children, muted, mono, lines }: { children: ReactNode, muted?: boolean, mono?: boolean, lines?: number }): ReactNode {
  const t = useTheme()
  return <Text numberOfLines={lines} selectable style={[mono === true ? type.mono : type.body, { color: muted === true ? t.muted : t.text }]}>{children}</Text>
}

export function Small ({ children, color }: { children: ReactNode, color?: string }): ReactNode {
  const t = useTheme()
  return <Text style={[type.caption, { color: color ?? t.muted }]}>{children}</Text>
}

export function Button ({ label, onPress, kind = 'primary', busy, disabled, icon, grow = true }: { label: string, onPress: () => void, kind?: 'primary' | 'plain' | 'danger', busy?: boolean, disabled?: boolean, icon?: IconName, grow?: boolean }): ReactNode {
  const t = useTheme()
  const fill = kind === 'primary' ? t.accent : 'transparent'
  const color = kind === 'primary' ? t.onAccent : kind === 'danger' ? t.danger : t.accent
  const off = disabled === true || busy === true
  return (
    <Pressable
      accessibilityRole='button'
      accessibilityLabel={label}
      accessibilityState={{ disabled: off, busy: busy === true }}
      disabled={off}
      onPress={onPress}
      style={({ pressed }) => [styles.button, { backgroundColor: kind !== 'primary' && pressed ? t.pressed : fill, borderColor: kind === 'primary' ? t.accent : t.line, opacity: off ? 0.5 : pressed && kind === 'primary' ? 0.8 : 1, flexGrow: grow ? 1 : 0 }]}
    >
      {busy === true
        ? <ActivityIndicator color={color} />
        : (
          <>
            {icon !== undefined && <Icon name={icon} color={color} size={20} />}
            <Text style={[type.label, { color }]}>{label}</Text>
          </>
          )}
    </Pressable>
  )
}

export function Field (props: TextInputProps): ReactNode {
  const t = useTheme()
  return <TextInput placeholderTextColor={t.muted} {...props} style={[type.body, styles.field, { color: t.text, backgroundColor: t.field, borderColor: t.line }, props.multiline === true ? styles.multiline : null, props.style]} />
}

export function Row ({ children, gap = space.sm }: { children: ReactNode, gap?: number }): ReactNode {
  return <View style={[styles.flow, { gap }]}>{children}</View>
}

export function Chip ({ label, color }: { label: string, color?: string }): ReactNode {
  const t = useTheme()
  const c = color ?? t.muted
  return <Text style={[styles.chip, { color: c, borderColor: c }]}>{label}</Text>
}

export function Empty ({ children }: { children: ReactNode }): ReactNode {
  return <Text style={[type.body, styles.empty, { color: useTheme().muted }]}>{children}</Text>
}

export function Note ({ children, color }: { children: ReactNode, color: string }): ReactNode {
  return <View style={[styles.note, { borderColor: color }]}><Text selectable style={[type.body, { color }]}>{children}</Text></View>
}

// How long ago `at` was, briefly.
export function ago (at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86400)} d ago`
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: space.xs, minHeight: IOS ? 52 : 64, paddingHorizontal: space.sm, paddingVertical: space.sm, borderBottomWidth: StyleSheet.hairlineWidth },
  iosBar: { minHeight: 44, paddingVertical: space.xs },
  // The sides take what they need (at least a Back's width), the title the rest.
  iosSide: { minWidth: 72, flexShrink: 0 },
  iosRight: { flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center' },
  iosTitle: { flex: 1, alignItems: 'center' },
  iosBack: { flexDirection: 'row', alignItems: 'center', minHeight: TOUCH, marginLeft: -space.xs },
  iosBackText: { fontSize: 17 },
  iconButton: { width: TOUCH, height: TOUCH, borderRadius: radius.full, alignItems: 'center', justifyContent: 'center' },
  card: { borderRadius: radius.lg, borderCurve: 'continuous', padding: space.lg, gap: space.md },
  section: { marginTop: space.xl, gap: space.sm },
  sectionTitle: { paddingHorizontal: space.xs },
  list: { borderRadius: radius.lg, borderCurve: 'continuous', overflow: 'hidden' },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: space.lg },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, minHeight: 56, paddingHorizontal: space.lg, paddingVertical: space.md },
  choice: { flexDirection: 'row', alignItems: 'center', gap: space.xs, minHeight: 40, paddingHorizontal: space.md, borderRadius: radius.sm, borderWidth: 1 },
  button: { flexDirection: 'row', gap: space.sm, minHeight: TOUCH, paddingHorizontal: space.lg, borderRadius: radius.full, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  field: { borderWidth: 1, borderRadius: radius.md, borderCurve: 'continuous', paddingHorizontal: space.md, paddingVertical: space.md, minHeight: TOUCH },
  multiline: { minHeight: 88, textAlignVertical: 'top' },
  flow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' },
  chip: { fontSize: 12, fontWeight: '600', borderWidth: 1, borderRadius: radius.full, paddingHorizontal: space.sm, paddingVertical: 2, overflow: 'hidden' },
  empty: { paddingHorizontal: space.xs, paddingVertical: space.xs },
  note: { borderLeftWidth: 3, paddingLeft: space.md, paddingVertical: space.xs }
})
