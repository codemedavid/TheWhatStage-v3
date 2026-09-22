// Knowledge-base writes that take an explicit `userId`.
//
// The dashboard's server actions rely on RLS with the cookie client; the MCP
// server holds a service-role client and no session, so every statement here
// scopes by `user_id` itself. Both callers get the same side effects: the body
// columns stay in sync and the source is (re-)indexed into RAG.

import type { SupabaseClient } from '@supabase/supabase-js'
import { enqueueEmbedJob } from '@/lib/rag'
import { processSourceInline } from '@/lib/rag/process-now'
import { assertBodyWithinLimit, buildDocumentBody } from './document-body'

export type KnowledgeSourceKind = 'document' | 'faq'

/**
 * Re-arm indexing for one source and run it now. Embedding failures are
 * reported, never thrown: the content is already saved and the cron retries.
 */
export async function indexKnowledgeSource(
  supabase: SupabaseClient,
  userId: string,
  args: { kind: KnowledgeSourceKind; sourceId: string; sourceVersion: number },
): Promise<{ indexed: boolean; error?: string }> {
  const column = args.kind === 'document' ? 'document_id' : 'faq_id'
  // A previous attempt left in `failed` would block the partial unique index.
  await supabase
    .from('knowledge_embedding_jobs')
    .delete()
    .eq(column, args.sourceId)
    .eq('user_id', userId)
    .eq('status', 'failed')

  try {
    await enqueueEmbedJob(supabase, {
      kind: args.kind,
      sourceId: args.sourceId,
      userId,
      sourceVersion: args.sourceVersion,
    })
    await processSourceInline({ kind: args.kind, sourceId: args.sourceId })
    return { indexed: true }
  } catch (e) {
    const error = e instanceof Error ? e.message : 'indexing failed'
    console.error('[knowledge] indexing failed', error)
    return { indexed: false, error }
  }
}

async function assertCategoryOwned(
  supabase: SupabaseClient,
  userId: string,
  categoryId: string,
): Promise<void> {
  const { data } = await supabase
    .from('knowledge_categories')
    .select('id')
    .eq('id', categoryId)
    .eq('user_id', userId)
    .maybeSingle()
  if (!data) throw new Error('Category not found.')
}

async function assertTagsOwned(
  supabase: SupabaseClient,
  userId: string,
  tagIds: string[],
): Promise<void> {
  if (tagIds.length === 0) return
  const { data, error } = await supabase
    .from('knowledge_tags')
    .select('id')
    .eq('user_id', userId)
    .in('id', tagIds)
  if (error) throw error
  if ((data ?? []).length !== new Set(tagIds).size) throw new Error('One or more tags were not found.')
}

export async function setDocumentTagsFor(
  supabase: SupabaseClient,
  userId: string,
  documentId: string,
  tagIds: string[],
): Promise<void> {
  await assertTagsOwned(supabase, userId, tagIds)
  const { error: delErr } = await supabase
    .from('knowledge_document_tags')
    .delete()
    .eq('document_id', documentId)
    .eq('user_id', userId)
  if (delErr) throw delErr
  if (tagIds.length === 0) return
  const { error } = await supabase.from('knowledge_document_tags').insert(
    tagIds.map((tagId) => ({ user_id: userId, document_id: documentId, tag_id: tagId })),
  )
  if (error) throw error
}

export interface DocumentWriteInput {
  title: string
  markdown: string
  categoryId?: string | null
  tagIds?: string[]
}

/** Create a published, indexed document in one step. Returns its id + index result. */
export async function createDocumentFor(
  supabase: SupabaseClient,
  userId: string,
  input: DocumentWriteInput,
): Promise<{ id: string; indexed: boolean; indexError?: string }> {
  if (input.categoryId) await assertCategoryOwned(supabase, userId, input.categoryId)
  const body = buildDocumentBody(input.markdown)
  assertBodyWithinLimit(body)

  const now = new Date().toISOString()
  const { data, error } = await supabase
    .from('knowledge_documents')
    .insert({
      user_id: userId,
      title: input.title,
      category_id: input.categoryId ?? null,
      content_json: body.json,
      content_html: body.html,
      content_text: body.text,
      draft_json: body.json,
      draft_html: body.html,
      draft_text: body.text,
      has_unsaved_changes: false,
      version: 1,
      published_at: now,
      embedding_status: 'stale',
    })
    .select('id')
    .single<{ id: string }>()
  if (error || !data) throw new Error(error?.message ?? 'Could not create the document.')

  if (input.tagIds?.length) await setDocumentTagsFor(supabase, userId, data.id, input.tagIds)
  const index = await indexKnowledgeSource(supabase, userId, {
    kind: 'document',
    sourceId: data.id,
    sourceVersion: 1,
  })
  return { id: data.id, indexed: index.indexed, indexError: index.error }
}

export interface DocumentPatch {
  title?: string
  markdown?: string
  categoryId?: string | null
  tagIds?: string[]
  isPinned?: boolean
}

/**
 * Patch a document. Only the fields supplied change. Editing the body bumps
 * the version, publishes it (there is no separate draft step over MCP) and
 * re-indexes; metadata-only edits skip indexing.
 */
export async function updateDocumentFor(
  supabase: SupabaseClient,
  userId: string,
  documentId: string,
  patch: DocumentPatch,
): Promise<{ version: number; indexed: boolean; indexError?: string }> {
  const { data: existing, error: readErr } = await supabase
    .from('knowledge_documents')
    .select('version')
    .eq('id', documentId)
    .eq('user_id', userId)
    .maybeSingle<{ version: number | null }>()
  if (readErr) throw readErr
  if (!existing) throw new Error('Document not found.')
  if (patch.categoryId) await assertCategoryOwned(supabase, userId, patch.categoryId)

  const update: Record<string, unknown> = {}
  if (patch.title !== undefined) update.title = patch.title
  if (patch.categoryId !== undefined) update.category_id = patch.categoryId
  if (patch.isPinned !== undefined) {
    update.is_pinned = patch.isPinned
    update.pinned_at = patch.isPinned ? new Date().toISOString() : null
  }

  const version = (existing.version ?? 0) + (patch.markdown !== undefined ? 1 : 0)
  if (patch.markdown !== undefined) {
    const body = buildDocumentBody(patch.markdown)
    assertBodyWithinLimit(body)
    Object.assign(update, {
      content_json: body.json,
      content_html: body.html,
      content_text: body.text,
      draft_json: body.json,
      draft_html: body.html,
      draft_text: body.text,
      has_unsaved_changes: false,
      version,
      published_at: new Date().toISOString(),
      embedding_status: 'stale',
    })
  }

  if (Object.keys(update).length > 0) {
    const { error } = await supabase
      .from('knowledge_documents')
      .update(update)
      .eq('id', documentId)
      .eq('user_id', userId)
    if (error) throw error
  }
  if (patch.tagIds !== undefined) await setDocumentTagsFor(supabase, userId, documentId, patch.tagIds)

  if (patch.markdown === undefined) return { version, indexed: false }
  const index = await indexKnowledgeSource(supabase, userId, {
    kind: 'document',
    sourceId: documentId,
    sourceVersion: version,
  })
  return { version, indexed: index.indexed, indexError: index.error }
}

export interface FaqWriteInput {
  question: string
  answer: string
  categoryId?: string | null
  isPublished?: boolean
}

export async function createFaqFor(
  supabase: SupabaseClient,
  userId: string,
  input: FaqWriteInput,
): Promise<{ id: string; indexed: boolean; indexError?: string }> {
  if (input.categoryId) await assertCategoryOwned(supabase, userId, input.categoryId)

  const { data: last } = await supabase
    .from('knowledge_faqs')
    .select('position')
    .eq('user_id', userId)
    .order('position', { ascending: false })
    .limit(1)
    .maybeSingle<{ position: number | null }>()

  const { data, error } = await supabase
    .from('knowledge_faqs')
    .insert({
      user_id: userId,
      question: input.question,
      answer: input.answer,
      category_id: input.categoryId ?? null,
      is_published: input.isPublished ?? true,
      position: (last?.position ?? -1) + 1,
      embedding_status: 'stale',
    })
    .select('id, version')
    .single<{ id: string; version: number | null }>()
  if (error || !data) throw new Error(error?.message ?? 'Could not create the FAQ.')

  const index = await indexKnowledgeSource(supabase, userId, {
    kind: 'faq',
    sourceId: data.id,
    sourceVersion: data.version ?? 0,
  })
  return { id: data.id, indexed: index.indexed, indexError: index.error }
}

export interface FaqPatch {
  question?: string
  answer?: string
  categoryId?: string | null
  isPublished?: boolean
}

export async function updateFaqFor(
  supabase: SupabaseClient,
  userId: string,
  faqId: string,
  patch: FaqPatch,
): Promise<{ version: number; indexed: boolean; indexError?: string }> {
  const { data: existing, error: readErr } = await supabase
    .from('knowledge_faqs')
    .select('version')
    .eq('id', faqId)
    .eq('user_id', userId)
    .maybeSingle<{ version: number | null }>()
  if (readErr) throw readErr
  if (!existing) throw new Error('FAQ not found.')
  if (patch.categoryId) await assertCategoryOwned(supabase, userId, patch.categoryId)

  // Question/answer edits change what is indexed; publish/category edits do not.
  const bodyChanged = patch.question !== undefined || patch.answer !== undefined
  const version = (existing.version ?? 0) + (bodyChanged ? 1 : 0)

  const update: Record<string, unknown> = {}
  if (patch.question !== undefined) update.question = patch.question
  if (patch.answer !== undefined) update.answer = patch.answer
  if (patch.categoryId !== undefined) update.category_id = patch.categoryId
  if (patch.isPublished !== undefined) update.is_published = patch.isPublished
  if (bodyChanged) {
    update.version = version
    update.embedding_status = 'stale'
  }

  if (Object.keys(update).length > 0) {
    const { error } = await supabase
      .from('knowledge_faqs')
      .update(update)
      .eq('id', faqId)
      .eq('user_id', userId)
    if (error) throw error
  }

  if (!bodyChanged) return { version, indexed: false }
  const index = await indexKnowledgeSource(supabase, userId, {
    kind: 'faq',
    sourceId: faqId,
    sourceVersion: version,
  })
  return { version, indexed: index.indexed, indexError: index.error }
}

export async function createCategoryFor(
  supabase: SupabaseClient,
  userId: string,
  input: { name: string; color?: string | null },
): Promise<{ id: string }> {
  const { data: last } = await supabase
    .from('knowledge_categories')
    .select('position')
    .eq('user_id', userId)
    .order('position', { ascending: false })
    .limit(1)
    .maybeSingle<{ position: number | null }>()

  const { data, error } = await supabase
    .from('knowledge_categories')
    .insert({
      user_id: userId,
      name: input.name,
      color: input.color ?? null,
      position: (last?.position ?? -1) + 1,
    })
    .select('id')
    .single<{ id: string }>()
  if (error || !data) throw new Error(error?.message ?? 'Could not create the category.')
  return { id: data.id }
}

export async function createTagFor(
  supabase: SupabaseClient,
  userId: string,
  input: { name: string; color?: string | null },
): Promise<{ id: string }> {
  const { data, error } = await supabase
    .from('knowledge_tags')
    .insert({ user_id: userId, name: input.name, color: input.color ?? null })
    .select('id')
    .single<{ id: string }>()
  if (error || !data) throw new Error(error?.message ?? 'Could not create the tag.')
  return { id: data.id }
}
