import Autobase from 'autobase'
import type Corestore from 'corestore'
import type Hyperbee from 'hyperbee'
import { Replica, hex, viewMark } from '../util/replica.js'
import { apply, readMessages, readWork } from './state.js'
import type { Message, Work, WorkOp } from './state.js'

// One replica of an identity's work base (work/state.ts): its groups,
// workflows, runs and jobs. Emits 'change' when that state moves.
export class WorkBase extends Replica {
  protected override readonly what = 'its identity\'s groups and workflows'
  state: Work = { groups: [], flows: [], runs: [], jobs: [], writers: {}, signers: [] }
  #mark = ''
  #greeting: Promise<void> | null = null

  // `encryptionKey` keeps what's in it private to the identity's devices
  // even where its blocks are stored.
  constructor (store: Corestore, key: Uint8Array | null, namespace: string, encryptionKey: Uint8Array) {
    super(store, namespace, key, { apply, encryptionKey })
  }

  // A new work base with `device` as its first writer; returns its key.
  // It's made in the namespace `CREATED`, the one this device's own base
  // lives in if its key is the one the identity names.
  static async create (store: Corestore, device: string, encryptionKey: Uint8Array): Promise<Uint8Array> {
    const base = new WorkBase(store, null, CREATED, encryptionKey)
    try {
      await base.ready()
      await base.appendOp({ type: 'init', device })
      return Buffer.from(base.base.key)
    } finally {
      await base.close()
    }
  }

  // Where in `store` the work base `key` lives on this device: where it
  // was made, if this device made it, or else a namespace of its own.
  static async namespaceFor (store: Corestore, key: Uint8Array): Promise<string> {
    const made = await Autobase.getLocalKey(store.namespace(CREATED))
    return hex(made) === hex(key) ? CREATED : `work:${hex(key)}`
  }

  // As a device of the identity that writes here.
  async append (op: Exclude<WorkOp, { type: 'init' | 'hello' }>): Promise<void> {
    if (!this.writable) throw new Error('This device can\'t write to its identity\'s work yet (still syncing?)')
    await this.appendOp(op)
  }

  // Signs once it can write and doesn't yet (see devices/base.ts).
  async hello (): Promise<void> {
    if (this.#greeting) return await this.#greeting
    const me = hex(this.writerKey)
    if (!this.writable || this.state.signers.includes(me) || this.state.writers[me] === undefined) return
    this.#greeting = this.appendOp({ type: 'hello' }).finally(() => { this.#greeting = null })
    await this.#greeting
  }

  async messages (group: string, after?: number, limit?: number): Promise<Message[]> {
    const view = this.base.view
    await view.ready()
    return await readMessages(view, group, after, limit)
  }

  protected async read (view: Hyperbee): Promise<boolean> {
    const mark = viewMark(view)
    if (mark === this.#mark) return false
    this.state = await readWork(view)
    this.#mark = mark
    return true
  }
}

const CREATED = 'work'
