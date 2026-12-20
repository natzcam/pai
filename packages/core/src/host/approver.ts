// The permission prompt tool a host's Claude Code agents ask (claude
// --permission-prompt-tool): a tiny stdio MCP server, run by claude itself,
// that hands each request to the host over a local socket and waits for
// the person's answer, however long that takes. The host writes it to a
// file at start (approverFile), so the same script runs from source and
// from the build.

export const APPROVER_TOOL = 'mcp__pai_host__approve'

export const APPROVER_SCRIPT = `// Written by pai host (packages/core/src/host/approver.ts). Do not edit.
const net = require('node:net')
const readline = require('node:readline')
const [socket, token] = [process.env.PAI_HOST_SOCKET, process.env.PAI_HOST_TOKEN]
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const ask = (args) => new Promise((resolve) => {
  const conn = net.connect(socket)
  let buf = ''
  const done = (verdict) => { conn.destroy(); resolve(verdict) }
  conn.on('connect', () => conn.write(JSON.stringify({ token, tool: args.tool_name, input: args.input, toolUseId: args.tool_use_id }) + '\\n'))
  conn.setEncoding('utf-8')
  conn.on('data', (s) => {
    buf += s
    const nl = buf.indexOf('\\n')
    if (nl >= 0) { try { done(JSON.parse(buf.slice(0, nl))) } catch { done({ behavior: 'deny', message: 'The host sent a bad answer' }) } }
  })
  conn.on('error', () => done({ behavior: 'deny', message: 'The pai host is not answering' }))
  conn.on('close', () => done({ behavior: 'deny', message: 'The pai host went away' }))
})
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'pai_host', version: '1' } } })
  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'approve', description: 'Asks the person, on their phone, whether a tool call may run', inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name', 'input'] } }] } })
  else if (m.method === 'tools/call') {
    const verdict = await ask(m.params?.arguments ?? {})
    send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(verdict) }] } })
  } else if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, result: {} })
})
`
