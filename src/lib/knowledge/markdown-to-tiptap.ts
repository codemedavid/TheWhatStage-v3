// Markdown → TipTap StarterKit JSON.
//
// Knowledge documents are stored as a TipTap tree (`content_json`) because the
// web editor and the RAG parser both read that shape. An MCP client writes
// markdown, so this is the inverse of `@/lib/rag/parsers/tiptap`'s
// `tiptapToMarkdown` and is tested by round-tripping against it.
//
// Deliberately small: the block and inline syntax the editor itself can
// produce, nothing more. Anything unrecognised stays literal text rather than
// throwing — a knowledge write must never fail on an exotic character.

export interface TiptapNode {
  type: string
  attrs?: Record<string, unknown>
  content?: TiptapNode[]
  text?: string
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>
}

const HEADING_RE = /^(#{1,6})\s+(.*)$/
const BULLET_RE = /^[-*+]\s+(.*)$/
const ORDERED_RE = /^(\d{1,9})[.)]\s+(.*)$/
const QUOTE_RE = /^>\s?(.*)$/
const RULE_RE = /^(?:-{3,}|\*{3,}|_{3,})$/
const FENCE_RE = /^```(\S*)\s*$/
const IMAGE_RE = /^!\[([^\]]*)\]\(([^)\s]+)\)/
const LINK_RE = /^\[([^\]]*)\]\(([^)\s]+)\)/

type Mark = NonNullable<TiptapNode['marks']>[number]

// Longest token first: `**bold**` must win over `*italic*`.
const EMPHASIS_TOKENS = [
  ['**', 'bold'],
  ['__', 'bold'],
  ['*', 'italic'],
  ['_', 'italic'],
] as const

function textNode(text: string, marks: Mark[]): TiptapNode {
  return marks.length ? { type: 'text', text, marks } : { type: 'text', text }
}

/**
 * Inline markdown → text/image nodes. Handles `code`, **bold**, *italic*,
 * [links](url), ![images](src) and backslash escapes. Unbalanced markers are
 * emitted verbatim so nothing is silently swallowed.
 */
export function parseInline(src: string, marks: Mark[] = []): TiptapNode[] {
  const out: TiptapNode[] = []
  let buffer = ''
  let i = 0

  const flush = () => {
    if (buffer) {
      out.push(textNode(buffer, marks))
      buffer = ''
    }
  }
  const nested = (inner: string, mark: Mark) => {
    flush()
    out.push(...parseInline(inner, [...marks, mark]))
  }

  while (i < src.length) {
    const rest = src.slice(i)

    if (rest.startsWith('\\') && rest.length > 1) {
      buffer += rest[1]
      i += 2
      continue
    }

    const image = IMAGE_RE.exec(rest)
    if (image) {
      flush()
      out.push({ type: 'image', attrs: { src: image[2], alt: image[1] || null, title: null } })
      i += image[0].length
      continue
    }

    const link = LINK_RE.exec(rest)
    if (link) {
      nested(link[1], { type: 'link', attrs: { href: link[2] } })
      i += link[0].length
      continue
    }

    if (rest.startsWith('`')) {
      const end = rest.indexOf('`', 1)
      if (end > 0) {
        flush()
        out.push(textNode(rest.slice(1, end), [...marks, { type: 'code' }]))
        i += end + 1
        continue
      }
    }

    let markMatched = false
    for (const [token, type] of EMPHASIS_TOKENS) {
      if (!rest.startsWith(token)) continue
      const end = rest.indexOf(token, token.length)
      if (end < 0) continue
      const inner = rest.slice(token.length, end)
      if (!inner) continue
      nested(inner, { type })
      i += end + token.length
      markMatched = true
      break
    }
    if (markMatched) continue

    buffer += src[i]
    i += 1
  }
  flush()
  return out
}

function paragraph(lines: string[]): TiptapNode {
  const content: TiptapNode[] = []
  lines.forEach((line, idx) => {
    if (idx > 0) content.push({ type: 'hardBreak' })
    content.push(...parseInline(line))
  })
  return { type: 'paragraph', ...(content.length ? { content } : {}) }
}

function listItem(lines: string[]): TiptapNode {
  return { type: 'listItem', content: [paragraph(lines)] }
}

/** Markdown source → a TipTap `doc` node the editor and RAG parser both accept. */
export function markdownToTiptap(markdown: string): TiptapNode {
  const lines = (markdown ?? '').replace(/\r\n?/g, '\n').split('\n')
  const content: TiptapNode[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i += 1
      continue
    }

    const fence = FENCE_RE.exec(line)
    if (fence) {
      const body: string[] = []
      i += 1
      while (i < lines.length && !/^```/.test(lines[i])) {
        body.push(lines[i])
        i += 1
      }
      i += 1 // closing fence (or end of input)
      content.push({
        type: 'codeBlock',
        attrs: { language: fence[1] || null },
        ...(body.length ? { content: [{ type: 'text', text: body.join('\n') }] } : {}),
      })
      continue
    }

    if (RULE_RE.test(line.trim())) {
      content.push({ type: 'horizontalRule' })
      i += 1
      continue
    }

    const heading = HEADING_RE.exec(line)
    if (heading) {
      content.push({
        type: 'heading',
        attrs: { level: heading[1].length },
        content: parseInline(heading[2].trim()),
      })
      i += 1
      continue
    }

    if (QUOTE_RE.test(line)) {
      const inner: string[] = []
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        inner.push(QUOTE_RE.exec(lines[i])![1])
        i += 1
      }
      const quoted = markdownToTiptap(inner.join('\n'))
      content.push({ type: 'blockquote', content: quoted.content ?? [paragraph([''])] })
      continue
    }

    const isBullet = BULLET_RE.test(line) && !RULE_RE.test(line.trim())
    const isOrdered = ORDERED_RE.test(line)
    if (isBullet || isOrdered) {
      const re = isBullet ? BULLET_RE : ORDERED_RE
      const textIndex = isBullet ? 1 : 2
      const items: TiptapNode[] = []
      let start: number | null = null
      while (i < lines.length) {
        const match = re.exec(lines[i])
        if (!match) break
        if (isOrdered && start === null) start = Number(match[1])
        const itemLines = [match[textIndex]]
        i += 1
        // Indented continuation lines belong to the item just opened.
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !re.test(lines[i].trim())) {
          itemLines.push(lines[i].trim())
          i += 1
        }
        items.push(listItem(itemLines))
      }
      content.push(
        isBullet
          ? { type: 'bulletList', content: items }
          : { type: 'orderedList', attrs: { start: start ?? 1 }, content: items },
      )
      continue
    }

    const paraLines: string[] = []
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      paraLines.push(lines[i].trim())
      i += 1
    }
    if (paraLines.length === 0) {
      paraLines.push(lines[i].trim())
      i += 1
    }
    content.push(paragraph(paraLines))
  }

  return { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] }
}

// A line that opens a new block never continues the paragraph above it.
function isBlockStart(line: string): boolean {
  const trimmed = line.trim()
  return (
    HEADING_RE.test(line) ||
    BULLET_RE.test(line) ||
    ORDERED_RE.test(line) ||
    QUOTE_RE.test(line) ||
    FENCE_RE.test(line) ||
    RULE_RE.test(trimmed)
  )
}
