// TipTap JSON → HTML / plain text.
//
// `knowledge_documents` stores three representations of the same body: the
// TipTap tree (what the editor opens), HTML (its fallback when the tree is
// unusable) and plain text (what the RAG parser falls back to). A write that
// only filled one of them would look empty in the other two surfaces, so every
// writer goes through `buildDocumentBody`.

import type { TiptapNode } from './markdown-to-tiptap'

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (c) => ESCAPES[c])
}

function renderMarks(html: string, marks: TiptapNode['marks']): string {
  if (!marks?.length) return html
  return marks.reduce((acc, mark) => {
    switch (mark.type) {
      case 'bold':
        return `<strong>${acc}</strong>`
      case 'italic':
        return `<em>${acc}</em>`
      case 'code':
        return `<code>${acc}</code>`
      case 'link':
        return `<a href="${escapeHtml(String(mark.attrs?.href ?? ''))}" rel="noopener noreferrer nofollow">${acc}</a>`
      default:
        return acc
    }
  }, html)
}

function renderChildren(nodes: TiptapNode[] | undefined): string {
  return (nodes ?? []).map(renderNode).join('')
}

function renderNode(node: TiptapNode): string {
  switch (node.type) {
    case 'doc':
      return renderChildren(node.content)
    case 'text':
      return renderMarks(escapeHtml(node.text ?? ''), node.marks)
    case 'hardBreak':
      return '<br>'
    case 'paragraph':
      return `<p>${renderChildren(node.content)}</p>`
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level ?? 1)))
      return `<h${level}>${renderChildren(node.content)}</h${level}>`
    }
    case 'bulletList':
      return `<ul>${renderChildren(node.content)}</ul>`
    case 'orderedList':
      return `<ol>${renderChildren(node.content)}</ol>`
    case 'listItem':
      return `<li>${renderChildren(node.content)}</li>`
    case 'blockquote':
      return `<blockquote>${renderChildren(node.content)}</blockquote>`
    case 'codeBlock':
      return `<pre><code>${escapeHtml((node.content ?? []).map((c) => c.text ?? '').join(''))}</code></pre>`
    case 'horizontalRule':
      return '<hr>'
    case 'image':
      return `<img src="${escapeHtml(String(node.attrs?.src ?? ''))}" alt="${escapeHtml(String(node.attrs?.alt ?? ''))}">`
    default:
      return renderChildren(node.content)
  }
}

export function tiptapToHtml(doc: TiptapNode): string {
  return renderNode(doc)
}

const BLOCK_TYPES = new Set([
  'paragraph',
  'heading',
  'listItem',
  'blockquote',
  'codeBlock',
  'horizontalRule',
])

/** Plain text with one line per block — mirrors the editor's `renderText`. */
export function tiptapToPlainText(doc: TiptapNode): string {
  const lines: string[] = []

  const walk = (node: TiptapNode, buffer: string[]): void => {
    if (node.type === 'text') {
      buffer.push(node.text ?? '')
      return
    }
    if (node.type === 'hardBreak') {
      buffer.push('\n')
      return
    }
    if (BLOCK_TYPES.has(node.type)) {
      const own: string[] = []
      for (const child of node.content ?? []) {
        if (BLOCK_TYPES.has(child.type)) continue
        walk(child, own)
      }
      const text = own.join('').trim()
      if (text) lines.push(text)
      for (const child of node.content ?? []) {
        if (BLOCK_TYPES.has(child.type)) walk(child, buffer)
      }
      return
    }
    for (const child of node.content ?? []) walk(child, buffer)
  }

  walk(doc, [])
  return lines.join('\n')
}
