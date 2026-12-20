import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet'
import { afterAll, afterEach, beforeAll } from 'vitest'

// Registers a HyperDHT testnet for the current test file, with temp
// folders and other things to undo after each test.
export function useTestnet () {
  let testnet: Awaited<ReturnType<typeof createTestnet>>
  const cleanup: Array<() => Promise<unknown>> = []

  beforeAll(async () => { testnet = await createTestnet(3) })
  afterAll(async () => { await testnet.destroy() })
  afterEach(async () => {
    while (cleanup.length) await cleanup.pop()!().catch(() => {})
  })

  async function tempdir (name: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), `pai-${name}-`))
    cleanup.push(async () => { await rm(dir, { recursive: true, force: true }) })
    return dir
  }

  // The testnet's DHT bootstrap nodes.
  const bootstrap = (): Array<{ host: string, port: number }> => testnet.bootstrap

  const later = (fn: () => Promise<unknown>): void => { cleanup.push(fn) }

  return { tempdir, bootstrap, later }
}

// Polls until fn returns truthy, or fails after `timeout` ms.
export async function waitFor (fn: () => unknown, timeout = 15_000, label = 'condition'): Promise<void> {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    if (await fn()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`Timed out waiting for ${label}`)
}
