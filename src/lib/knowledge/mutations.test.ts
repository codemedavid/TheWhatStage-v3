import { beforeEach, describe, expect, it, vi } from 'vitest'

const enqueueEmbedJob = vi.fn(async () => {})
const processSourceInline = vi.fn(async () => {})
vi.mock('@/lib/rag', () => ({ enqueueEmbedJob: (...a: unknown[]) => enqueueEmbedJob(...(a as [])) }))
vi.mock('@/lib/rag/process-now', () => ({
  processSourceInline: (...a: unknown[]) => processSourceInline(...(a as [])),
}))

import { createFakeSupabase } from '@/lib/testing/fake-supabase'
import { createDocumentFor, createFaqFor, updateDocumentFor, updateFaqFor } from './mutations'

const USER = 'user-1'

beforeEach(() => {
  enqueueEmbedJob.mockClear()
  processSourceInline.mockClear()
})

describe('createDocumentFor', () => {
  it('stores the body in all three columns, publishes it, and indexes it', async () => {
    const db = createFakeSupabase({ knowledge_documents: [] })
    const result = await createDocumentFor(db.client, USER, {
      title: 'Pricing',
      markdown: '# Pricing\n\nWe charge **1,500 PHP**.',
    })

    const doc = db.rows('knowledge_documents')[0]
    expect(doc.user_id).toBe(USER)
    expect(doc.content_html).toContain('<strong>1,500 PHP</strong>')
    expect(doc.content_text).toContain('We charge 1,500 PHP.')
    expect(doc.version).toBe(1)
    expect(doc.has_unsaved_changes).toBe(false)
    expect(doc.published_at).toBeTruthy()
    expect(result.indexed).toBe(true)
    expect(processSourceInline).toHaveBeenCalledWith({ kind: 'document', sourceId: doc.id })
  })

  it('refuses a category that belongs to someone else', async () => {
    const db = createFakeSupabase({
      knowledge_categories: [{ id: 'cat-1', user_id: 'someone-else' }],
    })
    await expect(
      createDocumentFor(db.client, USER, { title: 'x', markdown: 'y', categoryId: 'cat-1' }),
    ).rejects.toThrow('Category not found.')
  })

  it('reports an indexing failure without losing the saved document', async () => {
    processSourceInline.mockRejectedValueOnce(new Error('embedder down'))
    const db = createFakeSupabase({ knowledge_documents: [] })
    const result = await createDocumentFor(db.client, USER, { title: 'x', markdown: 'y' })

    expect(result.indexed).toBe(false)
    expect(result.indexError).toBe('embedder down')
    expect(db.rows('knowledge_documents')).toHaveLength(1)
  })
})

describe('updateDocumentFor', () => {
  it('bumps the version and re-indexes when the body changes', async () => {
    const db = createFakeSupabase({
      knowledge_documents: [{ id: 'doc-1', user_id: USER, version: 4, title: 'Old' }],
    })
    const result = await updateDocumentFor(db.client, USER, 'doc-1', { markdown: 'new body' })

    expect(result.version).toBe(5)
    expect(result.indexed).toBe(true)
    expect(db.rows('knowledge_documents')[0].embedding_status).toBe('stale')
  })

  it('skips indexing for a metadata-only edit', async () => {
    const db = createFakeSupabase({
      knowledge_documents: [{ id: 'doc-1', user_id: USER, version: 4 }],
    })
    const result = await updateDocumentFor(db.client, USER, 'doc-1', { title: 'Renamed' })

    expect(result.indexed).toBe(false)
    expect(processSourceInline).not.toHaveBeenCalled()
    expect(db.rows('knowledge_documents')[0].title).toBe('Renamed')
    expect(db.rows('knowledge_documents')[0].version).toBe(4)
  })

  it('refuses a document owned by another tenant', async () => {
    const db = createFakeSupabase({
      knowledge_documents: [{ id: 'doc-1', user_id: 'someone-else', version: 1 }],
    })
    await expect(updateDocumentFor(db.client, USER, 'doc-1', { title: 'x' })).rejects.toThrow(
      'Document not found.',
    )
  })
})

describe('FAQ writes', () => {
  it('appends at the end of the list and indexes', async () => {
    const db = createFakeSupabase({
      knowledge_faqs: [{ id: 'faq-1', user_id: USER, position: 3 }],
    })
    await createFaqFor(db.client, USER, { question: 'Do you deliver?', answer: 'Yes, nationwide.' })

    const created = db.rows('knowledge_faqs')[1]
    expect(created.position).toBe(4)
    expect(created.is_published).toBe(true)
    expect(processSourceInline).toHaveBeenCalledWith({ kind: 'faq', sourceId: created.id })
  })

  it('re-indexes on an answer edit but not on a publish toggle', async () => {
    const db = createFakeSupabase({
      knowledge_faqs: [{ id: 'faq-1', user_id: USER, version: 2 }],
    })
    const edited = await updateFaqFor(db.client, USER, 'faq-1', { answer: 'Updated answer' })
    expect(edited.version).toBe(3)
    expect(edited.indexed).toBe(true)

    processSourceInline.mockClear()
    const toggled = await updateFaqFor(db.client, USER, 'faq-1', { isPublished: false })
    expect(toggled.indexed).toBe(false)
    expect(processSourceInline).not.toHaveBeenCalled()
    expect(db.rows('knowledge_faqs')[0].is_published).toBe(false)
  })
})
