import { describe, expect, it } from 'vitest'
import { createFakeSupabase } from '@/lib/testing/fake-supabase'
import { buildConfigPatchPayload, patchChatbotConfig, MAX_RULES } from './config-patch'

describe('buildConfigPatchPayload', () => {
  it('writes only the fields supplied', () => {
    expect(buildConfigPatchPayload({ persona: '  Warm and direct  ' })).toEqual({
      persona: 'Warm and direct',
    })
  })

  it('clamps out-of-range numbers instead of rejecting them', () => {
    const payload = buildConfigPatchPayload({
      temperature: 9,
      maxContext: 999,
      replyMaxSentences: 0,
      humanTakeoverMinutes: 99_999,
      messageDebounceSeconds: 600,
      splitMaxBubbles: 50,
    })
    expect(payload).toMatchObject({
      temperature: 1,
      max_context: 40,
      reply_max_sentences: 1,
      human_takeover_minutes: 1440,
      message_debounce_seconds: 15,
      split_max_bubbles: 5,
    })
  })

  it('drops blank rules and caps the list', () => {
    const payload = buildConfigPatchPayload({
      doRules: ['  Greet by name  ', '', '   ', ...Array.from({ length: 80 }, (_, i) => `rule ${i}`)],
    })
    const rules = payload.do_rules as string[]
    expect(rules[0]).toBe('Greet by name')
    expect(rules).toHaveLength(MAX_RULES)
  })

  it('coerces enum-ish fields to known values', () => {
    expect(buildConfigPatchPayload({ virtualSubmissionMode: 'nonsense' })).toEqual({
      virtual_submission_mode: 'suggest',
    })
    expect(buildConfigPatchPayload({ structuredMessageLayout: 'bubbles' })).toEqual({
      structured_message_layout: 'bubbles',
    })
  })

  it('an empty patch writes nothing', () => {
    expect(buildConfigPatchPayload({})).toEqual({})
  })
})

describe('patchChatbotConfig', () => {
  it('upserts the row for this user and reports what changed', async () => {
    const db = createFakeSupabase({
      chatbot_configs: [{ user_id: 'user-1', persona: 'old', instructions: 'keep me' }],
    })
    const changed = await patchChatbotConfig(db.client, 'user-1', { persona: 'new' })

    expect(changed).toEqual(['persona'])
    expect(db.rows('chatbot_configs')[0]).toMatchObject({ persona: 'new', instructions: 'keep me' })
  })

  it('does not touch the database for an empty patch', async () => {
    const db = createFakeSupabase({ chatbot_configs: [] })
    expect(await patchChatbotConfig(db.client, 'user-1', {})).toEqual([])
    expect(db.rows('chatbot_configs')).toHaveLength(0)
  })
})
