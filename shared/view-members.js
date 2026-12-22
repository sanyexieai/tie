/** 视图成员。规则与 tie-local `resolve_members` 一致，前端和分享共用这一份。 */

const encryptedPrefix = '-----BEGIN TIE ENCRYPTED MARKDOWN-----'

function encrypted(markdown) {
  return String(markdown ?? '').replace(/^\uFEFF/, '').startsWith(encryptedPrefix)
}

function outgoing(page, byId, byTitle) {
  if (encrypted(page.markdown)) return []
  const found = new Set()
  const markdown = String(page.markdown ?? '')
  for (const match of markdown.matchAll(/tie:\/\/page\/([A-Za-z0-9_-]+)/g)) {
    if (byId.has(match[1])) found.add(match[1])
  }
  for (const match of markdown.matchAll(/\[\[([^\]\n]+)\]\]/g)) {
    const id = byTitle.get(match[1].trim().toLocaleLowerCase())
    if (id) found.add(id)
  }
  return [...found]
}

export function resolveViewMembers(pages, view) {
  const live = pages.filter((page) => !page.deletedAt)
  const byId = new Map(live.map((page) => [page.id, page]))
  const byTitle = new Map()
  for (const page of live) byTitle.set(String(page.title ?? '').toLocaleLowerCase(), page.id)
  const byParent = new Map()
  for (const page of live) {
    if (!page.parentId) continue
    const list = byParent.get(page.parentId) ?? []
    list.push(page)
    byParent.set(page.parentId, list)
  }
  for (const children of byParent.values()) {
    children.sort((a, b) => (a.sortKey ?? 0) - (b.sortKey ?? 0) || String(a.title ?? '').localeCompare(String(b.title ?? '')) || a.id.localeCompare(b.id))
  }

  const excludedBranches = new Set()
  for (const id of view.excludes ?? []) {
    const pending = [id]
    while (pending.length) {
      const current = pending.pop()
      if (!byId.has(current) || excludedBranches.has(current)) continue
      excludedBranches.add(current)
      for (const child of byParent.get(current) ?? []) pending.push(child.id)
    }
  }
  const excluded = new Set([...excludedBranches, ...(view.excludedPages ?? [])])

  const reasons = new Map()
  const order = []
  const add = (id, reason) => {
    if (excluded.has(id) || reasons.has(id) || !byId.has(id)) return
    reasons.set(id, reason)
    order.push(id)
  }

  for (const id of view.anchors ?? []) {
    if (!byId.has(id) || excludedBranches.has(id)) continue
    add(id, 'anchor')
    if (!view.includeSubtree) continue
    const queue = [id]
    const visited = new Set()
    while (queue.length) {
      const parent = queue.shift()
      if (visited.has(parent)) continue
      visited.add(parent)
      for (const child of byParent.get(parent) ?? []) {
        if (excludedBranches.has(child.id)) continue
        add(child.id, 'subtree')
        queue.push(child.id)
      }
    }
  }

  let frontier = [...order]
  const followLinks = (view.linkDepth ?? 0) > 0
  for (let hop = 0; followLinks && hop < 256; hop += 1) {
    const next = new Set()
    for (const id of frontier) {
      const page = byId.get(id)
      if (!page) continue
      for (const target of outgoing(page, byId, byTitle)) {
        if (!reasons.has(target) && !excluded.has(target) && byId.has(target)) next.add(target)
      }
    }
    if (!next.size) break
    frontier = [...next].sort()
    for (const id of frontier) add(id, 'link')
  }

  for (const id of view.pins ?? []) add(id, 'pin')
  return order.map((id) => ({
    id,
    title: byId.get(id)?.title ?? '',
    reason: reasons.get(id),
    ...(view.notes?.[id] ? { note: view.notes[id] } : {}),
  }))
}
