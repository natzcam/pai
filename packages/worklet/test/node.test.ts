import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Host } from '../../core/src/host/host.js'
import { createIdentity } from '../../core/src/identity.js'
import { Pai } from '../../core/src/node.js'
import { loadKeyPair } from '../../core/src/store/key-file.js'
import { useTestnet, waitFor } from '../../core/test/helpers.js'
import { PhoneNode } from '../src/node.js'

describe('PhoneNode', () => {
  const { tempdir, bootstrap, later } = useTestnet()

  // A computer of a new identity, hosting agents in a folder of its own.
  async function desk (): Promise<{ pai: Pai, root: string }> {
    const storage = await tempdir('desk')
    const keys = await createIdentity({ storage, keyPair: await loadKeyPair(storage), name: 'desk' })
    const pai = new Pai({ storage, keys, bootstrap: bootstrap() })
    await pai.ready()
    const root = await tempdir('work')
    const host = new Host({ storage, home: root, name: 'desk' })
    await host.open()
    pai.addService(host)
    later(async () => { await host.close(); await pai.close() })
    return { pai, root }
  }

  it('joins an identity, finds its hosts and drives their agents, restarts, and leaves', async () => {
    const { pai, root } = await desk()
    const dir = await tempdir('phone')
    const phone = new PhoneNode({ dir, bootstrap: bootstrap(), timeout: 20_000 })
    let changes = 0
    phone.on('change', () => { changes++ })
    expect(phone.status()).toMatchObject({ joined: false, running: false })
    await expect(phone.hosts()).rejects.toThrow(/hasn't joined/)
    const { code } = await pai.inviteDevice()
    const joined = await phone.join(code, 'pocket')
    const secrets = joined.secrets
    expect(secrets).toMatchObject({ pai: 'phone/1', name: 'pocket', identity: pai.identity })
    try {
      await waitFor(async () => (await phone.hosts()).length === 1, 30_000, 'the host')
      const [found] = await phone.hosts()
      expect(found).toMatchObject({ device: pai.device, name: 'desk', info: { name: 'desk', home: expect.any(String) } })
      const made = await phone.host(found!.device, 'CreateAgent', { name: 'coder', cwd: root }) as { id: string }
      expect(await phone.host(found!.device, 'Agents', {})).toMatchObject({ agents: [{ id: made.id, name: 'coder' }] })
      await expect(phone.host(found!.device, 'Nope', {})).rejects.toThrow(/No such host method/)
      await expect(phone.host('xyz', 'Agents', {})).rejects.toThrow(/device key/)
      expect(phone.status()).toMatchObject({ joined: true, running: true, name: 'pocket', peers: 1 })
      expect(phone.status().devices.map((d) => d.name).sort()).toEqual(['desk', 'pocket'])
      expect(changes).toBeGreaterThan(0)
      await expect(phone.join(code, 'again')).rejects.toThrow(/already joined/)
    } finally {
      await phone.close()
    }

    // Restarted with its keys, it's the same device; without them, not joined.
    expect(await new PhoneNode({ dir }).start()).toBe(false)
    const again = new PhoneNode({ dir, secrets, bootstrap: bootstrap(), timeout: 20_000 })
    try {
      expect(await again.start()).toBe(true)
      const device = again.status().device!
      await waitFor(() => again.status().peers === 1, 30_000, 'reconnected')
      // Leaving: removed from the identity (the computer hears), its data gone.
      await again.leave()
      expect(again.status()).toMatchObject({ joined: false, running: false })
      await expect(access(join(dir, 'agent'))).rejects.toThrow()
      await waitFor(() => pai.devices().every((d) => d.device !== device), 20_000, 'removed')
    } finally {
      await again.close()
    }
  }, 120_000)

  it('looks for its computer again while that\'s away, and finds it when it\'s back', async () => {
    const storage = await tempdir('desk')
    const keys = await createIdentity({ storage, keyPair: await loadKeyPair(storage), name: 'desk' })
    const open = async (): Promise<Pai> => {
      const pai = new Pai({ storage, keys, bootstrap: bootstrap() })
      await pai.ready()
      return pai
    }
    let pai = await open()
    later(async () => { await pai.close() })
    const phone = new PhoneNode({ dir: await tempdir('phone'), bootstrap: bootstrap(), timeout: 20_000, lookEvery: 100 })
    later(async () => { await phone.close() })
    await phone.join((await pai.inviteDevice()).code, 'pocket')
    await waitFor(() => phone.status().peers === 1, 30_000, 'connected')
    const refresh = vi.spyOn(Pai.prototype, 'refresh')
    try {
      const wait = async (): Promise<void> => { await new Promise((resolve) => setTimeout(resolve, 500)) }
      await wait()
      expect(refresh).not.toHaveBeenCalled()
      const device = pai.device
      await pai.close()
      await waitFor(() => phone.status().peers === 0, 30_000, 'gone')
      await expect(phone.host(device, 'Agents', {})).rejects.toThrow('desk isn\'t connected')
      await waitFor(() => refresh.mock.calls.length > 1, 10_000, 'looking')
      // Not while the app is in the background.
      await phone.suspend()
      refresh.mockClear()
      await wait()
      expect(refresh).not.toHaveBeenCalled()
      await phone.resume()
      pai = await open()
      await waitFor(() => phone.status().peers === 1, 30_000, 'reconnected')
      refresh.mockClear()
      await wait()
      expect(refresh).not.toHaveBeenCalled()
    } finally {
      refresh.mockRestore()
    }
  }, 120_000)

  it('refuses damaged keys', () => {
    expect(() => new PhoneNode({ dir: '/tmp/x', secrets: { pai: 'phone/1', name: 'x', secretKey: 'zz', identity: '', secret: '' } })).toThrow(/damaged/)
  })

  it('reads and changes the identity\'s groups and workflows', async () => {
    const { pai } = await desk()
    const phone = new PhoneNode({ dir: await tempdir('phone'), bootstrap: bootstrap(), timeout: 20_000 })
    later(async () => { await phone.close() })
    await phone.join((await pai.inviteDevice()).code, 'pocket')
    let told = 0
    phone.on('work', () => { told++ })
    await waitFor(() => phone.work() !== null, 30_000, 'the work base')
    const group = '0123456789abcdef'
    await phone.change({ type: 'group.put', group: { id: group, name: 'team', members: [{ kind: 'host', device: 'c'.repeat(64), agent: 'c1', name: 'helper' }] } })
    await phone.change({ type: 'msg.post', group, text: 'hello @helper' })
    expect(phone.work()).toMatchObject({ groups: [{ id: group, name: 'team' }], jobs: [{ agent: { name: 'helper' }, state: 'open' }] })
    expect(await phone.messages(group)).toMatchObject([{ n: 1, from: null, text: 'hello @helper' }])
    expect(told).toBeGreaterThan(0)
    // The computer has it too.
    await waitFor(() => pai.work?.state.groups.length === 1, 20_000, 'the group on the computer')
    // One the work base would drop fails, rather than seem made.
    await expect(phone.change({ type: 'group.put', group: { id: group, name: 'team', members: [{ kind: 'cloud', agent: 'c1', name: 'helper' }] } } as never)).rejects.toThrow(/isn’t valid/)
    // Writers' own ops aren't the app's to make.
    await expect(phone.change({ type: 'writer.add', writer: 'a'.repeat(64), device: 'b'.repeat(64) } as never)).rejects.toThrow(/Not a change/)
  }, 90_000)
})
