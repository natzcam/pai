// The pai_host MCP server a host's Claude Code and Antigravity agents run
// (claude --mcp-config, agy acp's session/new): a tiny stdio server
// that hands each call to the host over a local socket and waits for the
// answer, however long that takes.
// Its tools: `approve`, Claude Code's permission prompt tool (claude
// --permission-prompt-tool), and, when PAI_HOST_TOOLS is set, pai's own
// (pai-tools.ts). The host writes it to a file at start (approver.cjs),
// so the same script runs from source and from the build.

import { PAI_TOOLS } from './pai-tools.js'

export const APPROVER_TOOL = 'mcp__pai_host__approve'
export const PAI_MCP_TOOLS = PAI_TOOLS.map((t) => `mcp__pai_host__${t.name}`)

export const APPROVER_SCRIPT = `// Written by pai host (packages/core/src/host/approver.ts). Do not edit.
const net = require('node:net')
const readline = require('node:readline')
const [socket, token] = [process.env.PAI_HOST_SOCKET, process.env.PAI_HOST_TOKEN]
const APPROVE = { name: 'approve', description: 'Asks the person, on their phone, whether a tool call may run', inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name', 'input'] } }
const TOOLS = [APPROVE, ...(process.env.PAI_HOST_TOOLS === '1' ? ${JSON.stringify(PAI_TOOLS)} : [])]
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
// One request to the host, and its one-line answer (\`fail\` if it goes away).
const host = (req, fail) => new Promise((resolve) => {
  const conn = net.connect(socket)
  let buf = ''
  const done = (answer) => { conn.destroy(); resolve(answer) }
  conn.on('connect', () => conn.write(JSON.stringify({ token, ...req }) + '\\n'))
  conn.setEncoding('utf-8')
  conn.on('data', (s) => {
    buf += s
    const nl = buf.indexOf('\\n')
    if (nl >= 0) { try { done(JSON.parse(buf.slice(0, nl))) } catch { done(fail('The host sent a bad answer')) } }
  })
  conn.on('error', () => done(fail('The pai host is not answering')))
  conn.on('close', () => done(fail('The pai host went away')))
})
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'pai_host', version: '1' } } })
  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: TOOLS } })
  else if (m.method === 'tools/call') {
    const name = m.params?.name
    const args = m.params?.arguments ?? {}
    if (name === 'approve') {
      const verdict = await host({ tool: args.tool_name, input: args.input, toolUseId: args.tool_use_id }, (message) => ({ behavior: 'deny', message }))
      send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(verdict) }] } })
    } else if (TOOLS.some((t) => t.name === name)) {
      const r = await host({ call: name, args }, (text) => ({ ok: false, text }))
      send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: String(r.text ?? '') }], isError: r.ok !== true } })
    } else send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'No such tool' } })
  } else if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, result: {} })
})
`
