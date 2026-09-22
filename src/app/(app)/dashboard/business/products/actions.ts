'use server'

import { after } from 'next/server'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { ProductFormInput } from '@/lib/business/schemas'
import { createDraftProductFor, saveProductFor } from '@/lib/business/mutations'
import { processSourceInline } from '@/lib/rag/process-now'
import { createClient } from '@/lib/supabase/server'

export interface ProductFormState {
  formError?: string
  fieldErrors?: Partial<Record<string, string>>
  ok?: boolean
}

async function requireUser() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login')
  return { supabase, userId: user.id }
}

function parseJsonField<T>(value: FormDataEntryValue | null, fallback: T): T {
  if (typeof value !== 'string' || value.trim() === '') return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

function nullable(value: FormDataEntryValue | null): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

export async function createProduct(formData?: FormData): Promise<void> {
  const { supabase, userId } = await requireUser()
  const { id } = await createDraftProductFor(supabase, userId)
  revalidatePath('/dashboard/business/products')
  const fromRaw = formData?.get('from')
  const from = typeof fromRaw === 'string' ? fromRaw : ''
  const safeFrom = from.startsWith('/') && !from.startsWith('//') ? from : ''
  const target = safeFrom
    ? `/dashboard/business/products/${id}?from=${encodeURIComponent(safeFrom)}`
    : `/dashboard/business/products/${id}`
  redirect(target)
}

export async function saveProduct(
  _prev: ProductFormState,
  formData: FormData,
): Promise<ProductFormState> {
  const parsed = ProductFormInput.safeParse({
    id: formData.get('id') || undefined,
    title: formData.get('title'),
    slug: formData.get('slug'),
    status: formData.get('status'),
    summary: nullable(formData.get('summary')),
    description: nullable(formData.get('description')),
    price_amount: nullable(formData.get('price_amount')),
    compare_at_amount: nullable(formData.get('compare_at_amount')),
    currency: formData.get('currency') || 'PHP',
    pricing_model: formData.get('pricing_model') || 'fixed',
    sku: nullable(formData.get('sku')),
    inventory_status: formData.get('inventory_status') || 'not_tracked',
    tags: parseJsonField(formData.get('tags'), []),
    details: parseJsonField(formData.get('details'), {}),
    recommendation_hints: parseJsonField(formData.get('recommendation_hints'), {}),
    rag_enabled: formData.get('rag_enabled') === 'on',
  })
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {}
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? '')
      if (key && !fieldErrors[key]) fieldErrors[key] = issue.message
    }
    return {
      formError: 'Please fix the highlighted fields before saving.',
      fieldErrors,
    }
  }
  const input = parsed.data
  if (!input.id) return { formError: 'Product id is required.' }

  const { supabase, userId } = await requireUser()

  let saved
  try {
    saved = await saveProductFor(supabase, userId, { ...input, id: input.id })
  } catch (e) {
    return { formError: e instanceof Error ? e.message : 'Failed to save product.' }
  }

  // Embed on this instance once the response is out; cron is the safety net.
  if (saved.shouldIndex) {
    after(async () => {
      try {
        await processSourceInline({ kind: 'business_item', sourceId: saved.id })
      } catch (e) {
        console.error('[saveProduct] inline embed failed', e)
      }
    })
  }

  revalidatePath('/dashboard/business/products')
  revalidatePath(`/dashboard/business/products/${input.id}`)
  return { ok: true }
}

export async function deleteProduct(formData: FormData): Promise<void> {
  const id = String(formData.get('id') ?? '')
  if (!id) throw new Error('Product id is required')
  const { supabase, userId } = await requireUser()
  const { data: deleted, error } = await supabase
    .from('business_items')
    .delete()
    .eq('id', id)
    .eq('user_id', userId)
    .eq('kind', 'product')
    .select('id')
    .single<{ id: string }>()
  if (error) throw error
  if (!deleted) throw new Error('Product not found')
  revalidatePath('/dashboard/business/products')
  redirect('/dashboard/business/products')
}
