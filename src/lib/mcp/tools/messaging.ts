import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
  listSendableActionPagesFor,
  replyAsOperatorFor,
  sendActionPageFor,
  type SendResult,
} from '@/lib/messenger/operator-send'
import { SavedMessageNotFoundError, sendSavedMessageFor } from '@/lib/saved-messages/send'
import {
  TEXT_MAX,
  describeLayout,
  type SavedButton,
  type SavedCard,
  type SavedLayout,
} from '@/lib/saved-messages/template'
import { defineTool } from '../define-tool'
import { jsonResult, McpToolError, type McpContext } from '../context'

// Messenger caps a single text message at 2000 chars; the send layer splits
// longer text, but keep the tool contract explicit.
const MESSAGE_MAX = 2000
const ACTION_PAGE_TEXT_MAX = 640
const ACTION_PAGE_CTA_MAX = 20

// Saved messages are a short, curated list; this only guards a runaway table.
const SAVED_MESSAGES_LIMIT = 200

interface SavedMessageListRow {
  id: string
  title: string
  shortcut: string | null
  layout: SavedLayout | null
  body: string
  buttons: SavedButton[] | null
  cards: SavedCard[] | null
}

async function listSavedMessages(ctx: McpContext) {
  const { data, error } = await ctx.admin
    .from('saved_messages')
    .select('id, title, shortcut, layout, body, buttons, cards')
    .eq('user_id', ctx.userId)
    .order('position', { ascending: true })
    .order('created_at', { ascending: true })
    .limit(SAVED_MESSAGES_LIMIT)
  if (error) throw new Error(`list_saved_messages: ${error.message}`)

  return ((data ?? []) as SavedMessageListRow[]).map((row) => {
    // JSONB written straight through PostgREST; don't trust its shape.
    const shape = {
      layout: row.layout ?? 'text',
      buttons: Array.isArray(row.buttons) ? row.buttons : [],
      cards: Array.isArray(row.cards) ? row.cards : [],
    }
    return {
      id: row.id,
      title: row.title,
      shortcut: row.shortcut,
      ...shape,
      summary: describeLayout(shape),
      body: row.body,
    }
  })
}

function explainSend(result: SendResult): Record<string, unknown> {
  if (result.ok) return { ok: true }
  const blocked = result.error.startsWith('policy_blocked:')
  return {
    ok: false,
    error: result.error,
    explanation: blocked
      ? 'Meta\'s messaging policy blocked this send. Operator replies are allowed within 7 days of the customer\'s last message (human-agent window); outside that, only an approved utility template can be sent from the dashboard.'
      : 'The send failed and was recorded on the thread with this error.',
  }
}

export function registerMessagingTools(server: McpServer, ctx: McpContext): void {
  defineTool(server, ctx, {
    name: 'send_message',
    title: 'Send Messenger message',
    description:
      `Send a plain-text Messenger message to a lead as the human operator. Side effects: the message is recorded on the thread, and the AI chatbot is paused on this thread for the business's configured human-takeover window so it does not talk over you. Allowed within 7 days of the customer's last message. Max ${MESSAGE_MAX} characters. Returns ok:false with a policy_blocked:* error when Meta's rules prevent the send.`,
    scope: 'send',
    input: {
      lead_id: z.string().uuid(),
      text: z.string().trim().min(1).max(MESSAGE_MAX),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ lead_id, text }) => {
    const result = await replyAsOperatorFor(ctx.admin, ctx.userId, lead_id, text)
    return jsonResult(explainSend(result))
  })

  defineTool(server, ctx, {
    name: 'list_action_pages',
    title: 'List sendable action pages',
    description:
      'Published action pages (forms, booking pages, quizzes, order/catalog pages) that can be sent into a conversation as a button. Use the id with send_action_page. Read-only.',
    input: {},
    annotations: { readOnlyHint: true },
  }, async () => jsonResult({ action_pages: await listSendableActionPagesFor(ctx.admin, ctx.userId) }))

  defineTool(server, ctx, {
    name: 'send_action_page',
    title: 'Send action page',
    description:
      `Send a published action page to a lead as a Messenger button with a personalised, signed link (valid 30 days). Optional message_text (max ${ACTION_PAGE_TEXT_MAX} chars) and cta_label (max ${ACTION_PAGE_CTA_MAX} chars) override the page's saved defaults for this send only. Same side effects and policy rules as send_message.`,
    scope: 'send',
    input: {
      lead_id: z.string().uuid(),
      action_page_id: z.string().uuid(),
      message_text: z.string().trim().min(1).max(ACTION_PAGE_TEXT_MAX).optional(),
      cta_label: z.string().trim().min(1).max(ACTION_PAGE_CTA_MAX).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ lead_id, action_page_id, message_text, cta_label }) => {
    const result = await sendActionPageFor(ctx.admin, ctx.userId, lead_id, action_page_id, {
      messageText: message_text,
      ctaLabel: cta_label,
    })
    return jsonResult(explainSend(result))
  })

  defineTool(server, ctx, {
    name: 'list_saved_messages',
    title: 'List saved messages',
    description:
      'The operator\'s saved replies — pre-written messages they send often (prices, hours, directions, a card with a booking button). Each has a layout: text, buttons (text plus up to 3 buttons), card or carousel (image cards with buttons). Prefer one of these over writing your own when it answers what the customer asked. Use the id with send_saved_message. Read-only.',
    input: {},
    annotations: { readOnlyHint: true },
  }, async () => jsonResult({ saved_messages: await listSavedMessages(ctx) }))

  defineTool(server, ctx, {
    name: 'send_saved_message',
    title: 'Send saved message',
    description:
      `Send one of the operator's saved messages to a lead exactly as it was designed — buttons, cards and images included, with action-page links signed for this customer and merge tags like [first_name] filled in. Optional text (max ${TEXT_MAX} chars) replaces the message text for this send only; it applies to the text and buttons layouts (buttons caps the text at 640) and is ignored for card and carousel layouts. Same side effects and policy rules as send_message.`,
    scope: 'send',
    input: {
      lead_id: z.string().uuid(),
      saved_message_id: z.string().uuid(),
      text: z.string().trim().min(1).max(TEXT_MAX).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ lead_id, saved_message_id, text }) => {
    try {
      const result = await sendSavedMessageFor(ctx.admin, ctx.userId, lead_id, saved_message_id, text)
      return jsonResult(explainSend(result))
    } catch (e) {
      if (e instanceof SavedMessageNotFoundError) {
        throw new McpToolError('Saved message not found. Use list_saved_messages to see the available ids.')
      }
      throw e
    }
  })
}
