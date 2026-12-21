// What this computer has for pai to run: the harnesses it drives (Claude
// Code, Codex, Antigravity), local model servers (Ollama, LM Studio, and any other
// OpenAI-compatible server at the usual ports), and the well-known coding
// agents pai has no driver for yet, so `pai init` can say what the phone
// will be able to start here.

import { LOCAL_SERVERS, localServers, onPath } from '@pai/core'

export interface Found {
  name: string
  // Whether the phone can start agents with it now.
  ready: boolean
  // What was found, or what to do to have it.
  detail: string
}

export interface Detected {
  harnesses: Found[]
  // Coding agents on the PATH that pai can't drive yet.
  unsupported: string[]
}

// Commands of coding agents pai has no driver for.
const UNSUPPORTED = [
  { name: 'Gemini CLI', bin: 'gemini' },
  { name: 'opencode', bin: 'opencode' },
  { name: 'Aider', bin: 'aider' },
  { name: 'Cursor CLI', bin: 'cursor-agent' },
  { name: 'GitHub Copilot CLI', bin: 'copilot' },
  { name: 'Qwen Code', bin: 'qwen' },
  { name: 'Crush', bin: 'crush' }
]

// Other OpenAI-compatible servers, at their usual ports: shown only when
// up, and the phone needs their address (it lists only LOCAL_SERVERS').
// Anything at these ports with a /v1/models looks like one.
const OTHER_SERVERS = [
  { name: 'llama.cpp server', url: 'http://127.0.0.1:8080/v1' },
  { name: 'vLLM', url: 'http://127.0.0.1:8000/v1' }
]

export async function detect (path: string | undefined): Promise<Detected> {
  const has = async (bin: string): Promise<boolean> => await onPath(bin, path)
  const [claude, codex, agy, ollama, lms, servers, unsupported] = await Promise.all([
    has('claude'),
    has('codex'),
    has('agy'),
    has('ollama'),
    has('lms'),
    localServers(OTHER_SERVERS.map((s) => s.url)),
    Promise.all(UNSUPPORTED.map(async (u) => await has(u.bin) ? [u.name] : [])).then((l) => l.flat())
  ])
  const server = (url: string): { up: boolean, models: string[] } => servers.find((s) => s.url === url) ?? { up: false, models: [] }
  const models = (s: { models: string[] }): string => s.models.length === 0 ? 'running, no models yet' : `running, ${s.models.length} model${s.models.length === 1 ? '' : 's'}`
  const known = (name: string): { up: boolean, models: string[] } => server(LOCAL_SERVERS.find((s) => s.name === name)!.url)
  const ollamaServer = known('Ollama')
  const lmServer = known('LM Studio')
  const harnesses: Found[] = [
    { name: 'Claude Code', ready: claude, detail: claude ? 'claude' : 'not found (https://docs.claude.com/en/docs/claude-code)' },
    { name: 'Codex', ready: codex, detail: codex ? 'codex' : 'not found (https://github.com/openai/codex)' },
    { name: 'Antigravity', ready: agy, detail: agy ? 'agy' : 'not found (https://antigravity.google/docs/cli)' },
    { name: 'Ollama', ready: ollamaServer.up, detail: ollamaServer.up ? models(ollamaServer) : ollama ? 'installed, not running (ollama serve)' : 'not found (https://ollama.com)' },
    { name: 'LM Studio', ready: lmServer.up, detail: lmServer.up ? models(lmServer) : lms ? 'installed, server not running (lms server start)' : 'not found (https://lmstudio.ai)' },
    ...OTHER_SERVERS.flatMap((o) => {
      const s = server(o.url)
      return s.up ? [{ name: o.name, ready: true, detail: `${models(s)}: in the app, give it ${o.url}` }] : []
    })
  ]
  return { harnesses, unsupported }
}

export function describe ({ harnesses, unsupported }: Detected): string {
  const width = Math.max(...harnesses.map((h) => h.name.length))
  let s = 'Agents this computer can run for your phone:\n'
  for (const h of harnesses) s += `  ${h.ready ? '✓' : '·'} ${h.name.padEnd(width)}  ${h.detail}\n`
  if (unsupported.length) s += `Also here, not supported by pai yet: ${unsupported.join(', ')}\n`
  if (!harnesses.some((h) => h.ready)) s += 'None yet: install one (each uses its own login), and the phone can start it once pai daemon is running.\n'
  return s
}
