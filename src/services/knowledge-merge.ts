// A merge base contains salted fingerprints only. Neither the original text
// nor a cloud copy is written into browser preferences.
export interface TextPair { title: string; markdown: string }
export interface MergeBase { salt: string; title: string; body: string; lines: string[] }
const maxLines = 1500
const encode = new TextEncoder()
async function digest(salt: string, value: string) {
  const buf = await crypto.subtle.digest('SHA-256', encode.encode(salt + '\0' + value))
  return Array.from(new Uint8Array(buf), byte => byte.toString(16).padStart(2, '0')).join('')
}
export const sameText = (a: TextPair, b: TextPair) => a.title === b.title && a.markdown === b.markdown
export async function mergeBase(value: TextPair, salt: string = crypto.randomUUID()): Promise<MergeBase> {
  const lines = value.markdown.split('\n')
  return {
    salt, title: await digest(salt, value.title), body: await digest(salt, value.markdown),
    lines: lines.length <= maxLines ? await Promise.all(lines.map(line => digest(salt, line))) : [],
  }
}
async function scalar(salt: string, base: string, left: string, right: string) {
  if (left === right) return left
  if (await digest(salt, left) === base) return right
  if (await digest(salt, right) === base) return left
  return null
}

interface Edit { start: number; end: number; add: string[] }
// Edit ranges are relative to the last acknowledged base, not the current line numbers.
function differences(base: string[], ids: string[], lines: string[]) {
  const width = ids.length + 1
  const table = new Uint16Array((base.length + 1) * width)
  for (let i = base.length - 1; i >= 0; i--) {
    for (let j = ids.length - 1; j >= 0; j--) {
      const p = i * width + j
      table[p] = base[i] === ids[j] ? 1 + table[p + width + 1]! : Math.max(table[p + width]!, table[p + 1]!)
    }
  }
  const changes: Edit[] = []
  const original = new Map<number, string>()
  let i = 0, j = 0
  while (i < base.length || j < ids.length) {
    if (i < base.length && j < ids.length && base[i] === ids[j]) {
      original.set(i++, lines[j++]!)
      continue
    }
    const start = i, from = j
    while ((i < base.length || j < ids.length) && base[i] !== ids[j]) {
      const p = i * width + j
      if (j >= ids.length || i < base.length && table[p + width]! >= table[p + 1]!) i++
      else j++
    }
    changes.push({ start, end: i, add: lines.slice(from, j) })
  }
  return { changes, original }
}

async function mergeLines(base: MergeBase, left: string, right: string) {
  const a = left.split('\n'), b = right.split('\n')
  if (!base.lines.length || Math.max(a.length, b.length, base.lines.length) > maxLines) return null
  const diff = async (lines: string[]) => differences(base.lines, await Promise.all(lines.map(s => digest(base.salt, s))), lines)
  const [l, r] = await Promise.all([diff(a), diff(b)])
  const edits = [...l.changes, ...r.changes].sort((a, b) => a.start - b.start || a.end - b.end)
  let previous: Edit | undefined, cursor = 0
  const result: string[] = []
  for (const edit of edits) {
    if (previous && (cursor > edit.start || previous.start === edit.start)) {
      if (previous.start === edit.start && previous.end === edit.end && JSON.stringify(previous.add) === JSON.stringify(edit.add)) continue
      return null
    }
    for (; cursor < edit.start; cursor++) {
      if (!l.original.has(cursor)) return null
      result.push(l.original.get(cursor)!)
    }
    result.push(...edit.add)
    cursor = edit.end
    previous = edit
  }
  for (; cursor < base.lines.length; cursor++) {
    if (!l.original.has(cursor)) return null
    result.push(l.original.get(cursor)!)
  }
  return result.join('\n')
}

// A conflict is visible and must never be repaired with a last-writer-wins fallback.
export async function mergeText(base: MergeBase, local: TextPair, remote: TextPair): Promise<TextPair | null> {
  const title = await scalar(base.salt, base.title, local.title, remote.title)
  if (title === null) return null
  const markdown = await scalar(base.salt, base.body, local.markdown, remote.markdown) ??
    await mergeLines(base, local.markdown, remote.markdown)
  return markdown === null ? null : { title, markdown }
}
