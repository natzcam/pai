import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Host } from '../../pai/src/host/host.js'
import { createIdentity } from '../../pai/src/identity.js'
import { Pai } from '../../pai/src/node.js'
import { loadKeyPair } from '../../pai/src/store/key-file.js'
import { useTestnet, waitFor } from '../../pai/test/helpers.js'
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
    const host = new Host({ storage, roots: [root], name: 'desk' })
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
      expect(found).toMatchObject({ device: pai.device, name: 'desk', info: { name: 'desk', roots: [expect.any(String)] } })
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

  it('refuses damaged keys', () => {
    expect(() => new PhoneNode({ dir: '/tmp/x', secrets: { pai: 'phone/1', name: 'x', secretKey: 'zz', identity: '', secret: '' } })).toThrow(/damaged/)
  })
})
