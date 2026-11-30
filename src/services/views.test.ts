import { describe, expect, it } from 'vitest'
import type { Page } from '@/types'
import { renamedView, resolveView, withAnchor, withoutAnchor, withScope, type ViewDefinition } from '@/services/views'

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
  it('follows the subtree and one hop of links, then pins, and drops excludes', () => {
    const members = resolveView(pages, view(['plan'], { pins: ['pin'], excludes: ['noise'] }))
    expect(members.map((member) => [member.id, member.reason])).toEqual([
      ['plan', 'anchor'],
      ['child', 'subtree'],
      ['note', 'link'],
      ['other', 'link'],
      ['secret', 'link'],
      ['pin', 'pin'],
    ])
  })

  it('reaches the second hop only when asked, and ignores links inside locked pages', () => {
    expect(resolveView(pages, view(['plan'], { linkDepth: 2, excludes: ['noise'] })).some((member) => member.id === 'far')).toBe(true)
    const locked = page('plan', '方案', null, '-----BEGIN TIE ENCRYPTED MARKDOWN-----\nsecret')
    const members = resolveView([locked, page('note', '笔记', null, ''), page('child', '子页', 'plan', '')], view(['plan']))
    expect(members.map((member) => member.id)).toEqual(['plan', 'child'])
  })
})

describe('view edits', () => {
  it('renames, adds an anchor, and keeps one anchor', () => {
    const original = view(['plan'])
    expect(renamedView(original, ' 评审 ').title).toBe('评审')
    expect(() => renamedView(original, '   ')).toThrow(/1 到 80/)
    const added = withAnchor({ ...original, pins: ['note'], excludes: ['note'] }, 'note')
    expect(added.anchors).toEqual(['plan', 'note'])
    expect(added.pins).toEqual([])
    expect(added.excludes).toEqual([])
    expect(withoutAnchor(added, 'note').anchors).toEqual(['plan'])
    expect(() => withoutAnchor(original, 'plan')).toThrow('视图至少需要一个锚点页面')
    expect(withScope(original, { includeSubtree: false, linkDepth: 9 }).linkDepth).toBe(4)
    expect(withScope(original, { includeSubtree: false, linkDepth: 9 }).includeSubtree).toBe(false)
  })
})
