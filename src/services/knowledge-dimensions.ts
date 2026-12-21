// Plain facets remain portable labels. Stable relation IDs never go into page tags.
export const dimensionNames = new Map([
  ['team', '团队'], ['account', '账号'], ['device', '设备'], ['project', '项目'],
])

export function dimensionTag(key: string, value: string) {
  const name = key.trim().toLowerCase()
  const item = value.trim()
  if (!/^[\p{L}\p{N}_]+$/u.test(name) || !/^[\p{L}\p{N}_.@-]+$/u.test(item)) return null
  if (['op', 'run'].includes(name)) return null
  const encoder = new TextEncoder()
  if (encoder.encode(name).length > 48 || encoder.encode(item).length > 100) return null
  return name + ':' + item
}

export function parseDimension(tag: string) {
  const index = tag.indexOf(':')
  if (index < 1) return null
  const key = tag.slice(0, index).toLowerCase()
  const value = tag.slice(index + 1)
  if (!dimensionTag(key, value)) return null
  return { key, label: dimensionNames.get(key) ?? key, value }
}

export function displayTag(tag: string) {
  const part = parseDimension(tag)
  return part ? part.label + ' · ' + part.value : '# ' + tag
}

export function matchesDimensions(tags: string[], selected: string[], all = true) {
  const existing = new Set(tags.map(tag => tag.toLowerCase()))
  if (all) return selected.every(tag => existing.has(tag.toLowerCase()))
  const groups = new Map<string, boolean>()
  for (const tag of selected) {
    const key = tag.split(':', 1)[0]!.toLowerCase()
    groups.set(key, Boolean(groups.get(key)) || existing.has(tag.toLowerCase()))
  }
  return [...groups.values()].every(Boolean)
}
