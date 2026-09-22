import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
  fetchCategories,
  fetchDocument,
  fetchDocumentsList,
  fetchFaq,
  fetchFaqs,
  fetchLatestEmbeddingJob,
  fetchTags,
} from '@/app/(app)/dashboard/knowledge/_lib/queries'
import {
  createCategoryFor,
  createDocumentFor,
  createFaqFor,
  createTagFor,
  indexKnowledgeSource,
  updateDocumentFor,
  updateFaqFor,
} from '@/lib/knowledge/mutations'
import { createEmbedder } from '@/lib/rag/factory'
import { retrieve } from '@/lib/rag/retriever'
import { tiptapToMarkdown } from '@/lib/rag/parsers/tiptap'
import { defineTool } from '../define-tool'
import { jsonResult, McpToolError, type McpContext } from '../context'

const TITLE_MAX = 200
const MARKDOWN_MAX = 200_000
const QUESTION_MAX = 300
const ANSWER_MAX = 10_000
const LIST_MAX = 200
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/

const markdown = z
  .string()
  .max(MARKDOWN_MAX)
  .describe(
    'Markdown body. Headings, lists, quotes, code fences, bold/italic, links and images are kept; it is stored as the editor document so a human can edit it in the dashboard afterwards. Write @media-slug or #folder-slug inline to point the bot at library media.',
  )

function describeIndexing(result: { indexed: boolean; indexError?: string }) {
  return result.indexed
    ? { indexed: true, note: 'The chatbot can answer from this now.' }
    : {
        indexed: false,
        error: result.indexError,
        note: 'Saved, but indexing failed. The background job retries; reindex_knowledge_document forces another attempt.',
      }
}

export function registerKnowledgeTools(server: McpServer, ctx: McpContext): void {
  defineTool(server, ctx, {
    name: 'list_knowledge_documents',
    title: 'List knowledge documents',
    description:
      'Knowledge-base documents (the long-form material the chatbot answers from), newest first with pinned ones on top. Optional text search over title and body. Returns metadata and indexing state, not the body — use get_knowledge_document for that. Read-only.',
    input: {
      query: z.string().trim().max(120).optional(),
      category_id: z.string().uuid().optional(),
      tag_id: z.string().uuid().optional(),
      limit: z.number().int().min(1).max(LIST_MAX).default(50),
    },
    annotations: { readOnlyHint: true },
  }, async ({ query, category_id, tag_id, limit }) => {
    const rows = await fetchDocumentsList(ctx.admin, ctx.userId, {
      q: query,
      categoryId: category_id,
      tagId: tag_id,
    })
    return jsonResult({ documents: rows.slice(0, limit) })
  })

  defineTool(server, ctx, {
    name: 'get_knowledge_document',
    title: 'Get knowledge document',
    description:
      'One document as markdown, with its category, tags, version and indexing state. The markdown is regenerated from the stored editor document, so it is what the retriever actually indexes. Read-only.',
    input: { document_id: z.string().uuid() },
    annotations: { readOnlyHint: true },
  }, async ({ document_id }) => {
    const doc = await fetchDocument(ctx.admin, ctx.userId, document_id)
    if (!doc) throw new McpToolError('Document not found.')
    const job = await fetchLatestEmbeddingJob(ctx.admin, { kind: 'document', sourceId: document_id })
    const { content_json, content_html, content_text, draft_json, draft_html, draft_text, ...meta } = doc
    void content_json; void content_html; void content_text; void draft_json; void draft_html; void draft_text
    return jsonResult({
      document: { ...meta, markdown: tiptapToMarkdown(doc.content_json) },
      indexing_job: job,
    })
  })

  defineTool(server, ctx, {
    name: 'create_knowledge_document',
    title: 'Create knowledge document',
    description:
      'Write a new knowledge document and index it for the chatbot immediately. Use one document per topic (pricing, services, policies, FAQs that need context) — small focused documents retrieve better than one long one.',
    scope: 'knowledge',
    input: {
      title: z.string().trim().min(1).max(TITLE_MAX),
      markdown,
      category_id: z.string().uuid().optional(),
      tag_ids: z.array(z.string().uuid()).max(20).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  }, async ({ title, markdown: body, category_id, tag_ids }) => {
    const result = await createDocumentFor(ctx.admin, ctx.userId, {
      title,
      markdown: body,
      categoryId: category_id ?? null,
      tagIds: tag_ids,
    })
    return jsonResult({ document_id: result.id, ...describeIndexing(result) })
  })

  defineTool(server, ctx, {
    name: 'update_knowledge_document',
    title: 'Update knowledge document',
    description:
      'Change a document. Only the fields you pass change; markdown REPLACES the whole body (read it first if you mean to append). A body change bumps the version, publishes it and re-indexes; metadata-only changes do not re-index.',
    scope: 'knowledge',
    input: {
      document_id: z.string().uuid(),
      title: z.string().trim().min(1).max(TITLE_MAX).optional(),
      markdown: markdown.optional(),
      category_id: z.string().uuid().nullable().optional(),
      tag_ids: z.array(z.string().uuid()).max(20).optional(),
      pinned: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ document_id, title, markdown: body, category_id, tag_ids, pinned }) => {
    const result = await updateDocumentFor(ctx.admin, ctx.userId, document_id, {
      title,
      markdown: body,
      categoryId: category_id,
      tagIds: tag_ids,
      isPinned: pinned,
    })
    return jsonResult({ version: result.version, ...describeIndexing(result) })
  })

  defineTool(server, ctx, {
    name: 'reindex_knowledge_document',
    title: 'Re-index knowledge document',
    description:
      'Force a document or FAQ to be embedded again. Use when its indexing state is stale or a previous attempt failed.',
    scope: 'knowledge',
    input: {
      kind: z.enum(['document', 'faq']).default('document'),
      source_id: z.string().uuid(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ kind, source_id }) => {
    const table = kind === 'document' ? 'knowledge_documents' : 'knowledge_faqs'
    const { data } = await ctx.admin
      .from(table)
      .select('version')
      .eq('id', source_id)
      .eq('user_id', ctx.userId)
      .maybeSingle<{ version: number | null }>()
    if (!data) throw new McpToolError(`${kind === 'document' ? 'Document' : 'FAQ'} not found.`)
    const result = await indexKnowledgeSource(ctx.admin, ctx.userId, {
      kind,
      sourceId: source_id,
      sourceVersion: data.version ?? 0,
    })
    return jsonResult(describeIndexing(result))
  })

  defineTool(server, ctx, {
    name: 'search_knowledge',
    title: 'Search the knowledge base as the bot',
    description:
      'Run a customer question through the same retrieval the chatbot uses and see which knowledge chunks come back, graded useful / ambiguous / rejected. Use it to check whether what you just wrote is actually findable. Read-only.',
    input: { query: z.string().trim().min(2).max(500) },
    annotations: { readOnlyHint: true },
  }, async ({ query }) => {
    const result = await retrieve(
      { client: ctx.admin, embedder: createEmbedder(), rpcName: 'match_knowledge_hybrid_service' },
      { userId: ctx.userId, query },
    )
    const present = (chunks: { content: string; score?: number }[]) =>
      chunks.map((c) => ({ score: c.score, content: c.content.trim().slice(0, 1000) }))
    return jsonResult({
      useful: present(result.buckets.useful),
      ambiguous: present(result.buckets.ambiguous),
      rejected_count: result.buckets.reject.length,
    })
  })

  defineTool(server, ctx, {
    name: 'list_faqs',
    title: 'List FAQs',
    description:
      'Question-and-answer pairs in board order. FAQs are for short, exact answers ("Do you deliver?"); documents are for anything needing context. Read-only.',
    input: {
      query: z.string().trim().max(120).optional(),
      category_id: z.string().uuid().optional(),
    },
    annotations: { readOnlyHint: true },
  }, async ({ query, category_id }) =>
    jsonResult({ faqs: await fetchFaqs(ctx.admin, ctx.userId, { q: query, categoryId: category_id }) }))

  defineTool(server, ctx, {
    name: 'create_faq',
    title: 'Create FAQ',
    description:
      'Add a question-and-answer pair and index it for the chatbot. Published by default. Write the question the way a customer would type it.',
    scope: 'knowledge',
    input: {
      question: z.string().trim().min(1).max(QUESTION_MAX),
      answer: z.string().trim().min(1).max(ANSWER_MAX),
      category_id: z.string().uuid().optional(),
      published: z.boolean().default(true),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  }, async ({ question, answer, category_id, published }) => {
    const result = await createFaqFor(ctx.admin, ctx.userId, {
      question,
      answer,
      categoryId: category_id ?? null,
      isPublished: published,
    })
    return jsonResult({ faq_id: result.id, ...describeIndexing(result) })
  })

  defineTool(server, ctx, {
    name: 'update_faq',
    title: 'Update FAQ',
    description:
      'Change an FAQ. Only the fields you pass change. Editing the question or answer re-indexes it; unpublishing hides it from the chatbot without deleting it.',
    scope: 'knowledge',
    input: {
      faq_id: z.string().uuid(),
      question: z.string().trim().min(1).max(QUESTION_MAX).optional(),
      answer: z.string().trim().min(1).max(ANSWER_MAX).optional(),
      category_id: z.string().uuid().nullable().optional(),
      published: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ faq_id, question, answer, category_id, published }) => {
    const existing = await fetchFaq(ctx.admin, ctx.userId, faq_id)
    if (!existing) throw new McpToolError('FAQ not found.')
    const result = await updateFaqFor(ctx.admin, ctx.userId, faq_id, {
      question,
      answer,
      categoryId: category_id,
      isPublished: published,
    })
    return jsonResult({ version: result.version, ...describeIndexing(result) })
  })

  defineTool(server, ctx, {
    name: 'list_knowledge_categories',
    title: 'List knowledge categories and tags',
    description: 'Categories (one per document) and tags (many per document) used to organise the knowledge base. Read-only.',
    input: {},
    annotations: { readOnlyHint: true },
  }, async () =>
    jsonResult({
      categories: await fetchCategories(ctx.admin, ctx.userId),
      tags: await fetchTags(ctx.admin, ctx.userId),
    }))

  defineTool(server, ctx, {
    name: 'create_knowledge_category',
    title: 'Create knowledge category or tag',
    description: 'Add a category (a document belongs to at most one) or a tag (a document can carry many). Colour is an optional #rrggbb hex.',
    scope: 'knowledge',
    input: {
      kind: z.enum(['category', 'tag']),
      name: z.string().trim().min(1).max(60),
      color: z.string().regex(HEX_COLOR, 'Use a #rrggbb hex colour.').optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  }, async ({ kind, name, color }) => {
    const create = kind === 'category' ? createCategoryFor : createTagFor
    const { id } = await create(ctx.admin, ctx.userId, { name, color: color ?? null })
    return jsonResult({ kind, id })
  })
}
