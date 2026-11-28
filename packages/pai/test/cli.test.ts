import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { run } from '../src/cli/main.js'
import { useTestnet, waitFor } from './helpers.js'

// Runs `pai <args>` in-process; `signal` stops a daemon.
function cli (args: string[], opts: { cwd: string, signal?: AbortSignal, tty?: boolean }): { done: Promise<number>, out: () => string, err: () => string } {
  let out = ''
  let err = ''
  const done = run(args, {
    cwd: opts.cwd,
    env: {},
    stdout: { write: (s: string) => { out += s } },
    stderr: { write: (s: string) => { err += s }, isTTY: opts.tty === true },
    stdin: new PassThrough(),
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
