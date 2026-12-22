<script setup lang="ts">
import { reviewDeviceLines } from '@/services/knowledge-safety'
import { isPrivateSourceId } from '@/services/storage-identity'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useWorkspaceStore } from '@/stores/workspace'
import { registerExitEditor } from '@/services/windows-exit'
import { useBackendStore } from '@/stores/backend'
import type { Page, PageRevision, StorageSource } from '@/types'
import TiptapEditor from '@/components/TiptapEditor.vue'
import DocumentMeta from '@/components/DocumentMeta.vue'
import { aiTaggingReady, loadAiTaggingConfig, suggestTagsWithAi } from '@/services/ai-tagging'
import { backendService, isBackendRemoteSourceId } from '@/services/backend'
import { roleLabel } from '@/services/collab'
import { pageBoundToSource, pageContentEqual, pageSourceIds, pageWriteEqual, sourceShortLabel } from '@/services/page-sources'
import { isCloudStorageSourceId } from '@/services/storage-identity'
import { isS3SourceId } from '@/services/s3'
import { suggestTags, type TagSuggestion } from '@/services/tagging'
import { revealItemInDir } from '@tauri-apps/plugin-opener'
import { getCurrentWebview, type DragDropEvent } from '@tauri-apps/api/webview'
import { workspaceService } from '@/services/workspace'
import { isMobileClient, usesMobileUi } from '@/services/platform'
import type { DocumentSession } from '@/services/document-session'
import { LockKeyhole } from '@lucide/vue'
import PageProtectionControl from '@/components/PageProtectionControl.vue'
import { pageFileMarkdown, isUploadImage, uploadPageFile } from '@/services/page-file-upload'
import { captureDroppedFiles, describeUploadItems, externalFileDrag, isFileDrop, type DroppedFilesSnapshot, type UploadItem } from '@/services/dropped-files'
import { clearFileUpload, failFileUpload, newUploadId, startFileUpload, updateFileUpload, uploadHref } from '@/services/file-upload-jobs'
import { clearEditorDraft, readEditorDraft, saveEditorDraft, type EditorDraftScope } from '@/services/editor-drafts'
import { protectedPageKey } from '@/services/protected-pages'

const props = defineProps<{ mobileLayout?: boolean; session?: DocumentSession }>()
const emit = defineEmits<{ 'toggle-sidebar': []; 'toggle-focus': []; 'toggle-context': []; 'mobile-back': []; 'dirty-change': [dirty: boolean] }>()
const store = useWorkspaceStore()
const activePage = computed(() => props.session?.page ?? store.activePage)
const canIncludeActivePageInView = computed(() => Boolean(activePage.value && store.activeView
  && store.canEditView(store.activeView.id)
  && (!store.activeView.sourceId || pageBoundToSource(activePage.value, store.activeView.sourceId))))
const locked = computed(() => Boolean(props.session?.locked))
const backend = useBackendStore()
const isDesktop = '__TAURI_INTERNALS__' in window
const title = ref('')
const bodyMarkdown = ref('')
const headingInFile = ref(false)
const tags = ref<string[]>([])
const tagDraft = ref('')
const copiedLinkNotice = ref(false)
const exportedNotice = ref(false)
const refreshedNotice = ref(false)
const refreshing = ref(false)
const protectionBusy = ref(false)
const protectionControl = ref<InstanceType<typeof PageProtectionControl> | null>(null)
const protectionPage = computed(() => store.activePage && !rawActiveSource.value?.temporary ? store.activePage : null)
const hasUnsavedChanges = ref(false)
const blockSourceDirty = ref(false)
const hasPendingChanges = computed(() => hasUnsavedChanges.value || blockSourceDirty.value)
const saveError = ref<string | null>(null)
const restoredDraftConflict = ref(false)
const conflictRemotePage = ref<Page | null>(null)
const showingProtectionConflict = ref(false)
const conflictLoading = ref(false)
const showingFind = ref(false)
const findQuery = ref('')
const findReplacement = ref('')
const findResult = ref({ count: 0, index: 0 })
const replaceNotice = ref('')
const showingHistory = ref(false)
const historyLoading = ref(false)
const revisions = ref<PageRevision[]>([])
const selectedRevision = ref<Page | null>(null)
const selectedRevisionId = ref<string | null>(null)
const revisionPreviewLoading = ref(false)
const revisionPreviewError = ref<string | null>(null)
const tagSuggestions = ref<TagSuggestion[]>([])
const tagSuggestLoading = ref(false)
const documentRoot = ref<HTMLElement | null>(null)
const sourceEditor = ref<HTMLTextAreaElement | null>(null)
const richEditor = ref<InstanceType<typeof TiptapEditor> | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const draggingFiles = ref(false)
let copiedLinkTimer: number | undefined
let exportedTimer: number | undefined
let refreshedTimer: number | undefined
let autoSaveTimer: number | undefined
let changeRevision = 0
let autoSaveFlushing = false
let autoSavePending = false
let autoSaveFlushDone: Promise<void> = Promise.resolve()
let resolveAutoSaveFlushDone: (() => void) | null = null
let loadedPage: Page | null = null
let loadedDraftScope: EditorDraftScope | null = null
let leavingWithDraft = false
let restoredDraft = false
let retainedPageContent: Page | null = null
let disposed = false

const pageSync = computed(() => store.pageBackendSync(activePage.value?.id))
const syncedToBackend = computed(() => pageSync.value === 'synced')
const awaitingBackendSync = computed(() => pageSync.value === 'pending' || pageSync.value === 'conflict')
const status = computed(() => {
  if (locked.value) return '已锁定'
  if (props.session?.busy) return '保存中'
  if (props.session?.error) return '失败'
  if (store.saving) return '保存中'
  if (refreshing.value) return '刷新中'
  if (saveError.value) return '失败'
  if (hasPendingChanges.value) return '未保存'
  if (refreshedNotice.value) return '已刷新'
  if (exportedNotice.value) return '已导出'
  if (copiedLinkNotice.value) return '已复制'
  if (pageSync.value === 'conflict') return '冲突'
  if (awaitingBackendSync.value) return '未同步'
  if (syncedToBackend.value) return '已同步'
  return activeSource.value?.kind === 's3' ? '云端' : '本地'
})
const statusTitle = computed(() => {
  if (saveError.value || props.session?.error) return saveError.value || props.session!.error
  if (hasProtectionConflict.value) return '本地与服务器的页面保护状态不同，请先解锁并对齐保护状态'
  if (activePage.value && store.syncConflicts.has(activePage.value.id)) return '本地和后台都改过，较新的一份在正文里'
  switch (status.value) {
    case '已同步': return '已保存，并同步到后台'
    case '冲突': return '本地和后台都改过，较新的一份在正文里'
    case '本地': return '只保存在本地'
    case '云端': return '已保存到云端'
    case '未同步': return '已保存在本地，还没同步到后台'
    case '保存中': return '正在保存'
    case '未保存': return '有未保存的修改'
    case '失败': return '保存失败'
    default: return status.value
  }
})
const isFavorite = computed(() => Boolean(activePage.value && store.favoritePageIds.includes(activePage.value.id)))
const deviceOnly = computed(() => isPrivateSourceId(activePage.value?.storageSourceId))
const knownDocumentTags = computed(() => {
  if (deviceOnly.value) return store.tagIndex.map((tag) => tag.name)
  const allowed = new Set(store.pages.filter((p) => !p.deletedAt && !isPrivateSourceId(p.storageSourceId)).flatMap((p) => p.tags))
  return store.tagIndex.map((tag) => tag.name).filter((tag) => allowed.has(tag))
})
const rawActiveSource = computed(() => store.allSources.find((source) => source.id === activePage.value?.storageSourceId) ?? null)
const readonlyPage = computed(() => Boolean(activePage.value && !store.canEditPage(activePage.value.id)))
const collabRoleLabel = computed(() => readonlyPage.value ? roleLabel(store.pageRole(activePage.value?.id)) : '')
const boundSourceIds = computed(() => {
  if (!activePage.value) return []
  const known = new Set(store.allSources.map((source) => source.id))
  return pageSourceIds(activePage.value).filter((id) => known.has(id))
})
function cloudWorkspaceId(source: StorageSource) {
  if (source.id.startsWith('backend:')) return source.id.slice('backend:'.length)
  if (source.id.startsWith('backend-s3:')) {
    return backend.providers.find((provider) => `backend-s3:${provider.id}` === source.id)?.workspaceId ?? null
  }
  return null
}
function localPairForCloudSource(source: StorageSource) {
  const workspaceId = cloudWorkspaceId(source)
  if (!workspaceId) return null
  const localSources = store.allSources.filter((item) => item.kind === 'local' || item.kind === 'smb')
  return localSources.find((item) => backendService.workspaceMapping(item.id) === workspaceId)
    ?? localSources.find((item) => item.name === source.name)
    ?? null
}
const localCloudPairs = computed(() => {
  const pairs = new Map<string, StorageSource>()
  for (const source of store.allSources.filter((item) => isCloudStorageSourceId(item.id))) {
    const local = localPairForCloudSource(source)
    if (local) pairs.set(source.id, local)
  }
  return pairs
})
const pairedLocalSource = computed(() => {
  const localSources = store.allSources.filter((source) => source.kind === 'local' || source.kind === 'smb')
  const bound = localSources.find((source) => boundSourceIds.value.includes(source.id))
  if (bound) return bound
  const active = rawActiveSource.value
  if (!active) return null
  if (active.kind === 'local' || active.kind === 'smb') {
    return [...localCloudPairs.value.values()].some((item) => item.id === active.id) ? active : null
  }
  if (!isCloudStorageSourceId(active.id)) return null
  return localCloudPairs.value.get(active.id) ?? null
})
const activeSource = computed(() => pairedLocalSource.value ?? rawActiveSource.value)
const workspaceBadgeTitle = computed(() => {
  const source = activeSource.value
  if (!source) return ''
  const mode = source.temporary ? '临时工作区，修改保存到原文件' : backend.connected ? '本地 + 服务器，保存后云同步' : '本地工作区'
  return `${source.name}\n${source.path}\n${mode}`
})
const hasRemoteSaveConflict = computed(() => {
  const message = saveError.value || props.session?.error || ''
  return message.includes('其他设备更新') || message.includes('其他程序修改')
})
const hasSyncConflict = computed(() => Boolean(activePage.value && store.syncConflicts.has(activePage.value.id)))
const protectionConflict = computed(() => {
  const conflict = activePage.value ? store.syncConflicts.get(activePage.value.id) : undefined
  return conflict?.kind === 'protection' ? conflict : undefined
})
const hasProtectionConflict = computed(() => Boolean(protectionConflict.value))
const canEncryptLocalConflict = computed(() => protectionConflict.value?.localEncrypted === false && protectionConflict.value.remoteEncrypted === true)
const hasRemoteConflict = computed(() => restoredDraftConflict.value || hasRemoteSaveConflict.value || hasSyncConflict.value)
const hasContentConflict = computed(() => restoredDraftConflict.value || hasRemoteSaveConflict.value || (hasSyncConflict.value && !hasProtectionConflict.value))
const isLocalDiskSource = computed(() => {
  const kind = activeSource.value?.kind
  return kind === 'local' || kind === 'smb'
})
const remoteConflictLabel = computed(() => {
  if (activeSource.value?.kind === 'backend') return '后台'
  if (isS3SourceId(activeSource.value?.id ?? '')) return '远程'
  return '磁盘上的'
})

/** 云端冲突自动弹出对比；本地/SMB 只显示「查看差异」，避免误当成远端同步框。 */
function maybeAutoOpenConflictPreview() {
  if (!hasRemoteConflict.value) return
  if (isLocalDiskSource.value) return
  void loadConflictPreview()
}
const conflictLocalMarkdown = computed(() => composeStoredMarkdown(title.value.trim() || '无标题', bodyMarkdown.value))
type ConflictLine = { text: string; kind: 'same' | 'changed' }
const conflictDiff = computed(() => {
  const remote = conflictRemotePage.value?.markdown
  if (!remote) return { local: [] as ConflictLine[], remote: [] as ConflictLine[] }
  const localLines = conflictLocalMarkdown.value.split('\n')
  const remoteLines = remote.split('\n')
  if (localLines.length * remoteLines.length > 120_000) {
    return { local: localLines.map((text) => ({ text, kind: 'changed' as const })), remote: remoteLines.map((text) => ({ text, kind: 'changed' as const })) }
  }
  const matrix = Array.from({ length: localLines.length + 1 }, () => new Uint16Array(remoteLines.length + 1))
  for (let localIndex = localLines.length - 1; localIndex >= 0; localIndex -= 1) for (let remoteIndex = remoteLines.length - 1; remoteIndex >= 0; remoteIndex -= 1) {
    matrix[localIndex][remoteIndex] = localLines[localIndex] === remoteLines[remoteIndex]
      ? matrix[localIndex + 1][remoteIndex + 1] + 1
      : Math.max(matrix[localIndex + 1][remoteIndex], matrix[localIndex][remoteIndex + 1])
  }
  const local: ConflictLine[] = []
  const remoteResult: ConflictLine[] = []
  let localIndex = 0
  let remoteIndex = 0
  while (localIndex < localLines.length && remoteIndex < remoteLines.length) {
    if (localLines[localIndex] === remoteLines[remoteIndex]) {
      local.push({ text: localLines[localIndex++], kind: 'same' })
      remoteResult.push({ text: remoteLines[remoteIndex++], kind: 'same' })
    } else if (matrix[localIndex + 1][remoteIndex] >= matrix[localIndex][remoteIndex + 1]) local.push({ text: localLines[localIndex++], kind: 'changed' })
    else remoteResult.push({ text: remoteLines[remoteIndex++], kind: 'changed' })
  }
  while (localIndex < localLines.length) local.push({ text: localLines[localIndex++], kind: 'changed' })
  while (remoteIndex < remoteLines.length) remoteResult.push({ text: remoteLines[remoteIndex++], kind: 'changed' })
  return { local, remote: remoteResult }
})
const breadcrumbs = computed(() => {
  const current = activePage.value
  if (!current) return []
  const items: Page[] = []
  const seen = new Set<string>()
  let page: Page | undefined = current
  while (page && !seen.has(page.id)) {
    seen.add(page.id)
    items.unshift(page)
    page = page.parentId ? store.pages.find((candidate) => candidate.id === page!.parentId && !candidate.deletedAt) : undefined
  }
  return items
})
const childPages = computed(() => {
  const parentId = activePage.value?.id
  if (!parentId) return []
  return store.pages
    .filter((page) => page.parentId === parentId && !page.deletedAt)
    .sort((a, b) => a.sortKey - b.sortKey || a.title.localeCompare(b.title, 'zh-CN'))
})
const statusBar = ref<HTMLElement | null>(null)
const statusOverflowButton = ref<HTMLButtonElement | null>(null)
const statusMenu = ref<HTMLElement | null>(null)
const statusCollapsed = ref<string[]>([])
const statusMenuOpen = ref(false)
const statusMenuStyle = ref<Record<string, string>>({})
const statusHideOrder = ['count', 'spellcheck', 'live', 'source']
let statusMeasureToken = 0

function statusShown(id: string) {
  return !statusCollapsed.value.includes(id)
}

function closeStatusMenu(restoreFocus = true) {
  if (!statusMenuOpen.value) return
  statusMenuOpen.value = false
  if (restoreFocus) void nextTick(() => statusOverflowButton.value?.focus())
}

function positionStatusMenu() {
  const button = statusOverflowButton.value
  const menu = statusMenu.value
  if (!statusMenuOpen.value || !button || !menu) return
  const rect = button.getBoundingClientRect()
  const width = Math.min(menu.offsetWidth, window.innerWidth - 16)
  statusMenuStyle.value = {
    left: `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`,
    bottom: `${Math.max(8, window.innerHeight - rect.top + 6)}px`,
    top: 'auto',
  }
}

async function openStatusMenu() {
  statusMenuOpen.value = true
  await nextTick()
  positionStatusMenu()
  statusMenu.value?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
}

const statusMenuActions = computed(() => {
  const items: { id: string; label: string; pressed?: boolean; disabled?: boolean; run?: () => void }[] = []
  if (!statusShown('source')) items.push({ id: 'source', label: store.sourceMode ? '退出源码' : '源码', pressed: store.sourceMode, run: toggleSourceMode })
  if (!store.sourceMode && !statusShown('live')) items.push({ id: 'live', label: '即时源码', pressed: store.liveMarkdownEnabled, disabled: locked.value, run: toggleLiveMarkdown })
  if (!statusShown('spellcheck')) items.push({ id: 'spellcheck', label: store.spellcheckEnabled ? '关闭拼写检查' : '开启拼写检查', pressed: store.spellcheckEnabled, run: () => store.toggleSpellcheck() })
  if (!statusShown('count')) items.push({ id: 'count', label: `字数 ${wordCount.value}` })
  return items
})

function runStatusMenuAction(action: { disabled?: boolean; run?: () => void }) {
  if (action.disabled || !action.run) return
  closeStatusMenu(false)
  action.run()
}

async function measureStatusBar() {
  const token = ++statusMeasureToken
  const bar = statusBar.value
  const mobile = Boolean(props.mobileLayout || isMobileClient.value)
  if (!bar || !mobile) {
    if (statusCollapsed.value.length) statusCollapsed.value = []
    closeStatusMenu(false)
    return
  }
  const order = statusHideOrder.filter((id) => id !== 'live' || !store.sourceMode)
  const apply = async (count: number) => {
    const ids = order.slice(0, count)
    if (ids.join('\n') !== statusCollapsed.value.join('\n')) {
      statusCollapsed.value = ids
      await nextTick()
    }
    if (token !== statusMeasureToken) return null
    return statusBar.value
  }
  const spareOf = (element: HTMLElement | null) => {
    if (!element) return null
    const style = getComputedStyle(element)
    const gap = Number.parseFloat(style.columnGap || style.gap) || 0
    const pad = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0)
    const children = [...element.children].filter((node): node is HTMLElement => node instanceof HTMLElement && getComputedStyle(node).display !== 'none')
    const used = children.reduce((sum, child) => sum + child.getBoundingClientRect().width, 0) + gap * Math.max(0, children.length - 1)
    return element.clientWidth - pad - used
  }
  let count = order.filter((id) => statusCollapsed.value.includes(id)).length
  let element = await apply(count)
  if (!element) return
  let spare = spareOf(element)
  if (spare === null) return
  if (spare >= 0 && spare < 48) {
    if (statusMenuOpen.value) positionStatusMenu()
    return
  }
  if (spare >= 0) {
    while (count > 0) {
      element = await apply(count - 1)
      if (!element) return
      spare = spareOf(element)
      if (spare === null) return
      if (spare < 0) {
        await apply(count)
        break
      }
      count -= 1
    }
  } else {
    while (count < order.length) {
      count += 1
      element = await apply(count)
      spare = spareOf(element)
      if (!element || spare === null || spare >= 0) break
    }
  }
  if (statusMenuOpen.value && !statusCollapsed.value.length) closeStatusMenu(false)
  else if (statusMenuOpen.value) positionStatusMenu()
}

function onStatusMenuPointer(event: PointerEvent) {
  const target = event.target
  if (!(target instanceof Node) || statusOverflowButton.value?.contains(target) || statusMenu.value?.contains(target)) return
  closeStatusMenu(false)
}

const wordCount = computed(() => bodyMarkdown.value
  .replace(/```[\s\S]*?```/g, '')
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/[#>*_~`|()[\]]/g, ' ')
  .replace(/\s/g, '')
  .length)

function composeStoredMarkdown(cleanTitle: string, body: string) {
  return headingInFile.value ? `# ${cleanTitle}\n\n${body}` : body
}

// A subscribed workspace can be temporarily offline. Hold the entire
// editor draft before it enters the file adapter or any later sync queue.
const approval = ref('')
const reviewing = ref(false)
const splitBusy = ref(false)
const splitStatus = ref('')
const privateTarget = computed(() => store.allSources.find(source => isPrivateSourceId(source.id)
  && source.kind === 'local' && !source.temporary && source.available !== false))
const writeReview = computed(() => {
  const original = activePage.value
  if (!original || locked.value || readonlyPage.value || !hasPendingChanges.value || blockSourceDirty.value) return null
  const page = draft()
  if (!page || page.id !== original.id) return null
  const meta = reviewDeviceLines([original.title, ...original.tags].join('\n'), [page.title, ...page.tags].join('\n'))
  // A protected session encrypts the body before storage. Never copy its
  // plaintext into the review state, split preview or approval key. Title
  // and tags remain plaintext and follow the ordinary disclosure policy.
  const body = props.session ? { selected: [], remaining: '', blocked: false }
    : reviewDeviceLines(headingInFile.value ? original.markdown.replace(/^# .*(?:\r?\n){0,2}/, '') : original.markdown, bodyMarkdown.value)
  const blocked = meta.blocked || body.blocked
  const ids = pageSourceIds(original)
  const synced = !deviceOnly.value && !rawActiveSource.value?.temporary && ids.some(id =>
    isCloudStorageSourceId(id) || store.isCollabSourceId(id) || backendService.workspaceMapping(id) || backend.connected)
  if (!blocked && (!synced || (!meta.selected.length && !body.selected.length))) return null
  const key = JSON.stringify([original.id, original.updatedAt, ids, backend.profile.endpoint, backend.profile.user?.id, page.title, page.tags, props.session ? null : page.markdown])
  if (!blocked && approval.value === key) return null
  const names = store.allSources.filter(s => ids.includes(s.id)).map(s => s.name)
  const audience = ids.some(id => store.isTeamSourceId(id)) ? '团队库成员' :
    ids.some(id => store.isSharedSourceId(id)) ? '共享页面的读者' : '该页的读者与其他同步设备'
  const split = !meta.selected.length && !props.session && privateTarget.value && !hasContentConflict.value
  return { key, blocked, names, audience, lines: [...meta.selected, ...body.selected], remaining: body.remaining,
    excerpt: body.selected.join('\n'), destination: split ? privateTarget.value : null }
})
async function approveDeviceValues() {
  const request = writeReview.value
  if (!request || request.blocked || splitBusy.value) return
  approval.value = request.key
  reviewing.value = false
  if (!hasContentConflict.value) await saveNow()
}
async function splitDeviceValues() {
  const request = writeReview.value
  if (!request?.destination || request.blocked || splitBusy.value || !reviewing.value) return
  splitBusy.value = true
  splitStatus.value = ''
  const id = activePage.value?.id
  try {
    await store.saveDeviceExcerpt(request.destination.id, request.excerpt)
    if (disposed || id !== activePage.value?.id) return
    if (writeReview.value?.key !== request.key) {
      splitStatus.value = '本机记录已保存。编辑内容已变，原稿未自动改动。'
      return
    }
    bodyMarkdown.value = request.remaining
    reviewing.value = false
    splitStatus.value = '已保存本机记录，余下正文按原工作区的保存状态显示。'
    onInput()
    await saveNow()
  } catch (reason) {
    if (id === activePage.value?.id) splitStatus.value = saveFailureMessage(reason)
  } finally { splitBusy.value = false }
}

function loadActivePage() {
  approval.value = ''
  reviewing.value = false
  splitStatus.value = ''
  const page = activePage.value
  loadedDraftScope = page ? {
    account: `${backend.profile.endpoint}\n${backend.profile.user?.id ?? ''}`,
    workspaceId: store.workspace?.id ?? '', sourceId: page.storageSourceId, pageId: page.id,
  } : null
  const privateKey = props.session && page ? protectedPageKey(page) : undefined
  let retained = loadedDraftScope && !locked.value && (!props.session || privateKey)
    ? readEditorDraft(loadedDraftScope, privateKey) : null
  if (retained && page && pageContentEqual(retained.page, page)) {
    clearEditorDraft(loadedDraftScope!)
    retained = null
  }
  restoredDraft = Boolean(retained)
  retainedPageContent = retained?.page ?? null
  loadedPage = retained?.baseline ?? (page ? { ...page, tags: [...page.tags] } : null)
  const displayed = retained?.page ?? page
  const markdown = displayed?.markdown ?? ''
  headingInFile.value = markdown.startsWith('# ')
  title.value = displayed?.title ?? ''
  bodyMarkdown.value = headingInFile.value ? markdown.replace(/^# .*(?:\r?\n){0,2}/, '') : markdown
  tags.value = displayed?.tags ?? []
  tagDraft.value = ''
  tagSuggestions.value = []
  hasUnsavedChanges.value = Boolean(retained)
  blockSourceDirty.value = false
  restoredDraftConflict.value = Boolean(retained && page && !pageWriteEqual(retained.baseline, page))
  saveError.value = retained ? (restoredDraftConflict.value ? '页面已在其他设备更新，已恢复未保存草稿，请先查看差异' : retained.error) : null
  leavingWithDraft = false
}

watch(() => JSON.stringify([activePage.value?.id, activePage.value?.storageSourceId, store.workspace?.id, backend.profile.endpoint, backend.profile.user?.id]), loadActivePage, { immediate: true })
watch(hasPendingChanges, (dirty) => emit('dirty-change', dirty), { flush: 'sync' })
watch(locked, (value) => {
  if (!value) { loadActivePage(); return }
  cancelAutoSave()
  if (loadedDraftScope) clearEditorDraft(loadedDraftScope)
  loadActivePage()
  closeFind()
  showingHistory.value = false
  selectedRevision.value = null
  conflictRemotePage.value = null
  showingProtectionConflict.value = false
})

watch(
  () => {
    const page = activePage.value
    return page ? `${page.id}\0${page.updatedAt}` : ''
  },
  async (signature, previous) => {
    if (!signature || !previous || signature === previous) return
    const page = activePage.value
    if (!page) return
    const cleanTitle = title.value.trim() || '无标题'
    const editorMarkdown = composeStoredMarkdown(cleanTitle, bodyMarkdown.value)
    const contentMatches = page.title === cleanTitle
      && page.markdown === editorMarkdown
      && page.tags.length === tags.value.length
      && page.tags.every((tag, index) => tag === tags.value[index])

    if (!hasPendingChanges.value) {
      // 仅在外部内容真正变化时重载，避免保存后的元数据回写把光标打飞。
      if (!contentMatches) loadActivePage()
      return
    }
    if (!contentMatches && (store.syncConflicts.has(page.id) || saveError.value?.includes('其他设备') || saveError.value?.includes('其他程序'))) {
      maybeAutoOpenConflictPreview()
    }
  },
)
watch(() => store.outlineScrollRequest, async () => {
  if (store.outlineScrollTarget === null) return
  await nextTick()
  if (store.sourceMode) {
    const input = sourceEditor.value
    if (!input) return
    const lines = bodyMarkdown.value.split('\n')
    const headingLines = lines.reduce<number[]>((indexes, line, index) => {
      if (/^#{2,6} .+$/.test(line)) indexes.push(index)
      return indexes
    }, [])
    const lineIndex = headingLines[store.outlineScrollTarget]
    if (lineIndex === undefined) return
    const selectionStart = lines.slice(0, lineIndex).reduce((total, line) => total + line.length + 1, 0)
    input.focus()
    input.setSelectionRange(selectionStart, selectionStart)
    input.scrollTop = Math.max(0, lineIndex * 25 - input.clientHeight / 2)
    return
  }
  const headings = documentRoot.value?.querySelectorAll<HTMLElement>('.tiptap-content h2, .tiptap-content h3, .tiptap-content h4, .tiptap-content h5, .tiptap-content h6')
  headings?.[store.outlineScrollTarget]?.scrollIntoView({ behavior: 'smooth', block: 'center' })
})

function queueAutoSave() {
  if (retainedPageContent || hasContentConflict.value || blockSourceDirty.value) return
  if (autoSaveTimer) window.clearTimeout(autoSaveTimer)
  autoSaveTimer = window.setTimeout(() => {
    void flushAutoSave()
  }, 650)
}

async function flushAutoSave() {
  if (blockSourceDirty.value) return
  if (autoSaveFlushing) {
    autoSavePending = true
    return
  }
  autoSaveFlushing = true
  autoSaveFlushDone = new Promise<void>((resolve) => {
    resolveAutoSaveFlushDone = resolve
  })
  try {
    do {
      autoSavePending = false
      if (hasContentConflict.value || blockSourceDirty.value) break
      const revision = changeRevision
      // 紧挨写入前再取草稿，避免手动保存之后仍用旧快照回写。
      const page = draft()
      if (!page || writeReview.value) break
      try {
        await persistDocument(page)
        if (!disposed && loadedPage?.id === page.id) {
          if (revision === changeRevision) {
            hasUnsavedChanges.value = false
            if (loadedDraftScope) clearEditorDraft(loadedDraftScope)
          }
          saveError.value = null
        }
      } catch (reason) {
        saveError.value = saveFailureMessage(reason)
        if (hasRemoteConflict.value) maybeAutoOpenConflictPreview()
        break
      }
      if (changeRevision !== revision) autoSavePending = true
    } while (autoSavePending)
  } finally {
    autoSaveFlushing = false
    resolveAutoSaveFlushDone?.()
    resolveAutoSaveFlushDone = null
  }
}

function saveFailureMessage(reason: unknown) {
  if (typeof reason === 'string' && reason.trim()) return reason
  return reason instanceof Error && reason.message ? reason.message : '无法写入页面，请检查存储源连接或目录权限。'
}

function conflictConfirm(message: string) {
  if (usesMobileUi.value) return true
  return window.confirm(message)
}

function cancelAutoSave() {
  changeRevision += 1
  autoSavePending = false
  if (autoSaveTimer) {
    window.clearTimeout(autoSaveTimer)
    autoSaveTimer = undefined
  }
}

async function loadConflictPreview() {
  if (conflictLoading.value || !activePage.value) return
  if (hasProtectionConflict.value) { showingProtectionConflict.value = true; return }
  if (!hasRemoteConflict.value && !saveError.value?.includes('其他设备') && !saveError.value?.includes('其他程序')) return
  conflictLoading.value = true
  try { conflictRemotePage.value = props.session ? await props.session.latest() : await store.readLatestPage(activePage.value.id) }
  catch (reason) { saveError.value = saveFailureMessage(reason) }
  finally { conflictLoading.value = false }
}

async function encryptLocalConflict() {
  showingProtectionConflict.value = false
  await protectionControl.value?.open()
}


function draft() {
  if (!loadedPage || locked.value) return null
  const cleanTitle = title.value.trim() || '无标题'
  return { ...loadedPage, icon: '', title: cleanTitle, markdown: composeStoredMarkdown(cleanTitle, bodyMarkdown.value), tags: [...tags.value] }
}

async function persistDocument(page: Page) {
  if (restoredDraft && loadedPage && activePage.value && !pageWriteEqual(loadedPage, activePage.value)) {
    restoredDraftConflict.value = true
    throw new Error('页面已在其他设备更新，已保留未保存草稿，请先查看差异')
  }
  if (props.session) await props.session.save(page)
  else await store.persist(page)
  restoredDraft = false
  retainedPageContent = null
  if (!disposed && loadedPage?.id === page.id) loadedPage = activePage.value ? { ...activePage.value } : null
}

function onInput() {
  approval.value = ''
  const page = draft()
  if (!page) return
  if (retainedPageContent && pageContentEqual(page, retainedPageContent)) return
  retainedPageContent = null
  const current = activePage.value
  // TipTap / 源码区可能在无实质改动时也冒泡 update；无差异则不进自动保存、不刷 updatedAt。
  if (current && pageContentEqual(page, current)) {
    if (loadedDraftScope) clearEditorDraft(loadedDraftScope)
    restoredDraft = false
    restoredDraftConflict.value = false
    if (hasUnsavedChanges.value) {
      hasUnsavedChanges.value = false
      autoSavePending = false
      if (autoSaveTimer) {
        window.clearTimeout(autoSaveTimer)
        autoSaveTimer = undefined
      }
    }
    saveError.value = null
    return
  }
  hasUnsavedChanges.value = true
  saveError.value = null
  changeRevision += 1
  queueAutoSave()
}

async function saveNow() {
  if (leavingWithDraft) return false
  if (locked.value) return true
  if (!(richEditor.value?.flushSource?.({ close: false }) ?? true)) return false
  if (autoSaveTimer) window.clearTimeout(autoSaveTimer)
  if (!hasUnsavedChanges.value) return !saveError.value && !props.session?.error
  await flushAutoSave()
  if (autoSaveFlushing) await autoSaveFlushDone
  return !hasPendingChanges.value && !saveError.value && !props.session?.error
}

async function prepareMobileLeave() {
  if (retainedPageContent && !blockSourceDirty.value) {
    cancelAutoSave()
    leavingWithDraft = true
    return true
  }
  if (await saveNow()) return true
  if (!(richEditor.value?.flushSource?.({ close: false }) ?? true)) return false
  const page = draft()
  if (!page || !loadedPage || !loadedDraftScope) return false
  const privateKey = props.session ? protectedPageKey(page) : undefined
  if (props.session && !privateKey) return false
  try {
    saveEditorDraft(loadedDraftScope, { baseline: loadedPage, page, error: saveError.value || props.session?.error || '工作区尚未保存，草稿已保留' }, privateKey)
    cancelAutoSave()
    leavingWithDraft = true
    store.viewNotice = props.session ? '草稿已保留，重新打开页面可继续编辑；锁定或退出后将清除加密草稿。' : '工作区尚未保存，草稿已保留，重新打开页面可继续编辑。'
    return true
  } catch {
    saveError.value = '无法保留草稿，请复制当前内容后重试保存。'
    return false
  }
}

async function lockDocument() { if (props.session && await saveNow()) props.session.lock() }

async function reloadRemotePage() {
  const pageId = activePage.value?.id
  if (!pageId) return
  if (!conflictConfirm(`将重新载入${remoteConflictLabel.value}版本，当前未保存的本地修改会丢失。是否继续？`)) return
  richEditor.value?.discardSource?.()
  cancelAutoSave()
  const revision = changeRevision
  const isCurrent = () => !disposed && loadedPage?.id === pageId && revision === changeRevision
  try {
    props.session ? await props.session.refresh(isCurrent, true) : await store.resolveConflictLoadRemote(pageId)
    if (!isCurrent()) return
    if (loadedDraftScope) clearEditorDraft(loadedDraftScope)
    loadActivePage()
    saveError.value = null
    conflictRemotePage.value = null
  } catch (reason) {
    saveError.value = saveFailureMessage(reason)
  }
}

async function forceOverwriteRemote() {
  if (!(richEditor.value?.flushSource?.({ close: false }) ?? true)) return
  const page = draft()
  if (!page || writeReview.value) return
  if (!conflictConfirm(`将用本地草稿覆盖${remoteConflictLabel.value}版本，其他设备上的修改会丢失。是否继续？`)) return
  cancelAutoSave()
  try {
    props.session ? await props.session.save(page, true) : await store.resolveConflictOverwriteLocal(page)
    if (loadedDraftScope) clearEditorDraft(loadedDraftScope)
    restoredDraftConflict.value = false
    restoredDraft = false
    hasUnsavedChanges.value = false
    saveError.value = null
    conflictRemotePage.value = null
  } catch (reason) {
    saveError.value = saveFailureMessage(reason)
  }
}

async function copyConflictDraft() {
  try { await navigator.clipboard.writeText(conflictLocalMarkdown.value) }
  catch {
    const input = document.createElement('textarea')
    input.value = conflictLocalMarkdown.value
    input.style.position = 'fixed'
    input.style.opacity = '0'
    document.body.append(input)
    input.select()
    document.execCommand('copy')
    input.remove()
  }
}

async function copyPageLink() {
  const page = activePage.value
  if (!page) return
  const text = `[${page.title || '无标题'}](tie://page/${page.id})`
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const input = document.createElement('textarea')
    input.value = text
    input.style.position = 'fixed'
    input.style.opacity = '0'
    document.body.append(input)
    input.select()
    document.execCommand('copy')
    input.remove()
  }
  copiedLinkNotice.value = true
  if (copiedLinkTimer) window.clearTimeout(copiedLinkTimer)
  copiedLinkTimer = window.setTimeout(() => { copiedLinkNotice.value = false }, 2400)
}

async function revealPageFile() {
  const page = activePage.value
  const source = activeSource.value
  if (!page || !source || !isDesktop) return
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const path = await invoke<string>('page_file_path', {
      pageId: page.id,
      storageSourceId: source.id,
    })
    await revealItemInDir(path)
  } catch (error) {
    window.alert(error instanceof Error ? error.message : '无法定位页面文件')
  }
}

function tieExportFilename(title: string) {
  const safe = title.trim().replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').replace(/^[\s.]+|[\s.]+$/g, '').slice(0, 80) || '无标题'
  return `${safe}.tie`
}

function tieExportText(title: string, pageId: string, sourceId: string) {
  const name = (title.trim() || '无标题').replace(/[\r\n]/g, ' ')
  return `# Tie solution — open with Tie / \`tie open\`
tie_version: 1
kind: solution
name: ${name}
root: .
source_id: ${sourceId}
root_page: ${pageId}
`
}

async function exportTie() {
  const page = activePage.value
  if (!page) return
  const filename = tieExportFilename(page.title || '无标题')
  try {
    if (isDesktop) {
      const { invoke } = await import('@tauri-apps/api/core')
      const { save } = await import('@tauri-apps/plugin-dialog')
      const out = await save({
        title: '导出 .tie',
        defaultPath: filename,
        filters: [{ name: 'Tie', extensions: ['tie'] }],
      })
      if (!out) return
      await invoke('export_tie_file', {
        pageId: page.id,
        storageSourceId: page.storageSourceId,
        title: page.title || '无标题',
        outPath: out,
      })
    } else {
      const blob = new Blob([tieExportText(page.title || '无标题', page.id, page.storageSourceId)], { type: 'text/plain' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      document.body.append(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
    }
  } catch (error) {
    window.alert(error instanceof Error ? error.message : '无法导出 .tie')
    return
  }
  exportedNotice.value = true
  if (exportedTimer) window.clearTimeout(exportedTimer)
  exportedTimer = window.setTimeout(() => { exportedNotice.value = false }, 2400)
}

async function exportPageClosure() {
  if (!await saveNow()) return
  const page = activePage.value
  if (!page || !isDesktop) return
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const { save } = await import('@tauri-apps/plugin-dialog')
    const out = await save({
      title: '导出页面及引用',
      defaultPath: `tie-export-${page.id}`,
    })
    if (!out) return
    await invoke('export_page_closure', {
      pageIdOrTitle: page.id,
      sourceId: page.storageSourceId,
      outDir: out,
      depth: 2,
      withChildren: true,
    })
    exportedNotice.value = true
    if (exportedTimer) window.clearTimeout(exportedTimer)
    exportedTimer = window.setTimeout(() => { exportedNotice.value = false }, 2400)
  } catch (reason) {
    saveError.value = reason instanceof Error ? reason.message : String(reason)
  }
}

async function refreshCurrentPage() {
  if (locked.value || !activePage.value || refreshing.value) return
  if (hasPendingChanges.value && !window.confirm('当前有未保存修改，从存储刷新将丢弃这些修改。是否继续？')) return
  richEditor.value?.discardSource?.()
  if (autoSaveTimer) {
    window.clearTimeout(autoSaveTimer)
    autoSaveTimer = undefined
  }
  refreshing.value = true
  saveError.value = null
  const pageId = activePage.value.id
  const revision = changeRevision
  const isCurrent = () => !disposed && loadedPage?.id === pageId && revision === changeRevision
  try {
    props.session ? await props.session.refresh(isCurrent) : await store.refreshPage(pageId)
    if (!isCurrent()) return
    if (loadedDraftScope) clearEditorDraft(loadedDraftScope)
    loadActivePage()
    conflictRemotePage.value = null
    showingHistory.value = false
    refreshedNotice.value = true
    if (refreshedTimer) window.clearTimeout(refreshedTimer)
    refreshedTimer = window.setTimeout(() => { refreshedNotice.value = false }, 2400)
  } catch (reason) {
    saveError.value = saveFailureMessage(reason)
  } finally {
    refreshing.value = false
  }
}

async function openHistory() {
  if (locked.value || !activePage.value) return
  showingHistory.value = true
  selectedRevision.value = null
  selectedRevisionId.value = null
  revisionPreviewError.value = null
  historyLoading.value = true
  try { revisions.value = await store.listPageRevisions(activePage.value.id) } finally { historyLoading.value = false }
}

async function previewRevision(revision: PageRevision) {
  if (!activePage.value) return
  selectedRevisionId.value = revision.id
  selectedRevision.value = null
  revisionPreviewError.value = null
  revisionPreviewLoading.value = true
  try {
    selectedRevision.value = props.session ? await props.session.readRevision(revision.id) : await store.readPageRevision(activePage.value.id, revision.id)
  } catch {
    revisionPreviewError.value = '无法读取该历史版本，可能已被外部同步工具移除。'
  } finally { revisionPreviewLoading.value = false }
}

async function restoreRevision(revision: PageRevision) {
  if (!activePage.value || !window.confirm(`恢复“${revision.title}”的历史版本？当前内容会先自动保留为新版本。`)) return
  if (hasPendingChanges.value && !await saveNow()) return
  const restored = props.session ? (await props.session.restoreRevision(revision.id), true) : await store.restorePageRevision(activePage.value.id, revision.id)
  if (!restored) return
  loadActivePage()
  showingHistory.value = false
  selectedRevisionId.value = null
}

function onBodyChange(markdown: string) {
  bodyMarkdown.value = markdown
  onInput()
}

function pickUploadFiles() {
  if (locked.value || readonlyPage.value || protectionBusy.value) return
  fileInput.value?.click()
}

function onFileSelection(event: Event) {
  const input = event.target as HTMLInputElement
  const files = [...(input.files ?? [])]
  input.value = ''
  void uploadFiles(files)
}

function insertSourceMarkdown(markdown: string, cursor: { value: number }) {
  const before = bodyMarkdown.value.slice(0, cursor.value)
  const after = bodyMarkdown.value.slice(cursor.value)
  const inserted = `${before && !before.endsWith('\n\n') ? '\n\n' : ''}${markdown}\n\n`
  onBodyChange(`${before}${inserted}${after}`)
  cursor.value += inserted.length
}

function replaceSourceUpload(id: string, href: string) {
  const from = uploadHref(id)
  if (!bodyMarkdown.value.includes(from)) return false
  onBodyChange(bodyMarkdown.value.split(from).join(href))
  return true
}

async function uploadFiles(selection: File[] | DroppedFilesSnapshot, coords?: { left: number; top: number }) {
  const page = activePage.value
  const empty = Array.isArray(selection) ? !selection.length : !selection.files.length && !selection.nativePaths.length
  if (empty || !page || locked.value || protectionBusy.value) return
  if (readonlyPage.value) { window.alert('当前页面为只读，无法上传文件。'); return }
  const privateDocument = Boolean(props.session)
  const sourceMode = store.sourceMode
  let items: UploadItem[]
  try {
    items = await describeUploadItems(selection)
  } catch (error) {
    window.alert(error instanceof Error ? error.message : '无法读取拖入的文件')
    return
  }
  if (disposed || activePage.value?.id !== page.id || sourceMode !== store.sourceMode || readonlyPage.value || locked.value || protectionBusy.value) return
  const target = sourceMode ? null : richEditor.value?.createFileInsertionTarget(coords)
  if (!sourceMode && !target) return
  const failures: string[] = []
  const jobs: { id: string; item: UploadItem }[] = []
  const sourceCursor = { value: sourceEditor.value?.selectionStart ?? bodyMarkdown.value.length }
  for (const item of items) {
    const title = item.name || '文件'
    if (isUploadImage(item)) continue
    if (privateDocument) {
      failures.push(`${title}：加密页面暂不支持普通文件附件，可以上传图片`)
      continue
    }
    const uploadId = newUploadId()
    startFileUpload(uploadId, item.size)
    try {
      if (sourceMode) insertSourceMarkdown(pageFileMarkdown({ title, href: uploadHref(uploadId), image: false }), sourceCursor)
      else target!.beginUpload(uploadId, title)
      jobs.push({ id: uploadId, item })
    } catch (error) {
      failFileUpload(uploadId, error instanceof Error ? error.message : '无法插入附件')
      failures.push(`${title}：${error instanceof Error ? error.message : '无法插入附件'}`)
    }
  }
  for (const job of jobs) {
    void uploadPageFile(page, store.allSources, job.item, privateDocument, (loaded, total) => updateFileUpload(job.id, loaded, total))
      .then((uploaded) => {
        if (disposed) return
        const replaced = !store.sourceMode && activePage.value?.id === page.id && target
          ? target.finishUpload(job.id, uploaded.href)
          : false
        if (!replaced) replaceSourceUpload(job.id, uploaded.href)
        clearFileUpload(job.id)
      })
      .catch((error) => {
        failFileUpload(job.id, error instanceof Error ? error.message : '上传失败')
      })
  }
  try {
    for (const item of items) {
      if (!isUploadImage(item)) continue
      try {
        const uploaded = await uploadPageFile(page, store.allSources, item, privateDocument)
        if (disposed || activePage.value?.id !== page.id) break
        if (sourceMode) insertSourceMarkdown(pageFileMarkdown(uploaded), sourceCursor)
        else target!.insert(uploaded)
      } catch (error) {
        failures.push(`${item.name || '文件'}：${error instanceof Error ? error.message : '上传失败'}`)
      }
    }
  } finally {
    target?.dispose()
  }
  if (failures.length) window.alert(failures.join('\n'))
}

function onFileDragOver(event: DragEvent) {
  const transfer = event.dataTransfer
  if (!transfer || !isFileDrop(transfer)) return
  event.preventDefault()
  const editable = !locked.value && !readonlyPage.value && !protectionBusy.value
  transfer.dropEffect = editable ? 'copy' : 'none'
  draggingFiles.value = editable
}

function onFileDragLeave(event: DragEvent) {
  if (event.relatedTarget instanceof Node && (event.currentTarget as HTMLElement).contains(event.relatedTarget)) return
  draggingFiles.value = false
}

function onFileDragCapture(event: DragEvent) {
  if (!externalFileDrag(event.dataTransfer)) return
  // WebKit 和 WebView 在捕获阶段调用 getData 会得到空字符串，并清掉目标元素随后才能读到的路径。
  // 这里只拦住浏览器把路径写进正文，读取留到编辑器自己的 drop。
  event.preventDefault()
}

function onFileDrop(event: DragEvent) {
  draggingFiles.value = false
  const marked = event as DragEvent & { tieFileDropHandled?: boolean }
  if (marked.tieFileDropHandled) return
  const selection = captureDroppedFiles(event.dataTransfer)
  if (!selection) return
  marked.tieFileDropHandled = true
  event.preventDefault()
  event.stopPropagation()
  void uploadFiles(selection, { left: event.clientX, top: event.clientY })
}

function onFileDropSnapshot(selection: DroppedFilesSnapshot, coords: { left: number; top: number }) {
  void uploadFiles(selection, coords)
}

function nativeDropPoint(position: { x: number; y: number }) {
  const scale = window.devicePixelRatio || 1
  const left = position.x / scale
  const top = position.y / scale
  const scroll = documentRoot.value?.closest('.editor-scroll')
  if (!(scroll instanceof HTMLElement)) return null
  const rect = scroll.getBoundingClientRect()
  if (left < rect.left || left > rect.right || top < rect.top || top > rect.bottom) return null
  return { left, top }
}

function editorCanAcceptFileDrop() {
  return !locked.value && !readonlyPage.value && !protectionBusy.value
}

function onNativeFileDrag(event: DragDropEvent) {
  if (event.type === 'leave') {
    draggingFiles.value = false
    return
  }
  const point = nativeDropPoint(event.position)
  if (event.type === 'enter' || event.type === 'over') {
    draggingFiles.value = Boolean(point) && editorCanAcceptFileDrop()
    return
  }
  draggingFiles.value = false
  if (!point || !editorCanAcceptFileDrop() || !event.paths.length) return
  void uploadFiles({ files: [], nativePaths: event.paths }, point)
}

function onBlockSourceDirty(dirty: boolean) {
  blockSourceDirty.value = dirty
  if (dirty) cancelAutoSave()
  else if (hasUnsavedChanges.value) queueAutoSave()
}

function onTitleChange(value: string) { title.value = value; onInput() }
function addTags(value: string) {
  const additions = value.split(',').map((tag) => tag.trim()).filter(Boolean)
  if (!additions.length) return
  tags.value = [...new Set([...tags.value, ...additions])]
  tagDraft.value = ''
  tagSuggestions.value = tagSuggestions.value.filter((suggestion) => !additions.includes(suggestion.tag))
  onInput()
}
function removeTag(tag: string) { tags.value = tags.value.filter((item) => item !== tag); onInput() }
function selectTag(tag: string) { store.openTags(tag) }
async function generateTagSuggestions() {
  if (tagSuggestLoading.value) return
  tagSuggestLoading.value = true
  try {
    const input = {
      title: title.value,
      markdown: bodyMarkdown.value,
      existingTags: tags.value,
      workspaceTags: knownDocumentTags.value,
    }
    const aiConfig = loadAiTaggingConfig()
    const aiSuggestions = !deviceOnly.value && !props.session && aiTaggingReady(aiConfig)
      ? await suggestTagsWithAi(aiConfig, input, backend.profile).catch((error) => {
        console.warn('AI 标签提取失败', error)
        return []
      })
      : []
    const localSuggestions = suggestTags(input)
    const merged = new Map<string, TagSuggestion>()
    for (const suggestion of [...aiSuggestions, ...localSuggestions]) {
      const existing = merged.get(suggestion.tag.toLocaleLowerCase())
      merged.set(suggestion.tag.toLocaleLowerCase(), existing
        ? { ...existing, score: existing.score + suggestion.score, reasons: [...new Set([...existing.reasons, ...suggestion.reasons])] }
        : suggestion)
    }
    tagSuggestions.value = [...merged.values()].sort((a, b) => b.score - a.score || a.tag.localeCompare(b.tag, 'zh-CN')).slice(0, 8)
  } finally {
    tagSuggestLoading.value = false
  }
}
function acceptTagSuggestions() {
  if (!tagSuggestions.value.length) return
  addTags(tagSuggestions.value.map((suggestion) => suggestion.tag).join(','))
  tagSuggestions.value = []
}

function navigateToPage(pageId: string) { store.openPage(pageId) }

function toggleSourceMode() {
  if (!(richEditor.value?.flushSource?.({ close: true }) ?? true)) return
  store.toggleSourceMode()
}
function toggleLiveMarkdown() {
  if (!(richEditor.value?.flushSource?.({ close: true }) ?? true)) return
  store.toggleLiveMarkdown()
}
function undo() { richEditor.value?.undo() }
function redo() { richEditor.value?.redo() }

function revealCurrentPage(event: PointerEvent) {
  if (event.button === 0) store.revealActivePageInTree()
}

function onEditorSurfaceClick(event: MouseEvent) {
  const target = event.target
  if (!(target instanceof Element)) return
  if (!target.classList.contains('editor-scroll') && !target.classList.contains('document') && !target.classList.contains('source-editor-panel')) return
  if (store.sourceMode) {
    sourceEditor.value?.focus()
    return
  }
  richEditor.value?.focusBlank?.(event)
}

function openFind() {
  if (!(richEditor.value?.flushSource?.({ close: true }) ?? true)) return
  showingFind.value = true
  void nextTick(() => documentRoot.value?.querySelector<HTMLInputElement>('.document-find input')?.focus())
}
function closeFind() {
  showingFind.value = false
  findQuery.value = ''
  findReplacement.value = ''
  findResult.value = { count: 0, index: 0 }
  replaceNotice.value = ''
}
function findInSource(direction: number, focusResult = true) {
  const input = sourceEditor.value
  const query = findQuery.value.trim()
  if (!input || !query) return { count: 0, index: 0 }
  const text = input.value.toLocaleLowerCase()
  const needle = query.toLocaleLowerCase()
  const matches: number[] = []
  let offset = text.indexOf(needle)
  while (offset >= 0) {
    matches.push(offset)
    offset = text.indexOf(needle, offset + Math.max(needle.length, 1))
  }
  if (!matches.length) return { count: 0, index: 0 }
  const cursor = direction > 0 ? input.selectionEnd : input.selectionStart
  let index = direction > 0 ? matches.findIndex((position) => position >= cursor) : matches.map((position, matchIndex) => ({ position, matchIndex })).reverse().find((item) => item.position < cursor)?.matchIndex ?? -1
  if (index < 0) index = direction > 0 ? 0 : matches.length - 1
  if (focusResult) input.focus()
  input.setSelectionRange(matches[index], matches[index] + query.length)
  return { count: matches.length, index: index + 1 }
}
function findNext(direction = 1, focusResult = true) {
  replaceNotice.value = ''
  findResult.value = store.sourceMode ? findInSource(direction, focusResult) : richEditor.value?.findText(findQuery.value, direction, focusResult) ?? { count: 0, index: 0 }
}
function replaceAll() {
  if (!(richEditor.value?.flushSource?.({ close: true }) ?? true)) return
  const query = findQuery.value.trim()
  if (!query) return
  const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let count = 0
  bodyMarkdown.value = bodyMarkdown.value.replace(new RegExp(escapedQuery, 'gi'), () => {
    count += 1
    return findReplacement.value
  })
  if (!count) {
    replaceNotice.value = '无匹配项'
    return
  }
  onInput()
  findResult.value = { count: 0, index: 0 }
  replaceNotice.value = `已替换 ${count} 处`
}

function onShortcut(event: KeyboardEvent) {
  if (locked.value || protectionBusy.value) return
  if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === 's') {
    event.preventDefault()
    void saveNow()
    return
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === 'f') {
    event.preventDefault()
    openFind()
    return
  }
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLocaleLowerCase() === 'f') {
    event.preventDefault()
    store.openSearch()
    return
  }
  if ((event.ctrlKey || event.metaKey) && event.key === '/') {
    event.preventDefault()
    toggleSourceMode()
    return
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === 'r' && !event.shiftKey && !event.altKey) {
    event.preventDefault()
    void refreshCurrentPage()
  }
}

function onWorkspaceCommand(event: Event) {
  if (event.type === 'tie:convert-page-protection') {
    const detail = (event as CustomEvent<{ pageId: string; sourceId: string }>).detail
    const target = protectionPage.value
    if (target && detail?.pageId === target.id && detail.sourceId === target.storageSourceId) void protectionControl.value?.open()
    return
  }
  if (locked.value || protectionBusy.value) return
  if (event.type === 'tie:find-in-page') openFind()
  else if (event.type === 'tie:toggle-source-mode') toggleSourceMode()
  else if (event.type === 'tie:open-page-history') void openHistory()
  else if (event.type === 'tie:refresh-page') void refreshCurrentPage()
}

function onMobileBack(event: Event) {
  const detail = (event as CustomEvent<{ handled?: boolean }>).detail
  if (!detail || detail.handled) return
  if (statusMenuOpen.value) {
    closeStatusMenu()
    detail.handled = true
    return
  }
  if (conflictRemotePage.value) {
    conflictRemotePage.value = null
    detail.handled = true
    return
  }
  if (showingHistory.value) {
    showingHistory.value = false
    detail.handled = true
    return
  }
  if (showingFind.value) {
    showingFind.value = false
    detail.handled = true
  }
}

function saveWhenHidden() {
  if (document.visibilityState === 'hidden' && hasPendingChanges.value && !retainedPageContent) void saveNow()
}

let unregisterEditorSave: (() => void) | undefined
let unregisterExit: (() => void) | undefined
let unregisterEditorLeave: (() => void) | undefined
let unlistenNativeDrop: (() => void) | undefined
watch(statusBar, (bar, _previous, onCleanup) => {
  const observer = new ResizeObserver(() => { void measureStatusBar() })
  if (bar) observer.observe(bar)
  void measureStatusBar()
  onCleanup(() => observer.disconnect())
})
watch([() => props.mobileLayout, () => isMobileClient.value, () => store.sourceMode, wordCount], () => { void measureStatusBar() })

function onStatusMenuKey(event: KeyboardEvent) {
  if (!statusMenuOpen.value || event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation()
  closeStatusMenu()
}

onMounted(() => {
  if (isDesktop) {
    void getCurrentWebview().onDragDropEvent((event) => onNativeFileDrag(event.payload)).then((unlisten) => {
      if (disposed) unlisten()
      else unlistenNativeDrop = unlisten
    })
  }
  unregisterEditorSave = store.registerEditorSaveHandler(saveNow, () => hasPendingChanges.value)
  unregisterExit = registerExitEditor({
    pending: () => hasPendingChanges.value || protectionBusy.value || Boolean(props.session?.busy),
    save: async () => {
      if (protectionBusy.value || props.session?.busy) return false
      if (autoSaveFlushing) await autoSaveFlushDone
      return saveNow()
    },
  })
  unregisterEditorLeave = store.registerEditorLeaveHandler(prepareMobileLeave)
  window.addEventListener('keydown', onShortcut)
  document.addEventListener('visibilitychange', saveWhenHidden)
  window.addEventListener('tie:find-in-page', onWorkspaceCommand)
  window.addEventListener('tie:toggle-source-mode', onWorkspaceCommand)
  window.addEventListener('tie:open-page-history', onWorkspaceCommand)
  window.addEventListener('tie:refresh-page', onWorkspaceCommand)
  window.addEventListener('tie:convert-page-protection', onWorkspaceCommand)
  window.addEventListener('tie:mobile-back', onMobileBack)
  document.addEventListener('pointerdown', onStatusMenuPointer)
  window.addEventListener('keydown', onStatusMenuKey)
})
onBeforeUnmount(() => {
  unlistenNativeDrop?.()
  unregisterEditorSave?.()
  unregisterExit?.()
  unregisterEditorLeave?.()
  if (hasPendingChanges.value && !leavingWithDraft) void saveNow().finally(() => { bodyMarkdown.value = ''; selectedRevision.value = null; conflictRemotePage.value = null })
  disposed = true
  window.removeEventListener('keydown', onShortcut)
  document.removeEventListener('visibilitychange', saveWhenHidden)
  window.removeEventListener('tie:find-in-page', onWorkspaceCommand)
  window.removeEventListener('tie:toggle-source-mode', onWorkspaceCommand)
  window.removeEventListener('tie:open-page-history', onWorkspaceCommand)
  window.removeEventListener('tie:refresh-page', onWorkspaceCommand)
  window.removeEventListener('tie:convert-page-protection', onWorkspaceCommand)
  window.removeEventListener('tie:mobile-back', onMobileBack)
  document.removeEventListener('pointerdown', onStatusMenuPointer)
  window.removeEventListener('keydown', onStatusMenuKey)
  if (copiedLinkTimer) window.clearTimeout(copiedLinkTimer)
  if (exportedTimer) window.clearTimeout(exportedTimer)
  if (refreshedTimer) window.clearTimeout(refreshedTimer)
  if (autoSaveTimer) window.clearTimeout(autoSaveTimer)
})

async function createOriginalPageAndIncludeInView(createOriginalPage: () => Promise<Page>) {
  const view = store.activeView
  const created = await createOriginalPage()
  if (view && store.activeView?.id === view.id && store.canEditView(view.id)
    && (!view.sourceId || pageBoundToSource(created, view.sourceId))) {
    await store.addPagesToView(view.id, [created.id])
  }
  return created
}

async function expandToChild(title: string) {
  const parent = activePage.value
  if (!parent) throw new Error('没有打开的页面')
  const cleanTitle = title.trim().replace(/\s+/g, ' ').slice(0, 120)
  if (!cleanTitle) throw new Error('请先选中要展开的文字')
  return createOriginalPageAndIncludeInView(async () => {
    if (props.session) return props.session.createPage(cleanTitle, parent.id)
    const created = await workspaceService.createPage(parent.id, parent.storageSourceId)
    const saved = await workspaceService.savePage({
      ...created,
      title: cleanTitle,
      markdown: `# ${cleanTitle}\n\n`,
      updatedAt: new Date().toISOString(),
    })
    const index = store.pages.findIndex((page) => page.id === saved.id)
    if (index === -1) store.pages.push(saved)
    else store.pages[index] = saved
    store.expandPage(parent.id)
    store.showingTrash = false
    return saved
  })
}
async function createChild() {
  if (!activePage.value) return
  if (props.session) {
    const session = props.session
    const parentId = activePage.value.id
    const child = await createOriginalPageAndIncludeInView(() => session.createPage('无标题', parentId))
    store.openPage(child.id)
  }
  else if (store.activeView) await store.createPageInView(activePage.value.id)
  else await store.createChildPage(activePage.value.id)
}
async function createLinkedPage(title: string) {
  return createOriginalPageAndIncludeInView(() => props.session ? props.session.createPage(title, null) : store.createLinkedPage(title))
}
defineExpose({ saveNow })
</script>

<template>
  <main v-if="activePage" class="editor-pane" :class="{ 'mobile-editor-pane': props.mobileLayout }">
    <header v-if="!store.publicShare" class="editor-header">
      <button
        v-if="props.mobileLayout || isMobileClient"
        type="button"
        class="mobile-editor-back"
        aria-label="返回列表"
        @click="emit('mobile-back')"
      >←</button>
      <nav v-if="!props.mobileLayout" class="breadcrumbs" aria-label="页面层级"><span>{{ deviceOnly || store.isCollabSourceId(activePage.storageSourceId) ? rawActiveSource?.name : store.workspace?.name ?? '我的知识库' }}</span><span v-if="collabRoleLabel" class="breadcrumb-role" :title="`你对这一页的权限：${collabRoleLabel}`">{{ collabRoleLabel }}</span><template v-for="(page, index) in breadcrumbs" :key="page.id"><span>›</span><button :class="{ current: index === breadcrumbs.length - 1 }" :title="page.title" @click="store.openPage(page.id)">{{ page.title }}</button></template></nav>
      <h1 v-else class="mobile-editor-title">{{ activePage.title }}</h1>
      <div class="save-state" :inert="locked || protectionBusy"><button v-if="session && !locked" type="button" class="history-button" aria-label="锁定页面" title="锁定页面" @click="lockDocument"><LockKeyhole :size="14" /></button><div v-if="activeSource" class="document-source-badge" :class="activeSource.kind"><span class="source-select-trigger is-label" :title="workspaceBadgeTitle">{{ sourceShortLabel(activeSource.name) }}</span></div><span class="save-dot" :class="{ saving: store.saving, pending: status === '未同步', synced: status === '已同步', conflict: status === '冲突', local: status === '本地' || status === '云端', error: Boolean(saveError) }" :title="statusTitle"></span><span v-if="status !== '已同步' && status !== '未同步' && status !== '冲突'" :title="statusTitle">{{ status }}</span><button v-if="hasRemoteConflict" class="save-retry-button" :disabled="conflictLoading"  :title="hasProtectionConflict ? '处理页面保护状态' : '查看本地草稿与远程当前版本'" @click="loadConflictPreview">{{ conflictLoading ? '读取中…' : hasProtectionConflict ? '处理保护状态' : '查看差异' }}</button><button v-else-if="saveError" class="save-retry-button" :disabled="store.saving" :title="saveError || '重新尝试保存当前页面'" @click="saveNow">重试</button> <button v-if="!store.publicShare" class="history-button" :disabled="refreshing" title="从工作区刷新当前页面（Ctrl/Cmd + R）" @click="refreshCurrentPage">↻</button><button v-if="isDesktop && !store.publicShare && !isBackendRemoteSourceId(activeSource?.id ?? '')" class="history-button" title="在文件管理器中定位当前 Markdown 文件" @click="revealPageFile">⌖</button><button v-if="!store.publicShare" class="history-button" title="页面版本历史" @click="openHistory">◷</button><button v-if="!isDesktop && !store.publicShare" class="copy-link-button" title="导入 .tiez" @click="store.importTiezBrowser()">导入</button><button v-if="!isDesktop" class="copy-link-button" title="导出当前工作区为 .tiez" @click="store.exportTiezBrowser()">.tiez</button><button class="copy-link-button" title="导出 .tie，以当前页面为根" @click="exportTie">⇩</button><button v-if="isDesktop" class="copy-link-button" title="导出此页及引用（闭包）" @click="exportPageClosure">⇪</button><button class="copy-link-button" title="复制 Markdown 页面链接" @click="copyPageLink">↗</button><button class="favorite-button" :class="{ active: isFavorite }" :title="isFavorite ? '取消收藏页面' : '收藏页面'" @click="store.toggleFavorite(activePage.id)">{{ isFavorite ? '★' : '☆' }}</button></div>
      <PageProtectionControl v-if="protectionPage" ref="protectionControl" :page="protectionPage" :prepare="saveNow" :locked="locked" @busy="protectionBusy = $event" />
    </header>
    <section v-if="writeReview || splitStatus" class="knowledge-write-notice" aria-label="核对写入范围">
      <p v-if="splitStatus" role="status">{{ splitStatus }} <button type="button" @click="splitStatus = ''">知道了</button></p>
      <template v-if="writeReview">
        <strong v-if="writeReview.blocked" role="alert">疑似包含凭据，已暂停保存。请移除密码、密钥或令牌。</strong>
        <template v-else>
          <strong>新内容含有设备路径或地址，已暂停保存。</strong>
          <span>保存到「{{ writeReview.names.join('、') }}」后，{{ writeReview.audience }}可能看到这些内容。</span>
          <div class="knowledge-write-choices">
            <button type="button" :disabled="splitBusy" @click="reviewing = !reviewing">{{ reviewing ? '收起预览' : '查看并拆分' }}</button>
            <button type="button" :disabled="splitBusy" @click="approveDeviceValues">确认在当前工作区保留设备信息</button>
          </div>
          <div v-if="reviewing">
            <b>含设备值的新增或修改行</b>
            <pre>{{ writeReview.lines.join('\n') }}</pre>
            <template v-if="writeReview.destination">
              <b>原页将保留的正文</b>
              <pre>{{ writeReview.remaining || '（空正文）' }}</pre>
              <p>先把上面的设备信息单独保存到「{{ writeReview.destination.name }}」，核对成功后再保存原页。标题、标签和既有历史不变。</p>
              <button type="button" :disabled="splitBusy" @click="splitDeviceValues">{{ splitBusy ? '正在核对本机记录…' : '分开保存两份' }}</button>
            </template>
            <span v-else>请手动调整内容，或确认保留在当前工作区。自动拆分需要可用的本地工作区，且仅支持正文。</span>
          </div>
        </template>
      </template>
    </section>
    <aside v-if="showingHistory" class="history-popover">
      <div class="history-popover-heading"><strong>页面历史</strong><button aria-label="关闭页面历史" @click="showingHistory = false">×</button></div>
      <p v-if="historyLoading" class="muted">正在读取历史版本…</p>
      <p v-else-if="!revisions.length" class="muted">尚无历史版本。页面内容发生保存变化后会自动生成。</p>
      <div v-for="revision in revisions" v-else :key="revision.id" class="history-revision" :class="{ selected: selectedRevisionId === revision.id }"><button @click="previewRevision(revision)"><span><strong>{{ revision.title }}</strong><small>{{ revision.savedAt.slice(0, 19).replace('T', ' ') }}</small></span><em>预览</em></button><button class="history-restore" @click="restoreRevision(revision)">恢复</button></div>
      <section v-if="selectedRevision || revisionPreviewLoading || revisionPreviewError" class="revision-preview"><p v-if="revisionPreviewLoading" class="muted">正在读取版本内容…</p><p v-else-if="revisionPreviewError" class="revision-preview-error">{{ revisionPreviewError }}</p><template v-else-if="selectedRevision"><strong>{{ selectedRevision.title }}</strong><small>{{ selectedRevision.tags.length ? `# ${selectedRevision.tags.join('  # ')}` : '无标签' }}</small><pre>{{ selectedRevision.markdown }}</pre></template></section>
    </aside>
    <div v-if="showingProtectionConflict && protectionConflict" class="conflict-dialog-backdrop" @mousedown.self="showingProtectionConflict = false">
      <section class="conflict-dialog" role="dialog" aria-modal="true" aria-label="页面保护状态不同">
        <header><div><strong>页面保护状态不同</strong><small>两边的正文、历史、讨论和附件均已保留，需要先对齐保护状态再同步。</small></div><button aria-label="关闭" @click="showingProtectionConflict = false">×</button></header>
        <p>本机：{{ protectionConflict.localEncrypted ? '加密页面' : '普通页面' }} · 服务器：{{ protectionConflict.remoteEncrypted ? '加密页面' : '普通页面' }}</p>
        <p v-if="canEncryptLocalConflict">输入服务器页面已有的密码，将本机页面一起加密；不会直接覆盖任一方的正文。</p>
        <p v-else>请先解锁加密页面，再从页面的「⋯」菜单选择转换方式，对齐本机与服务器的保护状态。</p>
        <footer><button @click="showingProtectionConflict = false">稍后处理</button><button v-if="canEncryptLocalConflict" class="conflict-load-button" @click="encryptLocalConflict">解锁并加密本机</button></footer>
      </section>
    </div>
    <div v-if="conflictRemotePage" class="conflict-dialog-backdrop" @mousedown.self="conflictRemotePage = null">
      <section class="conflict-dialog" role="dialog" aria-modal="true" aria-label="页面同步冲突">
        <header><div><strong>{{ hasSyncConflict ? '检测到未保存草稿与远端不一致' : (activeSource?.kind === 'local' || activeSource?.kind === 'smb' ? '页面文件已在磁盘上被修改' : '页面已在其他设备更新') }}</strong><small>{{ hasSyncConflict ? '同步会自动保留较新正文；这里只处理编辑器里还未保存的草稿。' : `先对照内容，再决定是否载入${remoteConflictLabel}版本。` }}</small></div><button aria-label="关闭" @click="conflictRemotePage = null">×</button></header>
        <div class="conflict-version-grid"><section><strong>本地未保存草稿</strong><small>{{ title || '无标题' }}</small><pre><code v-for="(line, index) in conflictDiff.local" :key="`local-${index}`" :class="line.kind">{{ line.text || ' ' }}</code></pre></section><section><strong>{{ remoteConflictLabel }}当前版本</strong><small>{{ conflictRemotePage.updatedAt.slice(0, 19).replace('T', ' ') }}</small><pre><code v-for="(line, index) in conflictDiff.remote" :key="`remote-${index}`" :class="line.kind">{{ line.text || ' ' }}</code></pre></section></div>
        <footer><button @click="copyConflictDraft">复制本地草稿</button><button @click="conflictRemotePage = null">保留草稿</button><button :disabled="store.saving" @click="forceOverwriteRemote">{{ store.saving ? '覆盖中…' : `覆盖${remoteConflictLabel}版本` }}</button><button class="conflict-load-button" @click="reloadRemotePage">载入{{ remoteConflictLabel }}版本</button></footer>
      </section>
    </div>
    <div v-if="!session && store.activeView && !store.pageInActiveView(activePage.id)" class="view-outside-notice" role="status">
      <span>视图外页面 · {{ store.pageOriginPath(activePage.id) }}</span>
      <button v-if="canIncludeActivePageInView" type="button" @click="store.addPagesToView(store.activeView.id, [activePage.id])">收入当前视图</button>
      <button type="button" @click="store.locatePageInWorkspace(activePage.id)">定位原页面</button>
    </div>
    <input ref="fileInput" type="file" multiple hidden aria-label="选择上传文件" @change="onFileSelection" />
    <div v-if="draggingFiles" class="file-drop-hint" role="status">松开即可上传文件</div>
    <div class="editor-scroll" :class="{ 'is-file-drop': draggingFiles }" :inert="protectionBusy" @pointerdown.capture="revealCurrentPage" @click="onEditorSurfaceClick" @dragenter="onFileDragOver" @dragover="onFileDragOver" @dragleave="onFileDragLeave" @drop.capture="onFileDragCapture" @drop="onFileDrop">
      <article ref="documentRoot" class="document" @click="onEditorSurfaceClick">
        <slot v-if="locked" name="unlock"></slot>
        <template v-else>
        <div v-if="showingFind" class="document-find" role="search">
          <input v-model="findQuery" autofocus placeholder="在当前页面查找" aria-label="在当前页面查找" @input="findNext(1, false)" @keydown.enter.prevent="findNext($event.shiftKey ? -1 : 1)" @keydown.escape.prevent="closeFind" />
          <span>{{ findQuery ? (findResult.count ? `${findResult.index}/${findResult.count}` : '无结果') : '' }}</span>
          <button title="上一个结果（Shift + Enter）" @click="findNext(-1)">↑</button>
          <button title="下一个结果（Enter）" @click="findNext(1)">↓</button>
          <input v-model="findReplacement" class="find-replacement" placeholder="替换为" aria-label="替换为" @keydown.escape.prevent="closeFind" />
          <button class="find-replace-button" :disabled="!findQuery.trim()" title="替换当前页面正文中的全部匹配项" @click="replaceAll">全部替换</button>
          <button title="关闭查找（Esc）" @click="closeFind">×</button>
          <small v-if="replaceNotice">{{ replaceNotice }}</small>
        </div>
        <div v-if="store.sourceMode" class="source-editor-panel">
          <DocumentMeta :title="title" :tags="tags" :tag-draft="tagDraft" :suggestions="tagSuggestions" :known-tags="knownDocumentTags" :local="deviceOnly" :readonly="readonlyPage" @update:title="onTitleChange" @update:tag-draft="tagDraft = $event" @add-tags="addTags" @remove-tag="removeTag" @select-tag="selectTag" @suggest="generateTagSuggestions" @accept-suggestions="acceptTagSuggestions" />
          <textarea ref="sourceEditor" v-model="bodyMarkdown" class="source-editor" aria-label="Markdown 源码" :spellcheck="store.spellcheckEnabled" :readonly="readonlyPage" @input="onInput" @drop="onFileDrop"></textarea>
        </div>
        <TiptapEditor v-else ref="richEditor" :model-value="bodyMarkdown" :pages="store.pages" :sources="store.allSources" :page-id="activePage.id" :spellcheck="store.spellcheckEnabled" :background-started="store.backgroundStarted" :create-linked-page="createLinkedPage" :expand-to-child="expandToChild" enable-pheromone enable-block-source file-upload :live-markdown="store.liveMarkdownEnabled" :private-document="Boolean(session)" :protected-page-actions="Boolean(session)" :readonly="readonlyPage" @update:model-value="onBodyChange" @source-dirty="onBlockSourceDirty" @navigate="navigateToPage" @create-child="createChild" @upload-files="pickUploadFiles" @drop-files="onFileDropSnapshot">
          <template #meta><DocumentMeta :title="title" :tags="tags" :tag-draft="tagDraft" :suggestions="tagSuggestions" :known-tags="knownDocumentTags" :local="deviceOnly" :readonly="readonlyPage" @update:title="onTitleChange" @update:tag-draft="tagDraft = $event" @add-tags="addTags" @remove-tag="removeTag" @select-tag="selectTag" @suggest="generateTagSuggestions" @accept-suggestions="acceptTagSuggestions" /></template>
        </TiptapEditor>
        <section v-if="!store.publicShare && childPages.length" class="document-child-pages" aria-label="子页面">
          <h2 class="document-child-pages-title">子页面</h2>
          <div class="document-child-pages-list">
            <button
              v-for="page in childPages"
              :key="page.id"
              type="button"
              class="document-child-page-card"
              @click.stop="store.openPage(page.id)"
            >{{ page.title || '无标题' }}</button>
          </div>
        </section>
        </template>
      </article>
    </div>
    <footer v-if="!store.publicShare" ref="statusBar" class="editor-statusbar">
      <button v-if="!props.mobileLayout && !isMobileClient" title="收起或展开左侧栏" @click="emit('toggle-sidebar')">▤ 侧栏</button>
      <button class="statusbar-mobile-hide" title="切换专注模式（Ctrl/Cmd + Shift + Enter）" @click="emit('toggle-focus')">⛶ 专注</button>
      <template v-if="!store.sourceMode"><button :disabled="locked" class="statusbar-mobile-hide" title="撤销（Ctrl/Cmd + Z）" @click="undo">↶ 撤销</button><button :disabled="locked" class="statusbar-mobile-hide" title="重做（Ctrl/Cmd + Shift + Z）" @click="redo">↷ 重做</button></template>
      <button :disabled="locked || readonlyPage || protectionBusy" aria-label="上传文件" title="上传文件副本，也可直接拖入正文。大文件会在后台分片上传" @click="pickUploadFiles">上传文件</button>
      <button v-show="statusShown('source')" :disabled="locked" :class="{ active: store.sourceMode }" title="切换 Markdown 源码模式（Ctrl/Cmd + /）" @click="toggleSourceMode">&lt;/&gt; 源码</button>
      <button v-if="!store.sourceMode" v-show="statusShown('live')" :disabled="locked" :class="{ active: store.liveMarkdownEnabled }" :aria-pressed="store.liveMarkdownEnabled" title="光标进入普通段落或标题时显示 Markdown；复杂块可右键编辑源码" @click="toggleLiveMarkdown">即时源码</button>
      <span v-show="statusShown('spellcheck') || statusShown('count')" class="status-divider"></span>
      <button v-show="statusShown('spellcheck')" :class="{ active: store.spellcheckEnabled }" :title="store.spellcheckEnabled ? '关闭拼写检查' : '开启拼写检查'" @click="store.toggleSpellcheck">✓ 拼写检查</button>
      <span v-show="statusShown('count')" class="word-count">字数 {{ wordCount }}</span>
      <button v-if="statusCollapsed.length" ref="statusOverflowButton" type="button" class="statusbar-overflow" aria-label="更多编辑操作" aria-haspopup="menu" :aria-expanded="statusMenuOpen" @click="statusMenuOpen ? closeStatusMenu() : openStatusMenu()">⋯</button>
      <button class="context-toggle-button" title="收起或展开右侧栏（Ctrl/Cmd + Shift + \\）" @click="emit('toggle-context')">◎ 关系</button>
    </footer>
    <Teleport to="body">
      <div v-if="statusMenuOpen" ref="statusMenu" class="tree-action-menu tree-action-menu-portal statusbar-overflow-menu" role="menu" aria-label="更多编辑操作" :style="statusMenuStyle">
        <template v-for="action in statusMenuActions" :key="action.id">
          <p v-if="!action.run">{{ action.label }}</p>
          <button v-else type="button" role="menuitemcheckbox" :aria-checked="action.pressed" :disabled="action.disabled" :class="{ active: action.pressed }" @click="runStatusMenuAction(action)">{{ action.label }}</button>
        </template>
      </div>
    </Teleport>
  </main>
  <main v-else class="empty-editor">
    <button class="empty-editor-sidebar-toggle" type="button" @click="emit('toggle-sidebar')">▤ 打开侧栏</button>
    <h1>还没有页面</h1>
    <p>{{ isDesktop ? '从左侧新建页面，或打开 .tie / .tiez / Markdown。' : '从左侧新建页面，或导入 .tiez 压缩包到浏览器工作区。' }}</p>
    <div class="empty-editor-actions">
      <button v-if="!store.activeView || store.canEditView(store.activeView.id)" type="button" @click="store.activeView ? store.createPageInView(null) : store.createPage(null)">＋ 新建页面</button>
      <button v-if="isDesktop" type="button" @click="store.openFromFiles()">📂 从文件打开</button>
      <button v-if="!isDesktop" type="button" @click="store.importTiezBrowser()">导入 .tiez</button>
      <button v-if="!isDesktop && store.pages.length" type="button" @click="store.exportTiezBrowser()">导出 .tiez</button>
    </div>
  </main>
</template>

<style scoped>
.knowledge-write-notice {
  flex: 0 1 auto; max-height: 42%; overflow: auto; padding: 10px 18px; line-height: 1.55;
  font-size: 13px; background: color-mix(in srgb, #d39212 11%, var(--bg-main));
  border-block-end: 1px solid var(--border); overflow-wrap: anywhere;
}
.knowledge-write-notice p { margin: 4px 0; }
.knowledge-write-notice strong { margin-inline-end: 8px; }
.knowledge-write-notice pre {
  white-space: pre-wrap; overflow-wrap: anywhere; margin: 6px 0 10px;
  padding: 8px; border-radius: 6px; background: var(--bg-main);
}
.knowledge-write-choices { display: flex; gap: 6px; flex-wrap: wrap; margin: 6px 0; }
.knowledge-write-notice button { border: 1px solid var(--border); padding: 5px 10px; border-radius: 6px; background: var(--bg-main); color: inherit; }
.knowledge-write-notice button:hover { text-decoration: underline; }
</style>
