import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { run } from '../src/cli/main.js'
import { useTestnet, waitFor } from './helpers.js'

// Runs `pai <args>` in-process; `signal` stops a daemon.
// `input`: typed at a terminal (stdin is one then).
function cli (args: string[], opts: { cwd: string, signal?: AbortSignal, tty?: boolean, env?: NodeJS.ProcessEnv, input?: string }): { done: Promise<number>, out: () => string, err: () => string } {
  let out = ''
  let err = ''
  const stdin = Object.assign(new PassThrough(), { isTTY: opts.input !== undefined })
  if (opts.input !== undefined) stdin.write(opts.input)
  const done = run(args, {
    cwd: opts.cwd,
    env: opts.env ?? {},
    stdout: { write: (s: string) => { out += s } },
    stderr: { write: (s: string) => { err += s }, isTTY: opts.tty === true },
    stdin,
    ...(opts.signal ? { signal: opts.signal } : {})
  })
  return { done, out: () => out, err: () => err }
}

describe('pai', () => {
  const { tempdir, bootstrap, later } = useTestnet()
  const net = (): string[] => bootstrap().flatMap((b) => ['--bootstrap', `${b.host}:${b.port}`])

  it('sets up an identity, runs the daemon, and adds a second computer with an invite', async () => {
    const cwd = await tempdir('cwd')
    const home = join(await tempdir('home'), 'pai')
    const init = cli(['init', '--name', 'desk', '--home', home], { cwd })
    expect(await init.done).toBe(0)
    expect(init.out()).toMatch(/^identity: [0-9a-f]{64}/)
    expect((await stat(join(home, 'identity.json'))).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(join(home, 'identity.json'), 'utf-8'))).toMatchObject({ pai: 'identity/1', name: 'desk' })
    const again = cli(['init', '--home', home], { cwd })
    expect(await again.done).toBe(1)
    expect(again.err()).toMatch(/already has an identity/)
    const id = cli(['id', '--home', home], { cwd })
    expect(await id.done).toBe(0)
    expect(id.out()).toMatch(/device: +[0-9a-f]{64} +\(desk\)/)

    // Without the daemon, device commands say so.
    const early = cli(['device', 'list', '--home', home], { cwd })
    expect(await early.done).toBe(1)
    expect(early.err()).toMatch(/isn't running here/)

    const stop = new AbortController()
    later(async () => { stop.abort() })
    const daemon = cli(['daemon', '--home', home, '--root', cwd, ...net()], { cwd, signal: stop.signal })
    await waitFor(() => daemon.out().includes('hosting agents'), 20_000, 'daemon up')
    expect(daemon.out()).toMatch(/No phone yet/)

    const invite = cli(['device', 'invite', '--home', home], { cwd })
    expect(await invite.done).toBe(0)
    const code = invite.out().trim()
    expect(code).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/)
    expect(invite.err()).toMatch(/One use/)
    // Not at a terminal: no QR; at one, the QR too (on stderr: stdout is the code alone).
    expect(invite.err()).not.toMatch(/[▀▄█]/)
    const shown = cli(['device', 'invite', '--home', home], { cwd, tty: true })
    expect(await shown.done).toBe(0)
    expect(shown.out().trim()).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/)
    expect(shown.err()).toMatch(/[▀▄█]/)

    const laptop = join(await tempdir('laptop'), 'pai')
    const join2 = cli(['init', '--device', code, '--name', 'laptop', '--home', laptop, ...net()], { cwd })
    expect(await join2.done).toBe(0)
    expect(join2.out()).toMatch(/now a device of identity/)

    const list = cli(['device', 'list', '--json', '--home', home], { cwd })
    expect(await list.done).toBe(0)
    const devices = JSON.parse(list.out()) as { devices: Array<{ name: string, device: string }> }
    expect(devices.devices.map((d) => d.name).sort()).toEqual(['desk', 'laptop'])

    const laptopId = devices.devices.find((d) => d.name === 'laptop')!.device
    const remove = cli(['device', 'remove', laptopId, '--home', home], { cwd })
    expect(await remove.done).toBe(0)
    const after = cli(['device', 'list', '--json', '--home', home], { cwd })
    await after.done
    expect((JSON.parse(after.out()) as { devices: unknown[] }).devices).toHaveLength(1)

    stop.abort()
    expect(await daemon.done).toBe(0)
  }, 90_000)

  it('at a terminal, init finds the agents here, asks how to host, and starts the daemon', async () => {
    const cwd = await tempdir('cwd')
    const home = join(await tempdir('home'), 'pai')
    const bin = await tempdir('bin')
    for (const b of ['claude', 'gemini']) {
      await writeFile(join(bin, b), '#!/bin/sh\n')
      await chmod(join(bin, b), 0o755)
    }
    const a = join(cwd, 'a')
    const b = join(cwd, 'b')
    await mkdir(a)
    await mkdir(b)
    const stop = new AbortController()
    later(async () => { stop.abort() })
    // A folder that isn't one is asked again.
    const init = cli(['init', '--home', home, ...net()], { cwd, env: { PATH: bin }, input: `desk\nnope\na, ${b}\nagents-claude\n`, signal: stop.signal })
    await waitFor(() => init.out().includes('hosting agents'), 20_000, 'daemon up')
    expect(init.out()).toMatch(/✓ Claude Code +claude/)
    expect(init.out()).toMatch(/· Codex +not found/)
    expect(init.out()).toMatch(/not supported by pai yet: Gemini CLI/)
    expect(init.out()).toMatch(/nope isn't a folder/)
    expect(init.out()).toMatch(/CLAUDE_CONFIG_DIR=.*agents-claude claude/)
    expect(init.out()).toContain(`folders: ${a}, ${b}`)
    expect(JSON.parse(await readFile(join(home, 'setup.json'), 'utf-8'))).toEqual({ pai: 'setup/1', roots: [a, b], claudeConfig: join(cwd, 'agents-claude') })
    expect(JSON.parse(await readFile(join(home, 'identity.json'), 'utf-8'))).toMatchObject({ name: 'desk' })
    stop.abort()
    expect(await init.done).toBe(0)

    // pai daemon hosts as init set it up.
    const again = new AbortController()
    later(async () => { again.abort() })
    const daemon = cli(['daemon', '--home', home, ...net()], { cwd: b, signal: again.signal })
    await waitFor(() => daemon.out().includes('hosting agents'), 20_000, 'daemon up')
    expect(daemon.out()).toContain(`folders: ${a}, ${b}`)
    again.abort()
    expect(await daemon.done).toBe(0)
  }, 60_000)

  it('with no folder named, the agents get the pai folder\'s workspace', async () => {
    const cwd = await tempdir('cwd')
    const home = join(await tempdir('home'), 'pai')
    const workspace = join(home, 'workspace')
    const stop = new AbortController()
    later(async () => { stop.abort() })
    const init = cli(['init', '--home', home, ...net()], { cwd, env: { PATH: '' }, input: 'desk\n\n', signal: stop.signal })
    await waitFor(() => init.out().includes('hosting agents'), 20_000, 'daemon up')
    expect(init.out()).toContain(`comma-separated [${workspace}]`)
    expect(init.out()).toContain(`folders: ${workspace}`)
    expect((await stat(workspace)).isDirectory()).toBe(true)
    stop.abort()
    expect(await init.done).toBe(0)

    // Deleted since init saved it, it's made again.
    await rm(workspace, { recursive: true })
    const back = new AbortController()
    later(async () => { back.abort() })
    const restart = cli(['daemon', '--home', home, ...net()], { cwd, signal: back.signal })
    await waitFor(() => restart.out().includes('hosting agents'), 20_000, 'daemon up')
    expect((await stat(workspace)).isDirectory()).toBe(true)
    back.abort()
    expect(await restart.done).toBe(0)

    // Without init's setup, the daemon makes and uses it too.
    const bare = join(await tempdir('home'), 'pai')
    expect(await cli(['init', '--home', bare], { cwd }).done).toBe(0)
    const again = new AbortController()
    later(async () => { again.abort() })
    const daemon = cli(['daemon', '--home', bare, ...net()], { cwd, signal: again.signal })
    await waitFor(() => daemon.out().includes('hosting agents'), 20_000, 'daemon up')
    expect(daemon.out()).toContain(`folders: ${join(bare, 'workspace')}`)
    again.abort()
    expect(await daemon.done).toBe(0)
  }, 60_000)

  it('Ctrl-C while init asks stops it, with no identity made', async () => {
    const cwd = await tempdir('cwd')
    const home = join(await tempdir('home'), 'pai')
    const stop = new AbortController()
    const init = cli(['init', '--home', home], { cwd, input: '', signal: stop.signal })
    await waitFor(() => init.out().includes('name, as the phone shows it'), 10_000, 'asking')
    stop.abort()
    expect(await init.done).toBe(130)
    await expect(stat(join(home, 'identity.json'))).rejects.toThrow()
  })

  it('init with --claude-config still asks for folders, and a bad config folder makes no identity', async () => {
    const cwd = await tempdir('cwd')
    const home = join(await tempdir('home'), 'pai')
    const sub = join(cwd, 'sub')
    await mkdir(sub)
    await writeFile(join(cwd, 'file'), '')
    const bad = cli(['init', '--home', home, '--claude-config', join(cwd, 'file')], { cwd, input: 'desk\nsub\n' })
    expect(await bad.done).toBe(1)
    expect(bad.err()).toMatch(/Can't make the Claude Code config folder/)
    expect(bad.out()).toMatch(/Folders the agents may work in/)
    await expect(stat(join(home, 'identity.json'))).rejects.toThrow()
  })

  it('explains unknown commands, bad flags and a missing identity', async () => {
    const cwd = await tempdir('cwd')
    const unknown = cli(['flow', 'start'], { cwd })
    expect(await unknown.done).toBe(2)
    expect(unknown.err()).toMatch(/Unknown command: flow/)
    const bad = cli(['init', '--nope'], { cwd })
    expect(await bad.done).toBe(2)
    const none = cli(['daemon', '--home', join(cwd, 'empty')], { cwd })
    expect(await none.done).toBe(1)
    expect(none.err()).toMatch(/No identity .* yet: run `pai init`/)
    const help = cli(['help'], { cwd })
    expect(await help.done).toBe(0)
    expect(help.out()).toMatch(/your coding agents, from your phone/)
  })
})
