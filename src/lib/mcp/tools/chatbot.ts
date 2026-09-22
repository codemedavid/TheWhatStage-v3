import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { getChatbotConfig, setPrimaryActionPageId } from '@/lib/chatbot/config'
import {
  MAX_HUMAN_TAKEOVER_MINUTES,
  MAX_RULE_LENGTH,
  MAX_RULES,
  patchChatbotConfig,
} from '@/lib/chatbot/config-patch'
import { listPublicTemplates } from '@/lib/chatbot/personality/queries'
import { FOLLOWUP_SETTINGS_SCHEMA, loadFollowupSettings } from '@/lib/followups/settings'
import { defineTool } from '../define-tool'
import { jsonResult, McpToolError, type McpContext } from '../context'

const rule = z.string().trim().min(1).max(MAX_RULE_LENGTH)
const ruleList = z.array(rule).max(MAX_RULES)

export function registerChatbotTools(server: McpServer, ctx: McpContext): void {
  defineTool(server, ctx, {
    name: 'get_chatbot_settings',
    title: 'Get chatbot settings',
    description:
      "The chatbot's whole brain: display name, persona, instructions, do/don't rules, fallback message, retrieval and creativity settings, reply shaping (length limit, split bubbles, structured layout), the takeover and debounce windows, chat-implied submission handling, and which action page is the primary goal. Read-only.",
    input: {},
    annotations: { readOnlyHint: true },
  }, async () => jsonResult({ settings: await getChatbotConfig(ctx.admin, ctx.userId) }))

  defineTool(server, ctx, {
    name: 'update_chatbot_settings',
    title: 'Update chatbot settings',
    description:
      "Change the chatbot's brain. Only the fields you pass change — everything else is left alone, so a one-rule edit never wipes the persona. Rules are whole lines of guidance; passing do_rules or dont_rules REPLACES that list (read it first with get_chatbot_settings if you mean to add one). Out-of-range numbers are clamped rather than rejected. Takes effect on the next customer message.",
    scope: 'chatbot',
    input: {
      name: z.string().trim().max(60).optional().describe('What the bot calls itself.'),
      persona: z.string().trim().max(4000).optional().describe('Who the bot is: voice, tone, background.'),
      instructions: z.string().trim().max(8000).optional().describe('Standing instructions for every conversation.'),
      do_rules: ruleList.optional().describe('Hard "always" rules. Replaces the whole list.'),
      dont_rules: ruleList.optional().describe('Hard "never" rules. Replaces the whole list.'),
      fallback_message: z.string().trim().max(1000).optional().describe('Sent when the bot cannot answer.'),
      temperature: z.number().min(0).max(1).optional().describe('0 = deterministic, 1 = loose. 0.4 is the default.'),
      max_context: z.number().int().min(1).max(40).optional().describe('Knowledge chunks fed per reply. Higher costs more tokens.'),
      pause_ai_instructions: z.string().trim().max(2000).optional().describe('When the bot should pause itself and hand over to a human.'),
      human_takeover_minutes: z.number().int().min(0).max(MAX_HUMAN_TAKEOVER_MINUTES).optional()
        .describe('How long the bot stays quiet on a thread after a human replies. 0 disables the pause.'),
      message_debounce_seconds: z.number().int().min(0).max(15).optional()
        .describe('Quiet window before replying, so a burst of rapid messages becomes one reply. 0 = off.'),
      auto_classify_enabled: z.boolean().optional().describe('Whether inbound messages are auto-classified into lead stages.'),
      virtual_submission_mode: z.enum(['off', 'suggest', 'auto']).optional()
        .describe('What happens when a customer signals intent in chat instead of on a form.'),
      virtual_submission_instructions: z.string().trim().max(2000).optional(),
      chat_fillup_template: z.string().trim().max(500).optional()
        .describe("In-chat fallback asking for details when the action-page button can't be delivered."),
      split_messages_enabled: z.boolean().optional().describe('Split each reply into several human-like bubbles.'),
      split_max_bubbles: z.number().int().min(2).max(5).optional(),
      structured_messages_enabled: z.boolean().optional().describe('Let replies use intentional line breaks.'),
      structured_message_layout: z.enum(['single', 'bubbles']).optional(),
      reply_length_limit_enabled: z.boolean().optional().describe('On by default: caps replies at reply_max_sentences.'),
      reply_max_sentences: z.number().int().min(1).max(6).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async (args) => {
    const changed = await patchChatbotConfig(ctx.admin, ctx.userId, {
      name: args.name,
      persona: args.persona,
      instructions: args.instructions,
      doRules: args.do_rules,
      dontRules: args.dont_rules,
      fallbackMessage: args.fallback_message,
      temperature: args.temperature,
      maxContext: args.max_context,
      pauseAiInstructions: args.pause_ai_instructions,
      humanTakeoverMinutes: args.human_takeover_minutes,
      messageDebounceSeconds: args.message_debounce_seconds,
      autoClassifyEnabled: args.auto_classify_enabled,
      virtualSubmissionMode: args.virtual_submission_mode,
      virtualSubmissionInstructions: args.virtual_submission_instructions,
      chatFillupTemplate: args.chat_fillup_template,
      splitMessagesEnabled: args.split_messages_enabled,
      splitMaxBubbles: args.split_max_bubbles,
      structuredMessagesEnabled: args.structured_messages_enabled,
      structuredMessageLayout: args.structured_message_layout,
      replyLengthLimitEnabled: args.reply_length_limit_enabled,
      replyMaxSentences: args.reply_max_sentences,
    })
    if (changed.length === 0) throw new McpToolError('Nothing to change — pass at least one field.')
    return jsonResult({ changed, settings: await getChatbotConfig(ctx.admin, ctx.userId) })
  })

  defineTool(server, ctx, {
    name: 'list_personality_templates',
    title: 'List personality templates',
    description:
      'The catalogue of ready-made bot personalities, each with its sample persona, do/don\'t rules, signature phrases and tone axes. Use one as a starting point and write the parts you want with update_chatbot_settings. Read-only.',
    input: {},
    annotations: { readOnlyHint: true },
  }, async () => jsonResult({ templates: await listPublicTemplates(ctx.admin) }))

  defineTool(server, ctx, {
    name: 'set_primary_action_page',
    title: 'Set the chatbot goal page',
    description:
      "Set (or clear, with null) the action page the chatbot drives every conversation toward. The page must be published. This is the bot's primary goal — the form, booking page or offer it works to get the customer onto.",
    scope: 'chatbot',
    input: { action_page_id: z.string().uuid().nullable() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ action_page_id }) => {
    if (action_page_id) {
      const { data: page } = await ctx.admin
        .from('action_pages')
        .select('id, status')
        .eq('id', action_page_id)
        .eq('user_id', ctx.userId)
        .maybeSingle<{ id: string; status: string }>()
      if (!page) throw new McpToolError('Action page not found.')
      if (page.status !== 'published') {
        throw new McpToolError('Publish the action page before making it the chatbot goal.')
      }
    }
    await setPrimaryActionPageId(ctx.admin, ctx.userId, action_page_id)
    return jsonResult({ primary_action_page_id: action_page_id })
  })

  defineTool(server, ctx, {
    name: 'get_followup_settings',
    title: 'Get auto follow-up settings',
    description:
      'The silent auto-follow-up schedule: a master toggle, an AI toggle, and seven touchpoints (each with an offset from the last customer message, an AI instruction, a manual message, optional media and an optional action page). Read-only.',
    input: {},
    annotations: { readOnlyHint: true },
  }, async () => jsonResult({ followup_settings: await loadFollowupSettings(ctx.admin, ctx.userId) }))

  defineTool(server, ctx, {
    name: 'update_followup_settings',
    title: 'Update auto follow-up settings',
    description:
      'Replace the whole auto-follow-up schedule. Pass all seven touchpoints (read them with get_followup_settings first and edit what you need). Enabled touchpoints must be strictly increasing in offset_ms, each between 1 minute and 7 days. With ai_enabled off, the manual message is sent verbatim; with it on, the instruction guides a generated nudge.',
    scope: 'chatbot',
    input: {
      enabled: z.boolean(),
      ai_enabled: z.boolean(),
      touchpoints: z
        .array(
          z.object({
            enabled: z.boolean(),
            offset_ms: z.number().int().min(60_000).max(7 * 24 * 3_600_000),
            instruction: z.string().trim().max(200).default(''),
            message: z.string().trim().max(200).optional(),
            media_asset_ids: z.array(z.string().uuid()).max(3).default([]),
            action_page_id: z.string().uuid().nullable().default(null),
          }),
        )
        .length(7),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async (args) => {
    const parsed = FOLLOWUP_SETTINGS_SCHEMA.safeParse(args)
    if (!parsed.success) {
      throw new McpToolError(parsed.error.issues.map((i) => i.message).join(' '))
    }
    const { error } = await ctx.admin
      .from('chatbot_configs')
      .upsert({ user_id: ctx.userId, followup_settings: parsed.data }, { onConflict: 'user_id' })
    if (error) throw new McpToolError(error.message)
    return jsonResult({ followup_settings: parsed.data })
  })
}
