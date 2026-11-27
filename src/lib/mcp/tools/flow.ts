import { z } from 'zod'
import { revalidateTag } from 'next/cache'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { fieldDefsTag, stagesTag } from '@/app/(app)/dashboard/leads/_lib/queries'
import { FieldDefInput, StageInput } from '@/app/(app)/dashboard/leads/_lib/schemas'
import {
  AssignmentMode,
  CampaignStatus,
  FunnelRule,
  PersonalityMode,
  Requirement,
} from '@/app/(app)/dashboard/funnels/_lib/schemas'
import { parseRecommendationRules } from '@/lib/chatbot/config'
import { defineTool } from '../define-tool'
import { jsonResult, McpToolError, type McpContext } from '../context'

// The conversation "flow" the bot runs on, as the dashboard shapes it:
//  - lead stages (Leads → Stages): the pipeline the classifier moves a lead
//    through, steered by each stage's entry/exit signals and required fields;
//  - lead fields: the custom facts the bot can capture onto a lead;
//  - campaigns → funnel steps (Funnels): an ordered script per audience, each
//    step with questions to ask, do/don't rules, an instruction, the page it
//    drives to and the step that follows;
//  - recommendation rules: per action page, when the bot may recommend it.
// Every query is scoped by ctx.userId — the MCP server runs service-role.

const STAGE_COLUMNS =
  'id, name, description, kind, position, is_default, entry_signals, exit_signals, required_fields'
const FIELD_COLUMNS = 'id, key, label, type, options, position'
const CAMPAIGN_COLUMNS =
  'id, name, description, enabled, status, assignment_mode, weight, personality_mode, persona, do_rules, dont_rules, goal_action_page_id, updated_at'
const FUNNEL_COLUMNS =
  'id, campaign_id, name, description, position, requirements, rules, instruction, action_page_id, next_funnel_id, updated_at'

const STAGE_KIND = StageInput.shape.kind.unwrap()
const signalList = z.array(z.string().trim().min(1).max(240)).max(20)
const campaignRule = z.string().trim().min(1).max(280)

/** Dashboard caches are tag-based; a Route Handler may call revalidateTag.
 *  Outside a request (tests, scripts) there is no cache to bust — ignore. */
function bust(tag: string): void {
  try {
    revalidateTag(tag, 'max')
  } catch {
    /* no incremental cache in this context */
  }
}

async function assertActionPage(ctx: McpContext, id: string | null | undefined): Promise<void> {
  if (!id) return
  const { data } = await ctx.admin
    .from('action_pages')
    .select('id')
    .eq('id', id)
    .eq('user_id', ctx.userId)
    .maybeSingle()
  if (!data) throw new McpToolError(`Action page ${id} not found.`)
}

async function loadCampaign(ctx: McpContext, id: string) {
  const { data } = await ctx.admin
    .from('campaigns')
    .select(CAMPAIGN_COLUMNS)
    .eq('id', id)
    .eq('user_id', ctx.userId)
    .maybeSingle()
  if (!data) throw new McpToolError('Campaign not found.')
  return data as Record<string, unknown>
}

async function loadFunnels(ctx: McpContext, campaignId: string) {
  const { data, error } = await ctx.admin
    .from('funnels')
    .select(FUNNEL_COLUMNS)
    .eq('user_id', ctx.userId)
    .eq('campaign_id', campaignId)
    .order('position', { ascending: true })
  if (error) throw new McpToolError(error.message)
  return (data ?? []) as Array<Record<string, unknown>>
}

async function nextPosition(ctx: McpContext, table: string, extra?: [string, string]): Promise<number> {
  let query = ctx.admin.from(table).select('position').eq('user_id', ctx.userId)
  if (extra) query = query.eq(extra[0], extra[1])
  const { data } = await query.order('position', { ascending: false }).limit(1).maybeSingle<{ position: number }>()
  return (data?.position ?? -1) + 1
}

/** Two-pass reorder so a unique (scope, position) index never collides. */
async function reorder(
  ctx: McpContext,
  table: string,
  orderedIds: string[],
  extra?: [string, string],
): Promise<void> {
  const apply = async (offset: number) => {
    for (let i = 0; i < orderedIds.length; i += 1) {
      let query = ctx.admin
        .from(table)
        .update({ position: offset + i })
        .eq('id', orderedIds[i])
        .eq('user_id', ctx.userId)
      if (extra) query = query.eq(extra[0], extra[1])
      const { error } = await query
      if (error) throw new McpToolError(error.message)
    }
  }
  await apply(1000)
  await apply(0)
}

async function assertOwnedIds(
  ctx: McpContext,
  table: string,
  ids: string[],
  extra?: [string, string],
): Promise<void> {
  if (new Set(ids).size !== ids.length) throw new McpToolError('ordered_ids has duplicates.')
  let query = ctx.admin.from(table).select('id').eq('user_id', ctx.userId).in('id', ids)
  if (extra) query = query.eq(extra[0], extra[1])
  const { data } = await query
  const found = new Set(((data ?? []) as Array<{ id: string }>).map((r) => r.id))
  const missing = ids.filter((id) => !found.has(id))
  if (missing.length) throw new McpToolError(`Not found: ${missing.join(', ')}`)
}

export function registerFlowTools(server: McpServer, ctx: McpContext): void {
  // ── Lead stages ────────────────────────────────────────────────────────────

  defineTool(server, ctx, {
    name: 'list_lead_stages',
    title: 'List lead stages',
    description:
      "The lead pipeline the chatbot moves customers through (Leads → Stages), in order. Each stage has a kind (entry, qualifying, nurture, decision, won, lost, dormant, objection), a description, entry_signals and exit_signals (the cues the classifier looks for to move a lead in or out) and required_fields (lead field keys to collect before the lead may leave). This is separate from project stages. Read-only.",
    input: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const { data, error } = await ctx.admin
      .from('pipeline_stages')
      .select(STAGE_COLUMNS)
      .eq('user_id', ctx.userId)
      .order('position', { ascending: true })
    if (error) throw new McpToolError(error.message)
    return jsonResult({ stages: data ?? [] })
  })

  defineTool(server, ctx, {
    name: 'save_lead_stage',
    title: 'Create or update a lead stage',
    description:
      "Create a lead stage (omit stage_id; it is appended at the end) or patch one (pass stage_id; only the fields you pass change). Signals are short plain-language cues, e.g. \"asks for the price\" or \"sent proof of payment\" — the classifier matches the conversation against them. Signal and required-field lists are replaced wholesale when passed. Set kind deliberately: analytics and the lead funnel group stages by it.",
    scope: 'chatbot',
    input: {
      stage_id: z.string().uuid().optional(),
      name: z.string().trim().min(1).max(60).optional().describe('Required when creating.'),
      description: z.string().trim().max(500).nullable().optional(),
      kind: STAGE_KIND.optional(),
      entry_signals: signalList.optional(),
      exit_signals: signalList.optional(),
      required_fields: z.array(z.string().trim().min(1).max(80)).max(20).optional()
        .describe('Lead field keys (see list_lead_fields) the bot must collect in this stage.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ stage_id, ...fields }) => {
    const patch: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) patch[k] = v

    if (!stage_id) {
      if (!fields.name) throw new McpToolError('name is required to create a stage.')
      const { data, error } = await ctx.admin
        .from('pipeline_stages')
        .insert({
          user_id: ctx.userId,
          description: null,
          is_default: false,
          ...patch,
          position: await nextPosition(ctx, 'pipeline_stages'),
        })
        .select(STAGE_COLUMNS)
        .single()
      if (error || !data) throw new McpToolError(error?.message ?? 'Could not create the stage.')
      bust(stagesTag(ctx.userId))
      return jsonResult({ created: true, stage: data })
    }

    if (Object.keys(patch).length === 0) throw new McpToolError('Nothing to change — pass at least one field.')
    const { data, error } = await ctx.admin
      .from('pipeline_stages')
      .update(patch)
      .eq('id', stage_id)
      .eq('user_id', ctx.userId)
      .select(STAGE_COLUMNS)
      .maybeSingle()
    if (error) throw new McpToolError(error.message)
    if (!data) throw new McpToolError('Stage not found.')
    bust(stagesTag(ctx.userId))
    return jsonResult({ updated: Object.keys(patch), stage: data })
  })

  defineTool(server, ctx, {
    name: 'reorder_lead_stages',
    title: 'Reorder lead stages',
    description: 'Set the lead pipeline order. Pass every stage id in the order you want (read them with list_lead_stages).',
    scope: 'chatbot',
    input: { ordered_ids: z.array(z.string().uuid()).min(1).max(60) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ ordered_ids }) => {
    await assertOwnedIds(ctx, 'pipeline_stages', ordered_ids)
    await reorder(ctx, 'pipeline_stages', ordered_ids)
    bust(stagesTag(ctx.userId))
    return jsonResult({ ordered_ids })
  })

  // ── Lead fields ────────────────────────────────────────────────────────────

  defineTool(server, ctx, {
    name: 'list_lead_fields',
    title: 'List lead fields',
    description:
      'Custom lead fields (Leads → Fields): the facts the bot can capture onto a lead, e.g. budget or location. Their keys are what stage required_fields and funnel-step questions write to. Read-only.',
    input: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const { data, error } = await ctx.admin
      .from('lead_field_defs')
      .select(FIELD_COLUMNS)
      .eq('user_id', ctx.userId)
      .order('position', { ascending: true })
    if (error) throw new McpToolError(error.message)
    return jsonResult({ fields: data ?? [] })
  })

  defineTool(server, ctx, {
    name: 'save_lead_field',
    title: 'Create or update a lead field',
    description:
      'Create a custom lead field (omit field_id) or relabel one (pass field_id). The key is permanent once created because leads store answers under it.',
    scope: 'chatbot',
    input: {
      field_id: z.string().uuid().optional(),
      key: FieldDefInput.shape.key.optional().describe('snake_case, required when creating.'),
      label: z.string().trim().min(1).max(60).optional(),
      type: FieldDefInput.shape.type.optional(),
      options: z.array(z.string().trim().min(1).max(80)).max(50).nullable().optional()
        .describe('Choices, for type "select".'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ field_id, key, label, type, options }) => {
    if (!field_id) {
      const parsed = FieldDefInput.safeParse({ key, label, type: type ?? 'text', options: options ?? null })
      if (!parsed.success) throw new McpToolError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(' '))
      const { data: clash } = await ctx.admin
        .from('lead_field_defs')
        .select('id')
        .eq('user_id', ctx.userId)
        .eq('key', parsed.data.key)
        .maybeSingle()
      if (clash) throw new McpToolError(`A field with key "${parsed.data.key}" already exists.`)
      const { data, error } = await ctx.admin
        .from('lead_field_defs')
        .insert({ user_id: ctx.userId, ...parsed.data, position: await nextPosition(ctx, 'lead_field_defs') })
        .select(FIELD_COLUMNS)
        .single()
      if (error || !data) throw new McpToolError(error?.message ?? 'Could not create the field.')
      bust(fieldDefsTag(ctx.userId))
      return jsonResult({ created: true, field: data })
    }

    if (key !== undefined) throw new McpToolError('A field key cannot be changed after it is created.')
    const patch: Record<string, unknown> = {}
    if (label !== undefined) patch.label = label
    if (type !== undefined) patch.type = type
    if (options !== undefined) patch.options = options
    if (Object.keys(patch).length === 0) throw new McpToolError('Nothing to change — pass at least one field.')
    const { data, error } = await ctx.admin
      .from('lead_field_defs')
      .update(patch)
      .eq('id', field_id)
      .eq('user_id', ctx.userId)
      .select(FIELD_COLUMNS)
      .maybeSingle()
    if (error) throw new McpToolError(error.message)
    if (!data) throw new McpToolError('Field not found.')
    bust(fieldDefsTag(ctx.userId))
    return jsonResult({ updated: Object.keys(patch), field: data })
  })

  // ── Campaigns & funnel steps ───────────────────────────────────────────────

  defineTool(server, ctx, {
    name: 'list_campaigns',
    title: 'List campaigns',
    description:
      "Campaigns (Funnels in the dashboard): each is a conversation script for a slice of leads, with optional persona and do/don't overrides, a goal page, and an ordered list of funnel steps. Active, enabled campaigns are assigned to new leads by weight (assignment_mode random) or by hand (manual). Read-only.",
    input: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const { data, error } = await ctx.admin
      .from('campaigns')
      .select(CAMPAIGN_COLUMNS)
      .eq('user_id', ctx.userId)
      .order('updated_at', { ascending: false })
    if (error) throw new McpToolError(error.message)
    const campaigns = (data ?? []) as Array<Record<string, unknown>>
    const ids = campaigns.map((c) => c.id as string)
    const counts = new Map<string, number>()
    if (ids.length) {
      const { data: steps } = await ctx.admin
        .from('funnels')
        .select('campaign_id')
        .eq('user_id', ctx.userId)
        .in('campaign_id', ids)
      for (const s of (steps ?? []) as Array<{ campaign_id: string }>) {
        counts.set(s.campaign_id, (counts.get(s.campaign_id) ?? 0) + 1)
      }
    }
    return jsonResult({
      campaigns: campaigns.map((c) => ({ ...c, step_count: counts.get(c.id as string) ?? 0 })),
    })
  })

  defineTool(server, ctx, {
    name: 'get_campaign',
    title: 'Get campaign with its steps',
    description:
      'One campaign in full plus its funnel steps in order: each step\'s questions (requirements), do/don\'t rules, instruction, action page and next step. Read-only.',
    input: { campaign_id: z.string().uuid() },
    annotations: { readOnlyHint: true },
  }, async ({ campaign_id }) => {
    const campaign = await loadCampaign(ctx, campaign_id)
    return jsonResult({ campaign, steps: await loadFunnels(ctx, campaign_id) })
  })

  defineTool(server, ctx, {
    name: 'save_campaign',
    title: 'Create or update a campaign',
    description:
      "Create a campaign (omit campaign_id; it starts as a disabled draft) or patch one (only the fields you pass change). The campaign's do/don't rules are always ADDED to the chatbot's for its leads; personality_mode \"custom\" also swaps in the campaign persona, \"chatbot\" keeps the main one. A lead only gets a campaign when it is enabled and active. Rule lists replace wholesale.",
    scope: 'chatbot',
    input: {
      campaign_id: z.string().uuid().optional(),
      name: z.string().trim().min(1).max(120).optional().describe('Required when creating.'),
      description: z.string().trim().max(2000).nullable().optional(),
      enabled: z.boolean().optional(),
      status: CampaignStatus.optional(),
      assignment_mode: AssignmentMode.optional(),
      weight: z.number().int().min(0).max(100).optional().describe('Share of random assignment among active campaigns.'),
      personality_mode: PersonalityMode.optional(),
      persona: z.string().trim().max(4000).optional(),
      do_rules: z.array(campaignRule).max(20).optional(),
      dont_rules: z.array(campaignRule).max(20).optional(),
      goal_action_page_id: z.string().uuid().nullable().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ campaign_id, ...fields }) => {
    await assertActionPage(ctx, fields.goal_action_page_id)
    const patch: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) patch[k] = v

    if (!campaign_id) {
      if (!fields.name) throw new McpToolError('name is required to create a campaign.')
      const { data, error } = await ctx.admin
        .from('campaigns')
        .insert({ user_id: ctx.userId, ...patch })
        .select('id')
        .single<{ id: string }>()
      if (error || !data) throw new McpToolError(error?.message ?? 'Could not create the campaign.')
      return jsonResult({ created: true, campaign: await loadCampaign(ctx, data.id) })
    }

    if (Object.keys(patch).length === 0) throw new McpToolError('Nothing to change — pass at least one field.')
    await loadCampaign(ctx, campaign_id)
    const { error } = await ctx.admin
      .from('campaigns')
      .update(patch)
      .eq('id', campaign_id)
      .eq('user_id', ctx.userId)
    if (error) throw new McpToolError(error.message)
    return jsonResult({ updated: Object.keys(patch), campaign: await loadCampaign(ctx, campaign_id) })
  })

  defineTool(server, ctx, {
    name: 'save_funnel_step',
    title: 'Create or update a funnel step',
    description:
      "Create a step at the end of a campaign (omit step_id) or patch one. A step is one beat of the script: requirements are the questions the bot asks (each answer is written to lead_field_key on the lead; required ones gate the action page), rules are extra do/don't lines layered on the campaign personality, instruction is what the bot works toward in this step, action_page_id is the page it sends, and next_funnel_id is the step that follows. Lists are replaced wholesale when passed.",
    scope: 'chatbot',
    input: {
      campaign_id: z.string().uuid(),
      step_id: z.string().uuid().optional(),
      name: z.string().trim().min(1).max(120).optional().describe('Required when creating.'),
      description: z.string().trim().max(2000).nullable().optional(),
      requirements: z.array(Requirement).max(20).optional(),
      rules: z.array(FunnelRule).max(20).optional(),
      instruction: z.string().max(4000).optional(),
      action_page_id: z.string().uuid().nullable().optional(),
      next_funnel_id: z.string().uuid().nullable().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ campaign_id, step_id, ...fields }) => {
    await loadCampaign(ctx, campaign_id)
    await assertActionPage(ctx, fields.action_page_id)
    if (fields.next_funnel_id) {
      if (fields.next_funnel_id === step_id) throw new McpToolError('A step cannot lead to itself.')
      await assertOwnedIds(ctx, 'funnels', [fields.next_funnel_id], ['campaign_id', campaign_id])
    }
    const patch: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) patch[k] = v

    if (!step_id) {
      if (!fields.name) throw new McpToolError('name is required to create a step.')
      const { data, error } = await ctx.admin
        .from('funnels')
        .insert({
          user_id: ctx.userId,
          campaign_id,
          ...patch,
          position: await nextPosition(ctx, 'funnels', ['campaign_id', campaign_id]),
        })
        .select(FUNNEL_COLUMNS)
        .single()
      if (error || !data) throw new McpToolError(error?.message ?? 'Could not create the step.')
      return jsonResult({ created: true, step: data })
    }

    if (Object.keys(patch).length === 0) throw new McpToolError('Nothing to change — pass at least one field.')
    const { data, error } = await ctx.admin
      .from('funnels')
      .update(patch)
      .eq('id', step_id)
      .eq('user_id', ctx.userId)
      .eq('campaign_id', campaign_id)
      .select(FUNNEL_COLUMNS)
      .maybeSingle()
    if (error) throw new McpToolError(error.message)
    if (!data) throw new McpToolError('Step not found in that campaign.')
    return jsonResult({ updated: Object.keys(patch), step: data })
  })

  defineTool(server, ctx, {
    name: 'reorder_funnel_steps',
    title: 'Reorder funnel steps',
    description: "Set the order of a campaign's steps. Pass every step id of that campaign in the order you want.",
    scope: 'chatbot',
    input: {
      campaign_id: z.string().uuid(),
      ordered_ids: z.array(z.string().uuid()).min(1).max(40),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ campaign_id, ordered_ids }) => {
    await loadCampaign(ctx, campaign_id)
    const scope: [string, string] = ['campaign_id', campaign_id]
    await assertOwnedIds(ctx, 'funnels', ordered_ids, scope)
    await reorder(ctx, 'funnels', ordered_ids, scope)
    return jsonResult({ campaign_id, steps: await loadFunnels(ctx, campaign_id) })
  })

  // ── Recommendation rules ───────────────────────────────────────────────────

  defineTool(server, ctx, {
    name: 'get_recommendation_rules',
    title: 'Get recommendation rules',
    description:
      'When the bot is allowed to recommend each action page: per-page rules text, the info it must collect first (required_slots) and the confidence it needs, plus the default threshold. Read-only.',
    input: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const { data } = await ctx.admin
      .from('chatbot_configs')
      .select('recommendation_rules')
      .eq('user_id', ctx.userId)
      .maybeSingle<{ recommendation_rules: unknown }>()
    return jsonResult({ recommendation_rules: parseRecommendationRules(data?.recommendation_rules) })
  })

  defineTool(server, ctx, {
    name: 'set_recommendation_rules',
    title: 'Set recommendation rules for an action page',
    description:
      "Set when the bot may recommend one action page: rules (plain-language conditions, e.g. \"only after they say they own a car\"), required_slots (facts to collect first, e.g. budget, location) and confidence_threshold (0-1). Pass rules: null to remove that page's rules. Other pages' rules are kept. Optionally change the default threshold.",
    scope: 'chatbot',
    input: {
      action_page_id: z.string().uuid(),
      rules: z.string().trim().min(10).max(2000).nullable(),
      required_slots: z.array(z.string().trim().min(1).max(60)).max(10).default([]),
      confidence_threshold: z.number().min(0).max(1).optional(),
      default_confidence_threshold: z.number().min(0).max(1).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ action_page_id, rules, required_slots, confidence_threshold, default_confidence_threshold }) => {
    await assertActionPage(ctx, action_page_id)
    const { data: row } = await ctx.admin
      .from('chatbot_configs')
      .select('recommendation_rules')
      .eq('user_id', ctx.userId)
      .maybeSingle<{ recommendation_rules: unknown }>()
    const current = parseRecommendationRules(row?.recommendation_rules)
    const defaultThreshold = default_confidence_threshold ?? current.defaultConfidenceThreshold

    // Stored snake_case — the shape parseRecommendationRules and onboarding use.
    const perPage: Record<string, unknown> = {}
    for (const [id, r] of Object.entries(current.perActionPage)) {
      perPage[id] = { rules: r.rules, required_slots: r.requiredSlots, confidence_threshold: r.confidenceThreshold }
    }
    if (rules === null) {
      delete perPage[action_page_id]
    } else {
      perPage[action_page_id] = {
        rules,
        required_slots,
        confidence_threshold: confidence_threshold ?? defaultThreshold,
      }
    }
    const next = { default_confidence_threshold: defaultThreshold, per_action_page: perPage }
    const { error } = await ctx.admin
      .from('chatbot_configs')
      .upsert({ user_id: ctx.userId, recommendation_rules: next }, { onConflict: 'user_id' })
    if (error) throw new McpToolError(error.message)
    return jsonResult({ recommendation_rules: parseRecommendationRules(next) })
  })
}
