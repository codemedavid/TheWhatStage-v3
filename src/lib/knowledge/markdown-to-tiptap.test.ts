import { describe, expect, it } from 'vitest'
import { tiptapToMarkdown } from '@/lib/rag/parsers/tiptap'
import { markdownToTiptap } from './markdown-to-tiptap'

// The RAG pipeline reads a document by rendering its TipTap tree back to
// markdown, so a round-trip is the contract that matters: what an MCP client
// writes is what the retriever indexes.
function roundTrip(markdown: string): string {
  return tiptapToMarkdown(markdownToTiptap(markdown))
}

describe('markdownToTiptap', () => {
  it('round-trips headings, paragraphs and emphasis', () => {
    const md = '# Pricing\n\nWe charge **1,500 PHP** per *session*.'
    expect(roundTrip(md)).toBe(md)
  })

  it('round-trips bullet and ordered lists', () => {
    expect(roundTrip('- one\n- two')).toBe('- one\n- two')
    expect(roundTrip('1. first\n2. second')).toBe('1. first\n2. second')
  })

  it('round-trips code blocks, quotes, rules and links', () => {
    expect(roundTrip('```js\nconst a = 1\n```')).toBe('```js\nconst a = 1\n```')
    expect(roundTrip('> quoted line')).toBe('> quoted line')
    expect(roundTrip('---')).toBe('---')
    expect(roundTrip('See [our site](https://example.com)')).toBe('See [our site](https://example.com)')
  })

  it('keeps @media and #folder mentions as literal text for the media selector', () => {
    expect(roundTrip('Send @price-list and #brochures')).toBe('Send @price-list and #brochures')
  })

  it('emits a doc with one empty paragraph for empty input', () => {
    expect(markdownToTiptap('')).toEqual({ type: 'doc', content: [{ type: 'paragraph' }] })
  })

  it('keeps an unbalanced marker literal instead of dropping text', () => {
    const doc = markdownToTiptap('2 * 3 = 6')
    expect(tiptapToMarkdown(doc)).toContain('2 \\* 3 = 6')
  })

  it('builds heading levels from hash count', () => {
    const doc = markdownToTiptap('### Deep')
    expect(doc.content?.[0]).toMatchObject({ type: 'heading', attrs: { level: 3 } })
  })
})
