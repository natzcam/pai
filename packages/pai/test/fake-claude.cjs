#!/usr/bin/env node
// A stand-in for claude -p (host.test.ts, apps/mobile/scripts/e2e-agents.mjs): it streams what the real one does. A prompt with "bash" asks for permission the way Claude Code does, through the --permission-prompt-tool's MCP server from --mcp-config (the host's real approver), and says what it was told. "sleep" runs until stopped; "write" writes a file; "flags" answers with its arguments.
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const args = process.argv.slice(2)
const flag = (f) => args.includes(f) ? args[args.indexOf(f) + 1] : null
const resume = flag('--resume')
let prompt = ''
process.stdin.on('data', (d) => { prompt += d })
process.stdin.on('end', async () => {
  const session = resume ?? 's-' + Math.random().toString(16).slice(2)
  const out = (e) => process.stdout.write(JSON.stringify({ ...e, session_id: session }) + '\n')
  const say = (text) => { out({ type: 'stream_event', event: { type: 'message_start' } }); out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } }) }
  out({ type: 'system', subtype: 'init' })
  if (prompt.includes('sleep')) return setTimeout(() => {}, 60000)
  if (prompt.includes('flags')) { say(args.join(' ')); out({ type: 'result', subtype: 'success', result: args.join(' '), total_cost_usd: 0.01 }); return }
  if (prompt.includes('pai-flow')) {
    // A workflow asked for: a bad one first if told to write it badly
    // (until told what to fix), and whether the guide came with the ask.
    const step = prompt.includes('badly') && !prompt.includes('Fix these') ? { name: 'a', to: null, text: '{{input}}', depends: ['x'] } : { name: 'a', to: null, text: '{{input}}' }
    const guided = prompt.includes('# Writing a pai workflow') ? 'guided' : 'reminded'
    say(`${guided}. Here it is:\n\n\`\`\`pai-flow\n${JSON.stringify({ name: 'w', steps: [step] })}\n\`\`\`\n`)
    out({ type: 'result', subtype: 'success', result: 'ok', total_cost_usd: 0.01 })
    return
  }
  if (prompt.includes('write')) fs.writeFileSync('made.txt', 'hello\n')
  if (prompt.includes('bash')) {
    const input = { command: 'rm -rf build' }
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input }] } })
    const server = JSON.parse(fs.readFileSync(flag('--mcp-config'), 'utf-8')).mcpServers.pai_host
    const mcp = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'inherit'] })
    let buf = ''
    const verdict = await new Promise((resolve) => {
      mcp.stdout.on('data', (d) => {
        buf += d
        for (const line of buf.split('\n').slice(0, -1)) { const m = JSON.parse(line); if (m.id === 2) resolve(JSON.parse(m.result.content[0].text)) }
        buf = buf.slice(buf.lastIndexOf('\n') + 1)
      })
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n')
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'Bash', input, tool_use_id: 'tu1' } } }) + '\n')
    })
    mcp.kill()
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: verdict.behavior === 'allow' ? 'removed' : verdict.message, is_error: verdict.behavior !== 'allow' } ] } })
    say(verdict.behavior === 'allow' ? 'I ran it.' : 'I was told no: ' + verdict.message)
  } else say('said: ' + prompt + (resume ? ' (resumed)' : ''))
  out({ type: 'result', subtype: 'success', result: 'ok', total_cost_usd: 0.02 })
})
