// The gate every tool call of an Antigravity agent goes through before it
// runs: a PreToolUse hook (.agents/hooks.json in a folder of the host's,
// which the turn adds with agy's --add-dir, so nothing is written to the
// person's own settings or their project). Antigravity's modes alone let
// edits through; the gate holds an agent to pai's. It answers:
//   allow      it goes ahead (commands that only read)
//   deny       it doesn't (a change, by an agent that may only read)
//   force_ask  Antigravity asks, which reaches the person, whatever the
//              person's own rules or a project's hooks say (for pai's own
//              questions, that's when the person is asked)
//              (logged as "protected" for an edit that asks every time,
//              however much the person always allows)
//   nothing    Antigravity's own rules decide (a read outside the folder
//              asks; an edit in it goes ahead in accept-edits mode)
//
// The gate logs each call with its answer (PAI_GATE_LOG), which the turn
// reads (antigravity.ts): Antigravity may still ask about a command the
// gate allows, and it runs a call whose hook failed, so the turn stops at
// one that isn't in the log. A no from the gate comes with a reason, and
// the agent goes on; a permission request answered no ends its turn. The host writes both files at start.

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PAI_TOOL_NAMES } from './pai-tools.js'

export const GATE_SCRIPT = `// Written by pai host (packages/core/src/host/antigravity-gate.ts). Do not edit.
const fs = require('node:fs')
const path = require('node:path')
const PAI_TOOLS = ${JSON.stringify(PAI_TOOL_NAMES)}
const { PAI_GATE_MODE: mode, PAI_GATE_LOG: log, PAI_GATE_TOOLS: helps } = process.env

// Where a path really is, links followed, whether or not it's there yet
// (null: a link to nowhere, which a write would follow).
function real (p) {
  try { return fs.realpathSync(p) } catch {}
  try { if (fs.lstatSync(p).isSymbolicLink()) return null } catch {}
  const up = path.dirname(p)
  if (up === p) return p
  const dir = real(up)
  return dir === null ? null : path.join(dir, path.basename(p))
}
function inside (p, dir) {
  const [a, b] = [real(p), real(dir)]
  return a !== null && b !== null && (a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep))
}

// A path as Antigravity opens it, or null for one that may lead elsewhere
// than it reads: an address (it decodes file:), a home folder, or a way
// up (through a link, that isn't the folder it was in).
function plain (p, cwd) {
  if (typeof p !== 'string' || typeof cwd !== 'string' || p === '' || /^[a-z][a-z0-9+.-]*:/i.test(p) || p.startsWith('~') || p.includes('\\0') || p.split(/[\\\\/]/).includes('..')) return null
  return path.resolve(cwd, p)
}

// Files that change what runs later: an edit to one always asks.
const GUARDED = ['.git', '.agents', '.agent', '.gemini', '.claude', '.codex', '.vscode']
function guarded (p, cwd) {
  const at = real(p)
  return at === null || inside(at, path.dirname(__dirname)) || path.relative(real(cwd), at).toLowerCase().split(path.sep).some((s) => GUARDED.includes(s))
}

// A command line's commands, each as its words (null: anything a shell
// would expand, redirect, skip or run on the side).
function commands (line) {
  // More than one line: quotes and comments could hide what runs.
  if (/[\\n\\r\\0]/.test(line)) return null
  const out = [[]]
  let word = null
  const end = () => { if (word !== null) out[out.length - 1].push(word); word = null }
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === "'" || c === '"') {
      const close = line.indexOf(c, i + 1)
      if (close < 0) return null
      const text = line.slice(i + 1, close)
      if (c === '"' && /[$\`\\\\!]/.test(text)) return null
      word = (word ?? '') + text
      i = close
    } else if (c === ' ' || c === '\\t') end()
    else if (word === null && /^2>(\\/dev\\/null|&1)(?=[ \\t|;]|$)/.test(line.slice(i))) i += line.slice(i).startsWith('2>&1') ? 3 : 10
    else if (c === ';' || c === '|' || c === '&') {
      if (c === '&' && line[i + 1] !== '&') return null
      if (line[i + 1] === c) i++
      else if (line[i + 1] === '&') return null
      end()
      out.push([])
    } else if (/[$\`\\\\<>(){}!*?[]/.test(c) || (word === null && /[#~=]/.test(c))) return null
    else word = (word ?? '') + c
  }
  end()
  return out.filter((words, i) => words.length > 0 || i < out.length - 1)
}

const READERS = ['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'pwd', 'echo', 'nl', 'cut', 'stat', 'du', 'git']
const GIT_READS = ['status', 'log', 'diff', 'show']
// Options with which these write, run something, follow links out of the
// folder, or read the names of files to read.
const GREP = /^-[^-]*[RSf]|^--d/
const NOT = {
  ls: /^-[^-]*L|^--de/,
  wc: /^--f/,
  grep: GREP,
  egrep: GREP,
  fgrep: GREP,
  rg: /^-[^-]*[Lzf]|^--(pre|host|fo|se)/,
  find: /^-(exec|ok|delete|fprint|fls|follow|files0|[HLP]*[HL])/,
  du: /^-[^-]*[DHLX]|^--(de|files)/,
  stat: /^-[^-]*L|^--de/,
  git: /^-O|^--(o|ext|text)/
}
// What a command may be given besides what it runs, without mattering.
const NOTES = ['CommandLine', 'WaitMsBeforeAsync', 'NotificationTimeoutSeconds', 'toolSummary', 'toolAction']

// Whether a command only reads, and only in \`cwd\`.
function reads (args, cwd) {
  // Anything else it's given (another folder, no sandbox) matters.
  if (typeof cwd !== 'string' || Object.keys(args).some((k) => !NOTES.includes(k) && args[k] && !(k === 'Cwd' && real(String(args.Cwd)) === real(cwd)))) return false
  const list = typeof args.CommandLine === 'string' ? commands(args.CommandLine) : null
  if (list === null || list.length === 0) return false
  return list.every((words) => {
    const [cmd, ...rest] = words
    if (!READERS.includes(cmd)) return false
    // git in a repository's subfolder shows all of it, and it takes a folder
    // with a HEAD for a repository, whose config, which the agent may have
    // written, can name commands to run.
    if (cmd === 'git' && (!GIT_READS.includes(rest[0]) || !fs.existsSync(path.join(cwd, '.git')) || fs.existsSync(path.join(cwd, 'HEAD')))) return false
    return rest.every((text) => {
      if (cmd === 'echo') return true
      if (NOT[cmd]?.test(text)) return false
      const at = text.startsWith('-') ? text.indexOf('=') : -1
      if (text.startsWith('-') && at < 0) return !text.includes('/')
      const value = text.slice(at + 1)
      const file = value === '' ? cwd : plain(value, cwd)
      return file !== null && inside(file, cwd)
    })
  })
}

// Whether an agent that may only read may read this file: one in its
// folder, or Antigravity's own (its notes, its skills, what a tool takes).
function readable (file, e) {
  const at = plain(file, e.cwd)
  if (at === null) return false
  const notes = typeof e.artifactDirectoryPath === 'string' ? e.artifactDirectoryPath : ''
  const own = notes ? path.dirname(path.dirname(notes)) : ''
  return inside(at, e.cwd) || (notes !== '' && [notes, path.join(own, 'mcp'), path.join(own, 'builtin')].some((d) => inside(at, d)))
}

function decide (call, e) {
  const { name } = call
  const args = call.args ?? {}
  if (name === 'call_mcp_tool' && args.ServerName === 'pai_host' && PAI_TOOLS.includes(args.ToolName)) {
    // Those that wait for the person do it while Antigravity asks: a tool
    // has only minutes to answer, a permission request as long as it takes.
    return args.ToolName === 'suggest_next' ? { decision: 'allow' } : { decision: 'force_ask', reason: 'pai asks the person' }
  }
  if (name === 'ask_question' && helps === '1') return { decision: 'deny', reason: 'Ask with the ask_user tool of the pai_host MCP server instead: the person is on their phone.' }
  // What asks nobody is refused here, with why.
  if (name === 'read_file' && mode === 'read' && !readable(args.Path, e)) return { decision: 'deny', reason: 'This agent may only read in its folder, ' + e.cwd }
  if (name === 'read_file' || name === 'update_steps' || name === 'ask_question') return null
  if (name === 'run_command' && reads(args, e.cwd)) return { decision: 'allow' }
  // Looking at a task it runs already, or stopping it; not typing into it.
  if (name === 'manage_task' && !args.Input) return null
  if (mode === 'read') return { decision: 'deny', reason: 'This agent may only read, in its folder. For that it has read_file, and plain ' + READERS.join(', ') + ' (git: ' + GIT_READS.join(', ') + ') commands with no redirects or substitutions.' }
  // A subagent and its agent talking: what either does comes through here.
  if (name === 'search_web' || name === 'send_message') return null
  if (name === 'write_file' || name === 'edit_file') {
    const at = plain(args.Path, e.cwd)
    // Its own notes (a plan, a report), kept with its conversation.
    if (at !== null && typeof e.artifactDirectoryPath === 'string' && e.artifactDirectoryPath && inside(at, e.artifactDirectoryPath)) return null
    if (at === null || !inside(at, e.cwd) || guarded(at, e.cwd)) { note = 'protected'; return { decision: 'force_ask', reason: 'pai asks the person' } }
    if (mode === 'edits') return null
  }
  return { decision: 'force_ask', reason: 'pai asks the person' }
}

let said
let note
let id = ''
try {
  const e = JSON.parse(fs.readFileSync(0, 'utf-8'))
  id = String(e.toolCall?.id ?? '')
  said = decide(e.toolCall ?? {}, e)
} catch {
  said = { decision: mode === 'read' ? 'deny' : 'force_ask', reason: 'pai could not read this call' }
}
// The answer first: a log that can't be written mustn't lose a no.
if (said !== null) fs.writeSync(1, JSON.stringify(said))
try { if (log && id) fs.appendFileSync(log, id + ' ' + (note ?? said?.decision ?? 'none') + '\\n') } catch {}
`

// Writes the gate into `dir`, for agy's --add-dir.
export async function writeGate (dir: string): Promise<void> {
  await mkdir(join(dir, '.agents'), { recursive: true })
  const script = join(dir, 'gate.cjs')
  await writeFile(script, GATE_SCRIPT)
  const command = [process.execPath, script].map((s) => `'${s.replaceAll('\'', '\'\\\'\'')}'`).join(' ')
  await writeFile(join(dir, '.agents', 'hooks.json'), JSON.stringify({ pai: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: 30 }] }] } }, null, 2))
}
