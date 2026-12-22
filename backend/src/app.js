import bcrypt from 'bcryptjs'
import cors from 'cors'
import express from 'express'
import jwt from 'jsonwebtoken'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { store } from './store.js'
import { watchWorkspace } from './live.js'
import * as workspaceStorage from './workspace-storage.js'
import { ensureWorkspaceSolution, getWorkspacePage } from './workspace-pages.js'
import { addPageSignal, readReviews, resolvePageSignal, saveMergedReviews } from './reviews.js'
import { requestChangeOrigin } from './change-origin.js'
import {
  listWorkspaceFiles,
  getWorkspaceFile,
  upsertWorkspaceFileMeta,
  saveWorkspaceFileBlob,
  readWorkspaceFileBlob,
} from './workspace-files.js'
import { mimeFromAssetName } from './assets.js'
import { suggestTags } from './ai.js'
import { assertProductionReady, createCorsMiddleware, resolveJwtSecret } from './config.js'
import { handleMcpRequest, mcpAccessFor, mcpStatus, mcpUrlForRequest } from './mcp-http.js'
import { applySettingsPatch, detectCli, loadSettings, publicSettings } from './settings.js'
import { createMcpToken, deleteMcpToken, deleteMcpTokensForWorkspace, listMcpTokens, revealMcpToken } from './mcp-tokens.js'
import { assertUniqueUserIdentity, findUserByLogin, publicUser, roleForNewUser, userRole, verifyPassword } from './accounts.js'
import { issueSession, revokeSession, rotateSession } from './sessions.js'
import { mountAdmin } from './admin.js'
import { fileURLToPath } from 'node:url'
import { assertResourceId } from './resource-id.js'
import { deleteWorkspaceKnowledge } from './knowledge-catalog.js'
import { mountKnowledge } from './knowledge-routes.js'
import { mountVault } from './vault-routes.js'
import { readPageProtection, replacePageProtection } from './page-protection.js'
import { workspaceAssetVersions, workspaceSyncManifest, workspaceViewVersion } from './sync-manifest.js'
import { deleteWorkspaceView, getWorkspaceView, listWorkspaceViews, saveWorkspaceView, updateWorkspaceViewMembers } from './workspace-views.js'
import { allows, memberRole, presentWorkspace, workspaceKind } from './access.js'
import {
  SHARE_ROLES, addShareMember, assertSharedDelete, assertSharedWrite, deleteShare, deleteWorkspaceShares, getShare,
  hasSharesIn, listSharesFor, publicShareDocument, removeShareMember, setShareMemberRole, shareByLinkToken, shareDetail, shareForPage, shareRoleFor,
  sharedPagesFor, updateShareLink, updateShareView,
} from './shares.js'
import {
  acquireLease, addMember, assertCanGrant, assertTeamDelete, assertTeamWrite, createTeam, readLease, releaseLease,
  removeMember, setMemberRole, teamMembers, transferOwnership,
} from './team.js'
import {
  consumeInvite, createInvite, declineInvite, emailInviteFor, emailInvitesFor, findInvite, inviteByToken,
  listTargetInvites, revokeInvite, revokeTargetInvites,
} from './invites.js'

export function createApp(options = {}) {
  const jwtSecret = resolveJwtSecret(options)
  assertProductionReady({ jwtSecret })
  const app = express()
  const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public')
  const adminDir = path.join(publicDir, 'admin')
  const meDir = path.join(publicDir, 'me')
  const shareDir = path.join(publicDir, 'share')

  app.use(createCorsMiddleware())
  app.use((req, res, next) => {
    const path = req.originalUrl || req.url || ''
    if (path === '/mcp' || path.startsWith('/mcp/') || path.startsWith('/mcp?')) {
      handleMcpRequest(req, res, jwtSecret)
      return
    }
    next()
  })
  app.use('/api/v1/workspaces/:workspaceId/pages/:pageId/protection', express.json({ limit: '128mb' }))
  app.use(express.json({ limit: '48mb' }))
  for (const name of ['pageId', 'revisionId']) {
    app.param(name, (_req, res, next, value) => {
      try {
        assertResourceId(value)
        next()
      } catch (error) {
        res.status(error.status).json({ message: error.message })
      }
    })
  }

function nowIso() { return new Date().toISOString() }
function changeContext(req) {
  return { origin: requestChangeOrigin(req, { userId: req.user.sub, actor: req.account.name, clientName: '未知客户端' }),
    replication: req.headers['x-tie-replication'] === '1' }
}
function newId(prefix) { return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}` }

function auth(req, res, next) {
  const header = req.headers.authorization ?? ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : null
  if (!token) return res.status(401).json({ message: '未登录' })
  try {
    req.user = jwt.verify(token, jwtSecret)
  } catch {
    return res.status(401).json({ message: '登录已失效' })
  }
  const account = store.loadUsers().find((item) => item.id === req.user.sub)
  if (!account) return res.status(401).json({ message: '用户不存在' })
  if (account.disabled) return res.status(403).json({ message: '账号已停用' })
  req.account = account
  next()
}

function adminOnly(req, res, next) {
  if (userRole(req.account) !== 'admin') return res.status(403).json({ message: '需要管理员权限' })
  next()
}

function findWorkspace(workspaceId, userId, minRole = 'owner') {
  const workspace = store.loadWorkspaces().find((item) => item.id === workspaceId)
  if (!workspace || !allows(memberRole(workspace, userId), minRole)) return null
  return workspace
}

function findPageWorkspace(req, minRole, pageId = req.params.pageId) {
  const workspace = store.loadWorkspaces().find((item) => item.id === req.params.workspaceId)
  if (!workspace) return null
  const member = memberRole(workspace, req.user.sub)
  if (member) return allows(member, minRole) ? workspace : null
  if (workspaceKind(workspace) === 'team') return null
  return allows(shareRoleFor(workspace.id, pageId, req.user.sub), minRole) ? workspace : null
}

function sharedAccess(workspace, userId) {
  return workspaceKind(workspace) !== 'team' && !memberRole(workspace, userId)
}

function writeWorkspace(ownerId, name, extra = {}) {
  const workspace = { id: newId('ws'), name, ownerId, createdAt: nowIso(), kind: 'personal', ...extra }
  const workspaces = store.loadWorkspaces()
  workspaces.push(workspace)
  store.saveWorkspaces(workspaces)
  fs.mkdirSync(store.workspacePagesDir(workspace.id), { recursive: true })
  fs.mkdirSync(path.join(store.workspaceDir(workspace.id), '.tie'), { recursive: true })
  ensureWorkspaceSolution(workspace.id, workspace.name)
  watchWorkspace(workspace.id)
  return workspace
}

function ensureDefaultWorkspace(ownerId) {
  const owned = store.loadWorkspaces().filter((item) => item.ownerId === ownerId)
  if (owned.length) return owned
  return [writeWorkspace(ownerId, '我的工作区', { default: true })]
}

function handleError(res, error) {
  const status = error.status ?? 500
  res.status(status).json({ message: error.message ?? '服务器错误' })
}

app.use((req, res, next) => {
  if ((req.originalUrl || req.url) === '/admin') return res.redirect(302, '/admin/')
  next()
})
app.use('/admin', express.static(adminDir, { index: 'index.html', redirect: false }))
app.use((req, res, next) => {
  if ((req.originalUrl || req.url) === '/me') return res.redirect(302, '/me/')
  next()
})
app.use('/me', express.static(meDir, { index: 'index.html', redirect: false }))
app.use('/share', express.static(shareDir, { index: false, redirect: false }))
app.get('/s/:token', (req, res) => {
  res.redirect(302, `/#/s/${encodeURIComponent(req.params.token)}`)
})
app.get('/api/v1/public/shares/:token', (req, res) => {
  try {
    res.set('cache-control', 'no-store')
    res.json(publicShareDocument(req.params.token))
  } catch (error) { handleError(res, error) }
})
app.get('/api/v1/public/shares/:token/pages/:pageId', (req, res) => {
  try {
    assertResourceId(req.params.pageId)
    res.set('cache-control', 'no-store')
    res.json(publicShareDocument(req.params.token, req.params.pageId))
  } catch (error) { handleError(res, error) }
})

app.get('/health', (req, res) => {
  const mcp = mcpStatus()
  res.json({
    ok: true,
    service: 'tie-backend',
    time: nowIso(),
    mcp: {
      enabled: mcp.enabled,
      running: mcp.running,
      url: mcpUrlForRequest(req),
      error: mcp.error,
      transport: mcp.transport,
    },
  })
})

app.post('/api/v1/auth/register', async (req, res) => {
  try {
    const email = String(req.body.email ?? '').trim().toLowerCase()
    const password = String(req.body.password ?? '')
    const name = String(req.body.name ?? '').trim() || email.split('@')[0]
    if (!email || password.length < 6) return res.status(400).json({ message: '邮箱或密码无效' })
    const passwordHash = await bcrypt.hash(password, 10)
    const users = store.loadUsers()
    assertUniqueUserIdentity(users, { email, name })
    const user = {
      id: newId('usr'),
      email,
      name,
      passwordHash,
      role: roleForNewUser(users),
      disabled: false,
      createdAt: nowIso(),
    }
    users.push(user)
    store.saveUsers(users)
    ensureDefaultWorkspace(user.id)
    res.json(issueSession(user, jwtSecret))
  } catch (error) { handleError(res, error) }
})

app.post('/api/v1/auth/login', async (req, res) => {
  try {
    const identifier = String(req.body.email ?? req.body.username ?? '').trim()
    const password = String(req.body.password ?? '')
    if (!identifier || !password) return res.status(400).json({ message: '请填写用户名或邮箱，以及密码' })
    const found = findUserByLogin(store.loadUsers(), identifier)
    if (found.reason === 'ambiguous') return res.status(401).json({ message: '有多个同名账号，请用邮箱登录' })
    const user = found.user
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      return res.status(401).json({ message: '用户名、邮箱或密码错误' })
    }
    if (user.disabled) return res.status(403).json({ message: '账号已停用' })
    res.json(issueSession(user, jwtSecret))
  } catch (error) { handleError(res, error) }
})

app.post('/api/v1/auth/refresh', (req, res) => {
  try {
    res.json(rotateSession(req.body?.refreshToken, jwtSecret))
  } catch (error) { handleError(res, error) }
})

app.post('/api/v1/auth/logout', (req, res) => {
  revokeSession(req.body?.refreshToken)
  res.status(204).end()
})

app.get('/api/v1/me', auth, (req, res) => {
  res.json(publicUser(req.account))
})

mountKnowledge(app, { auth, findWorkspace, changeContext, handleError })
mountAdmin(app, { auth, adminOnly, handleError })
mountVault(app, { auth })

app.get('/api/v1/admin/settings', auth, adminOnly, (_req, res) => {
  const settings = loadSettings()
  res.json(publicSettings(settings, detectCli(settings.mcp.cliPath)))
})

app.put('/api/v1/admin/settings', auth, adminOnly, (req, res) => {
  const settings = applySettingsPatch(req.body ?? {})
  res.json(publicSettings(settings, detectCli(settings.mcp.cliPath)))
})

app.use('/api/v1/me/mcp-tokens', (_req, res, next) => {
  res.set('Cache-Control', 'no-store')
  next()
})

app.get('/api/v1/me/mcp-tokens', auth, (req, res) => {
  res.json(listMcpTokens(req.user.sub))
})

app.post('/api/v1/me/mcp-tokens', auth, (req, res) => {
  if (req.body?.reveal !== undefined && typeof req.body.reveal !== 'boolean') {
    return res.status(400).json({ message: 'reveal 必须为布尔值' })
  }
  const workspaceId = String(req.body.workspaceId ?? '').trim()
  const workspace = store.loadWorkspaces().find((item) => item.id === workspaceId)
  const access = mcpAccessFor(workspace, req.user.sub)
  if (!access) return res.status(404).json({ message: '工作区不存在' })
  const ownerName = access.scope ? store.loadUsers().find((user) => user.id === workspace.ownerId)?.name || '别人' : ''
  const name = String(req.body.name ?? '').trim() || (access.scope ? `${ownerName} 的分享` : workspace.name)
  const created = createMcpToken({ userId: req.user.sub, name, workspaceId }, jwtSecret)
  res.status(201).json(req.body.reveal === false ? { record: created.record } : created)
})

app.get('/api/v1/me/mcp-tokens/:tokenId/secret', auth, (req, res) => {
  try {
    const token = revealMcpToken(req.user.sub, req.params.tokenId, jwtSecret)
    if (!token) return res.status(404).json({ message: '令牌不存在' })
    res.json({ token })
  } catch (error) { handleError(res, error) }
})

app.delete('/api/v1/me/mcp-tokens/:tokenId', auth, (req, res) => {
  if (!deleteMcpToken(req.user.sub, req.params.tokenId)) return res.status(404).json({ message: '令牌不存在' })
  res.status(204).end()
})

app.get('/api/v1/workspaces', auth, (req, res) => {
  ensureDefaultWorkspace(req.user.sub)
  const workspaces = store.loadWorkspaces().filter((item) => memberRole(item, req.user.sub))
  res.json(workspaces.map((item) => presentWorkspace(item, req.user.sub)))
})

app.post('/api/v1/workspaces', auth, (req, res) => {
  const name = String(req.body.name ?? '').trim()
  if (!name) return res.status(400).json({ message: '工作区名称不能为空' })
  res.status(201).json(writeWorkspace(req.user.sub, name))
})

app.patch('/api/v1/workspaces/:workspaceId', auth, (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'admin')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  if (req.body.name !== undefined) {
    const name = String(req.body.name ?? '').trim()
    if (!name) return res.status(400).json({ message: '工作区名称不能为空' })
    if ([...name].length > 80) return res.status(400).json({ message: '名称最多 80 个字符' })
    workspace.name = name
  }
  const workspaces = store.loadWorkspaces().map((item) => item.id === workspace.id ? workspace : item)
  store.saveWorkspaces(workspaces)
  res.json(presentWorkspace(workspace, req.user.sub))
})

app.delete('/api/v1/workspaces/:workspaceId', auth, (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub)
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  if (workspaceKind(workspace) === 'team' && String(req.body?.confirmName ?? '') !== workspace.name) {
    return res.status(400).json({ message: '请输入团队名称确认删除' })
  }
  const dir = store.workspaceDir(workspace.id)
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
  deleteWorkspaceKnowledge(workspace.id)
  store.saveWorkspaces(store.loadWorkspaces().filter((item) => item.id !== workspace.id))
  deleteMcpTokensForWorkspace(workspace.id)
  revokeTargetInvites('team', workspace.id)
  for (const shareId of deleteWorkspaceShares(workspace.id)) revokeTargetInvites('share', shareId)
  res.status(204).end()
})

app.get('/api/v1/providers', auth, (_req, res) => {
  res.json([])
})

app.post('/api/v1/providers', auth, (_req, res) => {
  res.status(410).json({ message: '对象存储已停用，工作区只保存在服务器磁盘' })
})

app.get('/api/v1/workspaces/:workspaceId/sync/manifest', auth, (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'reader')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  const revision = req.query.revision
  if (revision !== undefined && (typeof revision !== 'string' || revision.length > 256)) return res.status(400).json({ message: '同步版本无效' })
  res.set('Cache-Control', 'no-store')
  try {
    const manifest = workspaceSyncManifest(workspace.id)
    if (revision === manifest.revision) return res.status(304).end()
    res.json(manifest)
  } catch (error) { handleError(res, error) }
})

app.param('viewId', (_req, res, next, value) => {
  if (!/^view_[a-fA-F0-9]{16}$/.test(value)) return res.status(400).json({ message: '视图 id 不合法' })
  next()
})

app.get('/api/v1/workspaces/:workspaceId/views', auth, async (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'reader')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  res.set('Cache-Control', 'no-store')
  try { res.json(await listWorkspaceViews(workspace.id)) }
  catch (error) { handleError(res, error) }
})

app.post('/api/v1/workspaces/:workspaceId/views', auth, async (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'editor')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    const saved = await saveWorkspaceView(workspace.id, req.body)
    res.set('ETag', JSON.stringify(workspaceViewVersion(workspace.id, saved.id))).status(201).json(saved)
  }
  catch (error) { handleError(res, error) }
})

app.get('/api/v1/workspaces/:workspaceId/views/:viewId', auth, async (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'reader')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  res.set('Cache-Control', 'no-store')
  try {
    const view = await getWorkspaceView(workspace.id, req.params.viewId)
    res.set('ETag', JSON.stringify(workspaceViewVersion(workspace.id, view.id))).json(view)
  }
  catch (error) { handleError(res, error) }
})

app.put('/api/v1/workspaces/:workspaceId/views/:viewId', auth, async (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'editor')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    const saved = await saveWorkspaceView(workspace.id, req.body, req.params.viewId, req.headers['if-match'], req.headers['if-none-match'], req.headers['x-tie-view-replication'] === '1')
    res.set('ETag', JSON.stringify(workspaceViewVersion(workspace.id, saved.id))).json(saved)
  } catch (error) { handleError(res, error) }
})

app.patch('/api/v1/workspaces/:workspaceId/views/:viewId/members', auth, async (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'editor')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    const saved = await updateWorkspaceViewMembers(workspace.id, req.params.viewId, req.body)
    res.set('ETag', JSON.stringify(workspaceViewVersion(workspace.id, saved.id))).json(saved)
  }
  catch (error) { handleError(res, error) }
})

app.delete('/api/v1/workspaces/:workspaceId/views/:viewId', auth, async (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'editor')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    await deleteWorkspaceView(workspace.id, req.params.viewId, req.headers['if-match'])
    res.status(204).end()
  } catch (error) { handleError(res, error) }
})

app.get('/api/v1/workspaces/:workspaceId/pages', auth, async (req, res) => {
  const workspace = store.loadWorkspaces().find((item) => item.id === req.params.workspaceId)
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    if (memberRole(workspace, req.user.sub)) return res.json(await workspaceStorage.listPages(workspace))
    if (!sharedAccess(workspace, req.user.sub) || !hasSharesIn(workspace.id, req.user.sub)) return res.status(404).json({ message: '工作区不存在' })
    res.json(sharedPagesFor(workspace.id, req.user.sub, await workspaceStorage.listPages(workspace)))
  } catch (error) { handleError(res, error) }
})

app.get('/api/v1/workspaces/:workspaceId/pages/:pageId', auth, async (req, res) => {
  const workspace = findPageWorkspace(req, 'reader')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    res.json(await workspaceStorage.getPage(workspace, req.params.pageId))
  } catch (error) { handleError(res, error) }
})

app.put('/api/v1/workspaces/:workspaceId/pages/:pageId', auth, async (req, res) => {
  const workspace = store.loadWorkspaces().find((item) => item.id === req.params.workspaceId)
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  const role = memberRole(workspace, req.user.sub)
  const shared = sharedAccess(workspace, req.user.sub)
  if (role && !allows(role, 'editor')) return res.status(403).json({ message: '你的角色没有编辑权限' })
  if (!role && !shared) return res.status(404).json({ message: '工作区不存在' })
  try {
    const expectedUpdatedAt = req.headers['if-unmodified-since']
    let existing = null
    try { existing = getWorkspacePage(workspace.id, req.params.pageId) } catch { existing = null }
    if (shared) {
      assertSharedWrite(workspace.id, req.user.sub, req.params.pageId, existing, req.body)
      if (existing && !expectedUpdatedAt) return res.status(400).json({ message: '保存共享页面需要带上读到的版本' })
    }
    if (workspaceKind(workspace) === 'team') {
      if (existing && !expectedUpdatedAt) return res.status(400).json({ message: '保存团队库页面需要带上读到的版本' })
      assertTeamWrite(workspace, req.params.pageId, req.user.sub, role)
    }
    const context = changeContext(req)
    if (workspaceKind(workspace) === 'team' || shared) context.origin.actor = req.account.name
    const saved = await workspaceStorage.savePage(
      workspace,
      { ...req.body, id: req.params.pageId },
      expectedUpdatedAt,
      context,
    )
    res.json(saved)
  } catch (error) { handleError(res, error) }
})

app.post('/api/v1/workspaces/:workspaceId/pages', auth, async (req, res) => {
  const workspace = store.loadWorkspaces().find((item) => item.id === req.params.workspaceId)
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  const role = memberRole(workspace, req.user.sub)
  const shared = sharedAccess(workspace, req.user.sub)
  if (role && !allows(role, 'editor')) return res.status(403).json({ message: '你的角色没有编辑权限' })
  if (!role && !shared) return res.status(404).json({ message: '工作区不存在' })
  try {
    if (shared) assertSharedDelete(workspace.id, req.user.sub, req.body.pageIds ?? [])
    assertTeamDelete(workspace, req.body.pageIds ?? [], req.body.expectations)
    const context = changeContext(req)
    if (workspaceKind(workspace) === 'team' || shared) context.origin.actor = req.account.name
    await workspaceStorage.removePages(workspace, req.body.pageIds ?? [], context)
    res.status(204).end()
  } catch (error) { handleError(res, error) }
})

app.get('/api/v1/workspaces/:workspaceId/pages/:pageId/reviews', auth, (req, res) => {
  const workspace = findPageWorkspace(req, 'reader')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    res.json(readReviews(workspace.id, req.params.pageId))
  } catch (error) { handleError(res, error) }
})

app.put('/api/v1/workspaces/:workspaceId/pages/:pageId/reviews', auth, (req, res) => {
  const workspace = findPageWorkspace(req, 'editor')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    const incoming = Array.isArray(req.body?.entries) ? req.body.entries : []
    res.json(saveMergedReviews(workspace.id, req.params.pageId, incoming))
  } catch (error) { handleError(res, error) }
})

app.post('/api/v1/workspaces/:workspaceId/pages/:pageId/signals', auth, (req, res) => {
  const workspace = findPageWorkspace(req, 'commenter')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    const origin = changeContext(req).origin
    const stamp = workspaceKind(workspace) === 'team' || sharedAccess(workspace, req.user.sub)
    if (stamp) origin.actor = req.account.name
    res.json(addPageSignal(workspace.id, req.params.pageId, req.body, origin, { stampActor: stamp }))
  }
  catch (error) { handleError(res, error) }
})

app.post('/api/v1/workspaces/:workspaceId/pages/:pageId/signals/:signalId/resolve', auth, (req, res) => {
  const workspace = findPageWorkspace(req, 'commenter')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try { res.json(resolvePageSignal(workspace.id, req.params.pageId, req.params.signalId, req.body, changeContext(req).origin)) }
  catch (error) { handleError(res, error) }
})

app.get('/api/v1/workspaces/:workspaceId/pages/:pageId/revisions', auth, async (req, res) => {
  const workspace = findPageWorkspace(req, 'reader')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    res.json(await workspaceStorage.listRevisions(workspace, req.params.pageId))
  } catch (error) { handleError(res, error) }
})

app.get('/api/v1/workspaces/:workspaceId/pages/:pageId/protection', auth, async (req, res) => {
  res.set('Cache-Control', 'no-store')
  const workspace = findPageWorkspace(req, 'reader')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try { res.json(await readPageProtection(workspace, req.params.pageId)) }
  catch (error) { handleError(res, error) }
})

app.put('/api/v1/workspaces/:workspaceId/pages/:pageId/protection', auth, async (req, res) => {
  res.set('Cache-Control', 'no-store')
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub)
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try { res.json(await replacePageProtection(workspace, req.params.pageId, req.body, changeContext(req))) }
  catch (error) { handleError(res, error) }
})

app.get('/api/v1/workspaces/:workspaceId/pages/:pageId/revisions/:revisionId', auth, async (req, res) => {
  const workspace = findPageWorkspace(req, 'reader')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    res.json(await workspaceStorage.readRevision(workspace, req.params.pageId, req.params.revisionId))
  } catch (error) { handleError(res, error) }
})

app.put('/api/v1/workspaces/:workspaceId/pages/:pageId/assets/:assetName', auth, express.raw({ type: 'application/octet-stream', limit: '20mb' }), async (req, res) => {
  const workspace = findPageWorkspace(req, 'editor')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body ?? [])
    const assetName = await workspaceStorage.saveAsset(workspace, req.params.pageId, req.params.assetName, data)
    res.status(201).json({ assetName })
  } catch (error) { handleError(res, error) }
})

app.get('/api/v1/workspaces/:workspaceId/pages/:pageId/assets/:assetName', auth, async (req, res) => {
  const workspace = findPageWorkspace(req, 'reader')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    const data = await workspaceStorage.readAsset(workspace, req.params.pageId, req.params.assetName)
    res.setHeader('content-type', mimeFromAssetName(req.params.assetName))
    res.send(data)
  } catch (error) { handleError(res, error) }
})

app.get('/api/v1/workspaces/:workspaceId/pages/:pageId/assets', auth, async (req, res) => {
  const workspace = findPageWorkspace(req, 'reader')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    const assets = await workspaceStorage.listAssets(workspace, req.params.pageId)
    res.json({ assets, ...(req.query.versions === '1' ? { versions: workspaceAssetVersions(workspace.id, req.params.pageId, assets) } : {}) })
  } catch (error) { handleError(res, error) }
})

app.get('/api/v1/workspaces/:workspaceId/files', auth, (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'reader')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  res.json({ files: listWorkspaceFiles(workspace.id) })
})

app.get('/api/v1/workspaces/:workspaceId/files/:fileId', auth, (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'reader')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    res.json(getWorkspaceFile(workspace.id, req.params.fileId))
  } catch (error) { handleError(res, error) }
})

app.put('/api/v1/workspaces/:workspaceId/files/:fileId', auth, (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'editor')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    res.json(upsertWorkspaceFileMeta(workspace.id, { ...req.body, id: req.params.fileId }))
  } catch (error) { handleError(res, error) }
})

app.put('/api/v1/workspaces/:workspaceId/files/:fileId/blob/:blobName', auth, express.raw({ type: 'application/octet-stream', limit: '20mb' }), (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'editor')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body ?? [])
    const offsetHeader = req.get('x-tie-offset')
    const totalHeader = req.get('x-tie-total')
    if ((offsetHeader == null) !== (totalHeader == null)) {
      return res.status(400).json({ message: '分片需要同时提供偏移和总大小' })
    }
    const range = offsetHeader == null ? undefined : { offset: Number(offsetHeader), total: Number(totalHeader) }
    const blobName = saveWorkspaceFileBlob(workspace.id, req.params.fileId, req.params.blobName, data, range)
    res.status(201).json({ blobName })
  } catch (error) { handleError(res, error) }
})

app.get('/api/v1/workspaces/:workspaceId/files/:fileId/blob', auth, (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'reader')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try {
    const blob = readWorkspaceFileBlob(workspace.id, req.params.fileId)
    res.setHeader('content-type', 'application/octet-stream')
    res.setHeader('content-disposition', `attachment; filename="${blob.name}"`)
    res.send(blob.data)
  } catch (error) { handleError(res, error) }
})

function findTeam(req, minRole = 'reader') {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, minRole)
  return workspace && workspaceKind(workspace) === 'team' ? workspace : null
}

function ownedShare(req) {
  const share = getShare(req.params.shareId)
  if (share.ownerId !== req.user.sub) throw Object.assign(new Error('只有页面主人可以管理分享'), { status: 403 })
  return share
}

function inviteInput(body, invitedBy) {
  const type = body?.type === 'email' ? 'email' : 'link'
  return {
    role: String(body?.role ?? ''),
    invitedBy,
    email: type === 'email' ? String(body?.email ?? '') : null,
    days: body?.days,
    maxUses: body?.maxUses,
  }
}

function inviteForRecipient(invite) {
  const users = new Map(store.loadUsers().map((user) => [user.id, user]))
  let name = ''
  if (invite.kind === 'team') {
    const workspace = store.loadWorkspaces().find((item) => item.id === invite.targetId && workspaceKind(item) === 'team')
    if (!workspace) return null
    name = workspace.name
  } else {
    try {
      const share = getShare(invite.targetId)
      name = getWorkspacePage(share.workspaceId, share.rootPageId).title || '无标题'
    } catch { return null }
  }
  return { id: invite.id, kind: invite.kind, targetId: invite.targetId, role: invite.role, name,
    invitedBy: users.get(invite.invitedBy)?.name || '未命名', expiresAt: invite.expiresAt }
}

function acceptInvite(invite, account) {
  if (invite.kind === 'team') {
    const workspace = store.loadWorkspaces().find((item) => item.id === invite.targetId && workspaceKind(item) === 'team')
    if (!workspace) throw Object.assign(new Error('团队已删除'), { status: 410 })
    if (addMember(workspace, account.id, invite.role)) consumeInvite(invite.id)
    return { kind: 'team', workspaceId: workspace.id }
  }
  const share = getShare(invite.targetId)
  if (share.ownerId === account.id) throw Object.assign(new Error('这是你自己的页面'), { status: 400 })
  if (addShareMember(share.id, account.id, invite.role) && !invite.shareLink) consumeInvite(invite.id)
  return { kind: 'share', shareId: share.id, workspaceId: share.workspaceId, rootPageId: share.rootPageId }
}

function inviteByLinkToken(token) {
  const share = shareByLinkToken(token)
  if (!share) return inviteByToken(token)
  return { id: `link_${share.id}`, kind: 'share', targetId: share.id, role: share.link.role, invitedBy: share.ownerId, expiresAt: null, shareLink: true }
}

app.post('/api/v1/teams', auth, (req, res) => {
  try { res.status(201).json(presentWorkspace(createTeam(req.user.sub, req.body), req.user.sub)) }
  catch (error) { handleError(res, error) }
})

app.get('/api/v1/teams/:workspaceId/members', auth, (req, res) => {
  const workspace = findTeam(req)
  if (!workspace) return res.status(404).json({ message: '团队不存在' })
  try { res.json(teamMembers(workspace, req.user.sub)) }
  catch (error) { handleError(res, error) }
})

app.patch('/api/v1/teams/:workspaceId/members/:accountId', auth, (req, res) => {
  const workspace = findTeam(req, 'admin')
  if (!workspace) return res.status(404).json({ message: '团队不存在' })
  try {
    setMemberRole(workspace, req.user.sub, req.params.accountId, String(req.body?.role ?? ''))
    res.json(teamMembers(workspace, req.user.sub))
  } catch (error) { handleError(res, error) }
})

app.delete('/api/v1/teams/:workspaceId/members/:accountId', auth, (req, res) => {
  const workspace = findTeam(req)
  if (!workspace) return res.status(404).json({ message: '团队不存在' })
  try {
    removeMember(workspace, req.user.sub, req.params.accountId)
    res.status(204).end()
  } catch (error) { handleError(res, error) }
})

app.post('/api/v1/teams/:workspaceId/transfer', auth, (req, res) => {
  const workspace = findTeam(req)
  if (!workspace) return res.status(404).json({ message: '团队不存在' })
  try {
    transferOwnership(workspace, req.user.sub, String(req.body?.accountId ?? ''))
    res.json(teamMembers(workspace, req.user.sub))
  } catch (error) { handleError(res, error) }
})

app.get('/api/v1/teams/:workspaceId/invites', auth, (req, res) => {
  const workspace = findTeam(req, 'admin')
  if (!workspace) return res.status(404).json({ message: '团队不存在' })
  res.json(listTargetInvites('team', workspace.id))
})

app.post('/api/v1/teams/:workspaceId/invites', auth, (req, res) => {
  const workspace = findTeam(req, 'admin')
  if (!workspace) return res.status(404).json({ message: '团队不存在' })
  try {
    const input = inviteInput(req.body, req.user.sub)
    assertCanGrant(memberRole(workspace, req.user.sub), input.role)
    res.status(201).json(createInvite({ ...input, kind: 'team', targetId: workspace.id }))
  } catch (error) { handleError(res, error) }
})

app.get('/api/v1/shares', auth, (req, res) => {
  res.json(listSharesFor(req.user.sub))
})

app.post('/api/v1/shares', auth, (req, res) => {
  try {
    const workspace = findWorkspace(String(req.body?.workspaceId ?? ''), req.user.sub)
    if (!workspace) return res.status(404).json({ message: '工作区不存在' })
    const pageId = String(req.body?.pageId ?? '')
    assertResourceId(pageId)
    res.status(201).json(shareDetail(shareForPage(req.user.sub, workspace, pageId), req.user.sub))
  } catch (error) { handleError(res, error) }
})

app.get('/api/v1/shares/:shareId', auth, (req, res) => {
  try {
    const share = getShare(req.params.shareId)
    const detail = shareDetail(share, req.user.sub)
    if (!detail.role) return res.status(404).json({ message: '分享不存在或已收回' })
    res.json(detail)
  } catch (error) { handleError(res, error) }
})

app.delete('/api/v1/shares/:shareId', auth, (req, res) => {
  try {
    deleteShare(ownedShare(req).id, req.user.sub)
    revokeTargetInvites('share', req.params.shareId)
    res.status(204).end()
  } catch (error) { handleError(res, error) }
})

app.patch('/api/v1/shares/:shareId/members/:accountId', auth, (req, res) => {
  try {
    setShareMemberRole(req.params.shareId, req.user.sub, req.params.accountId, String(req.body?.role ?? ''))
    res.json(shareDetail(getShare(req.params.shareId), req.user.sub))
  } catch (error) { handleError(res, error) }
})

app.delete('/api/v1/shares/:shareId/members/:accountId', auth, (req, res) => {
  try {
    removeShareMember(req.params.shareId, req.user.sub, req.params.accountId)
    res.status(204).end()
  } catch (error) { handleError(res, error) }
})

app.patch('/api/v1/shares/:shareId/view', auth, (req, res) => {
  try {
    const body = req.body ?? {}
    updateShareView(ownedShare(req).id, req.user.sub, { includeSubtree: body.includeSubtree, linkDepth: body.linkDepth })
    res.json(shareDetail(getShare(req.params.shareId), req.user.sub))
  } catch (error) { handleError(res, error) }
})

app.patch('/api/v1/shares/:shareId/link', auth, (req, res) => {
  try {
    const body = req.body ?? {}
    updateShareLink(ownedShare(req).id, req.user.sub, {
      role: body.role === undefined ? undefined : String(body.role),
      reset: body.reset === true,
      enabled: body.enabled !== false,
    })
    res.json(shareDetail(getShare(req.params.shareId), req.user.sub))
  } catch (error) { handleError(res, error) }
})

app.get('/api/v1/shares/:shareId/invites', auth, (req, res) => {
  try { res.json(listTargetInvites('share', ownedShare(req).id)) }
  catch (error) { handleError(res, error) }
})

app.post('/api/v1/shares/:shareId/invites', auth, (req, res) => {
  try {
    const share = ownedShare(req)
    const input = inviteInput(req.body, req.user.sub)
    if (!SHARE_ROLES.includes(input.role)) return res.status(400).json({ message: '权限无效' })
    res.status(201).json(createInvite({ ...input, kind: 'share', targetId: share.id }))
  } catch (error) { handleError(res, error) }
})

app.delete('/api/v1/invites/:inviteId', auth, (req, res) => {
  try {
    const invite = findInvite(req.params.inviteId)
    if (!invite) return res.status(404).json({ message: '邀请不存在' })
    const allowed = invite.kind === 'team'
      ? allows(memberRole(store.loadWorkspaces().find((item) => item.id === invite.targetId), req.user.sub), 'admin')
      : (() => { try { return getShare(invite.targetId).ownerId === req.user.sub } catch { return false } })()
    if (!allowed) return res.status(404).json({ message: '邀请不存在' })
    res.json(revokeInvite(invite.id))
  } catch (error) { handleError(res, error) }
})

app.get('/api/v1/invites', auth, (req, res) => {
  res.json(emailInvitesFor(req.account).map(inviteForRecipient).filter(Boolean))
})

app.post('/api/v1/invites/:inviteId/accept', auth, (req, res) => {
  try { res.json(acceptInvite(emailInviteFor(req.account, req.params.inviteId), req.account)) }
  catch (error) { handleError(res, error) }
})

app.post('/api/v1/invites/:inviteId/decline', auth, (req, res) => {
  try { res.json(declineInvite(req.account, req.params.inviteId)) }
  catch (error) { handleError(res, error) }
})

app.get('/api/v1/invite-links/:token', auth, (req, res) => {
  try {
    const invite = inviteForRecipient(inviteByLinkToken(req.params.token))
    if (!invite) return res.status(404).json({ message: '邀请链接无效或已过期' })
    res.json(invite)
  } catch (error) { handleError(res, error) }
})

app.post('/api/v1/invite-links/:token/accept', auth, (req, res) => {
  try { res.json(acceptInvite(inviteByLinkToken(req.params.token), req.account)) }
  catch (error) { handleError(res, error) }
})

app.post('/api/v1/workspaces/:workspaceId/pages/:pageId/lease', auth, (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'editor')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try { res.json(acquireLease(workspace, req.params.pageId, req.user.sub)) }
  catch (error) { handleError(res, error) }
})

app.get('/api/v1/workspaces/:workspaceId/pages/:pageId/lease', auth, (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'reader')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  const lease = readLease(workspace.id, req.params.pageId)
  res.json({ lease })
})

app.delete('/api/v1/workspaces/:workspaceId/pages/:pageId/lease', auth, (req, res) => {
  const workspace = findWorkspace(req.params.workspaceId, req.user.sub, 'editor')
  if (!workspace) return res.status(404).json({ message: '工作区不存在' })
  try { res.json(releaseLease(workspace, req.params.pageId, req.user.sub, memberRole(workspace, req.user.sub) === 'owner')) }
  catch (error) { handleError(res, error) }
})

app.post('/api/v1/ai/suggest-tags', auth, async (req, res) => {
  try {
    const result = await suggestTags({
      title: String(req.body.title ?? ''),
      markdown: String(req.body.markdown ?? ''),
      existingTags: Array.isArray(req.body.existingTags) ? req.body.existingTags : [],
      workspaceTags: Array.isArray(req.body.workspaceTags) ? req.body.workspaceTags : [],
    })
    res.json(result)
  } catch (error) { handleError(res, error) }
  })

  return app
}
