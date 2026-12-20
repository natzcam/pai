import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { run } from '../src/cli/main.js'
import type { System } from '../src/cli/service.js'
import { useTestnet, waitFor } from './helpers.js'

// Runs `pai <args>` in-process; `signal` stops a daemon.
// `input`: typed at a terminal (stdin is one then).
function cli (args: string[], opts: { cwd: string, signal?: AbortSignal, tty?: boolean, env?: NodeJS.ProcessEnv, input?: string, system?: System }): { done: Promise<number>, out: () => string, err: () => string } {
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
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.system ? { system: opts.system, self: '/opt/pai/dist/bin.js' } : {})
  })
  return { done, out: () => out, err: () => err }
}

// A Linux with systemd that records what pai asks of it: a unit is
// active once restarted, until disabled.
function fakeLinux (home: string, linger = 'no', opts: { bus?: boolean, reload?: boolean } = {}): System & { calls: string[][] } {
  const calls: string[][] = []
  let active = false
  const bus = opts.bus ?? true
  const reload = opts.reload ?? true
  return {
    platform: 'linux',
    home,
    user: 'me',
    uid: 1000,
    calls,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args])
      if (cmd === 'loginctl' && args[0] === 'show-user') return { code: 0, stdout: `${linger}\n`, stderr: '' }
      if (cmd === 'systemctl' && !bus) return { code: 1, stdout: '', stderr: 'Failed to connect to bus' }
      if (cmd === 'systemctl' && args.includes('daemon-reload') && !reload) return { code: 1, stdout: '', stderr: 'Failed to reload' }
      if (cmd === 'systemctl' && args.includes('restart')) active = true
      if (cmd === 'systemctl' && args.includes('disable')) active = false
      if (cmd === 'systemctl' && args.includes('is-active')) return { code: active ? 0 : 3, stdout: '', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    }
  }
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

  it('status says how the running daemon is doing, and when it isn\'t running', async () => {
    const cwd = await tempdir('cwd')
    const home = join(await tempdir('home'), 'pai')
    const sys = fakeLinux(await tempdir('user'))
    expect(await cli(['init', '--name', 'desk', '--home', home], { cwd }).done).toBe(0)
    const down = cli(['status', '--home', home], { cwd, system: sys })
    expect(await down.done).toBe(3)
    expect(down.out()).toMatch(/pai isn't running here \(desk/)
    expect(down.out()).toMatch(/run `pai init` to keep it running in the background/)

    const stop = new AbortController()
    later(async () => { stop.abort() })
    const daemon = cli(['daemon', '--home', home, '--root', cwd, ...net()], { cwd, signal: stop.signal })
    await waitFor(() => daemon.out().includes('hosting agents'), 20_000, 'daemon up')
    const st = cli(['status', '--home', home], { cwd, system: sys })
    expect(await st.done).toBe(0)
    expect(st.out()).toMatch(/pai is running here as desk \(pid \d+/)
    expect(st.out()).toContain(`folders: ${cwd}`)
    expect(st.out()).toMatch(/background: no, in a terminal/)
    expect(st.out()).toMatch(/network: /)
    expect(st.out()).toMatch(/devices: none yet/)
    expect(st.out()).toMatch(/agents: none yet/)
    const json = cli(['status', '--json', '--home', home], { cwd, system: sys })
    expect(await json.done).toBe(0)
    const parsed = JSON.parse(json.out()) as { running: boolean, daemon: { folders: string[], network: { online: boolean } } }
    expect(parsed.running).toBe(true)
    expect(parsed.daemon.folders).toEqual([cwd])
    expect(typeof parsed.daemon.network.online).toBe('boolean')

    // init again, at a terminal: the background won't fight this daemon
    // for the folder.
    const clash = cli(['init', '--home', home], { cwd, env: { PATH: '' }, input: '\n\n', system: sys })
    expect(await clash.done).toBe(1)
    expect(clash.out()).toMatch(/set up here already, as desk/)
    expect(clash.err()).toMatch(/running here in a terminal/)
    stop.abort()
    expect(await daemon.done).toBe(0)
  }, 60_000)

  it('at a terminal, init runs pai in the background, and service reports, restarts and removes it', async () => {
    const cwd = await tempdir('cwd')
    const home = join(await tempdir('home'), 'pai')
    const user = await tempdir('user')
    const sys = fakeLinux(user)
    // name, default folders, background: yes, linger: yes.
    const init = cli(['init', '--home', home], { cwd, env: { PATH: '/x/bin:/usr/bin', OPENAI_API_KEY: 'sk-test', SECRET_ELSE: 'no', HOME: user }, input: 'desk\n\n\ny\n', system: sys })
    expect(await init.done).toBe(0)
    expect(init.out()).toMatch(/Run it in the background\? \[Y\/n\]/)
    expect(init.out()).toMatch(/runs in the background now \(systemd user unit pai-[0-9a-f]{8}\.service\)/)
    expect(init.out()).not.toMatch(/hosting agents/)
    expect(sys.calls).toContainEqual(['loginctl', 'enable-linger', 'me'])
    expect(init.out()).toMatch(/runs without you logged in/)
    const unitName = /pai-[0-9a-f]{8}\.service/.exec(init.out())![0]
    const unit = await readFile(join(user, '.config', 'systemd', 'user', unitName), 'utf-8')
    expect(unit).toContain(`ExecStart="${process.execPath}" "/opt/pai/dist/bin.js" "daemon" "--home" "${home}"`)
    expect(unit).toContain('Environment="PATH=/x/bin:/usr/bin"')
    // What the agents need of the environment, and nothing else of it.
    expect(unit).toContain('Environment="OPENAI_API_KEY=sk-test"')
    expect(unit).not.toMatch(/SECRET_ELSE|HOME=/)
    expect((await stat(join(user, '.config', 'systemd', 'user', unitName))).mode & 0o777).toBe(0o600)
    expect(unit).toMatch(/Restart=on-failure/)
    expect(sys.calls).toContainEqual(['systemctl', '--user', 'enable', unitName])
    expect(sys.calls).toContainEqual(['systemctl', '--user', 'restart', unitName])

    const st = cli(['service', 'status', '--home', home], { cwd, system: sys })
    expect(await st.done).toBe(0)
    expect(st.out()).toMatch(/running/)
    expect(st.out()).toContain(`journalctl --user -u ${unitName}`)
    expect(await cli(['service', 'restart', '--home', home], { cwd, system: sys }).done).toBe(0)

    const off = cli(['service', 'uninstall', '--home', home], { cwd, system: sys })
    expect(await off.done).toBe(0)
    await expect(stat(join(user, '.config', 'systemd', 'user', unitName))).rejects.toThrow()
    expect(sys.calls).toContainEqual(['systemctl', '--user', 'disable', '--now', unitName])
    const gone = cli(['service', 'status', '--home', home], { cwd, system: sys })
    expect(await gone.done).toBe(3)
    expect(gone.out()).toMatch(/`pai init` sets that up/)
    const install = cli(['service', 'install', '--home', home], { cwd, system: sys })
    expect(await install.done).toBe(2)

    // Not interactive, init still refuses an existing identity.
    const again = cli(['init', '--home', home], { cwd })
    expect(await again.done).toBe(1)
    expect(again.err()).toMatch(/already has an identity/)
  })

  it('init without the background runs the daemon in the terminal, and where there are no services it doesn\'t ask', async () => {
    const cwd = await tempdir('cwd')
    const user = await tempdir('user')
    const home = join(await tempdir('home'), 'pai')
    const stop = new AbortController()
    later(async () => { stop.abort() })
    const fg = cli(['init', '--home', home, ...net()], { cwd, env: { PATH: '' }, input: 'desk\n\nn\n', system: fakeLinux(user), signal: stop.signal })
    await waitFor(() => fg.out().includes('hosting agents'), 20_000, 'daemon up')
    expect(fg.out()).toMatch(/Run it in the background/)
    stop.abort()
    expect(await fg.done).toBe(0)

    const other = join(await tempdir('home'), 'pai')
    const halt = new AbortController()
    later(async () => { halt.abort() })
    const win = cli(['init', '--home', other, ...net()], { cwd, env: { PATH: '' }, input: 'desk\n\n', system: { ...fakeLinux(user), platform: 'win32' }, signal: halt.signal })
    await waitFor(() => win.out().includes('hosting agents'), 20_000, 'daemon up')
    expect(win.out()).not.toMatch(/Run it in the background/)
    halt.abort()
    expect(await win.done).toBe(0)
    const svc = cli(['service', 'status', '--home', other], { cwd, system: { ...fakeLinux(user), platform: 'win32' } })
    expect(await svc.done).toBe(1)
    expect(svc.err()).toMatch(/Linux \(systemd\) and macOS \(launchd\)/)
  }, 60_000)

  it('init run again keeps the saved setup on Enter, and the background falls back to the terminal when it can\'t run', async () => {
    const cwd = await tempdir('cwd')
    const user = await tempdir('user')
    const home = join(await tempdir('home'), 'pai')
    const code = join(cwd, 'code')
    await mkdir(code)
    const claude = await tempdir('bin')
    await writeFile(join(claude, 'claude'), '#!/bin/sh\n')
    await chmod(join(claude, 'claude'), 0o755)
    const env = { PATH: claude }
    const first = cli(['init', '--home', home], { cwd, env, input: `desk\n${code}\nagents-claude\ny\nn\n`, system: fakeLinux(user) })
    expect(await first.done).toBe(0)
    const setup = JSON.parse(await readFile(join(home, 'setup.json'), 'utf-8')) as unknown
    expect(setup).toEqual({ pai: 'setup/1', roots: [code], claudeConfig: join(cwd, 'agents-claude') })

    // Again, Enter through it all: the same setup, the background again.
    const sys = fakeLinux(user)
    const again = cli(['init', '--home', home], { cwd, env, input: '\n\ny\nn\n', system: sys })
    expect(await again.done).toBe(0)
    expect(again.out()).toContain(`comma-separated [${code}]`)
    expect(again.out()).toContain(`[${join(cwd, 'agents-claude')}]`)
    expect(JSON.parse(await readFile(join(home, 'setup.json'), 'utf-8'))).toEqual(setup)

    // A service pointing at a pai that's gone says so.
    await writeFile(join(home, 'service.json'), JSON.stringify({ command: [process.execPath, join(cwd, 'gone', 'bin.js')] }))
    const st = cli(['service', 'status', '--home', home], { cwd, system: sys })
    await st.done
    expect(st.out()).toMatch(/bin\.js, which is gone/)
    // And device commands explain the background, not \`pai daemon\`.
    const invite = cli(['device', 'invite', '--home', home], { cwd, system: sys })
    expect(await invite.done).toBe(1)
    expect(invite.err()).toMatch(/starting in the background/)
    expect(await cli(['service', 'uninstall', '--home', home], { cwd, system: sys }).done).toBe(0)

    // No user bus (WSL, a container, SSH): it doesn't offer the background.
    const other = join(await tempdir('home'), 'pai')
    const stop = new AbortController()
    later(async () => { stop.abort() })
    const nobus = cli(['init', '--home', other, ...net()], { cwd, env: { PATH: '' }, input: 'desk\n\n', system: fakeLinux(user, 'no', { bus: false }), signal: stop.signal })
    await waitFor(() => nobus.out().includes('hosting agents'), 20_000, 'daemon up')
    expect(nobus.out()).not.toMatch(/Run it in the background/)
    stop.abort()
    expect(await nobus.done).toBe(0)

    // The service failing to install: no unit left behind, and the terminal instead.
    const third = join(await tempdir('home'), 'pai')
    const halt = new AbortController()
    later(async () => { halt.abort() })
    const failing = cli(['init', '--home', third, ...net()], { cwd, env: { PATH: '' }, input: 'desk\n\n\n', system: fakeLinux(user, 'no', { reload: false }), signal: halt.signal })
    await waitFor(() => failing.out().includes('hosting agents'), 20_000, 'daemon up')
    expect(failing.err()).toMatch(/daemon-reload failed[\s\S]*runs in this terminal instead/)
    await expect(stat(join(user, '.config', 'systemd', 'user', /pai-[0-9a-f]{8}\.service/.exec(failing.err())?.[0] ?? 'none'))).rejects.toThrow()
    await expect(stat(join(third, 'service.json'))).rejects.toThrow()
    halt.abort()
    expect(await failing.done).toBe(0)
  }, 90_000)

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
