import { describe, expect, it } from 'vitest'
import type { Page } from '@/types'
import { patchViewMembers, renamedView, resolveView, withAnchor, withoutAnchor, withScope, type ViewDefinition } from '@/services/views'

function page(id: string, title: string, parentId: string | null, markdown: string): Page {
  return {
    id, title, icon: '', parentId, sortKey: 1, markdown, tags: [],
    createdAt: '', updatedAt: '', deletedAt: null, storageSourceId: 'local',
  }
}

function view(anchors: string[], extra: Partial<ViewDefinition> = {}): ViewDefinition {
  return { id: 'view_0123456789abcdef', title: '方案', anchors, includeSubtree: true, linkDepth: 1, pins: [], excludes: [], ...extra }
}

const pages = [
  page('plan', '方案', null, '见 tie://page/note 和 [[别处]]'),
  page('child', '子页', 'plan', 'tie://page/secret'),
  page('note', '笔记', null, 'tie://page/far'),
  page('far', '更远', null, ''),
  page('other', '别处', null, ''),
  page('noise', '噪音', 'plan', ''),
  page('pin', '固定', null, ''),
  page('secret', '秘密', null, ''),
]

describe('resolveView', () => {
  it('follows the subtree and every outgoing link, then pins, and drops excludes', () => {
    const members = resolveView(pages, view(['plan'], { pins: ['pin'], excludes: ['noise'] }))
    expect(members.map((member) => [member.id, member.reason])).toEqual([
      ['plan', 'anchor'],
      ['child', 'subtree'],
      ['note', 'link'],
      ['other', 'link'],
      ['secret', 'link'],
      ['far', 'link'],
      ['pin', 'pin'],
    ])
  })

  it('skips outgoing links when link depth is zero, and ignores links inside locked pages', () => {
    expect(resolveView(pages, view(['plan'], { linkDepth: 0, excludes: ['noise'] })).some((member) => member.id === 'note' || member.id === 'far')).toBe(false)
    const locked = page('plan', '方案', null, '-----BEGIN TIE ENCRYPTED MARKDOWN-----\nsecret')
    const members = resolveView([locked, page('note', '笔记', null, ''), page('child', '子页', 'plan', '')], view(['plan']))
    expect(members.map((member) => member.id)).toEqual(['plan', 'child'])
  })
})

describe('view edits', () => {
  it('renames, adds an anchor, and permits an empty collection', () => {
    const original = view(['plan'])
    expect(renamedView(original, ' 评审 ').title).toBe('评审')
    expect(() => renamedView(original, '   ')).toThrow(/1 到 80/)
    const added = withAnchor({ ...original, pins: ['note'], excludes: ['note'] }, 'note')
    expect(added.anchors).toEqual(['plan', 'note'])
    expect(added.pins).toEqual([])
    expect(added.excludes).toEqual([])
    expect(withoutAnchor(added, 'note').anchors).toEqual(['plan'])
    expect(withoutAnchor(original, 'plan').anchors).toEqual([])
    expect(withScope(original, { includeSubtree: false, linkDepth: 9 }).linkDepth).toBe(4)
    expect(withScope(original, { includeSubtree: false, linkDepth: 9 }).includeSubtree).toBe(false)
  })

  it('collects unrelated pages without anchors or explanations', () => {
    const collection = patchViewMembers(view([], { includeSubtree: false, linkDepth: 0 }), { add: ['plan', 'pin', 'plan'] })
    expect(resolveView(pages, collection)).toEqual([
      { id: 'plan', title: '方案', reason: 'pin' },
      { id: 'pin', title: '固定', reason: 'pin' },
    ])
    expect(resolveView(pages, view([]))).toEqual([])
  })

  it('excludes only a page while its children remain, and restores the original pin', () => {
    const original = view(['plan'], { pins: ['plan'] })
    const excluded = patchViewMembers(original, { exclude: ['plan'] })
    expect(resolveView(pages, excluded).map((item) => item.id)).not.toContain('plan')
    expect(resolveView(pages, excluded).map((item) => item.id)).toContain('child')
    expect(excluded.pins).toEqual(['plan'])
    expect(resolveView(pages, patchViewMembers(excluded, { add: ['plan'] })).some((item) => item.id === 'plan')).toBe(false)
    expect(resolveView(pages, patchViewMembers(excluded, { restore: ['plan'] })).some((item) => item.id === 'plan')).toBe(true)
    expect(resolveView(pages, patchViewMembers(original, { excludeSubtrees: ['plan'] })).map((item) => item.id)).not.toContain('child')
  })

  it('keeps rule members after unpinning, and stores notes only when supplied', () => {
    const original = view(['plan'], { pins: ['child', 'pin'] })
    const updated = patchViewMembers(original, { unpin: ['child'], notes: { child: '可参考冲突处理', pin: '' } })
    expect(updated.pins).toEqual(['pin'])
    expect(resolveView(pages, updated).find((item) => item.id === 'child')).toEqual({ id: 'child', title: '子页', reason: 'subtree', note: '可参考冲突处理' })
    expect(updated.notes).not.toHaveProperty('pin')
    expect(original.pins).toEqual(['child', 'pin'])
  })
})
