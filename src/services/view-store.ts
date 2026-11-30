import { invoke } from '@tauri-apps/api/core'
import { isTauriDesktop } from '@/services/platform'
import type { StorageSource } from '@/types'
import type { ViewDefinition } from '@/services/views'

const STORAGE_KEY = 'tie-views-v1'

function browserKey(workspaceId: string) {
  return `${STORAGE_KEY}:${workspaceId || 'local'}`
}

function readBrowser(workspaceId: string): ViewDefinition[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(browserKey(workspaceId)) ?? '[]') as ViewDefinition[]
    return Array.isArray(parsed) ? parsed.filter((view) => view && typeof view.id === 'string' && typeof view.title === 'string') : []
  } catch {
    return []
  }
}

function writeBrowser(workspaceId: string, views: ViewDefinition[]) {
  try { localStorage.setItem(browserKey(workspaceId), JSON.stringify(views)) } catch { /* 浏览器拒绝写入时只保留内存 */ }
}

function fileSource(source: StorageSource) {
  return (source.kind === 'local' || source.kind === 'smb') && Boolean(source.path) && !source.temporary
}

function byTitle(views: ViewDefinition[]) {
  return views.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN') || a.id.localeCompare(b.id))
}

export async function loadViews(sources: readonly StorageSource[], workspaceId: string): Promise<ViewDefinition[]> {
  const browserViews = readBrowser(workspaceId).map((view) => ({ ...view, sourceId: view.sourceId ?? '' }))
  if (!isTauriDesktop()) return byTitle(browserViews)
  const diskIds = new Set<string>()
  const views: ViewDefinition[] = []
  for (const source of sources) {
    if (!fileSource(source)) continue
    try {
      const listed = await invoke<ViewDefinition[]>('list_workspace_views', { sourceId: source.id })
      for (const view of listed) {
        if (diskIds.has(view.id)) continue
        diskIds.add(view.id)
        views.push({ ...view, sourceId: source.id })
      }
    } catch (error) {
      console.warn('读取视图失败', source.id, error)
    }
  }
  for (const view of browserViews) {
    if (diskIds.has(view.id) || view.sourceId) continue
    views.push(view)
  }
  return byTitle(views)
}

export async function saveView(view: ViewDefinition, workspaceId: string): Promise<ViewDefinition> {
  const sourceId = view.sourceId ?? ''
  if (isTauriDesktop() && sourceId) {
    const saved = await invoke<ViewDefinition>('save_workspace_view', {
      sourceId,
      view: {
        id: view.id,
        title: view.title,
        anchors: view.anchors,
        includeSubtree: view.includeSubtree,
        linkDepth: view.linkDepth,
        pins: view.pins,
        excludes: view.excludes,
      },
    })
    return { ...saved, sourceId }
  }
  const next = { ...view, id: view.id || `view_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`, sourceId: '' }
  const views = readBrowser(workspaceId).filter((item) => item.id !== next.id)
  views.push(next)
  writeBrowser(workspaceId, views)
  return next
}

export async function deleteView(view: ViewDefinition, workspaceId: string) {
  if (isTauriDesktop() && view.sourceId) {
    await invoke('delete_workspace_view', { sourceId: view.sourceId, viewId: view.id })
  }
  writeBrowser(workspaceId, readBrowser(workspaceId).filter((item) => item.id !== view.id))
}
