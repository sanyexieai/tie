import type { Page } from '@/types'

export interface ShareOutsideLink {
  kind: 'page' | 'wiki'
  label: string
}

const encryptedPrefix = '-----BEGIN TIE ENCRYPTED MARKDOWN-----'

export function sharePageIsEncrypted(markdown: string) {
  return markdown.replace(/^\uFEFF/, '').startsWith(encryptedPrefix)
}

export function pageAndDescendants<T extends { id: string; parentId: string | null; deletedAt?: string | null }>(pages: readonly T[], rootId: string) {
  const children = new Map<string, T[]>()
  for (const page of pages) {
    if (page.deletedAt || !page.parentId) continue
    const list = children.get(page.parentId) ?? []
    list.push(page)
    children.set(page.parentId, list)
  }
  const root = pages.find((page) => page.id === rootId && !page.deletedAt)
  if (!root) return []
  const collected: T[] = []
  const walk = (page: T) => {
    collected.push(page)
    for (const child of children.get(page.id) ?? []) walk(child)
  }
  walk(root)
  return collected
}

export function outsideShareLinks(pages: readonly { id: string; title: string; markdown: string }[]): ShareOutsideLink[] {
  const ids = new Set(pages.map((page) => page.id))
  const titles = new Set(pages.map((page) => page.title.trim().toLocaleLowerCase()).filter(Boolean))
  const seen = new Set<string>()
  const links: ShareOutsideLink[] = []
  for (const page of pages) {
    if (sharePageIsEncrypted(page.markdown)) continue
    for (const match of page.markdown.matchAll(/tie:\/\/page\/([A-Za-z0-9_-]+)/g)) {
      if (ids.has(match[1]) || seen.has(`page:${match[1]}`)) continue
      seen.add(`page:${match[1]}`)
      links.push({ kind: 'page', label: match[1] })
    }
    for (const match of page.markdown.matchAll(/\[\[([^\]\n]+)\]\]/g)) {
      const label = match[1].trim()
      const key = label.toLocaleLowerCase()
      if (!label || titles.has(key) || seen.has(`wiki:${key}`)) continue
      seen.add(`wiki:${key}`)
      links.push({ kind: 'wiki', label })
    }
  }
  return links
}

export function rewriteCopiedMarkdown(markdown: string, idMap: Map<string, string>, titleMap: Map<string, string>) {
  let next = markdown
    .replace(/\[([^\]]*)\]\(tie:\/\/(?:file|path)\/[^)]*\)/g, '$1')
    .replace(/tie:\/\/(?:file|path)\/\S+/g, '')
  const copied = new Set(idMap.values())
  next = next.replace(/\[([^\]]*)\]\(tie:\/\/page\/([A-Za-z0-9_-]+)\)/g, (_all, label: string, id: string) => (
    idMap.has(id) ? `[${label}](tie://page/${idMap.get(id)})` : (label || id)
  ))
  next = next.replace(/tie:\/\/page\/([A-Za-z0-9_-]+)/g, (all, id: string) => {
    if (idMap.has(id)) return `tie://page/${idMap.get(id)}`
    return copied.has(id) ? all : id
  })
  next = next.replace(/\[\[([^\]\n]+)\]\]/g, (_all, raw: string) => {
    const label = raw.trim()
    const id = titleMap.get(label.toLocaleLowerCase())
    return id ? `[${label}](tie://page/${id})` : label
  })
  return next
}

export function copyPagesWithNewIds(pages: readonly Page[], sourceId: string, newId: () => string): Page[] {
  const now = new Date().toISOString()
  const idMap = new Map(pages.map((page) => [page.id, newId()]))
  const titleCounts = new Map<string, number>()
  for (const page of pages) {
    const key = page.title.trim().toLocaleLowerCase()
    titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1)
  }
  const titleMap = new Map<string, string>()
  for (const page of pages) {
    const key = page.title.trim().toLocaleLowerCase()
    if (key && titleCounts.get(key) === 1) titleMap.set(key, idMap.get(page.id)!)
  }
  const depth = new Map<string, number>()
  const byId = new Map(pages.map((page) => [page.id, page]))
  const depthOf = (id: string): number => {
    if (depth.has(id)) return depth.get(id)!
    const page = byId.get(id)
    const next = page?.parentId && idMap.has(page.parentId) ? depthOf(page.parentId) + 1 : 0
    depth.set(id, next)
    return next
  }
  return [...pages].sort((a, b) => depthOf(a.id) - depthOf(b.id) || a.sortKey - b.sortKey).map((page) => ({
    id: idMap.get(page.id)!,
    title: page.title,
    icon: page.icon,
    parentId: page.parentId && idMap.has(page.parentId) ? idMap.get(page.parentId)! : null,
    sortKey: page.sortKey,
    markdown: rewriteCopiedMarkdown(page.markdown, idMap, titleMap),
    tags: [...page.tags],
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    storageSourceId: sourceId,
    storageSourceIds: [sourceId],
  }))
}

export function neutralizeOutsideLinks(markdown: string, pageIds: ReadonlySet<string>) {
  return markdown
    .replace(/\[([^\]]*)\]\(tie:\/\/page\/([A-Za-z0-9_-]+)\)/g, (all, label: string, id: string) => (pageIds.has(id) ? all : (label || id)))
    .replace(/tie:\/\/page\/([A-Za-z0-9_-]+)/g, (all, id: string) => (pageIds.has(id) ? all : id))
    .replace(/\[\[([^\]\n]+)\]\]/g, (_all, raw: string) => raw.trim())
}
