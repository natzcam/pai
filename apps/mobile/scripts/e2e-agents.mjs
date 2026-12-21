#!/usr/bin/env node
// Agents from the phone, end to end, on an Android device or emulator:
// a daemon here hosts agents (pai daemon); the app joins its
// identity, makes a Claude Code agent in a folder it picks on the host,
// chats with it, says no to a permission request and sees the agent told,
// and reads the file the agent wrote in the folder's changes. Claude Code
// is a stand-in (packages/core/test/fake-claude.cjs) that asks for permission the way the
// real one does, through the host's approver.
//
//   pnpm e2e:agents [--apk path/to/app.apk]
//
// Builds nothing: it installs the release APK from android/app/build
// (pnpm android:release builds it), and needs pai built (pnpm build at the
// repo root). Over the public DHT, like the app.
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PACKAGE, adb, containing, exactly, find, sleep, step, tap, type } from './android.mjs'

const appDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const bin = path.join(appDir, '..', 'cli', 'dist', 'bin.js')
const apk = process.argv.includes('--apk') ? process.argv[process.argv.indexOf('--apk') + 1] : path.join(appDir, 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')

const work = mkdtempSync(path.join(tmpdir(), 'pai-agents-'))
const desk = path.join(work, 'desk')
const code = path.join(work, 'code')
const fakes = path.join(work, 'bin')
const env = { ...process.env, PATH: `${fakes}${path.delimiter}${process.env.PATH}`, PAI_HOME: desk }
const pai = (...args) => execFileSync(process.execPath, [bin, ...args], { cwd: desk, encoding: 'utf8', env }).trim()
let daemon = null

try {
  step('a fresh identity on this computer, its home folder holding a folder of code')
  for (const dir of [desk, path.join(code, 'app'), fakes]) mkdirSync(dir, { recursive: true })
  copyFileSync(path.join(appDir, '..', '..', 'packages', 'core', 'test', 'fake-claude.cjs'), path.join(fakes, 'claude'))
  chmodSync(path.join(fakes, 'claude'), 0o755)
  execFileSync('git', ['init', '-q'], { cwd: path.join(code, 'app') })
  pai('init', '--name', 'desk')
  // Its home folder is where the app's folder browsing starts.
  daemon = spawn(process.execPath, [bin, 'daemon'], { cwd: desk, env: { ...env, HOME: work }, stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise((resolve, reject) => {
    let out = ''
    daemon.stdout.on('data', (d) => { out += d; if (/hosting agents for your phone/.test(out)) resolve() })
    daemon.on('exit', () => { reject(new Error(`The daemon stopped: ${out}`)) })
  })
  const invite = pai('device', 'invite').split('\n')[0]

  step(`the app, with clean data (${path.relative(process.cwd(), apk)})`)
  adb('install', '-r', apk)
  adb('shell', 'pm', 'clear', PACKAGE)
  adb('shell', 'am', 'start', '-n', `${PACKAGE}/.MainActivity`)

  step('joins as a device of the identity, and finds the host')
  await type(exactly('Invite code'), invite)
  await tap(exactly('Join'))
  await tap(exactly('New agent, group or workflow'), { timeout: 180_000 })
  // A dialog's button, which Android may show in capitals.
  await tap(Object.assign((v) => v.toLowerCase() === 'agent', { toString: () => '"Agent"' }))
  await tap(exactly('desk'), { timeout: 120_000 })

  step('makes an agent in a folder it picks on the host')
  await tap(exactly(`Open ${code}`))
  await tap(exactly(`Open ${path.join(code, 'app')}`))
  await tap(exactly('Use this folder'))
  await type(exactly('Agent name'), 'coder')
  await tap(exactly('Make the agent'), { scroll: true })
  // The first agent is when the app asks about notifications (no push
  // credentials in a test build, so not now).
  const notNow = Object.assign((v) => v.toLowerCase() === 'not now', { toString: () => '"Not now"' })
  await tap(notNow, { timeout: 20_000 }).then(() => { console.log('  (asked about notifications: not now)') }, () => { console.log('  (no notifications prompt)') })
  await tap(containing('coder'), { timeout: 30_000 })

  step('asks it to run a command, and says no')
  await type(exactly('Message'), 'bash')
  await tap(exactly('Send'))
  await find(exactly('Run this command?'), { timeout: 60_000 })
  await tap(exactly('Deny'))
  await find(containing('I was told no'), { timeout: 60_000 })

  step('asks it to write a file, and reads the change')
  await find(exactly('Send'), { timeout: 30_000 })
  await type(exactly('Message'), 'write')
  await tap(exactly('Send'))
  await find(containing('said: write'), { timeout: 60_000 })
  await tap(containing('Changes'))
  await find(exactly('made.txt'), { timeout: 30_000 })
  console.log('ok: the phone made an agent on the host, answered its permission request, and read its change')
} catch (err) {
  if (process.env.E2E_HOLD) {
    console.error(err)
    console.error(`holding ${process.env.E2E_HOLD}s; the daemon's folder: ${desk}`)
    await sleep(Number(process.env.E2E_HOLD) * 1000)
  }
  throw err
} finally {
  daemon?.kill('SIGINT')
  rmSync(work, { recursive: true, force: true })
}
