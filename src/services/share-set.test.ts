import { describe, expect, it } from 'vitest'
import type { Page } from '@/types'
import { copyPagesWithNewIds, outsideShareLinks, pageAndDescendants, rewriteCopiedMarkdown } from './share-set'

function page(id: string, title: string, parentId: string | null, markdown: string): Page {
  return { id, title, icon: '', parentId, sortKey: 0, markdown, tags: [], createdAt: '', updatedAt: '', deletedAt: null, storageSourceId: 'local' }
}

describe('share set', () => {
  it('collects a page and its descendants', () => {
    const pages = [page('a', '甲', null, ''), page('b', '乙', 'a', ''), page('c', '丙', null, '')]
    expect(pageAndDescendants(pages, 'a').map((item) => item.id)).toEqual(['a', 'b'])
  })

  it('lists links that leave the frozen set', () => {
    const links = outsideShareLinks([
      { id: 'a', title: '甲', markdown: '[[乙]] [[外部]] tie://page/b' },
      { id: 'b', title: '乙', markdown: '' },
    ])
    expect(links).toEqual([{ kind: 'wiki', label: '外部' }])
  })

  it('rewrites copied links onto new ids', () => {
    const idMap = new Map([['a', 'a2']])
    const titleMap = new Map([['乙', 'b2']])
    expect(rewriteCopiedMarkdown('[[乙]] [[外部]] [内](tie://page/a) [外](tie://page/x)', idMap, titleMap))
      .toBe('[乙](tie://page/b2) 外部 [内](tie://page/a2) 外')
  })

  it('copies pages with new ids and keeps parent order', () => {
    let n = 0
    const copies = copyPagesWithNewIds([page('child', '乙', 'root', ''), page('root', '甲', null, '[[乙]]')], 'desk', () => `pg_${n++}`)
    expect(copies.map((item) => item.title)).toEqual(['甲', '乙'])
    expect(copies[1]?.parentId).toBe(copies[0]?.id)
    expect(copies[0]?.markdown).toContain(`tie://page/${copies[1]?.id}`)
    expect(copies[0]?.id).not.toBe('root')
  })
})
