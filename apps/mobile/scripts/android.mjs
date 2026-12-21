// Driving the app on an Android device or emulator (one attached, as adb
// sees it): finding elements by their text or accessibility label
// (uiautomator), so the end-to-end scripts don't depend on layout.
import { execFileSync } from 'node:child_process'
import path from 'node:path'

const adbPath = path.join(process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? '', 'platform-tools', 'adb')
export const PACKAGE = 'dev.pai.mobile'

export const adb = (...args) => execFileSync(adbPath, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
export const step = (what) => { console.log(`- ${what}`) }

// The screen's elements: text, accessibility label, and centre.
export function elements () {
  const xml = adb('exec-out', 'uiautomator', 'dump', '/dev/tty')
  return [...xml.matchAll(/<node [^>]*>/g)].map(([n]) => {
    const attr = (k) => (n.match(new RegExp(`${k}="([^"]*)"`)) ?? [])[1] ?? ''
    const [x1, y1, x2, y2] = attr('bounds').match(/\d+/g)?.map(Number) ?? [0, 0, 0, 0]
    return { text: attr('text'), label: attr('content-desc'), x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) }
  })
}

let height = 0
function screenHeight () {
  height ||= Number(adb('shell', 'wm', 'size').match(/(\d+)x(\d+)\s*$/)?.[2] ?? 2400)
  return height
}

export async function find (match, { timeout = 60_000, scroll = false } = {}) {
  const end = Date.now() + timeout
  for (;;) {
    const hit = elements().find((e) => match(e.text) || match(e.label))
    // With scroll, only where a tap reaches it: above the tab bar.
    if (hit && (!scroll || hit.y < screenHeight() * 0.92)) return hit
    if (Date.now() > end) throw new Error(`Not on screen in ${timeout / 1000}s: ${match}`)
    // It may be further down: scroll a little, then look again.
    if (scroll) adb('shell', 'input', 'swipe', '540', '1500', '540', '900', '300')
    await sleep(1000)
  }
}

export const exactly = (s) => Object.assign((v) => v === s, { toString: () => JSON.stringify(s) })
export const containing = (s) => Object.assign((v) => v.includes(s), { toString: () => `…${s}…` })

export async function tap (match, opts) {
  const e = await find(match, opts)
  adb('shell', 'input', 'tap', String(e.x), String(e.y))
  await sleep(500)
}

export async function type (match, text) {
  await tap(match)
  adb('shell', 'input', 'text', text.replace(/ /g, '%s'))
  adb('shell', 'input', 'keyevent', '4') // the keyboard away
  await sleep(500)
}
