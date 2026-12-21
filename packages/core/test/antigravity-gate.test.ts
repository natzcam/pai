import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { writeGate } from '../src/host/antigravity-gate.js'

describe('the gate an Antigravity agent\'s tool calls go through', () => {
  let root: string
  let cwd: string
  let gate: string
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'pai-gate-')))
    cwd = join(root, 'work')
    // A folder whose name a shell would trip on.
    gate = join(root, 'it\'s here', 'antigravity')
    await mkdir(join(cwd, 'src'), { recursive: true })
    await mkdir(join(cwd, '.git'))
    await writeFile(join(cwd, 'a.txt'), 'hi')
    await writeFile(join(root, 'secret'), 'x')
    await symlink(join(root, 'secret'), join(cwd, 'link'))
    await mkdir(join(root, 'far', 'dir'), { recursive: true })
    await symlink(join(root, 'far', 'dir'), join(cwd, 'updir'))
    await symlink(join(root, 'not-there'), join(cwd, 'dangling'))
    await writeGate(gate)
  })
  afterAll(async () => { await rm(root, { recursive: true, force: true }) })

  async function ask (mode: string, name: string, args: object, env: Record<string, string> = {}, at = cwd): Promise<string> {
    const { PreToolUse } = (JSON.parse(await readFile(join(gate, '.agents', 'hooks.json'), 'utf-8')) as any).pai
    const r = spawnSync('sh', ['-c', PreToolUse[0].hooks[0].command], { input: JSON.stringify({ cwd: at, artifactDirectoryPath: join(root, 'app', 'brain', 'c1'), toolCall: { id: 'c1', name, args } }), encoding: 'utf-8', env: { PAI_GATE_MODE: mode, ...env } })
    expect(r.stderr).toBe('')
    return r.stdout ? JSON.parse(r.stdout).decision : 'none'
  }
  const run = async (mode: string, CommandLine: string): Promise<string> => await ask(mode, 'run_command', { CommandLine })

  it('lets commands through only when they just read, in its folder', async () => {
    const fine = ['ls -la', 'cat a.txt', 'grep -rn "one two" . | head -n 5', 'ls && echo "---" && wc -l a.txt', 'cat a.txt 2>/dev/null', 'grep x a.txt 2>&1 | wc -l', 'git status', 'git diff HEAD~1 -- src', 'find . -name \'*.ts\'', 'echo a=b', 'rg -n one src', 'grep -rn --include=\'*.ts\' x .']
    const not = ['rm a.txt', 'touch b', 'cat a.txt > b', 'cat a.txt >> b', 'ls; rm a.txt', 'ls & rm a.txt', 'ls\nrm a.txt', 'echo $(rm a.txt)', 'echo `rm a.txt`', 'echo "$(rm a.txt)"', 'cat ../secret', `cat ${join(root, 'secret')}`, 'cat ~/.ssh/id', 'cat link', 'cat dangling', 'cat *', 'find . -delete', 'find . -exec rm {} +', 'find . -name x -fprint b', 'rg --pre ./x y', 'rg --pre=./x y', 'git push', 'git', 'git -c core.pager=x log', 'git diff --output=b', 'git diff --ext-diff', 'grep -f/etc/passwd x', 'wc --files0-from=/etc/passwd', 'X=1 ls', 'ls |& cat', 'cat <(ls)', 'sort -o b a.txt', 'cat \'a', 'echo hi !!', '', 'echo # \'\nrm -rf src #\'', 'echo "a\nb"', 'ls # x', 'cat updir/../secret', 'cat src/../a.txt', 'grep -R x .', 'grep -nR x .', 'grep -rS x .', 'grep -flink a.txt', 'rg -flink .', 'du -Xlink', 'git diff -Olink', 'rg -L x', 'rg --follow x', 'find -L .', 'find . -follow', 'du -L', 'ls -L', 'echo /home/*', 'echo ~/x', 'ls src/*.ts', 'wc --files0-from=a.txt', 'cat file:///etc/passwd']
    const said = await Promise.all([...fine, ...not].map(async (c) => [c, await run('read', c)] as const))
    expect(said.filter(([, d]) => d === 'allow').map(([c]) => c)).toEqual(fine)
    expect(new Set(said.slice(fine.length).map(([, d]) => d))).toEqual(new Set(['deny']))
    expect(await run('ask', 'ls')).toBe('allow')
    expect(await run('ask', 'rm a.txt')).toBe('force_ask')
    expect(await run('edits', 'touch b')).toBe('force_ask')
    expect(await ask('ask', 'run_command', { CommandLine: 'ls', IsDaemon: true })).toBe('force_ask')
    expect(await ask('read', 'run_command', { CommandLine: 'cat id', Cwd: '/etc' })).toBe('deny')
    expect(await ask('read', 'run_command', { CommandLine: 'ls', Cwd: cwd })).toBe('allow')
    expect(await ask('read', 'manage_task', { Action: 'status' })).toBe('none')
    expect(await ask('ask', 'run_command', { CommandLine: 'ls', BypassSandbox: true })).toBe('force_ask')
    // A folder git would take for a repository, config and all.
    await writeFile(join(cwd, 'HEAD'), 'ref: refs/heads/main')
    expect(await run('ask', 'git status')).toBe('force_ask')
    await rm(join(cwd, 'HEAD'))
    // One in a repository's subfolder would see all of it.
    expect(await ask('read', 'run_command', { CommandLine: 'git log -p' }, {}, join(cwd, 'src'))).toBe('deny')
  }, 60_000)

  it('holds edits to the mode', async () => {
    const edit = async (mode: string, p: string): Promise<string> => await ask(mode, 'write_file', { Path: p, Content: '' })
    expect(await edit('ask', join(cwd, 'b'))).toBe('force_ask')
    expect(await edit('read', join(cwd, 'b'))).toBe('deny')
    expect(await edit('edits', join(cwd, 'new', 'b'))).toBe('none')
    expect(await ask('edits', 'edit_file', { Path: 'a.txt' })).toBe('none')
    // Outside its folder, by whatever path; what changes what runs later; the gate itself.
    for (const p of [join(root, 'b'), '../b', 'link', 'dangling', '.git/hooks/pre-commit', '.agents/hooks.json', 'src/.GIT/config', join(gate, 'gate.cjs'), `file://${join(gate, 'gate.cjs')}`, `file://${cwd}/%2Egit/config`, '~/x', 'updir/../b']) expect([p, await edit('edits', p)]).toEqual([p, 'force_ask'])
    // What asks every time is logged as such; a log that can't be written
    // doesn't lose the answer.
    const log = join(root, 'log')
    for (const p of ['b', '.git/config']) await ask('ask', 'write_file', { Path: p }, { PAI_GATE_LOG: log })
    expect(await readFile(log, 'utf-8')).toBe('c1 force_ask\nc1 protected\n')
    expect(await ask('read', 'write_file', { Path: 'b' }, { PAI_GATE_LOG: join(root, 'no', 'log') })).toBe('deny')
    // A folder that is itself under such a name is still its folder.
    const tree = join(cwd, '.claude', 'worktrees', 'x')
    await mkdir(tree, { recursive: true })
    expect(await ask('edits', 'write_file', { Path: 'a.ts' }, {}, tree)).toBe('none')
    expect(await ask('edits', 'write_file', { Path: '.git' }, {}, tree)).toBe('force_ask')
    // Its own notes.
    expect(await edit('ask', join(root, 'app', 'brain', 'c1', 'plan.md'))).toBe('none')
    expect(await edit('read', join(root, 'app', 'brain', 'c1', 'plan.md'))).toBe('deny')
  }, 30_000)

  it('knows pai\'s own tools, and asks about what it doesn\'t know', async () => {
    const mcp = async (mode: string, ServerName: string, ToolName: string): Promise<string> => await ask(mode, 'call_mcp_tool', { ServerName, ToolName })
    expect(await mcp('read', 'pai_host', 'suggest_next')).toBe('allow')
    // Asked while Antigravity waits for a yes, which it does for longer.
    expect(await mcp('read', 'pai_host', 'ask_user')).toBe('force_ask')
    expect(await mcp('ask', 'pai_host', 'approve')).toBe('force_ask')
    expect(await mcp('ask', 'github', 'ask_user')).toBe('force_ask')
    expect(await mcp('read', 'github', 'list')).toBe('deny')
    expect(await ask('ask', 'invoke_subagent', {})).toBe('force_ask')
    expect(await ask('ask', 'send_message', { Message: 'done' })).toBe('none')
    expect(await ask('edits', 'something_new', {})).toBe('force_ask')
    expect(await ask('read', 'search_web', {})).toBe('deny')
    expect(await ask('ask', 'read_file', { Path: '/etc/hosts' })).toBe('none')
    // One that may only read is told why not, as nobody is asked.
    for (const [p, said] of [['a.txt', 'none'], [join(root, 'secret'), 'deny'], ['link', 'deny'], [join(root, 'app', 'brain', 'c1', 'plan.md'), 'none'], [join(root, 'app', 'mcp', 'pai_host', 'ask_user.json'), 'none'], [join(root, 'app', 'settings.json'), 'deny']]) expect([p, await ask('read', 'read_file', { Path: p })]).toEqual([p, said])
    expect(await ask('ask', 'manage_task', { Action: 'status' })).toBe('none')
    expect(await ask('ask', 'manage_task', { Action: 'send_input', Input: 'rm x\n' })).toBe('force_ask')
    expect(await ask('ask', 'ask_question', {})).toBe('none')
    expect(await ask('ask', 'ask_question', {}, { PAI_GATE_TOOLS: '1' })).toBe('deny')
    // Its mode lost on the way: it asks.
    expect(await ask('', 'write_file', { Path: join(cwd, 'b') })).toBe('force_ask')
  }, 30_000)
})
