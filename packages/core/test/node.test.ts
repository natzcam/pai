import { describe, expect, it } from 'vitest'
import HyperDHT from 'hyperdht'
import { Host } from '../src/host/host.js'
import { createIdentity, joinDevice } from '../src/identity.js'
import type { IdentityKeys } from '../src/identity.js'
import { Pai } from '../src/node.js'
import { loadKeyPair } from '../src/store/key-file.js'
import { useTestnet, waitFor } from './helpers.js'

describe('a device of an identity', () => {
  const { tempdir, bootstrap, later } = useTestnet()

  async function start (storage: string, keys: IdentityKeys, keyPair?: { publicKey: Uint8Array, secretKey: Uint8Array }): Promise<Pai> {
    const pai = new Pai({ storage, keys, bootstrap: bootstrap(), ...(keyPair ? { keyPair } : {}) })
    await pai.ready()
    later(async () => { await pai.close() })
    return pai
  }

  // A computer with a new identity, running.
  async function computer (name = 'desk'): Promise<{ pai: Pai, keys: IdentityKeys }> {
    const storage = await tempdir(name)
    const keys = await createIdentity({ storage, keyPair: await loadKeyPair(storage), name })
    return { pai: await start(storage, keys), keys }
  }

  // A phone that joins `of` with an invite from it.
  async function phone (of: Pai, name = 'phone'): Promise<Pai> {
    const storage = await tempdir(name)
    const keyPair = HyperDHT.keyPair()
    const { code } = await of.inviteDevice()
    const keys = await joinDevice({ storage, keyPair, code, name, bootstrap: bootstrap(), timeout: 20_000 })
    return await start(storage, keys, keyPair)
  }

  it('adds a phone with an invite, and the two call each other\'s services', async () => {
    const { pai: desk, keys } = await computer()
    const root = await tempdir('work')
    const host = new Host({ storage: await tempdir('hostdir'), home: root, name: 'desk' })
    await host.open()
    later(async () => { await host.close() })
    desk.addService(host)

    const p = await phone(desk)
    expect(p.identity).toBe(desk.identity)
    expect(Buffer.from(keys.identity).toString('hex')).toBe(desk.identity)
    await waitFor(() => desk.ownDevices().includes(p.device) && p.ownDevices().includes(desk.device), 20_000, 'both connected')
    expect(desk.devices().map((d) => [d.device, d.name])).toEqual(expect.arrayContaining([[desk.device, 'desk'], [p.device, 'phone']]))
    expect(desk.devices()).toHaveLength(2)
    await waitFor(() => p.devices().length === 2, 10_000)

    // The phone drives the host.
    expect(await p.requestOwn(desk.device, 'pai/host/Info', {})).toMatchObject({ name: 'desk', home: expect.any(String) })
    const made = await p.requestOwn<{ id: string }>(desk.device, 'pai/host/CreateAgent', { name: 'coder', cwd: root })
    expect(await p.requestOwn(desk.device, 'pai/host/Agents', {})).toMatchObject({ agents: [{ id: made.id, name: 'coder', busy: false }] })
    await expect(p.requestOwn(desk.device, 'pai/Nope', {})).rejects.toThrow(/No such method/)
    // The host learns which phone asked (for its push token).
    await p.requestOwn(desk.device, 'pai/host/SetPush', { token: 'ExponentPushToken[t]' })

    // An invite is used once.
    const { code } = await desk.inviteDevice()
    const other = await tempdir('again')
    await joinDevice({ storage: other, keyPair: HyperDHT.keyPair(), code, bootstrap: bootstrap(), timeout: 20_000 })
    await expect(joinDevice({ storage: await tempdir('third'), keyPair: HyperDHT.keyPair(), code, bootstrap: bootstrap(), timeout: 3000 })).rejects.toThrow(/answered|turned that code down/)
    // A code nobody made: nobody answers it.
    await expect(joinDevice({ storage: await tempdir('fourth'), keyPair: HyperDHT.keyPair(), code: '0000-0000-0000-0000-0000', bootstrap: bootstrap(), timeout: 3000 })).rejects.toThrow(/answered/)
    await expect(joinDevice({ storage: await tempdir('fifth'), keyPair: HyperDHT.keyPair(), code: 'not a code' })).rejects.toThrow(/not a pai pairing code/)
    expect(code).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/)
  }, 90_000)

  it('sets up what serves its devices before any of them connects', async () => {
    const storage = await tempdir('desk')
    const keys = await createIdentity({ storage, keyPair: await loadKeyPair(storage), name: 'desk' })
    const first = new Pai({ storage, keys, bootstrap: bootstrap() })
    await first.ready()
    later(async () => { await first.close() })
    const p = await phone(first)
    await waitFor(() => p.ownDevices().includes(first.device), 20_000, 'connected')
    await first.close()
    await waitFor(() => p.ownDevices().length === 0, 20_000, 'gone')

    // Back, and slow to set up: the phone asks as soon as it connects.
    const asked = new Promise<unknown>((resolve, reject) => {
      const ask = (): void => {
        if (!p.ownDevices().includes(first.device)) return
        p.off('change', ask)
        p.requestOwn(first.device, 'test/Hi', {}).then(resolve, reject)
      }
      p.on('change', ask)
    })
    asked.catch(() => {})
    const again = new Pai({ storage, keys, bootstrap: bootstrap() })
    later(async () => { await again.close() })
    await again.ready(async () => {
      await p.refresh()
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(p.ownDevices()).toEqual([])
      again.addService({ serves: (m) => m === 'test/Hi', serve: async () => 'hi' })
    })
    await p.refresh()
    expect(await asked).toBe('hi')
  }, 90_000)

  it('lets in only devices its identity lists', async () => {
    const { pai: desk, keys } = await computer()
    // Another identity on the same network: never connected.
    const { pai: stranger } = await computer('stranger')
    // Someone with the identity's keys whom it never added: proves the
    // identity, but isn't let in.
    const thief = await start(await tempdir('thief'), keys)
    const p = await phone(desk)
    await waitFor(() => desk.ownDevices().includes(p.device), 20_000)
    await new Promise((resolve) => setTimeout(resolve, 2000))
    expect(desk.ownDevices()).toEqual([p.device])
    expect(stranger.ownDevices()).toEqual([])
    // The thief's copy of the list names the computer, but the computer
    // never answers it.
    const asked = thief.ownDevices().includes(desk.device) ? thief.requestOwn(desk.device, 'pai/host/Info').then(() => 'answered', () => 'refused') : Promise.resolve('refused')
    expect(await Promise.race([asked, new Promise((resolve) => setTimeout(() => { resolve('no answer') }, 2000))])).not.toBe('answered')
  }, 90_000)

  it('cuts off a removed device, and a phone can leave', async () => {
    const { pai: desk } = await computer()
    const p = await phone(desk, 'old-phone')
    const q = await phone(desk, 'new-phone')
    await waitFor(() => desk.ownDevices().length === 2, 20_000, 'two phones')

    // Removed from the computer: dropped there, and it knows.
    await expect(desk.removeDevice(desk.device)).rejects.toThrow(/device you're on/)
    await desk.removeDevice(p.device)
    await waitFor(() => !desk.ownDevices().includes(p.device), 10_000, 'p dropped')
    await waitFor(() => p.problem !== null, 20_000, 'p told')
    expect(p.problem).toMatch(/removed/)

    // The other leaves on its own, while the computer runs.
    await waitFor(() => q.ownDevices().includes(desk.device), 20_000)
    await q.leave()
    await waitFor(() => desk.devices().every((d) => d.device !== q.device), 20_000, 'q gone')
    expect(desk.devices().map((d) => d.name)).toEqual(['desk'])
  }, 120_000)
})
