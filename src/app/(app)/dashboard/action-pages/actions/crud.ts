'use server'

import { revalidatePath, updateTag } from 'next/cache'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { isActionPageKind } from '@/lib/action-pages/kinds'
import { createActionPageFor, updateActionPageFor } from '@/lib/action-pages/mutations'
import { actionPageSlugTag } from '@/app/a/[slug]/_lib/load'
import {
  CreateActionPageInput,
  DeleteActionPageInput,
  UpdateActionPageInput,
} from '../_lib/schemas'

async function requireUser() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login')
  return { supabase, userId: user.id }
}

export async function createActionPage(formData: FormData): Promise<void> {
  const rawDescription = String(formData.get('description') ?? '').trim()
  const raw = {
    kind: formData.get('kind'),
    title: formData.get('title'),
    description: rawDescription.length > 0 ? rawDescription : undefined,
  }
  const parsed = CreateActionPageInput.safeParse(raw)
  if (!parsed.success) {
    redirect('/dashboard/action-pages/new?error=invalid')
  }
  if (!isActionPageKind(parsed.data.kind)) {
    redirect('/dashboard/action-pages/new?error=invalid_kind')
  }

  const { supabase, userId } = await requireUser()

  let created: { id: string }
  try {
    created = await createActionPageFor(supabase, userId, {
      kind: parsed.data.kind,
      title: parsed.data.title,
      description: parsed.data.description ?? null,
    })
  } catch (e) {
    const detail = e instanceof Error ? e.message : 'unknown'
    redirect(`/dashboard/action-pages/new?error=create_failed&detail=${encodeURIComponent(detail)}`)
  }

  revalidatePath('/dashboard/action-pages')
  redirect(`/dashboard/action-pages/${created.id}`)
}

export async function updateActionPage(formData: FormData): Promise<void> {
  let pipeline_rules: unknown
  try {
    const raw = JSON.parse(String(formData.get('pipeline_rules') ?? '[]'))
    // Filter out incomplete rules (empty outcome) and normalize fields so that
    // stale rows from older schemas (e.g. missing to_stage_id) don't block save.
    pipeline_rules = Array.isArray(raw)
      ? raw
          .filter(
            (r: { outcome?: unknown }) =>
              typeof r.outcome === 'string' && r.outcome.trim().length > 0,
          )
          .map((r: Record<string, unknown>) => {
            const out: Record<string, unknown> = {
              outcome: r.outcome,
              to_stage_id:
                typeof r.to_stage_id === 'string' && r.to_stage_id.length > 0
                  ? r.to_stage_id
                  : null,
            }
            if (typeof r.reason === 'string') out.reason = r.reason
            if (typeof r.notify_text === 'string') out.notify_text = r.notify_text
            return out
          })
      : []
  } catch {
    pipeline_rules = []
  }
  const capiEventRaw = String(formData.get('capi_event_name_override') ?? '').trim() || null
  const notificationText = String(formData.get('notification_text') ?? '').trim()
  const echoPaymentProofRaw = formData.get('echo_payment_proof')
  const echoPaymentProof =
    echoPaymentProofRaw === null
      ? undefined
      : echoPaymentProofRaw === 'on' || echoPaymentProofRaw === 'true'
  const ctaLabelRaw = String(formData.get('cta_label') ?? '').trim()
  const botInstructionsRaw = String(formData.get('bot_send_instructions') ?? '').trim()

  let config: unknown = undefined
  const rawConfig = formData.get('config')
  if (typeof rawConfig === 'string' && rawConfig.length > 0) {
    try {
      config = JSON.parse(rawConfig)
    } catch {
      config = undefined
    }
  }

  const raw: Record<string, unknown> = {
    id: formData.get('id'),
    title: formData.get('title'),
    description: (formData.get('description') as string | null) || null,
    slug: String(formData.get('slug') ?? '')
      .trim()
      .toLowerCase(),
    status: formData.get('status'),
    pipeline_rules,
    capi_event_name_override: capiEventRaw,
    notification_template:
      notificationText || echoPaymentProof !== undefined
        ? {
            ...(notificationText ? { text: notificationText } : {}),
            ...(echoPaymentProof !== undefined ? { echo_payment_proof: echoPaymentProof } : {}),
          }
        : null,
    cta_label: ctaLabelRaw ? ctaLabelRaw.slice(0, 50) : null,
    bot_send_instructions: botInstructionsRaw ? botInstructionsRaw.slice(0, 2000) : null,
  }
  if (config !== undefined) raw.config = config
  const parsed = UpdateActionPageInput.safeParse(raw)
  if (!parsed.success) {
    const id = String(formData.get('id') ?? '')
    const issue = parsed.error.issues[0]
    const path = issue?.path?.join('.') ?? ''
    const detail = path
      ? `${path}: ${issue?.message ?? 'invalid input'}`
      : (issue?.message ?? 'invalid input')
    redirect(
      `/dashboard/action-pages/${id}?error=invalid&detail=${encodeURIComponent(detail)}`,
    )
  }

  const { supabase, userId } = await requireUser()

  let result
  try {
    result = await updateActionPageFor(supabase, userId, parsed.data)
  } catch (e) {
    const detail = e instanceof Error ? e.message : 'unknown'
    redirect(
      `/dashboard/action-pages/${parsed.data.id}?error=update_failed&detail=${encodeURIComponent(detail)}`,
    )
  }

  revalidatePath('/dashboard/action-pages')
  revalidatePath(`/dashboard/action-pages/${parsed.data.id}`)
  updateTag(actionPageSlugTag(parsed.data.slug))
  if (result.previousSlug && result.previousSlug !== parsed.data.slug) {
    updateTag(actionPageSlugTag(result.previousSlug))
  }
  // The primary goal may have moved (auto-assigned on a first publish, or
  // cleared when the goal page left `published`) — refresh the settings page.
  if (result.goalChanged) revalidatePath('/dashboard/chatbot')

  const params = new URLSearchParams({ saved: '1' })
  if (result.primaryGoalPrompt) {
    params.set('just_published', '1')
    params.set('offer_primary', result.primaryGoalPrompt)
  }
  redirect(`/dashboard/action-pages/${parsed.data.id}?${params.toString()}`)
}

export async function deleteActionPage(formData: FormData): Promise<void> {
  const parsed = DeleteActionPageInput.safeParse({ id: formData.get('id') })
  if (!parsed.success) redirect('/dashboard/action-pages?error=invalid')

  const { supabase, userId } = await requireUser()
  const { data: existing } = await supabase
    .from('action_pages')
    .select('slug')
    .eq('id', parsed.data.id)
    .eq('user_id', userId)
    .maybeSingle<{ slug: string }>()
  const { error } = await supabase
    .from('action_pages')
    .delete()
    .eq('id', parsed.data.id)
    .eq('user_id', userId)
  if (error) {
    redirect(
      `/dashboard/action-pages?error=delete_failed&detail=${encodeURIComponent(error.message)}`,
    )
  }
  revalidatePath('/dashboard/action-pages')
  if (existing?.slug) updateTag(actionPageSlugTag(existing.slug))
  redirect('/dashboard/action-pages')
}
