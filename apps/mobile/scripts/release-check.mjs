#!/usr/bin/env node
// Checks the one-time setup a store build needs before one is spent on
// EAS, for the platform named (both by default):
//
//   pnpm release:check [android|ios]
//
// What it can't see from here (the keys stored in EAS, the Play Console
// app's first upload) docs/release.md lists. Exits non-zero on a problem.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const appDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const which = process.argv[2]
if (which !== undefined && which !== 'android' && which !== 'ios') {
  console.error('usage: release-check.mjs [android|ios]')
  process.exit(2)
}
const platforms = which ? [which] : ['android', 'ios']
const app = JSON.parse(fs.readFileSync(path.join(appDir, 'app.json'), 'utf8')).expo
const eas = JSON.parse(fs.readFileSync(path.join(appDir, 'eas.json'), 'utf8'))

let problems = 0
const ok = (line) => { console.log(`✓ ${line}`) }
const bad = (line) => { problems++; console.log(`✗ ${line}`) }
const note = (line) => { console.log(`! ${line}`) }

const run = (cmd, args) => {
  try {
    return execFileSync(cmd, args, { cwd: appDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

const who = run('eas', ['whoami'])
if (who) ok(`EAS: logged in as ${who.split('\n')[0]}`)
else bad('EAS: not logged in (or no eas CLI): `npm i -g eas-cli`, then `eas login`')

const projectId = app.extra?.eas?.projectId
if (projectId) ok(`EAS project: ${app.owner ? `@${app.owner}/` : ''}${app.slug} (${projectId})`)
else bad('EAS project: none yet: `eas init` (from apps/mobile) makes it and writes its id into app.json')

if (eas.cli?.appVersionSource === 'remote' && eas.build?.production?.autoIncrement) ok(`version ${app.version}, build numbers from EAS's counter`)
else bad('eas.json: production builds need appVersionSource "remote" and autoIncrement')

if (app.ios?.bundleIdentifier === 'dev.pai.mobile' || app.android?.package === 'dev.pai.mobile') {
  note('app id is dev.pai.mobile: the stores keep an app\'s id forever, so be sure of it before the first upload')
}

if (platforms.includes('android')) {
  if (eas.submit?.production?.android?.track === 'internal') ok('Android: submits to Play\'s internal testing track')
  else bad('eas.json: submit.production.android.track should be "internal"')
  if (fs.existsSync(path.join(appDir, 'google-services.json'))) ok('Android: google-services.json (push)')
  else note('Android: no google-services.json: the build works, but Android phones get no notifications')
}

if (platforms.includes('ios')) {
  const asc = eas.submit?.production?.ios?.ascAppId
  if (asc) ok(`iOS: App Store Connect app ${asc}`)
  else bad('iOS: no submit.production.ios.ascAppId in eas.json: a first `eas submit -p ios` at a terminal makes the App Store Connect app and prints its id')
}

const dirty = run('git', ['status', '--porcelain'])
if (dirty === '') ok('git: no uncommitted changes (EAS builds what\'s on disk)')
else if (dirty === null) note('git: not readable here')
else note('git: uncommitted changes: EAS uploads them too, so the build isn\'t any commit')

if (problems) {
  console.log(`\n${problems} to fix before \`pnpm deploy:${which ?? '<android|ios>'}\` (docs/release.md, one-time setup).`)
  process.exit(1)
}
console.log(`\nReady: \`pnpm deploy:${which ?? 'android'}\`${which ? '' : ' and `pnpm deploy:ios`'}.`)
