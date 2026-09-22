// Action-page writes shared by the dashboard's server actions and the MCP
// server. Cache invalidation and navigation stay with the caller: a Server
// Action uses `updateTag` (read-your-own-writes), a Route Handler must use
// `revalidateTag`, and this module knows about neither.

import type { SupabaseClient } from '@supabase/supabase-js'
import { parseBookingConfig } from '@/app/a/[slug]/_kinds/booking/schema'
import { parseFormConfig } from '@/app/a/[slug]/_kinds/form/schema'
import { parseQualificationConfig } from '@/app/a/[slug]/_kinds/qualification/schema'
import { parseRealestateConfig } from '@/app/a/[slug]/_kinds/realestate/schema'
import { parseSalesConfig } from '@/app/a/[slug]/_kinds/sales/schema'
import { KIND_REGISTRY, type ActionPageKind } from './kinds'
import { syncRealestateToBusinessItems, syncSalesToBusinessItems } from './rag/sync'
import { slugifyTitle } from './slug'

export type ActionPageStatusValue = 'draft' | 'published' | 'archived'

/**
 * Normalize a kind-specific config blob through that kind's tolerant parser
 * before persisting: defaults are filled and unknown/oversized junk stripped,
 * so a stored config always conforms. Kinds without a parser (catalog) pass
 * through unchanged.
 */
export function normalizeConfigForKind(kind: string, config: unknown): unknown {
  switch (kind) {
    case 'form':
      return parseFormConfig(config)
    case 'booking':
      return parseBookingConfig(config)
    case 'qualification':
      return parseQualificationConfig(config)
    case 'sales':
      return parseSalesConfig(config)
    case 'realestate':
      return parseRealestateConfig(config)
    default:
      return config
  }
}

export interface CreateActionPageInputFor {
  kind: ActionPageKind
  title: string
  description?: string | null
}

/** Insert a page seeded from its kind's defaults. Returns the new id + slug. */
export async function createActionPageFor(
  supabase: SupabaseClient,
  userId: string,
  input: CreateActionPageInputFor,
): Promise<{ id: string; slug: string; status: ActionPageStatusValue }> {
  const meta = KIND_REGISTRY[input.kind]
  const slug = slugifyTitle(input.title)

  const { data, error } = await supabase
    .from('action_pages')
    .insert({
      user_id: userId,
      kind: input.kind,
      title: input.title,
      description: input.description ?? null,
      slug,
      status: meta.defaultStatusOnCreate,
      config: meta.defaultConfig,
      pipeline_rules: meta.defaultPipelineRules.map((r) => ({
        outcome: r.outcome,
        to_stage_id: null,
        reason: r.reason,
      })),
      cta_label: meta.defaultCtaLabel,
      notification_template: { text: meta.defaultNotificationText },
      bot_send_instructions: meta.defaultBotSendInstructions,
    })
    .select('id')
    .single<{ id: string }>()
  if (error || !data) throw new Error(error?.message ?? 'Could not create the action page.')
  return { id: data.id, slug, status: meta.defaultStatusOnCreate }
}

export interface UpdateActionPageFields {
  id: string
  title: string
  description?: string | null
  slug: string
  status: ActionPageStatusValue
  pipeline_rules: unknown[]
  capi_event_name_override?: string | null
  notification_template?: { text?: string; echo_payment_proof?: boolean } | null
  cta_label?: string | null
  bot_send_instructions?: string | null
  config?: Record<string, unknown>
}

export interface UpdateActionPageResult {
  previousSlug: string | null
  /** Set when publishing this page raises a question about the chatbot's goal. */
  primaryGoalPrompt: 'offer' | 'switch' | null
  /** True when the chatbot's primary goal was auto-assigned or cleared here. */
  goalChanged: boolean
}

/**
 * Apply an edit and keep everything downstream consistent: the kind's config
 * parser, the RAG mirror for product/property pages, and the chatbot's primary
 * goal (auto-assigned for a first published page, cleared when the goal page
 * leaves `published`).
 */
export async function updateActionPageFor(
  supabase: SupabaseClient,
  userId: string,
  input: UpdateActionPageFields,
): Promise<UpdateActionPageResult> {
  const { data: existing } = await supabase
    .from('action_pages')
    .select('slug, kind, status, title')
    .eq('id', input.id)
    .eq('user_id', userId)
    .maybeSingle<{ slug: string; kind: string; status: ActionPageStatusValue; title: string }>()

  const update: Record<string, unknown> = {
    title: input.title,
    description: input.description ?? null,
    slug: input.slug,
    status: input.status,
    pipeline_rules: input.pipeline_rules,
    capi_event_name_override: input.capi_event_name_override ?? null,
    notification_template: input.notification_template ?? null,
    cta_label: input.cta_label ?? null,
    bot_send_instructions: input.bot_send_instructions ?? null,
  }
  if (input.config !== undefined) {
    update.config = existing ? normalizeConfigForKind(existing.kind, input.config) : input.config
  }

  const { error } = await supabase
    .from('action_pages')
    .update(update)
    .eq('id', input.id)
    .eq('user_id', userId)
  if (error) throw new Error(error.message)

  // Mirror properties/products into business_items for RAG. Best-effort: a
  // sync failure must not fail the save the operator just made.
  if (input.config !== undefined && existing) {
    if (existing.kind === 'realestate') {
      syncRealestateToBusinessItems(supabase, userId, input.id, parseRealestateConfig(input.config)).catch(
        (err) => console.error('[rag.sync] realestate sync failed', err),
      )
    } else if (existing.kind === 'sales') {
      syncSalesToBusinessItems(supabase, userId, input.id, input.slug, parseSalesConfig(input.config)).catch(
        (err) => console.error('[rag.sync] sales sync failed', err),
      )
    }
  }

  const goal = await reconcilePrimaryGoal(supabase, userId, {
    pageId: input.id,
    was: existing?.status ?? null,
    now: input.status,
  })
  return { previousSlug: existing?.slug ?? null, ...goal }
}

async function reconcilePrimaryGoal(
  supabase: SupabaseClient,
  userId: string,
  args: { pageId: string; was: ActionPageStatusValue | null; now: ActionPageStatusValue },
): Promise<{ primaryGoalPrompt: 'offer' | 'switch' | null; goalChanged: boolean }> {
  const none = { primaryGoalPrompt: null, goalChanged: false } as const
  if (args.was === null) return none

  const readGoal = async (): Promise<string | null> => {
    const { data } = await supabase
      .from('chatbot_configs')
      .select('primary_action_page_id')
      .eq('user_id', userId)
      .maybeSingle<{ primary_action_page_id: string | null }>()
    return data?.primary_action_page_id ?? null
  }

  if (args.was !== 'published' && args.now === 'published') {
    const currentGoalId = await readGoal()
    if (currentGoalId === args.pageId) return none
    if (currentGoalId !== null) return { primaryGoalPrompt: 'switch', goalChanged: false }

    // No goal set yet: adopt this page automatically only when it is the
    // account's only published page, otherwise ask.
    const { count } = await supabase
      .from('action_pages')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('status', 'published')
      .neq('id', args.pageId)
    if ((count ?? 0) > 0) return { primaryGoalPrompt: 'offer', goalChanged: false }

    await supabase
      .from('chatbot_configs')
      .upsert({ user_id: userId, primary_action_page_id: args.pageId }, { onConflict: 'user_id' })
    return { primaryGoalPrompt: null, goalChanged: true }
  }

  if (args.was === 'published' && args.now !== 'published') {
    if ((await readGoal()) === args.pageId) {
      await supabase
        .from('chatbot_configs')
        .update({ primary_action_page_id: null })
        .eq('user_id', userId)
      return { primaryGoalPrompt: null, goalChanged: true }
    }
  }
  return none
}
