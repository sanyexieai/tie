import type { MarkdownParseHelpers, MarkdownToken } from '@tiptap/core'

export function parseLinkMarkdown(token: MarkdownToken, helpers: MarkdownParseHelpers) {
  return helpers.applyMark('link', helpers.parseInline(literalNestedLinks(token.tokens ?? [])), {
    href: token.href,
    title: token.title || null,
  })
}

function literalNestedLinks(tokens: MarkdownToken[]): MarkdownToken[] {
  return tokens.map((token) => {
    // Marked removes escaped brackets in link labels before parsing them again.
    // A filename such as “[终版](1).txt” must remain text inside its outer link.
    if (token.type === 'link') return { type: 'text', text: token.raw ?? token.text ?? '' }
    return token.tokens ? { ...token, tokens: literalNestedLinks(token.tokens) } : token
  })
}
