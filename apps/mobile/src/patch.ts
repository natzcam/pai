// One file's changes as the host sends them (git's patch, or a new file's
// lines), read into lines to show: what each is, and its line number.

export interface PatchLine {
  kind: 'add' | 'del' | 'same' | 'hunk' | 'info'
  // Its number in the new file (a removed line's, in the old one).
  n: number | null
  text: string
}

export function patchLines (patch: string): PatchLine[] {
  const out: PatchLine[] = []
  const lines = patch.replace(/\n$/, '').split('\n')
  // A file git doesn't track comes whole, every line added, with no hunks.
  const whole = lines[0]?.startsWith('new file ') === true
  if (whole) {
    lines.shift()
    // The end of the file's last line, not a line of its own.
    if (lines.length > 0 && lines.at(-1) === '+') lines.pop()
  }
  let inHunk = whole
  let before = 1
  let after = 1
  for (const text of lines) {
    const hunk = whole ? null : /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text)
    if (hunk) {
      inHunk = true
      before = Number(hunk[1])
      after = Number(hunk[2])
      out.push({ kind: 'hunk', n: null, text })
    } else if (!inHunk) {
      // git's header: the path is shown already, the rest says something
      // (a rename, a mode, a binary file).
      if (!/^(diff --git |index |--- |\+\+\+ )/.test(text)) out.push({ kind: 'info', n: null, text })
    } else if (text.startsWith('+')) {
      out.push({ kind: 'add', n: after++, text })
    } else if (text.startsWith('-')) {
      out.push({ kind: 'del', n: before++, text })
    } else if (text.startsWith(' ') || text === '') {
      before++
      out.push({ kind: 'same', n: after++, text })
    } else {
      out.push({ kind: 'info', n: null, text })
    }
  }
  return out
}
