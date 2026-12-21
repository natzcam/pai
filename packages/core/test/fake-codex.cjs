#!/usr/bin/env node
// A stand-in for `codex app-server` (host.test.ts): its JSON-RPC over stdio, one JSON object a line, no "jsonrpc" field. A turn says what it was told; "shell" asks to run a command and waits for the answer; "sleep" runs until interrupted; "flags" answers with the thread's settings; "fail" fails; "wonder" asks only Codex's own question; "choose" asks through pai's ask_user (a dynamic tool, if the thread has it) and Codex's own question, then offers next steps. A thread id "gone" can't be resumed; "flaky" fails to, for now.
const readline = require('node:readline')
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
const note = (method, params) => send({ method, params })
let thread = null
let settings = {}
let resumed = false
let asked = 0
const waiting = new Map()
let interrupt = null
const say = (turnId, text) => {
  note('item/started', { threadId: thread, turnId, item: { type: 'agentMessage', id: 'm-' + turnId, text: '' } })
  for (const part of [text.slice(0, 3), text.slice(3)]) if (part) note('item/agentMessage/delta', { threadId: thread, turnId, itemId: 'm-' + turnId, delta: part })
  note('item/completed', { threadId: thread, turnId, item: { type: 'agentMessage', id: 'm-' + turnId, text } })
}
const done = (turnId, status = 'completed', error = null) => note('turn/completed', { threadId: thread, turn: { id: turnId, items: [], status, error } })
const ask = (method, params) => new Promise((resolve) => { const id = 'r' + (++asked); waiting.set(id, resolve); send({ id, method, params }) })

async function turn (turnId, text) {
  note('turn/started', { threadId: thread, turn: { id: turnId, status: 'inProgress' } })
  if (text.includes('sleep')) { interrupt = () => done(turnId, 'interrupted'); return }
  if (text.includes('fail')) { note('error', { error: { message: 'out of credits' }, willRetry: false }); return done(turnId, 'failed', { message: 'out of credits' }) }
  if (text.includes('flags')) { say(turnId, JSON.stringify(settings)); return done(turnId) }
  if (text.includes('choose')) {
    // A resumed thread keeps the tools it started with.
    if (!resumed && !settings.dynamicTools?.some((t) => t.name === 'ask_user')) { say(turnId, 'no pai tools'); return done(turnId) }
    const r = await ask('item/tool/call', { threadId: thread, turnId, callId: 'k1', tool: 'ask_user', arguments: { question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] } })
    const own = await ask('item/tool/requestUserInput', { threadId: thread, turnId, itemId: 'i1', questions: [{ id: 'q', header: 'Color', question: 'Pick one', options: [{ label: 'Red', description: 'warm' }], isOther: true }, { id: 'k', header: 'Key', question: 'Your API key', isSecret: true }] })
    await ask('item/tool/call', { threadId: thread, turnId, callId: 'k2', tool: 'suggest_next', arguments: { suggestions: [{ label: 'Commit', text: 'Commit this.' }] } })
    say(turnId, 'got: ' + r.contentItems[0].text + ' / ' + own.answers.q.answers.join(',') + ' / key: ' + own.answers.k.answers.length)
    return done(turnId)
  }
  if (text.includes('wonder')) {
    const own = await ask('item/tool/requestUserInput', { threadId: thread, turnId, itemId: 'i2', questions: [{ id: 'q', header: 'Color', question: 'Pick one', options: [{ label: 'Red', description: 'warm' }] }] })
    say(turnId, 'heard: ' + own.answers.q.answers.length)
    return done(turnId)
  }
  if (text.includes('shell')) {
    const item = { type: 'commandExecution', id: 'c-' + turnId, command: 'rm -rf build', cwd: settings.cwd, status: 'inProgress', aggregatedOutput: null, exitCode: null }
    note('item/started', { threadId: thread, turnId, item })
    const { decision } = await ask('item/commandExecution/requestApproval', { threadId: thread, turnId, itemId: item.id, command: item.command, cwd: item.cwd })
    const ran = decision === 'accept'
    note('item/completed', { threadId: thread, turnId, item: { ...item, status: ran ? 'completed' : 'declined', aggregatedOutput: ran ? 'removed' : '', exitCode: ran ? 0 : null } })
    say(turnId, ran ? 'I ran it.' : 'I was told no.')
    return done(turnId)
  }
  say(turnId, 'said: ' + (settings.developerInstructions ? settings.developerInstructions + ' / ' : '') + text + (resumed ? ' (resumed)' : ''))
  done(turnId)
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === undefined) { const r = waiting.get(m.id); waiting.delete(m.id); r?.(m.result); return }
  const p = m.params ?? {}
  switch (m.method) {
    case 'initialize': return send({ id: m.id, result: { userAgent: 'fake' } })
    case 'initialized': return
    case 'thread/start': thread = 't-' + Math.random().toString(16).slice(2); settings = p; return send({ id: m.id, result: { thread: { id: thread } } })
    case 'thread/resume':
      if (p.threadId === 'gone') return send({ id: m.id, error: { code: -32600, message: 'no rollout found' } })
      if (p.threadId === 'flaky') return send({ id: m.id, error: { code: -32603, message: 'stream disconnected' } })
      thread = p.threadId; settings = p; resumed = true
      return send({ id: m.id, result: { thread: { id: thread } } })
    case 'turn/start': {
      const turnId = 'u' + Math.random().toString(16).slice(2)
      send({ id: m.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
      void turn(turnId, p.input?.[0]?.text ?? '')
      return
    }
    case 'turn/interrupt': send({ id: m.id, result: {} }); interrupt?.(); return
    default: send({ id: m.id, error: { code: -32601, message: 'unknown ' + m.method } })
  }
})
