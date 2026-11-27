import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { answer, type CampaignPersonaOverride } from '@/lib/chatbot/answer'
import { getChatbotConfig } from '@/lib/chatbot/config'
import { checkRateLimit } from '@/lib/chatbot/rate-limit'
import { MediaSlugSchema } from '@/lib/media/schemas'
import { syncPaymentMethodToKnowledge } from '@/lib/payment-methods/sync'
import { enqueueEmbedJob } from '@/lib/rag'
import { processSourceInline } from '@/lib/rag/process-now'
import { defineTool } from '../define-tool'
import { jsonResult, McpToolError, type McpContext } from '../context'

// Tools for training the bot as a whole: a one-call overview with gaps flagged,
// a sandbox that runs the real reply pipeline without messaging anyone, and the
// two remaining things the bot answers from — payment methods and the media
// library. Every query is scoped by ctx.userId (service-role client).

const PAYMENT_COLUMNS = 'id, kind, name, instructions, details, enabled, position, updated_at'
const MEDIA_COLUMNS =
  'id, folder_id, name, slug, description, mime_type, is_archived, auto_send, embedding_status, updated_at'

type Row = Record<string, unknown>

async function rowsOf(ctx: McpContext, table: string, columns: string, filter?: [string, unknown]): Promise<Row[]> {
  let query = ctx.admin.from(table).select(columns).eq('user_id', ctx.userId)
  if (filter) query = query.eq(filter[0], filter[1])
  const { data, error } = await query.limit(1000)
  if (error) throw new McpToolError(`${table}: ${error.message}`)
  return (data ?? []) as unknown as Row[]
}

function countBy(rows: Row[], key: string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const r of rows) {
    const v = String(r[key] ?? 'unknown')
    out[v] = (out[v] ?? 0) + 1
  }
  return out
}

/** Index a source now when possible; the queued job is the fallback. */
async function indexNow(kind: 'media_asset' | 'payment_method', sourceId: string): Promise<'ran' | 'queued'> {
  try {
    await processSourceInline({ kind, sourceId })
    return 'ran'
  } catch (e) {
    console.warn(`[mcp] inline ${kind} index failed`, e)
    return 'queued'
  }
}

async function campaignOverride(
  ctx: McpContext,
  campaignId: string,
  stepId: string | undefined,
): Promise<CampaignPersonaOverride> {
  const { data: campaign } = await ctx.admin
    .from('campaigns')
    .select('id, personality_mode, persona, do_rules, dont_rules')
    .eq('id', campaignId)
    .eq('user_id', ctx.userId)
    .maybeSingle<{ personality_mode: string; persona: string; do_rules: string[]; dont_rules: string[] }>()
  if (!campaign) throw new McpToolError('Campaign not found.')

  let stepQuery = ctx.admin
    .from('funnels')
    .select('id, instruction, rules')
    .eq('user_id', ctx.userId)
    .eq('campaign_id', campaignId)
  stepQuery = stepId ? stepQuery.eq('id', stepId) : stepQuery.order('position', { ascending: true }).limit(1)
  const { data: step } = await stepQuery.maybeSingle<{
    instruction: string
    rules: Array<{ kind: 'do' | 'dont'; text: string }>
  }>()
  if (stepId && !step) throw new McpToolError('Step not found in that campaign.')

  // Mirrors the Messenger worker's campaign override (process/route.ts).
  const stepRules = step?.rules ?? []
  const doRules = [...(campaign.do_rules ?? []), ...stepRules.filter((r) => r.kind === 'do').map((r) => r.text)]
  const dontRules = [...(campaign.dont_rules ?? []), ...stepRules.filter((r) => r.kind === 'dont').map((r) => r.text)]
  const funnelInstruction = step?.instruction?.trim() || undefined
  return {
    ...(campaign.personality_mode === 'custom' && campaign.persona ? { persona: campaign.persona } : {}),
    ...(doRules.length ? { doRules } : {}),
    ...(dontRules.length ? { dontRules } : {}),
    ...(funnelInstruction ? { funnelInstruction } : {}),
  }
}

export function registerTrainingTools(server: McpServer, ctx: McpContext): void {
  defineTool(server, ctx, {
    name: 'get_bot_overview',
    title: 'Get the whole bot at a glance',
    description:
      'Start here when training the bot. One snapshot of everything it runs on — personality and reply settings, goal page, lead stages, campaigns and their steps, knowledge (documents, FAQs, products), payment methods, media, action pages and follow-up settings — plus a list of gaps worth fixing (missing FAQs, stages without signals, unpublished goal pages, unindexed sources…). Read-only.',
    input: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const [config, stages, campaigns, steps, docs, faqs, products, payments, media, pages] = await Promise.all([
      getChatbotConfig(ctx.admin, ctx.userId),
      rowsOf(ctx, 'pipeline_stages', 'id, name, kind, position, entry_signals, exit_signals, required_fields'),
      rowsOf(ctx, 'campaigns', 'id, name, enabled, status, personality_mode, goal_action_page_id'),
      rowsOf(ctx, 'funnels', 'id, campaign_id, name, position, instruction, action_page_id, requirements'),
      rowsOf(ctx, 'knowledge_documents', 'id, embedding_status'),
      rowsOf(ctx, 'knowledge_faqs', 'id, is_published, embedding_status'),
      rowsOf(ctx, 'business_items', 'id, status, embedding_status', ['kind', 'product']),
      rowsOf(ctx, 'payment_methods', 'id, name, kind, enabled'),
      rowsOf(ctx, 'media_assets', 'id, slug, description, auto_send, is_archived, embedding_status'),
      rowsOf(ctx, 'action_pages', 'id, title, kind, status'),
    ])

    const pageById = new Map(pages.map((p) => [p.id as string, p]))
    const gaps: string[] = []
    const goal = config.primaryActionPageId ? pageById.get(config.primaryActionPageId) : null
    if (!config.primaryActionPageId) gaps.push('No primary goal page — set_primary_action_page gives every conversation a destination.')
    else if (!goal || goal.status !== 'published') gaps.push('The primary goal page is missing or unpublished.')
    if (!config.instructions?.trim()) gaps.push('Chatbot instructions are empty.')
    if (faqs.filter((f) => f.is_published !== false).length === 0) gaps.push('No published FAQs — short exact answers are the most reliable knowledge.')
    if (docs.length === 0) gaps.push('No knowledge documents.')
    const unindexed = [...docs, ...faqs, ...products, ...media.filter((m) => !m.is_archived)]
      .filter((r) => r.embedding_status && r.embedding_status !== 'indexed').length
    if (unindexed) gaps.push(`${unindexed} knowledge/media source(s) are not indexed yet — the bot cannot find them.`)
    if (payments.filter((p) => p.enabled).length === 0) gaps.push('No enabled payment methods — the bot cannot tell customers how to pay.')
    const silentStages = stages.filter(
      (s) => !(s.entry_signals as unknown[] | null)?.length && !(s.exit_signals as unknown[] | null)?.length,
    )
    if (config.autoClassifyEnabled && silentStages.length) {
      gaps.push(`Lead stages without entry/exit signals: ${silentStages.map((s) => s.name).join(', ')}.`)
    }
    if (!stages.some((s) => s.kind === 'won')) gaps.push('No lead stage has kind "won".')
    const mediaNoDesc = media.filter((m) => !m.is_archived && !String(m.description ?? '').trim())
    if (mediaNoDesc.length) gaps.push(`${mediaNoDesc.length} media item(s) have no description, so the bot cannot match them to questions.`)
    for (const s of steps) {
      const pid = s.action_page_id as string | null
      if (pid && pageById.get(pid)?.status !== 'published') gaps.push(`Funnel step "${s.name}" sends an unpublished page.`)
    }

    return jsonResult({
      personality: {
        name: config.name,
        persona: config.persona,
        instructions: config.instructions,
        do_rules: config.doRules,
        dont_rules: config.dontRules,
        fallback_message: config.fallbackMessage,
        pause_ai_instructions: config.pauseAiInstructions,
      },
      reply_settings: {
        temperature: config.temperature,
        max_context: config.maxContext,
        reply_length_limit: config.replyLengthLimitEnabled ? config.replyMaxSentences : 'off',
        split_messages: config.splitMessagesEnabled ? config.splitMaxBubbles : 'off',
        structured_messages: config.structuredMessagesEnabled ? config.structuredMessageLayout : 'off',
        message_debounce_seconds: config.messageDebounceSeconds,
        human_takeover_minutes: config.humanTakeoverMinutes,
        auto_classify_enabled: config.autoClassifyEnabled,
        virtual_submission_mode: config.virtualSubmissionMode,
      },
      primary_goal: goal ? { id: goal.id, title: goal.title, status: goal.status } : null,
      lead_stages: [...stages]
        .sort((a, b) => (a.position as number) - (b.position as number))
        .map((s) => ({
          id: s.id,
          name: s.name,
          kind: s.kind,
          entry_signals: (s.entry_signals as unknown[] | null)?.length ?? 0,
          exit_signals: (s.exit_signals as unknown[] | null)?.length ?? 0,
          required_fields: s.required_fields ?? [],
        })),
      campaigns: campaigns.map((c) => ({
        ...c,
        steps: steps
          .filter((s) => s.campaign_id === c.id)
          .sort((a, b) => (a.position as number) - (b.position as number))
          .map((s) => ({ id: s.id, name: s.name, questions: (s.requirements as unknown[] | null)?.length ?? 0, action_page_id: s.action_page_id })),
      })),
      knowledge: {
        documents: docs.length,
        faqs: faqs.length,
        products: countBy(products, 'status'),
      },
      payment_methods: payments,
      media: { total: media.filter((m) => !m.is_archived).length, auto_send: media.filter((m) => m.auto_send && !m.is_archived).length },
      action_pages: pages,
      recommendation_rules_pages: Object.keys(config.recommendationRules.perActionPage).length,
      followups: { enabled: config.followupSettings.enabled, ai_enabled: config.followupSettings.ai_enabled },
      gaps,
    })
  })

  defineTool(server, ctx, {
    name: 'test_chatbot_reply',
    title: 'Test what the bot would reply',
    description:
      "Sandbox: run the bot's retrieval + reply generation on a customer message, with optional prior turns, exactly as configured right now — and see the reply, the knowledge it drew on and the media it would attach. Nothing is sent and no lead is touched. Pass campaign_id (and optionally step_id) to test a campaign's persona and step instruction. Use it after every training change to check the effect. This is the single-reply path; live chats additionally decide stage moves and which action page to send. Rate-limited.",
    scope: 'chatbot',
    input: {
      message: z.string().trim().min(1).max(4000),
      history: z
        .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().trim().min(1).max(4000) }))
        .max(20)
        .default([])
        .describe('Earlier turns, oldest first. user = customer, assistant = bot.'),
      lead_name: z.string().trim().max(120).optional(),
      campaign_id: z.string().uuid().optional(),
      step_id: z.string().uuid().optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ message, history, lead_name, campaign_id, step_id }) => {
    if (step_id && !campaign_id) throw new McpToolError('step_id needs campaign_id.')
    const rl = checkRateLimit(`chat:test:${ctx.userId}`)
    if (!rl.ok) throw new McpToolError(`Too many test replies — try again in ${Math.ceil(rl.retryAfterMs / 1000)}s.`)

    const campaignPersona = campaign_id ? await campaignOverride(ctx, campaign_id, step_id) : undefined
    const result = await answer(ctx.admin, ctx.userId, message, history, {
      rpcName: 'match_knowledge_hybrid_service',
      leadName: lead_name,
      campaignPersona,
    })
    return jsonResult({
      reply: result.text,
      knowledge_used: result.sourceTitles,
      media_attached: result.attachImages
        ? result.media.map((m) => ({ slug: m.slug, name: m.name }))
        : [],
    })
  })

  // ── Payment methods ────────────────────────────────────────────────────────

  defineTool(server, ctx, {
    name: 'list_payment_methods',
    title: 'List payment methods',
    description:
      'How customers can pay (GCash, bank transfer, other), with account details and instructions. The bot lists the enabled ones when a customer asks how to pay. Read-only.',
    input: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const { data, error } = await ctx.admin
      .from('payment_methods')
      .select(PAYMENT_COLUMNS)
      .eq('user_id', ctx.userId)
      .order('position', { ascending: true })
    if (error) throw new McpToolError(error.message)
    return jsonResult({ payment_methods: data ?? [] })
  })

  defineTool(server, ctx, {
    name: 'save_payment_method',
    title: 'Create or update a payment method',
    description:
      'Create a payment method (omit payment_method_id) or patch one. Disable with enabled: false instead of deleting. details holds account_name, account_number, bank_name, branch, qr_image_url; passing details replaces them all. The bot re-learns it immediately.',
    scope: 'knowledge',
    input: {
      payment_method_id: z.string().uuid().optional(),
      kind: z.enum(['gcash', 'bank_transfer', 'other']).optional().describe('Required when creating.'),
      name: z.string().trim().min(1).max(120).optional().describe('Required when creating.'),
      instructions: z.string().trim().max(2000).nullable().optional(),
      details: z.record(z.string(), z.string().trim().max(500)).optional(),
      enabled: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ payment_method_id, details, ...fields }) => {
    const patch: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) patch[k] = v
    if (patch.instructions === '') patch.instructions = null
    if (details !== undefined) {
      patch.details = Object.fromEntries(Object.entries(details).filter(([, v]) => v.length > 0))
    }

    let id = payment_method_id
    if (!id) {
      if (!fields.kind || !fields.name) throw new McpToolError('kind and name are required to create a payment method.')
      const { data: last } = await ctx.admin
        .from('payment_methods')
        .select('position')
        .eq('user_id', ctx.userId)
        .order('position', { ascending: false })
        .limit(1)
        .maybeSingle<{ position: number }>()
      const { data, error } = await ctx.admin
        .from('payment_methods')
        .insert({ user_id: ctx.userId, details: {}, enabled: true, ...patch, position: (last?.position ?? -1) + 1 })
        .select('id')
        .single<{ id: string }>()
      if (error || !data) throw new McpToolError(error?.message ?? 'Could not create the payment method.')
      id = data.id
    } else {
      if (Object.keys(patch).length === 0) throw new McpToolError('Nothing to change — pass at least one field.')
      const { data, error } = await ctx.admin
        .from('payment_methods')
        .update(patch)
        .eq('id', id)
        .eq('user_id', ctx.userId)
        .select('id')
        .maybeSingle()
      if (error) throw new McpToolError(error.message)
      if (!data) throw new McpToolError('Payment method not found.')
    }

    await syncPaymentMethodToKnowledge(ctx.admin, ctx.userId, id)
    const indexing = await indexNow('payment_method', id)
    const { data: saved } = await ctx.admin
      .from('payment_methods')
      .select(PAYMENT_COLUMNS)
      .eq('id', id)
      .eq('user_id', ctx.userId)
      .maybeSingle()
    return jsonResult({ created: !payment_method_id, indexing, payment_method: saved })
  })

  // ── Media library ──────────────────────────────────────────────────────────

  defineTool(server, ctx, {
    name: 'list_media',
    title: 'List the media library',
    description:
      "Folders and the images/videos/files in them that the bot can send. A description is how the bot matches an item to a question; auto_send lets it offer the item on relevance alone (otherwise only when a document or instruction references @slug or #folder-slug). Read-only.",
    input: {
      folder_id: z.string().uuid().optional(),
      include_archived: z.boolean().default(false),
    },
    annotations: { readOnlyHint: true },
  }, async ({ folder_id, include_archived }) => {
    const { data: folders, error: fErr } = await ctx.admin
      .from('media_folders')
      .select('id, name, slug, description, position')
      .eq('user_id', ctx.userId)
      .order('position', { ascending: true })
    if (fErr) throw new McpToolError(fErr.message)
    let query = ctx.admin.from('media_assets').select(MEDIA_COLUMNS).eq('user_id', ctx.userId)
    if (folder_id) query = query.eq('folder_id', folder_id)
    if (!include_archived) query = query.eq('is_archived', false)
    const { data: assets, error } = await query.order('position', { ascending: true }).limit(500)
    if (error) throw new McpToolError(error.message)
    return jsonResult({ folders: folders ?? [], assets: assets ?? [] })
  })

  defineTool(server, ctx, {
    name: 'update_media_asset',
    title: 'Update a media item',
    description:
      'Rename, re-describe, move, re-slug, archive or toggle auto_send on one media item. Write the description as what the item shows and when it should be sent ("price list for the 3 bundles, send when asked how much") — it is re-indexed so the bot matches it straight away. Archiving removes it from the bot.',
    scope: 'knowledge',
    input: {
      asset_id: z.string().uuid(),
      name: z.string().trim().min(1).max(120).optional(),
      slug: MediaSlugSchema.optional(),
      description: z.string().trim().max(4000).nullable().optional(),
      folder_id: z.string().uuid().optional(),
      auto_send: z.boolean().optional(),
      is_archived: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ asset_id, ...fields }) => {
    const { data: current } = await ctx.admin
      .from('media_assets')
      .select('id, version')
      .eq('id', asset_id)
      .eq('user_id', ctx.userId)
      .maybeSingle<{ id: string; version: number | null }>()
    if (!current) throw new McpToolError('Media item not found.')
    if (fields.folder_id) {
      const { data: folder } = await ctx.admin
        .from('media_folders')
        .select('id')
        .eq('id', fields.folder_id)
        .eq('user_id', ctx.userId)
        .maybeSingle()
      if (!folder) throw new McpToolError('Folder not found.')
    }
    if (fields.slug) {
      const { data: clash } = await ctx.admin
        .from('media_assets')
        .select('id')
        .eq('user_id', ctx.userId)
        .eq('slug', fields.slug)
        .neq('id', asset_id)
        .maybeSingle()
      if (clash) throw new McpToolError(`Another media item already uses the slug "${fields.slug}".`)
    }

    const patch: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) patch[k] = v
    if (patch.description === '') patch.description = null
    if (Object.keys(patch).length === 0) throw new McpToolError('Nothing to change — pass at least one field.')

    const archived = fields.is_archived === true
    const version = (current.version ?? 0) + 1
    const { error } = await ctx.admin
      .from('media_assets')
      .update({ ...patch, version, embedding_status: archived ? 'pending' : 'stale' })
      .eq('id', asset_id)
      .eq('user_id', ctx.userId)
    if (error) throw new McpToolError(error.message)

    let indexing: 'ran' | 'queued' | 'removed' = 'removed'
    if (archived) {
      await ctx.admin.from('knowledge_chunks').delete().eq('media_asset_id', asset_id).eq('user_id', ctx.userId)
    } else {
      await enqueueEmbedJob(ctx.admin, { kind: 'media_asset', sourceId: asset_id, userId: ctx.userId, sourceVersion: version })
      indexing = await indexNow('media_asset', asset_id)
    }
    const { data: saved } = await ctx.admin
      .from('media_assets')
      .select(MEDIA_COLUMNS)
      .eq('id', asset_id)
      .eq('user_id', ctx.userId)
      .maybeSingle()
    return jsonResult({ updated: Object.keys(patch), indexing, asset: saved })
  })
}
