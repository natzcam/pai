// The app's look: a light and a dark palette, the scales every size comes
// from, and the few pieces every screen is made of. It's pai's own, the
// same on Android and iOS, and made for people who live in an editor:
// neutral greys and one green, thin lines and small corners, dense rows,
// and a fixed-width face for what a machine reads (paths, commands, keys,
// code). Only how back is asked for follows the platform (Android's back
// key, iOS's edge swipe).
import { Children, Fragment, createContext, isValidElement, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ComponentProps, ReactNode, RefObject } from 'react'
import { ActivityIndicator, BackHandler, KeyboardAvoidingView, PanResponder, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import type { ColorSchemeName, NativeScrollEvent, NativeSyntheticEvent, ScrollViewInstance, TextInputProps, TextStyle, ViewInstance, ViewStyle } from 'react-native'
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
  // Behind a diff's added and removed lines.
  added: string
  removed: string
}

export const LIGHT: Theme = { dark: false, bg: '#FFFFFF', card: '#F6F7F7', text: '#16181A', muted: '#5E646A', line: '#E1E4E6', accent: '#2F5D50', onAccent: '#FFFFFF', accentSoft: '#E0EDE8', pressed: '#EAECED', danger: '#B3261E', ok: '#24693F', warn: '#855600', warnSoft: '#FBEBC8', onWarnSoft: '#7A4D00', field: '#FFFFFF', added: '#E0F3E7', removed: '#FCE6E4' }
export const DARK: Theme = { dark: true, bg: '#111213', card: '#191B1D', text: '#ECEDEE', muted: '#9BA1A6', line: '#2C2F32', accent: '#7FC4AE', onAccent: '#0F1F1A', accentSoft: '#1B2F29', pressed: '#25282B', danger: '#F2A09A', ok: '#8FD3A8', warn: '#F0C060', warnSoft: '#3A2E12', onWarnSoft: '#F5D58A', field: '#111213', added: '#17291F', removed: '#331C1C' }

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
export const radius = { sm: 4, md: 6, lg: 8 } as const
// Touch targets are at least this tall (48dp, above iOS's 44pt too).
export const TOUCH = 48

// The app's faces, built into it (app.json's expo-font has their weights:
// Inter's 400, 500 and 600, JetBrains Mono's 400 and 700).
export const SANS = 'Inter'
export const MONO = 'JetBrains Mono'
// Its ligatures off: -- and != read as what they are.
const PLAIN = { fontFamily: MONO, fontVariant: ['no-contextual'] } as const satisfies TextStyle

export const type = {
  title: { fontFamily: SANS, fontSize: 22, lineHeight: 28, fontWeight: '600', letterSpacing: -0.3 },
  heading: { fontFamily: SANS, fontSize: 15, fontWeight: '600' },
  headline: { fontFamily: SANS, fontSize: 15, fontWeight: '600' },
  body: { fontFamily: SANS, fontSize: 15, lineHeight: 22 },
  label: { fontFamily: SANS, fontSize: 14, fontWeight: '600' },
  caption: { fontFamily: SANS, fontSize: 13, lineHeight: 18 },
  overline: { fontFamily: SANS, fontSize: 13, fontWeight: '600' },
  mono: { ...PLAIN, fontSize: 13, lineHeight: 19 },
  monoSmall: { ...PLAIN, fontSize: 12, lineHeight: 18 }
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

// The app's name, as you type it: in the bar of each tab, and on the
// screens before them (starting, joining, the lock).
export function Wordmark ({ size = 22 }: { size?: number }): ReactNode {
  return <Text accessibilityLabel='pai' style={{ ...PLAIN, fontSize: size, lineHeight: Math.round(size * 1.3), fontWeight: '700', color: useTheme().accent }}>pai</Text>
}

// A screen's bar. A tab's screen (no back) has the app's name before its
// title, a line under it (`lead` before it: a status dot) and its actions
// on the right; a screen you came into has a back (or close) button, its
// title beside it, and its actions. `mono`: the line under it is a path.
export function Header ({ title, subtitle, lead, onBack, backIcon = 'back', backLabel = 'Back', right, mono }: { title: string, subtitle?: string, lead?: ReactNode, onBack?: () => void, backIcon?: 'back' | 'close', backLabel?: string, right?: ReactNode, mono?: boolean }): ReactNode {
  const t = useTheme()
  useBack(onBack)
  if (onBack === undefined) {
    return (
      <View style={styles.bigHeader}>
        <View style={{ flex: 1, gap: 2 }}>
          <View style={styles.brand}>
            <Wordmark />
            <Text accessible={false} importantForAccessibility='no' style={[type.title, { color: t.muted, fontWeight: '400' }]}>/</Text>
            <Text accessibilityRole='header' style={[type.title, { color: t.text, flexShrink: 1 }]} numberOfLines={1}>{title}</Text>
          </View>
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
    <View style={[styles.header, { borderColor: t.line }]}>
      <IconButton icon={backIcon === 'close' ? 'close' : 'chevron-back'} label={backLabel} onPress={onBack} color={t.text} />
      <View style={{ flex: 1 }}>
        <Text accessibilityRole='header' style={[type.heading, { color: t.text }]} numberOfLines={1}>{title}</Text>
        {subtitle !== undefined && <Text style={[mono === true ? type.monoSmall : type.caption, { fontSize: 12, color: t.muted }]} numberOfLines={1} ellipsizeMode={mono === true ? 'head' : 'tail'}>{subtitle}</Text>}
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

// How near its end a thread counts as at its end.
const NEAR_END = 48

// Keeps a thread's ScrollView at its end: from when it opens, and as
// `content` (what it shows) changes, unless you scrolled up to read. What
// grows because you touched it (a tool call opened) doesn't move it.
// `follow` goes back to the end with the next change (you sent something).
export function useFollow (content: unknown[]): { follow: () => void, scroll: { ref: RefObject<ScrollViewInstance | null>, onContentSizeChange: () => void, onLayout: () => void, onTouchStart: () => void, onScrollBeginDrag: () => void, onScrollEndDrag: (e: NativeSyntheticEvent<NativeScrollEvent>) => void, onMomentumScrollEnd: (e: NativeSyntheticEvent<NativeScrollEvent>) => void } } {
  const ref = useRef<ScrollViewInstance>(null)
  const following = useRef(true)
  // Whether what changes its size now is `content`, not a touch.
  const growing = useRef(true)
  // Before the new sizes are in: onContentSizeChange comes after.
  useLayoutEffect(() => { growing.current = true }, content)
  const toEnd = (): void => { if (following.current && growing.current) ref.current?.scrollToEnd({ animated: false }) }
  const settle = (e: NativeSyntheticEvent<NativeScrollEvent>): void => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent
    following.current = contentOffset.y + layoutMeasurement.height >= contentSize.height - NEAR_END
  }
  return {
    follow: () => { following.current = true },
    scroll: {
      ref,
      onContentSizeChange: toEnd,
      onLayout: toEnd,
      onTouchStart: () => { growing.current = false },
      onScrollBeginDrag: () => { following.current = false },
      onScrollEndDrag: settle,
      onMomentumScrollEnd: settle
    }
  }
}

// A button that's an icon: bare, or `fill`ed (the send button, the accent;
// stop, the danger colour).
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
      style={({ pressed }) => [styles.iconButton, { backgroundColor: fill ?? (pressed ? t.pressed : 'transparent'), opacity: disabled === true ? 0.4 : pressed && fill !== undefined ? 0.8 : 1 }]}
    >
      {busy === true ? <ActivityIndicator color={tint} /> : <Icon name={icon} color={tint} size={22} />}
    </Pressable>
  )
}

export function Card ({ children, style }: { children: ReactNode, style?: ViewStyle }): ReactNode {
  const t = useTheme()
  return <View style={[styles.card, { backgroundColor: t.card, borderColor: t.line }, style]}>{children}</View>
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
        <Text accessibilityRole='header' style={[type.overline, { color: t.muted, flex: 1 }]} numberOfLines={1}>{title}{count !== undefined && count > 0 ? `  ${count}` : ''}</Text>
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

// Rows grouped in one outline, a line between each.
export function List ({ children }: { children: ReactNode }): ReactNode {
  const t = useTheme()
  const rows = Children.toArray(children).filter(isValidElement)
  if (rows.length === 0) return null
  return (
    <View style={[styles.list, { backgroundColor: t.card, borderColor: t.line }]}>
      {rows.map((row, i) => (
        <Fragment key={row.key ?? i}>
          {i > 0 && <View style={[styles.separator, { backgroundColor: t.line }]} />}
          {row}
        </Fragment>
      ))}
    </View>
  )
}

// One row of a List: an icon (the accent's, or plain), a title, a line under it, and
// what sits on the right. With `selected` it's one of a set to pick from
// (a radio): the one picked has a check. `mono`: the line under it is a
// path, a key or an address.
export function ListRow ({ title, detail, mono, icon, iconTone = 'accent', right, onPress, selected, label, chevron }: { title: string, detail?: string, mono?: boolean, icon?: IconName, iconTone?: 'accent' | 'plain', right?: ReactNode, onPress?: () => void, selected?: boolean, label?: string, chevron?: boolean }): ReactNode {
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
      {icon !== undefined && <Icon name={icon} color={iconTone === 'accent' ? t.accent : t.muted} size={20} />}
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={[type.headline, { color: t.text }]} numberOfLines={2}>{title}</Text>
        {detail !== undefined && detail !== '' && <Text style={[mono === true ? type.monoSmall : type.caption, { color: t.muted }]}>{detail}</Text>}
      </View>
      {right}
      {radio && <Icon name={selected === true ? 'checkmark-circle' : 'ellipse-outline'} color={selected === true ? t.accent : t.muted} size={22} />}
      {chevron === true && <Icon name='chevron-forward' size={18} />}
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
      style={({ pressed }) => [styles.choice, { backgroundColor: selected ? t.accentSoft : pressed ? t.pressed : 'transparent', borderColor: selected ? t.accent : t.line }]}
    >
      {selected ? <Icon name='checkmark' color={t.accent} size={18} /> : icon !== undefined ? <Icon name={icon} size={18} /> : null}
      <Text style={[type.label, { color: selected ? t.accent : t.text, flexShrink: 1 }]}>{label}</Text>
    </Pressable>
  )
}

// Filters over a list, side by side; the current one underlined.
export function Tabs ({ tabs, active, onPick }: { tabs: Array<{ key: string, label: string }>, active: string, onPick: (key: string) => void }): ReactNode {
  const t = useTheme()
  return (
    <View style={[styles.tabs, { borderColor: t.line }]}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabRow} accessibilityRole='tablist'>
        {tabs.map(({ key, label }) => (
          <Pressable key={key} onPress={() => { onPick(key) }} accessibilityRole='tab' accessibilityState={{ selected: key === active }} accessibilityLabel={label} style={({ pressed }) => [styles.tab, { borderColor: key === active ? t.accent : 'transparent', opacity: pressed ? 0.6 : 1 }]}>
            <Text style={[type.label, { color: key === active ? t.text : t.muted, fontWeight: key === active ? '600' : '400' }]}>{label}</Text>
          </Pressable>
        ))}
      </ScrollView>
    </View>
  )
}

// Where something stands: needs you, working, or (a ring) idle.
export function StateDot ({ state }: { state: 'needs' | 'working' | 'idle' }): ReactNode {
  const t = useTheme()
  return <View style={[styles.stateDot, state === 'idle' ? { borderWidth: 1.5, borderColor: t.muted } : { backgroundColor: state === 'needs' ? t.warn : t.accent }]} />
}

export function Body ({ children, muted, mono, lines }: { children: ReactNode, muted?: boolean, mono?: boolean, lines?: number }): ReactNode {
  const t = useTheme()
  return <Text numberOfLines={lines} selectable style={[mono === true ? type.mono : type.body, { color: muted === true ? t.muted : t.text }]}>{children}</Text>
}

// What someone wrote: prose, with `code` and fenced blocks in the
// fixed-width face, as agents write them. `live`: more is coming.
export function Prose ({ children, live }: { children: string, live?: boolean }): ReactNode {
  const t = useTheme()
  const parts = blocks(children)
  const cursor = (i: number): string => live === true && i === parts.length - 1 ? ' ▍' : ''
  return (
    <View style={{ gap: space.sm }}>
      {parts.map((b, i) => b.code
        ? (
          <ScrollView key={i} horizontal style={[styles.codeBlock, { backgroundColor: t.card, borderColor: t.line }]} contentContainerStyle={{ padding: space.md }}>
            <Text selectable style={[type.monoSmall, { color: t.text }]}>{b.text}{cursor(i)}</Text>
          </ScrollView>
          )
        : (
          <Text key={i} selectable style={[type.body, { color: t.text }]}>
            {b.text.split(/(`[^`\n]+`)/).map((part, j) => j % 2 === 1 ? <Text key={j} style={{ ...PLAIN, fontSize: 13, backgroundColor: t.pressed }}>{part.slice(1, -1)}</Text> : part)}{cursor(i)}
          </Text>
          ))}
    </View>
  )
}

// Text as runs of prose and fenced code (``` around it; a block not
// closed yet, mid-stream, goes to the end).
export function blocks (text: string): Array<{ code: boolean, text: string }> {
  const out: Array<{ code: boolean, text: string }> = []
  let lines: string[] = []
  let fence: string | null = null
  const flush = (code: boolean): void => {
    const run = code ? lines.join('\n') : lines.join('\n').replace(/^\n+|\n+$/g, '')
    if (run !== '') out.push({ code, text: run })
    lines = []
  }
  for (const line of text.split('\n')) {
    const mark = /^\s*(`{3,})([^`]*)$/.exec(line)
    if (fence === null && mark) {
      flush(false)
      fence = mark[1]!
    } else if (fence !== null && mark && mark[1]!.length >= fence.length && mark[2]!.trim() === '') {
      flush(true)
      fence = null
    } else {
      lines.push(line)
    }
  }
  flush(fence !== null)
  return out
}

// The line under a tab's bar.
export function Rule (): ReactNode {
  return <View style={{ height: LINE, backgroundColor: useTheme().line }} />
}

// A command to run in a terminal: its $ isn't part of what's copied.
// `boxed`: on its own, as something to go and type.
export function Command ({ children, boxed }: { children: string, boxed?: boolean }): ReactNode {
  const t = useTheme()
  return (
    <View style={[{ flexDirection: 'row', gap: space.sm }, boxed === true && [styles.boxed, { backgroundColor: t.card, borderColor: t.line }]]}>
      <Text accessible={false} importantForAccessibility='no' style={[type.mono, { color: t.muted }]}>$</Text>
      <Text selectable style={[type.mono, { color: t.text, flexShrink: 1 }]}>{children}</Text>
    </View>
  )
}

// What you said, in a chat.
export function Mine ({ children }: { children: string }): ReactNode {
  const t = useTheme()
  return <View accessible accessibilityLabel={`You: ${children}`} style={[styles.mine, { backgroundColor: t.card, borderColor: t.line }]}><Prose>{children}</Prose></View>
}

export function Small ({ children, color, shrink }: { children: ReactNode, color?: string, shrink?: boolean }): ReactNode {
  const t = useTheme()
  return <Text style={[type.caption, { color: color ?? t.muted }, shrink === true && { flexShrink: 1 }]}>{children}</Text>
}

// Filled (primary), outlined (plain), outlined in the danger colour, or
// bare words (link); `small` for a bar's action.
export function Button ({ label, onPress, kind = 'primary', busy, disabled, icon, grow = true, small }: { label: string, onPress: () => void, kind?: 'primary' | 'plain' | 'danger' | 'link', busy?: boolean, disabled?: boolean, icon?: IconName, grow?: boolean, small?: boolean }): ReactNode {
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
      style={({ pressed }) => [styles.button, small === true && styles.small, kind === 'link' && styles.link, { backgroundColor: kind !== 'primary' && pressed ? t.pressed : fill, borderColor: kind === 'primary' ? t.accent : kind === 'link' ? 'transparent' : t.line, opacity: off ? 0.5 : pressed && kind === 'primary' ? 0.8 : 1, flexGrow: grow && small !== true ? 1 : 0 }]}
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

// A small tag for a state: what needs you (warn), what's going (accent),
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

// How long ago `at` was, as short as it goes, for a row's corner.
export function since (at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

// How long ago `at` was, briefly.
export function ago (at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86400)} d ago`
}

const LINE = StyleSheet.hairlineWidth * 2

const styles = StyleSheet.create({
  bigHeader: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingLeft: space.lg, paddingRight: space.sm, paddingTop: space.md, paddingBottom: space.sm },
  brand: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  subtitle: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  header: { flexDirection: 'row', alignItems: 'center', gap: space.xs, paddingLeft: space.xs, paddingRight: space.md, paddingVertical: space.xs, borderBottomWidth: LINE },
  actions: { flexDirection: 'row', alignItems: 'center' },
  iconButton: { width: TOUCH, height: TOUCH, borderRadius: radius.lg, alignItems: 'center', justifyContent: 'center' },
  card: { borderRadius: radius.lg, borderWidth: LINE, padding: space.md, gap: space.md },
  section: { marginTop: space.xl, gap: space.sm },
  sectionHead: { flexDirection: 'row', alignItems: 'center', gap: space.md, minHeight: 20 },
  list: { borderRadius: radius.lg, borderWidth: LINE, overflow: 'hidden' },
  separator: { height: LINE },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, minHeight: TOUCH, paddingHorizontal: space.md, paddingVertical: space.sm + 2 },
  choice: { flexDirection: 'row', alignItems: 'center', gap: space.xs, minHeight: 40, maxWidth: '100%', paddingHorizontal: space.md, borderRadius: radius.md, borderWidth: 1 },
  tabs: { borderBottomWidth: LINE },
  tabRow: { gap: space.xl, paddingHorizontal: space.lg },
  tab: { minHeight: TOUCH, minWidth: 24, justifyContent: 'center', borderBottomWidth: 2, paddingTop: 2 },
  stateDot: { width: 8, height: 8, borderRadius: 4 },
  button: { flexDirection: 'row', gap: space.sm, minHeight: TOUCH, paddingHorizontal: space.md, borderRadius: radius.md, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  small: { minHeight: 36 },
  link: { paddingHorizontal: 0 },
  field: { borderWidth: 1, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.md, minHeight: TOUCH },
  multiline: { minHeight: 88, textAlignVertical: 'top' },
  flow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' },
  chip: { fontFamily: SANS, fontSize: 12, fontWeight: '600', borderRadius: radius.sm, paddingHorizontal: space.sm - 2, paddingVertical: 2, overflow: 'hidden' },
  codeBlock: { flexGrow: 0, borderRadius: radius.md, borderWidth: LINE },
  boxed: { borderRadius: radius.md, borderWidth: 1, paddingHorizontal: space.md, paddingVertical: space.sm + 2 },
  mine: { borderRadius: radius.lg, borderWidth: LINE, paddingHorizontal: space.md, paddingVertical: space.sm + 2 },
  empty: { paddingVertical: space.xs },
  note: { flexDirection: 'row', alignItems: 'flex-start', gap: space.sm + 2, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.md }
})
