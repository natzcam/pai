// The shapes pai's worklet sends (packages/worklet/src/node.ts), as far as
// the app reads them.

export interface Status {
  joined: boolean
  running: boolean
  name: string | null
  identity: string | null
  device: string | null
  // Your identity's devices (computers and phones), and which are
  // connected now.
  devices: Array<{ device: string, name: string | null, connected: boolean }>
  peers: number
  problem: string | null
}

export interface PhoneSecrets { pai: 'phone/1', name: string, secretKey: string, identity: string, secret: string }
