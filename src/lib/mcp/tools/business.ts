import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createDraftProductFor, saveProductFor } from '@/lib/business/mutations'
import { ProductFormInput } from '@/lib/business/schemas'
import { processSourceInline } from '@/lib/rag/process-now'
import { defineTool } from '../define-tool'
import { jsonResult, McpToolError, type McpContext } from '../context'

const PRODUCT_COLUMNS =
  'id, title, slug, status, summary, description, price_amount, compare_at_amount, currency, pricing_model, sku, inventory_status, tags, details, recommendation_hints, rag_enabled, rag_text, embedding_status, updated_at'

const LIST_MAX = 200

async function loadProduct(ctx: McpContext, productId: string) {
  const { data } = await ctx.admin
    .from('business_items')
    .select(PRODUCT_COLUMNS)
    .eq('id', productId)
    .eq('user_id', ctx.userId)
    .eq('kind', 'product')
    .maybeSingle()
  if (!data) throw new McpToolError('Product not found.')
  return data as Record<string, unknown>
}

export function registerBusinessTools(server: McpServer, ctx: McpContext): void {
  defineTool(server, ctx, {
    name: 'list_products',
    title: 'List products',
    description:
      'The product catalogue the chatbot recommends from, with price, status and whether each one is indexed for the bot. Read-only.',
    input: {
      status: z.enum(['draft', 'published', 'archived']).optional(),
      limit: z.number().int().min(1).max(LIST_MAX).default(100),
    },
    annotations: { readOnlyHint: true },
  }, async ({ status, limit }) => {
    let query = ctx.admin
      .from('business_items')
      .select(PRODUCT_COLUMNS)
      .eq('user_id', ctx.userId)
      .eq('kind', 'product')
      .order('updated_at', { ascending: false })
      .limit(limit)
    if (status) query = query.eq('status', status)
    const { data, error } = await query
    if (error) throw new McpToolError(error.message)
    return jsonResult({ products: data ?? [] })
  })

  defineTool(server, ctx, {
    name: 'get_product',
    title: 'Get product',
    description:
      'One product in full, including the recommendation hints (budget range, who it is for, who it is not for, keywords) and the exact text the chatbot indexes for it. Read-only.',
    input: { product_id: z.string().uuid() },
    annotations: { readOnlyHint: true },
  }, async ({ product_id }) => jsonResult({ product: await loadProduct(ctx, product_id) }))

  defineTool(server, ctx, {
    name: 'save_product',
    title: 'Create or update a product',
    description:
      'Write a product the chatbot can recommend. Omit product_id to create a new one. Every field is sent on each save (read the product first when editing). Publishing requires a summary or description, and a positive price for fixed / starts_at pricing. A published, RAG-enabled product is re-indexed immediately; anything else is removed from the bot\'s knowledge.',
    scope: 'knowledge',
    input: {
      product_id: z.string().uuid().optional(),
      title: z.string().trim().min(1).max(160),
      slug: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{1,79}$/),
      status: z.enum(['draft', 'published', 'archived']).default('draft'),
      summary: z.string().trim().max(280).nullable().default(null),
      description: z.string().trim().max(8000).nullable().default(null),
      price_amount: z.number().nonnegative().nullable().default(null),
      compare_at_amount: z.number().nonnegative().nullable().default(null),
      currency: z.string().regex(/^[A-Z]{3}$/).default('PHP'),
      pricing_model: z.enum(['fixed', 'starts_at', 'quote', 'free']).default('fixed'),
      sku: z.string().trim().max(80).nullable().default(null),
      inventory_status: z
        .enum(['in_stock', 'limited', 'out_of_stock', 'preorder', 'not_tracked'])
        .default('not_tracked'),
      tags: z.array(z.string().trim().min(1).max(40)).max(30).default([]),
      details: z
        .object({
          features: z.array(z.string().trim().min(1).max(160)).max(30).default([]),
          specifications: z
            .array(z.object({ name: z.string().trim().min(1).max(80), value: z.string().trim().min(1).max(160) }))
            .max(40)
            .default([]),
          included: z.array(z.string().trim().min(1).max(160)).max(30).default([]),
          availability_note: z.string().trim().max(240).nullable().default(null),
        })
        .optional(),
      recommendation_hints: z
        .object({
          budget_min: z.number().nonnegative().nullable().default(null),
          budget_max: z.number().nonnegative().nullable().default(null),
          desired_results: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
          best_for: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
          not_for: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
          keywords: z.array(z.string().trim().min(1).max(80)).max(30).default([]),
        })
        .optional()
        .describe('How the bot decides this product fits a customer.'),
      rag_enabled: z.boolean().default(true).describe('Whether the chatbot may quote this product.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ product_id, ...fields }) => {
    const parsed = ProductFormInput.safeParse(fields)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new McpToolError(`${issue.path.join('.') || 'input'}: ${issue.message}`)
    }

    let id = product_id
    if (id) {
      await loadProduct(ctx, id)
    } else {
      id = (await createDraftProductFor(ctx.admin, ctx.userId, parsed.data.title)).id
    }

    const saved = await saveProductFor(ctx.admin, ctx.userId, { ...parsed.data, id })
    let indexed = false
    let indexError: string | undefined
    if (saved.shouldIndex) {
      try {
        await processSourceInline({ kind: 'business_item', sourceId: id })
        indexed = true
      } catch (e) {
        indexError = e instanceof Error ? e.message : 'indexing failed'
        console.error('[mcp] product indexing failed', indexError)
      }
    }
    return jsonResult({
      product: await loadProduct(ctx, id),
      indexed,
      index_error: indexError,
      note: saved.shouldIndex
        ? undefined
        : 'Not indexed: only published products with rag_enabled are given to the chatbot.',
    })
  })
}
