// Partial writes to `chatbot_configs`.
//
// `upsertChatbotConfig` takes the whole persona form, which is right for the
// settings page (every field is on screen) and wrong for an API caller that
// wants to change one rule without resending the rest. This applies only the
// fields supplied, with the same clamps and coercions the forms use.

import type { SupabaseClient } from '@supabase/supabase-js'
import {
  clamp,
  coerceStructuredLayout,
  coerceVirtualSubmissionMode,
  DEFAULT_CHATBOT_CONFIG,
  MAX_CHAT_FILLUP_TEMPLATE_LENGTH,
  MAX_MESSAGE_DEBOUNCE_SECONDS,
  MAX_PAUSE_AI_INSTRUCTIONS_LENGTH,
  MAX_REPLY_MAX_SENTENCES,
  MAX_SPLIT_MAX_BUBBLES,
  MAX_VIRTUAL_SUBMISSION_INSTRUCTIONS_LENGTH,
  MIN_REPLY_MAX_SENTENCES,
  MIN_SPLIT_MAX_BUBBLES,
  type StructuredMessageLayout,
  type VirtualSubmissionMode,
} from './config'

/** Bounds on rule lists — every rule lands in the system prompt on every turn. */
export const MAX_RULES = 60
export const MAX_RULE_LENGTH = 1000
/** Mirrors the takeover settings endpoint: 0 disables the pause, 24h is the ceiling. */
export const MAX_HUMAN_TAKEOVER_MINUTES = 1440
export const MAX_CONTEXT_CHUNKS = 40

export interface ChatbotConfigPatch {
  name?: string
  persona?: string
  instructions?: string
  doRules?: string[]
  dontRules?: string[]
  fallbackMessage?: string
  temperature?: number
  maxContext?: number
  pauseAiInstructions?: string
  humanTakeoverMinutes?: number
  messageDebounceSeconds?: number
  autoClassifyEnabled?: boolean
  virtualSubmissionMode?: VirtualSubmissionMode | string
  virtualSubmissionInstructions?: string
  chatFillupTemplate?: string
  splitMessagesEnabled?: boolean
  splitMaxBubbles?: number
  structuredMessagesEnabled?: boolean
  structuredMessageLayout?: StructuredMessageLayout | string
  replyLengthLimitEnabled?: boolean
  replyMaxSentences?: number
}

function cleanRules(rules: string[]): string[] {
  return rules
    .map((r) => r.trim().slice(0, MAX_RULE_LENGTH))
    .filter(Boolean)
    .slice(0, MAX_RULES)
}

/** Build the column payload for the supplied fields only. Exported for tests. */
export function buildConfigPatchPayload(patch: ChatbotConfigPatch): Record<string, unknown> {
  const p: Record<string, unknown> = {}
  if (patch.name !== undefined) p.name = patch.name.trim() || DEFAULT_CHATBOT_CONFIG.name
  if (patch.persona !== undefined) p.persona = patch.persona.trim()
  if (patch.instructions !== undefined) p.instructions = patch.instructions.trim()
  if (patch.doRules !== undefined) p.do_rules = cleanRules(patch.doRules)
  if (patch.dontRules !== undefined) p.dont_rules = cleanRules(patch.dontRules)
  if (patch.fallbackMessage !== undefined) {
    p.fallback_message = patch.fallbackMessage.trim() || DEFAULT_CHATBOT_CONFIG.fallbackMessage
  }
  if (patch.temperature !== undefined) p.temperature = clamp(patch.temperature, 0, 1)
  if (patch.maxContext !== undefined) {
    p.max_context = clamp(Math.round(patch.maxContext), 1, MAX_CONTEXT_CHUNKS)
  }
  if (patch.pauseAiInstructions !== undefined) {
    p.pause_ai_instructions = patch.pauseAiInstructions.trim().slice(0, MAX_PAUSE_AI_INSTRUCTIONS_LENGTH)
  }
  if (patch.humanTakeoverMinutes !== undefined) {
    p.human_takeover_minutes = clamp(
      Math.round(patch.humanTakeoverMinutes),
      0,
      MAX_HUMAN_TAKEOVER_MINUTES,
    )
  }
  if (patch.messageDebounceSeconds !== undefined) {
    p.message_debounce_seconds = clamp(
      Math.round(patch.messageDebounceSeconds),
      0,
      MAX_MESSAGE_DEBOUNCE_SECONDS,
    )
  }
  if (patch.autoClassifyEnabled !== undefined) p.auto_classify_enabled = !!patch.autoClassifyEnabled
  if (patch.virtualSubmissionMode !== undefined) {
    p.virtual_submission_mode = coerceVirtualSubmissionMode(patch.virtualSubmissionMode)
  }
  if (patch.virtualSubmissionInstructions !== undefined) {
    p.virtual_submission_instructions = patch.virtualSubmissionInstructions
      .trim()
      .slice(0, MAX_VIRTUAL_SUBMISSION_INSTRUCTIONS_LENGTH)
  }
  if (patch.chatFillupTemplate !== undefined) {
    p.chat_fillup_template = patch.chatFillupTemplate.trim().slice(0, MAX_CHAT_FILLUP_TEMPLATE_LENGTH)
  }
  if (patch.splitMessagesEnabled !== undefined) p.split_messages_enabled = !!patch.splitMessagesEnabled
  if (patch.splitMaxBubbles !== undefined) {
    p.split_max_bubbles = clamp(
      Math.round(patch.splitMaxBubbles),
      MIN_SPLIT_MAX_BUBBLES,
      MAX_SPLIT_MAX_BUBBLES,
    )
  }
  if (patch.structuredMessagesEnabled !== undefined) {
    p.structured_messages_enabled = !!patch.structuredMessagesEnabled
  }
  if (patch.structuredMessageLayout !== undefined) {
    p.structured_message_layout = coerceStructuredLayout(patch.structuredMessageLayout)
  }
  if (patch.replyLengthLimitEnabled !== undefined) {
    p.reply_length_limit_enabled = !!patch.replyLengthLimitEnabled
  }
  if (patch.replyMaxSentences !== undefined) {
    p.reply_max_sentences = clamp(
      Math.round(patch.replyMaxSentences),
      MIN_REPLY_MAX_SENTENCES,
      MAX_REPLY_MAX_SENTENCES,
    )
  }
  return p
}

/** Apply a partial config change. Returns the columns actually written. */
export async function patchChatbotConfig(
  supabase: SupabaseClient,
  userId: string,
  patch: ChatbotConfigPatch,
): Promise<string[]> {
  const payload = buildConfigPatchPayload(patch)
  const changed = Object.keys(payload)
  if (changed.length === 0) return []

  const { error } = await supabase
    .from('chatbot_configs')
    .upsert({ user_id: userId, ...payload }, { onConflict: 'user_id' })
  if (error) throw new Error(`patchChatbotConfig: ${error.message}`)
  return changed
}
