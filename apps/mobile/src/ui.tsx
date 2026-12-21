// The app's look: a light and a dark palette, the scales every size comes
// from, and the few pieces every screen is made of. It's pai's own, the
// same on Android and iOS: warm neutrals and one green, rounded grouped
// surfaces, plain line icons, round buttons. Only how back is asked for follows
// the platform (Android's back key, iOS's edge swipe).
import { Children, Fragment, createContext, isValidElement, useContext, useEffect, useRef, useState } from 'react'
import type { ComponentProps, ReactNode } from 'react'
import { ActivityIndicator, BackHandler, KeyboardAvoidingView, PanResponder, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { ColorSchemeName, TextInputProps, TextStyle, ViewInstance, ViewStyle } from 'react-native'
import Ionicons from '@expo/vector-icons/Ionicons'

export const IOS = Platform.OS === 'ios'

export interface Theme {
  dark: boolean
  bg: string
  card: string
  text: string
  muted: string
  line: string
  accent: string
  onAccent: string
  // A light wash of the accent: what's picked, an icon's badge.
  accentSoft: string
  // A row while a finger is on it.
  pressed: string
  danger: string
  ok: string
  warn: string
  // What needs the person: a soft fill and the text on it.
  warnSoft: string
  onWarnSoft: string
  field: string
}

export const LIGHT: Theme = { dark: false, bg: '#F4F2EE', card: '#FFFFFF', text: '#1C1B19', muted: '#6E6A63', line: '#E3DFD8', accent: '#2F5D50', onAccent: '#FFFFFF', accentSoft: '#DCE8E3', pressed: '#ECE9E3', danger: '#B3261E', ok: '#2E7D4F', warn: '#A86B00', warnSoft: '#FBEBC8', onWarnSoft: '#7A4D00', field: '#FFFFFF' }
export const DARK: Theme = { dark: true, bg: '#121211', card: '#1D1C1A', text: '#EDEAE4', muted: '#A39E95', line: '#2E2C29', accent: '#7FC4AE', onAccent: '#0F1F1A', accentSoft: '#22362F', pressed: '#2A2826', danger: '#F2B8B5', ok: '#8FD3A8', warn: '#F0C060', warnSoft: '#3A2E12', onWarnSoft: '#F5D58A', field: '#1D1C1A' }

export const ThemeContext = createContext<Theme>(LIGHT)
export const useTheme = (): Theme => useContext(ThemeContext)

// Light, dark, or as the phone is set; This phone changes it.
export type Appearance = 'system' | 'light' | 'dark'
export const AppearanceContext = createContext<{ appearance: Appearance, setAppearance: (a: Appearance) => void }>({ appearance: 'system', setAppearance: () => {} })
export const useAppearance = (): { appearance: Appearance, setAppearance: (a: Appearance) => void } => useContext(AppearanceContext)

// The theme: as the phone is set, unless This phone says light or dark.
export function themeFor (appearance: Appearance, scheme: ColorSchemeName | null | undefined): Theme {
  return (appearance === 'system' ? scheme === 'dark' : appearance === 'dark') ? DARK : LIGHT
}

// Spacing on a 4-point grid: rows < groups < sections.
export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const
export const radius = { sm: 8, md: 12, lg: 16, xl: 20, full: 999 } as const
// Touch targets are at least this tall (48dp, above iOS's 44pt too).
export const TOUCH = 48

// A fixed-width face: each platform names its own.
export const MONO = IOS ? 'Menlo' : 'monospace'

export const type = {
  title: { fontSize: 30, lineHeight: 36, fontWeight: '700', letterSpacing: -0.5 },
  heading: { fontSize: 17, fontWeight: '600' },
  headline: { fontSize: 16, fontWeight: '600' },
  body: { fontSize: 15, lineHeight: 22 },
  label: { fontSize: 14, fontWeight: '600' },
  caption: { fontSize: 13, lineHeight: 18 },
  overline: { fontSize: 12, fontWeight: '600', letterSpacing: 0.8 },
  mono: { fontFamily: MONO, fontSize: 13, lineHeight: 18 }
} as const satisfies Record<string, TextStyle>

// Line icons (Ionicons), on both platforms.
export type IconName = ComponentProps<typeof Ionicons>['name']

export function Icon ({ name, color, size = 22 }: { name: IconName, color?: string, size?: number }): ReactNode {
  const t = useTheme()
  return <Ionicons name={name} size={size} color={color ?? t.muted} />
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
// left edge (BackSwipe), unless `swipe` is false: there's no swipe back
// between tabs.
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

// On iOS, a swipe right from the screen's left edge goes back: around the
// whole app, once.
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

// A screen's bar. A tab's screen (no back) has a large title, a line under
// it (`lead` before it: a status dot) and its actions on the right; a
// screen you came into has a round back (or close) button, its title
// beside it, and its actions.
export function Header ({ title, subtitle, lead, onBack, backIcon = 'back', backLabel = 'Back', right }: { title: string, subtitle?: string, lead?: ReactNode, onBack?: () => void, backIcon?: 'back' | 'close', backLabel?: string, right?: ReactNode }): ReactNode {
  const t = useTheme()
  useBack(onBack)
  if (onBack === undefined) {
    return (
      <View style={styles.bigHeader}>
        <View style={{ flex: 1, gap: 6 }}>
          <Text accessibilityRole='header' style={[type.title, { color: t.text }]} numberOfLines={1}>{title}</Text>
          {subtitle !== undefined && (
            <View style={styles.subtitle}>
              {lead}
              <Text style={[type.caption, { color: t.muted, flex: 1 }]} numberOfLines={1}>{subtitle}</Text>
            </View>
          )}
        </View>
        {right !== undefined && <View style={styles.actions}>{right}</View>}
      </View>
    )
  }
  return (
    <View style={styles.header}>
      <IconButton icon={backIcon === 'close' ? 'close' : 'chevron-back'} label={backLabel} onPress={onBack} color={t.text} />
      <View style={{ flex: 1, gap: 1 }}>
        <Text accessibilityRole='header' style={[type.heading, { color: t.text }]} numberOfLines={1}>{title}</Text>
        {subtitle !== undefined && <Text style={[type.caption, { fontSize: 12, color: t.muted }]} numberOfLines={1}>{subtitle}</Text>}
      </View>
      {right !== undefined && <View style={styles.actions}>{right}</View>}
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

// A round button with an icon: on a card's colour, or `fill`ed (the send
// button, the accent; stop, the danger colour).
export function IconButton ({ icon, label, onPress, color, fill, disabled, busy }: { icon: IconName, label: string, onPress: () => void, color?: string, fill?: string, disabled?: boolean, busy?: boolean }): ReactNode {
  const t = useTheme()
  const tint = color ?? (fill !== undefined ? t.onAccent : t.text)
  const off = disabled === true || busy === true
  return (
    <Pressable
      onPress={onPress}
      disabled={off}
      accessibilityRole='button'
      accessibilityLabel={label}
      accessibilityState={{ disabled: off, busy: busy === true }}
      style={({ pressed }) => [styles.iconButton, { backgroundColor: fill ?? (pressed ? t.pressed : t.card), opacity: disabled === true ? 0.4 : pressed && fill !== undefined ? 0.8 : 1 }]}
    >
      {busy === true ? <ActivityIndicator color={tint} /> : <Icon name={icon} color={tint} size={22} />}
    </Pressable>
  )
}

export function Card ({ children, style }: { children: ReactNode, style?: ViewStyle }): ReactNode {
  return <View style={[styles.card, { backgroundColor: useTheme().card }, style]}>{children}</View>
}

export function Title ({ children }: { children: ReactNode }): ReactNode {
  return <Text accessibilityRole='header' style={[type.title, { color: useTheme().text }]}>{children}</Text>
}

// A titled part of a screen: how many it holds (when any), and an action
// for it on the right (New).
export function Section ({ title, count, action, children }: { title: string, count?: number, action?: { label: string, onPress: () => void, a11y?: string }, children: ReactNode }): ReactNode {
  const t = useTheme()
  return (
    <View style={styles.section}>
      <View style={styles.sectionHead}>
        <Text accessibilityRole='header' style={[type.overline, { color: t.muted, flex: 1 }]} numberOfLines={1}>{title.toUpperCase()}{count !== undefined && count > 0 ? `  ·  ${count}` : ''}</Text>
        {action !== undefined && (
          <Pressable onPress={action.onPress} hitSlop={12} accessibilityRole='button' accessibilityLabel={action.a11y ?? action.label} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
            <Text style={[type.label, { color: t.accent }]}>{action.label}</Text>
          </Pressable>
        )}
      </View>
      {children}
    </View>
  )
}

// Rows grouped on one rounded surface, a hairline between each (from the
// text, past an icon).
export function List ({ children }: { children: ReactNode }): ReactNode {
  const t = useTheme()
  const rows = Children.toArray(children).filter(isValidElement)
  if (rows.length === 0) return null
  return (
    <View style={[styles.list, { backgroundColor: t.card }]}>
      {rows.map((row, i) => (
        <Fragment key={row.key ?? i}>
          {i > 0 && <View style={[styles.separator, { backgroundColor: t.pressed, marginLeft: (row.props as { icon?: unknown }).icon !== undefined ? space.lg + 22 + space.md : space.lg }]} />}
          {row}
        </Fragment>
      ))}
    </View>
  )
}

// One row of a List: an icon (the accent's, or plain), a title, a line under it, and
// what sits on the right. With `selected` it's one of a set to pick from
// (a radio): the one picked has a check.
export function ListRow ({ title, detail, icon, iconTone = 'accent', right, onPress, selected, label, chevron }: { title: string, detail?: string, icon?: IconName, iconTone?: 'accent' | 'plain', right?: ReactNode, onPress?: () => void, selected?: boolean, label?: string, chevron?: boolean }): ReactNode {
  const t = useTheme()
  const radio = selected !== undefined
  return (
    <Pressable
      onPress={onPress}
      disabled={onPress === undefined}
      // A row that does nothing isn't one element: its words read on their
      // own, and a control in it (a switch) can be reached.
      accessible={onPress !== undefined || radio}
      accessibilityRole={radio ? 'radio' : onPress !== undefined ? 'button' : undefined}
      accessibilityState={radio ? { checked: selected } : undefined}
      accessibilityLabel={label ?? title}
      style={({ pressed }) => [styles.row, { backgroundColor: pressed ? t.pressed : 'transparent' }]}
    >
      {icon !== undefined && <Icon name={icon} color={iconTone === 'accent' ? t.accent : t.muted} size={22} />}
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={[type.headline, { color: t.text }]} numberOfLines={2}>{title}</Text>
        {detail !== undefined && detail !== '' && <Text style={[type.caption, { color: t.muted }]}>{detail}</Text>}
      </View>
      {right}
      {radio && <Icon name={selected === true ? 'checkmark-circle' : 'ellipse-outline'} color={selected === true ? t.accent : t.line} size={24} />}
      {chevron === true && <Icon name='chevron-forward' size={20} />}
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
      style={({ pressed }) => [styles.choice, { backgroundColor: selected ? t.accent : pressed ? t.pressed : t.card }]}
    >
      {selected ? <Icon name='checkmark' color={t.onAccent} size={18} /> : icon !== undefined ? <Icon name={icon} color={t.text} size={18} /> : null}
      <Text style={[type.label, { color: selected ? t.onAccent : t.text }]}>{label}</Text>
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

// A pill: filled (primary), outlined (plain), or outlined in the danger
// colour; `small` for a bar's action.
export function Button ({ label, onPress, kind = 'primary', busy, disabled, icon, grow = true, small }: { label: string, onPress: () => void, kind?: 'primary' | 'plain' | 'danger', busy?: boolean, disabled?: boolean, icon?: IconName, grow?: boolean, small?: boolean }): ReactNode {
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
      hitSlop={small === true ? 6 : undefined}
      style={({ pressed }) => [styles.button, small === true && styles.small, { backgroundColor: kind !== 'primary' && pressed ? t.pressed : fill, borderColor: kind === 'primary' ? t.accent : t.line, opacity: off ? 0.5 : pressed && kind === 'primary' ? 0.8 : 1, flexGrow: grow && small !== true ? 1 : 0 }]}
    >
      {busy === true
        ? <ActivityIndicator color={color} />
        : (
          <>
            {icon !== undefined && <Icon name={icon} color={color} size={small === true ? 16 : 20} />}
            <Text style={[type.label, small === true && { fontSize: 13 }, { color }]}>{label}</Text>
          </>
          )}
    </Pressable>
  )
}

export function Field (props: TextInputProps): ReactNode {
  const t = useTheme()
  return <TextInput placeholderTextColor={t.muted} keyboardAppearance={t.dark ? 'dark' : 'light'} {...props} style={[type.body, styles.field, { color: t.text, backgroundColor: t.field, borderColor: t.line }, props.multiline === true ? styles.multiline : null, props.style]} />
}

export function Row ({ children, gap = space.sm }: { children: ReactNode, gap?: number }): ReactNode {
  return <View style={[styles.flow, { gap }]}>{children}</View>
}

// A soft pill for a state: what needs you (warn), what's going (accent),
// or the rest (muted).
export function Chip ({ label, tone = 'muted' }: { label: string, tone?: 'warn' | 'accent' | 'muted' }): ReactNode {
  const t = useTheme()
  const [bg, fg] = tone === 'warn' ? [t.warnSoft, t.onWarnSoft] : tone === 'accent' ? [t.accentSoft, t.accent] : [t.pressed, t.muted]
  return <Text style={[styles.chip, { color: fg, backgroundColor: bg }]}>{label}</Text>
}

// What a section says while it has nothing: a quiet line.
export function Empty ({ children }: { children: ReactNode }): ReactNode {
  return <Text style={[type.caption, styles.empty, { color: useTheme().muted }]}>{children}</Text>
}

// A message on a wash of its kind's colour (a warning, an error), with
// its mark; the words in the text colour, so they read on either theme.
export function Note ({ children, color }: { children: ReactNode, color: string }): ReactNode {
  const t = useTheme()
  return (
    <View style={[styles.note, { backgroundColor: `${color}1F` }]}>
      <Icon name='alert-circle' color={color} size={20} />
      <Text selectable style={[type.body, { color: t.text, flex: 1 }]}>{children}</Text>
    </View>
  )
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
  bigHeader: { flexDirection: 'row', alignItems: 'flex-start', gap: space.md, paddingHorizontal: space.xl - space.xs, paddingTop: space.lg, paddingBottom: space.sm },
  subtitle: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  header: { flexDirection: 'row', alignItems: 'center', gap: space.sm + 2, paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: space.sm },
  actions: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  iconButton: { width: TOUCH, height: TOUCH, borderRadius: radius.full, alignItems: 'center', justifyContent: 'center' },
  card: { borderRadius: radius.xl, borderCurve: 'continuous', padding: space.lg, gap: space.md },
  section: { marginTop: space.xl, gap: space.sm },
  sectionHead: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.xs, minHeight: 20 },
  list: { borderRadius: radius.xl, borderCurve: 'continuous', overflow: 'hidden' },
  separator: { height: StyleSheet.hairlineWidth * 2 },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, minHeight: 56, paddingHorizontal: space.lg, paddingVertical: space.md },
  choice: { flexDirection: 'row', alignItems: 'center', gap: space.xs, minHeight: 40, paddingHorizontal: space.md + 2, borderRadius: radius.full },
  button: { flexDirection: 'row', gap: space.sm, minHeight: TOUCH, paddingHorizontal: space.lg, borderRadius: radius.full, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  small: { minHeight: 36, paddingHorizontal: space.md + 2 },
  field: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.lg, borderCurve: 'continuous', paddingHorizontal: space.lg, paddingVertical: space.md, minHeight: TOUCH },
  multiline: { minHeight: 88, textAlignVertical: 'top' },
  flow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' },
  chip: { fontSize: 12, fontWeight: '600', borderRadius: radius.full, paddingHorizontal: space.md - 2, paddingVertical: space.xs, overflow: 'hidden' },
  empty: { paddingHorizontal: space.xs, paddingVertical: space.xs },
  note: { flexDirection: 'row', alignItems: 'flex-start', gap: space.sm + 2, borderRadius: radius.lg, borderCurve: 'continuous', paddingHorizontal: space.md + 2, paddingVertical: space.md }
})
