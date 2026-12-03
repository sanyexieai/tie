import { describe, expect, it } from 'vitest'
import StarterKit from '@tiptap/starter-kit'
import Link from '@tiptap/extension-link'
import { MarkdownManager } from '@tiptap/markdown'
import { WikiLink } from '@/extensions/wiki-link'
import { parseLinkMarkdown } from '@/extensions/link-markdown'

const href = 'tie://path/source-demo-local/.tie/files/file_ab/original.txt'
const codec = new MarkdownManager({ extensions: [StarterKit.configure({ link: false }), Link.extend({ parseMarkdown: parseLinkMarkdown }), WikiLink] })

describe('link Markdown labels', () => {
  it.each(['报告 [终版](1).txt', '报告 [终版](版本A).pdf', 'regular.txt', '文件 *星* _线_ `代码` &copy;.txt'])('round-trips the original plain filename: %s', (title) => {
    const document = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: title,
      marks: [{ type: 'link', attrs: { href, title: null } }] }] }] }
    const markdown = codec.serialize(document)
    expect(codec.parse(markdown)).toEqual(document)
  })

  it('keeps ordinary bold, italic, and code formatting within a link label', () => {
    const document = codec.parse('[**重点**、*斜体*、`code()`](https://example.test "链接标题")')
    const nodes = document.content?.[0]?.content ?? []
    expect(nodes.map((node) => node.text).join('')).toBe('重点、斜体、code()')
    expect(nodes.filter((node) => node.marks?.some((mark) => mark.type === 'bold')).map((node) => node.text)).toEqual(['重点'])
    expect(nodes.filter((node) => node.marks?.some((mark) => mark.type === 'italic')).map((node) => node.text)).toEqual(['斜体'])
    expect(nodes.filter((node) => node.marks?.some((mark) => mark.type === 'code')).map((node) => node.text)).toEqual(['code()'])
    for (const node of nodes) expect(node.marks?.filter((mark) => mark.type === 'link')).toEqual([{ type: 'link', attrs: { href: 'https://example.test', title: '链接标题' } }])
    expect(codec.parse(codec.serialize(document))).toEqual(document)
  })
})
