// Product (business_items) writes shared by the products dashboard and the
// MCP server. Indexing is *armed* here but run by the caller: a server action
// defers it with `after()`, the MCP server awaits it so the tool result can
// say whether the bot knows about the product yet.

import type { SupabaseClient } from '@supabase/supabase-js'
import { enqueueEmbedJob } from '@/lib/rag'
import { buildProductRagText } from './product-rag'
import type { ProductFormInput } from './schemas'

export interface ProductSaveResult {
  id: string
  version: number
  /** True when the row is published + RAG-enabled and an embed job is queued. */
  shouldIndex: boolean
}

/** Insert an empty draft product the editor (or an API caller) then fills in. */
export async function createDraftProductFor(
  supabase: SupabaseClient,
  userId: string,
  title = 'Untitled product',
): Promise<{ id: string; slug: string }> {
  const slug = `product-${Date.now()}`
  const { data, error } = await supabase
    .from('business_items')
    .insert({
      user_id: userId,
      kind: 'product',
      title,
      slug,
      status: 'draft',
      currency: 'PHP',
      pricing_model: 'fixed',
      details: {},
      recommendation_hints: {},
      tags: [],
    })
    .select('id')
    .single<{ id: string }>()
  if (error || !data) throw new Error(error?.message ?? 'Could not create the product.')
  return { id: data.id, slug }
}

/**
 * Persist a validated product. Published + RAG-enabled rows get a rebuilt
 * `rag_text` and a queued embed job; anything else has its chunks dropped and
 * its in-flight jobs closed, so an unpublished product can never be quoted.
 */
export async function saveProductFor(
  supabase: SupabaseClient,
  userId: string,
  input: ProductFormInput & { id: string },
): Promise<ProductSaveResult> {
  const ragText = buildProductRagText(input)
  const version = Math.floor(Date.now() / 1000)
  const shouldIndex = input.status === 'published' && input.rag_enabled

  const { data: updated, error } = await supabase
    .from('business_items')
    .update({
      title: input.title,
      slug: input.slug,
      status: input.status,
      summary: input.summary,
      description: input.description,
      price_amount: input.price_amount,
      compare_at_amount: input.compare_at_amount,
      currency: input.currency,
      pricing_model: input.pricing_model,
      sku: input.sku,
      inventory_status: input.inventory_status,
      tags: input.tags,
      details: input.details,
      recommendation_hints: input.recommendation_hints,
      rag_enabled: input.rag_enabled,
      rag_text: ragText,
      version,
      embedding_status: shouldIndex ? 'stale' : 'pending',
      published_at: input.status === 'published' ? new Date().toISOString() : null,
    })
    .eq('id', input.id)
    .eq('user_id', userId)
    .eq('kind', 'product')
    .select('id')
    .single<{ id: string }>()
  if (error) throw new Error(error.message || 'Failed to save product.')
  if (!updated) throw new Error('Product not found.')

  if (shouldIndex) {
    await enqueueEmbedJob(supabase, {
      kind: 'business_item',
      sourceId: input.id,
      userId,
      sourceVersion: version,
    })
  } else {
    await supabase.from('knowledge_chunks').delete().eq('business_item_id', input.id).eq('user_id', userId)
    await supabase
      .from('knowledge_embedding_jobs')
      .update({
        status: 'done',
        finished_at: new Date().toISOString(),
        last_error: 'Product is not published or RAG-enabled',
      })
      .eq('business_item_id', input.id)
      .eq('user_id', userId)
      .in('status', ['queued', 'running'])
  }

  return { id: input.id, version, shouldIndex }
}
