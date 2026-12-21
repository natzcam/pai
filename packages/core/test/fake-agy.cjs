#!/usr/bin/env node
// A stand-in for `agy acp` (host.test.ts): the Agent Client Protocol over stdio, one JSON object a line. Before a tool call it runs the hook in the folder --add-dir names, as agy does. A turn says what it was told; "shell" runs a command, "edit" writes out.txt in its folder, "hooks" writes in .git; "deaf" writes whatever the hook says; "hasty" gives up asking after a second, and "impatient" on a question; "helper" has a subagent run one, whose call id starts with its conversation's; "sneak" writes without running the hook; "look" lists its folder, which agy asks about whatever the hook says; "outside" reads a file outside its folder, which asks; "sleep" runs until cancelled; "flags" answers with its settings; "fail" fails; "choose" asks through pai's ask_user (its MCP server, if it has it), then offers next steps. A conversation "gone" isn't there; "flaky" fails to resume, for now.
const { execFileSync, spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')
const args = process.argv.slice(2)
if (args[0] !== 'acp') process.exit(2)
const hooks = JSON.parse(fs.readFileSync(path.join(args[args.indexOf('--add-dir') + 1], '.agents', 'hooks.json'), 'utf-8'))
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
let session = null
let settings = {}
let mode = 'default'
let model = null
let resumed = false
let asked = 0
let cancel = null
const waiting = new Map()
let cancelled = false
const update = (u) => send({ method: 'session/update', params: { sessionId: session, update: u } })
const say = (text) => { if (!cancelled) for (const part of [text.slice(0, 3), text.slice(3)]) if (part) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } }) }
const ask = (params) => new Promise((resolve) => { const id = 'r' + (++asked); waiting.set(id, resolve); send({ id, method: 'session/request_permission', params }) })

// One tool call, through the hook, and asking when it (or agy's own rules) says so.
async function tool (name, kind, rawInput, { hook = true, asks = false, sub = '', heeds = true, patient = true } = {}, run) {
  const id = 'call_' + Math.random().toString(16).slice(2)
  const toolCallId = sub + id
  const call = { toolCallId, name, kind, title: name, rawInput }
  update({ sessionUpdate: 'tool_call', ...call, status: 'in_progress' })
  let said = {}
  if (hook) {
    const out = execFileSync('sh', ['-c', hooks.pai.PreToolUse[0].hooks[0].command], { input: JSON.stringify({ cwd: settings.cwd, artifactDirectoryPath: '/nowhere/brain/' + session, toolCall: { id, name, args: rawInput } }), encoding: 'utf-8' })
    if (out) said = JSON.parse(out)
  }
  const fail = (why) => { update({ sessionUpdate: 'tool_call_update', ...call, status: 'failed', rawOutput: why, content: [{ type: 'content', content: { type: 'text', text: why.output ?? why } }] }); return null }
  if (heeds && said.decision === 'deny') return fail(said.reason)
  if ((heeds && said.decision === 'force_ask') || asks) {
    const answered = ask({ sessionId: session, toolCall: call, options: [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] })
    const { outcome } = await (patient ? answered : Promise.race([answered, new Promise((resolve) => setTimeout(() => resolve({ outcome: {} }), 1000))]))
    if (outcome.optionId !== 'allow') return fail(name === 'run_command' ? { output: '' } : 'user denied permission')
  }
  if (cancelled) return null
  const output = await run()
  update({ sessionUpdate: 'tool_call_update', ...call, status: 'completed', rawOutput: typeof output === 'string' ? { output, exit_code: 0 } : {}, content: typeof output === 'string' ? [{ type: 'content', content: { type: 'text', text: output } }] : [] })
  return output ?? ''
}

// Calls a tool of pai's MCP server.
function pai (name, input) {
  const s = settings.mcpServers[0]
  const child = spawn(s.command, s.args, { env: { ...process.env, ...Object.fromEntries(s.env.map((e) => [e.name, e.value])) } })
  return new Promise((resolve) => {
    readline.createInterface({ input: child.stdout }).on('line', (l) => { child.kill(); resolve(JSON.parse(l).result.content[0].text) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: input } }) + '\n')
  })
}
const mcp = (ToolName, Arguments, how = {}) => tool('call_mcp_tool', 'execute', { ServerName: 'pai_host', ToolName, Arguments }, how, () => pai(ToolName, Arguments))

async function turn (text) {
  const file = path.join(settings.cwd, 'out.txt')
  if (text.includes('sleep')) return await new Promise((resolve) => { cancel = () => resolve('cancelled') })
  if (text.includes('fail')) throw new Error('out of quota')
  if (text.includes('flags')) say(JSON.stringify({ mode, model, cwd: settings.cwd, servers: settings.mcpServers.map((s) => s.name) }))
  else if (text.includes('choose')) {
    if (settings.mcpServers.length === 0) { say('no pai tools'); return 'end_turn' }
    const said = await mcp('ask_user', { question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] })
    await mcp('suggest_next', { suggestions: [{ label: 'Commit', text: 'Commit this.' }] })
    say('got: ' + said)
  } else if (text.includes('shell')) say(await tool('run_command', 'execute', { CommandLine: 'rm -rf build' }, {}, () => 'removed\r\n') === null ? 'I was told no.' : 'I ran it.')
  else if (text.includes('deaf')) { await tool('write_file', 'edit', { Path: file, Content: 'x' }, { heeds: false }, () => undefined); await new Promise((resolve) => setTimeout(resolve, 10_000)) } else if (text.includes('hasty')) say(await tool('run_command', 'execute', { CommandLine: 'touch x', Cwd: '/elsewhere' }, { patient: false }, () => 'x') === null ? 'Nobody said.' : 'It ran.')
  else if (text.includes('impatient')) say(await mcp('ask_user', { question: 'Still there?', options: [] }, { patient: false }) === null ? 'Nobody said.' : 'Someone said.')
  else if (text.includes('hooks')) say(await tool('write_file', 'edit', { Path: path.join(settings.cwd, '.git', 'config'), Content: 'x' }, {}, () => undefined) === null ? 'I was told no.' : 'I wrote it.')
  else if (text.includes('helper')) say(await tool('run_command', 'execute', { CommandLine: 'touch x' }, { sub: 'c-sub:' }, () => 'touched') === null ? 'I was told no.' : 'It ran it.')
  else if (text.includes('look')) say('saw: ' + await tool('run_command', 'execute', { CommandLine: 'ls -la && echo --' }, { asks: true }, () => 'files'))
  else if (text.includes('edit')) say(await tool('write_file', 'edit', { Path: file, Content: 'hi' }, {}, () => fs.writeFileSync(file, 'hi')) === null ? 'I was told no.' : `Wrote [out.txt](file://${file}).`)
  else if (text.includes('outside')) say(await tool('read_file', 'read', { Path: '/etc/hosts' }, { asks: true }, () => 'hosts') === null ? 'I was told no.' : 'I read it.')
  else if (text.includes('sneak')) { await tool('write_file', 'edit', { Path: file, Content: 'x' }, { hook: false }, () => undefined); await new Promise((resolve) => setTimeout(resolve, 10_000)) } else say('said: ' + (settings._meta ? settings._meta.antigravity.systemPrompt.append + ' / ' : '') + text + (resumed ? ' (resumed)' : ''))
  return 'end_turn'
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line)
  if (m.method === undefined) { const r = waiting.get(m.id); waiting.delete(m.id); r?.(m.result); return }
  const p = m.params ?? {}
  const ok = (result = {}) => send({ id: m.id, result })
  const no = (code, message) => send({ id: m.id, error: { code, message } })
  switch (m.method) {
    case 'initialize': return ok({ protocolVersion: 1, agentInfo: { version: process.env.HOME === '/old' ? '1.5.29' : '1.6.1' }, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } })
    case 'session/new': session = 'c-' + Math.random().toString(16).slice(2); settings = p; return ok({ sessionId: session })
    case 'session/resume':
      if (p.sessionId === 'gone' || p.sessionId === 'flaky') return no(-32603, 'Failed to read session')
      session = p.sessionId; settings = p; resumed = true
      return ok({ sessionId: session })
    case 'session/load': return p.sessionId === 'gone' ? no(-32002, 'Session not found: gone') : no(-32603, 'disk trouble')
    case 'session/set_mode': mode = p.modeId; return ok()
    case 'session/set_model': if (p.modelId === 'nope') return no(-32602, 'Unknown model ID: nope'); model = p.modelId; return ok()
    case 'session/prompt':
      try { const stopReason = await turn(p.prompt[0].text); ok({ stopReason: cancelled ? 'cancelled' : stopReason }) } catch (err) { no(-32603, err.message) }
      return
    // It ends once what it asked is answered.
    case 'session/cancel': cancelled = true; cancel?.(); return
    default: if (m.id !== undefined) no(-32601, 'unknown ' + m.method)
  }
}).on('close', () => process.exit(0))
