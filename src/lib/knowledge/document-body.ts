import { markdownToTiptap, type TiptapNode } from './markdown-to-tiptap'
import { tiptapToHtml, tiptapToPlainText } from './tiptap-render'

/** The three body columns `knowledge_documents` keeps in sync. */
export interface DocumentBody {
  json: TiptapNode
  html: string
  text: string
}

/** 1 MB per column, matching the editor's autosave cap in `_lib/schemas.ts`. */
export const MAX_DOCUMENT_BODY_BYTES = 1_000_000

export function buildDocumentBody(markdown: string): DocumentBody {
  const json = markdownToTiptap(markdown)
  return { json, html: tiptapToHtml(json), text: tiptapToPlainText(json) }
}

export function assertBodyWithinLimit(body: DocumentBody): void {
  const bytes = new TextEncoder().encode(JSON.stringify(body.json)).length
  if (bytes > MAX_DOCUMENT_BODY_BYTES || body.html.length > MAX_DOCUMENT_BODY_BYTES) {
    throw new Error('Document is too large (1 MB limit). Split it into several documents.')
  }
}
