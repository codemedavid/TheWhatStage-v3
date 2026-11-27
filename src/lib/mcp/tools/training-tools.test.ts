import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/facebook/crypto', () => ({ decryptToken: (v: string) => v }))
vi.mock('@/lib/rag', () => ({ enqueueEmbedJob: vi.fn(async () => {}) }))
vi.mock('@/lib/rag/process-now', () => ({ processSourceInline: vi.fn(async () => {}) }))
vi.mock('@/lib/payment-methods/sync', () => ({ syncPaymentMethodToKnowledge: vi.fn(async () => {}) }))
vi.mock('next/cache', async (orig) => ({
  ...(await orig<typeof import('next/cache')>()),
  revalidateTag: vi.fn(),
}))
const answerMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/chatbot/answer', () => ({ answer: answerMock }))

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { revalidateTag } from 'next/cache'
import { API_KEY_SCOPES } from '@/lib/api-keys/resolve'
import { enqueueEmbedJob } from '@/lib/rag'
import { createFakeSupabase, type FakeRow } from '@/lib/testing/fake-supabase'
import { createWhatStageMcpServer } from '../server'

const USER = 'user-1'
const OTHER = 'someone-else'
const S1 = '11111111-1111-4111-8111-111111111111'
const S2 = '22222222-2222-4222-8222-222222222222'
const CAMPAIGN = '33333333-3333-4333-8333-333333333333'
const STEP_A = '44444444-4444-4444-8444-444444444444'
const STEP_B = '55555555-5555-4555-8555-555555555555'
const PAGE = '66666666-6666-4666-8666-666666666666'
const ASSET = '77777777-7777-4777-8777-777777777777'

async function connect(seed: Record<string, FakeRow[]> = {}) {
  const db = createFakeSupabase(seed)
  const server = createWhatStageMcpServer({ admin: db.client, userId: USER, scopes: [...API_KEY_SCOPES] })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(clientTransport)
  return { client, db }
}

function payload(result: unknown): Record<string, unknown> {
  const content = (result as { content: Array<{ text: string }> }).content
  return JSON.parse(content[0].text)
}

function errorText(result: unknown): string {
  return (result as { content: Array<{ text: string }> }).content[0].text
}

beforeEach(() => vi.clearAllMocks())

describe('lead stage tools', () => {
  it('appends a new stage after the last one and busts the dashboard cache', async () => {
    const { client, db } = await connect({
      pipeline_stages: [{ id: S1, user_id: USER, name: 'New', position: 0, is_default: true }],
    })
    const result = await client.callTool({
      name: 'save_lead_stage',
      arguments: { name: 'Qualified', kind: 'qualifying', entry_signals: ['shares their budget'] },
    })

    expect(result.isError).toBeFalsy()
    const created = db.rows('pipeline_stages')[1]
    expect(created).toMatchObject({
      user_id: USER,
      name: 'Qualified',
      kind: 'qualifying',
      position: 1,
      is_default: false,
      entry_signals: ['shares their budget'],
    })
    expect(revalidateTag).toHaveBeenCalledWith(`leads:stages:${USER}`, 'max')
  })

  it('patches only the fields passed and never another tenant\'s stage', async () => {
    const { client, db } = await connect({
      pipeline_stages: [
        { id: S1, user_id: USER, name: 'New', description: 'keep', exit_signals: ['old'] },
        { id: S2, user_id: OTHER, name: 'Theirs' },
      ],
    })
    await client.callTool({ name: 'save_lead_stage', arguments: { stage_id: S1, exit_signals: ['asks price'] } })
    expect(db.rows('pipeline_stages')[0]).toMatchObject({ name: 'New', description: 'keep', exit_signals: ['asks price'] })

    const foreign = await client.callTool({ name: 'save_lead_stage', arguments: { stage_id: S2, name: 'Mine now' } })
    expect(foreign.isError).toBe(true)
    expect(db.rows('pipeline_stages')[1].name).toBe('Theirs')
  })

  it('refuses to reorder when an id is not the caller\'s', async () => {
    const { client, db } = await connect({
      pipeline_stages: [
        { id: S1, user_id: USER, position: 0 },
        { id: S2, user_id: OTHER, position: 0 },
      ],
    })
    const result = await client.callTool({ name: 'reorder_lead_stages', arguments: { ordered_ids: [S2, S1] } })
    expect(result.isError).toBe(true)
    expect(db.rows('pipeline_stages').map((r) => r.position)).toEqual([0, 0])
  })
})

describe('lead field tools', () => {
  it('refuses a duplicate key and a key change', async () => {
    const { client } = await connect({ lead_field_defs: [{ id: S1, user_id: USER, key: 'budget', label: 'Budget' }] })
    const dup = await client.callTool({ name: 'save_lead_field', arguments: { key: 'budget', label: 'Budget 2' } })
    expect(errorText(dup)).toContain('already exists')
    const rekey = await client.callTool({ name: 'save_lead_field', arguments: { field_id: S1, key: 'money' } })
    expect(errorText(rekey)).toContain('cannot be changed')
  })
})

describe('campaign and funnel step tools', () => {
  const seed = () => ({
    campaigns: [{ id: CAMPAIGN, user_id: USER, name: 'Promo', do_rules: [], dont_rules: [] }],
    funnels: [
      { id: STEP_A, user_id: USER, campaign_id: CAMPAIGN, name: 'Greet', position: 0 },
      { id: STEP_B, user_id: USER, campaign_id: CAMPAIGN, name: 'Qualify', position: 1 },
    ],
    action_pages: [{ id: PAGE, user_id: USER, status: 'published' }],
  })

  it('appends a step with its questions and links it to the page', async () => {
    const { client, db } = await connect(seed())
    const result = await client.callTool({
      name: 'save_funnel_step',
      arguments: {
        campaign_id: CAMPAIGN,
        name: 'Close',
        instruction: 'Get them onto the booking page.',
        action_page_id: PAGE,
        requirements: [{ key: 'date', label: 'Date', question: 'When works?', lead_field_key: 'preferred_date', required: true }],
      },
    })
    expect(result.isError).toBeFalsy()
    expect(db.rows('funnels')[2]).toMatchObject({ user_id: USER, campaign_id: CAMPAIGN, position: 2, action_page_id: PAGE })
  })

  it('rejects a goal page the caller does not own', async () => {
    const { client } = await connect({
      ...seed(),
      action_pages: [{ id: PAGE, user_id: OTHER, status: 'published' }],
    })
    const result = await client.callTool({
      name: 'save_campaign',
      arguments: { campaign_id: CAMPAIGN, goal_action_page_id: PAGE },
    })
    expect(errorText(result)).toContain('not found')
  })

  it('reorders steps within the campaign', async () => {
    const { client, db } = await connect(seed())
    const result = await client.callTool({
      name: 'reorder_funnel_steps',
      arguments: { campaign_id: CAMPAIGN, ordered_ids: [STEP_B, STEP_A] },
    })
    expect(result.isError).toBeFalsy()
    const pos = Object.fromEntries(db.rows('funnels').map((r) => [r.id, r.position]))
    expect(pos).toEqual({ [STEP_B]: 0, [STEP_A]: 1 })
  })
})

describe('recommendation rules', () => {
  it('adds one page\'s rules in snake_case and keeps the others', async () => {
    const OTHER_PAGE = S2
    const { client, db } = await connect({
      action_pages: [{ id: PAGE, user_id: USER }],
      chatbot_configs: [{
        user_id: USER,
        recommendation_rules: {
          default_confidence_threshold: 0.6,
          per_action_page: { [OTHER_PAGE]: { rules: 'Only for car owners', required_slots: ['car'], confidence_threshold: 0.7 } },
        },
      }],
    })
    await client.callTool({
      name: 'set_recommendation_rules',
      arguments: { action_page_id: PAGE, rules: 'After they share a budget', required_slots: ['budget'] },
    })
    const stored = db.rows('chatbot_configs')[0].recommendation_rules as Record<string, Record<string, unknown>>
    expect(stored.per_action_page[OTHER_PAGE]).toBeTruthy()
    expect(stored.per_action_page[PAGE]).toEqual({
      rules: 'After they share a budget',
      required_slots: ['budget'],
      confidence_threshold: 0.6,
    })
  })
})

describe('test_chatbot_reply', () => {
  it('runs the reply pipeline on the service RPC with the campaign step layered in', async () => {
    answerMock.mockResolvedValue({
      text: 'Hi! Our bundles start at ₱999.',
      sourceTitles: ['Price list'],
      media: [{ slug: 'price-list', name: 'Price list' }],
      attachImages: true,
    })
    const { client } = await connect({
      campaigns: [{ id: CAMPAIGN, user_id: USER, personality_mode: 'custom', persona: 'Ate Joy', do_rules: ['Use Taglish'], dont_rules: [] }],
      funnels: [{ id: STEP_A, user_id: USER, campaign_id: CAMPAIGN, position: 0, instruction: 'Qualify budget', rules: [{ kind: 'dont', text: 'No discounts' }] }],
    })
    const result = await client.callTool({
      name: 'test_chatbot_reply',
      arguments: { message: 'How much?', campaign_id: CAMPAIGN },
    })

    expect(payload(result)).toEqual({
      reply: 'Hi! Our bundles start at ₱999.',
      knowledge_used: ['Price list'],
      media_attached: [{ slug: 'price-list', name: 'Price list' }],
    })
    const [, userId, message, , options] = answerMock.mock.calls[0]
    expect(userId).toBe(USER)
    expect(message).toBe('How much?')
    expect(options).toMatchObject({
      rpcName: 'match_knowledge_hybrid_service',
      campaignPersona: {
        persona: 'Ate Joy',
        doRules: ['Use Taglish'],
        dontRules: ['No discounts'],
        funnelInstruction: 'Qualify budget',
      },
    })
  })
})

describe('payment and media tools', () => {
  it('creates an enabled payment method and drops empty details', async () => {
    const { client, db } = await connect({ payment_methods: [] })
    const result = await client.callTool({
      name: 'save_payment_method',
      arguments: { kind: 'gcash', name: 'GCash', details: { account_name: 'Juan', branch: '' } },
    })
    expect(result.isError).toBeFalsy()
    expect(db.rows('payment_methods')[0]).toMatchObject({
      user_id: USER,
      enabled: true,
      position: 0,
      details: { account_name: 'Juan' },
    })
  })

  it('re-describes a media item, bumps its version and re-indexes it', async () => {
    const { client, db } = await connect({
      media_assets: [{ id: ASSET, user_id: USER, slug: 'menu', version: 2, description: null }],
    })
    const result = await client.callTool({
      name: 'update_media_asset',
      arguments: { asset_id: ASSET, description: 'Full menu, send when asked what we serve', auto_send: true },
    })
    expect(payload(result).indexing).toBe('ran')
    expect(db.rows('media_assets')[0]).toMatchObject({ version: 3, auto_send: true, embedding_status: 'stale' })
    expect(enqueueEmbedJob).toHaveBeenCalledWith(expect.anything(), {
      kind: 'media_asset', sourceId: ASSET, userId: USER, sourceVersion: 3,
    })
  })
})

describe('get_bot_overview', () => {
  it('flags the gaps a trainer should fix', async () => {
    const { client } = await connect({
      chatbot_configs: [{ user_id: USER, instructions: '' }],
      pipeline_stages: [{ id: S1, user_id: USER, name: 'New', kind: 'entry', position: 0, entry_signals: [], exit_signals: [] }],
      media_assets: [{ id: ASSET, user_id: USER, slug: 'menu', is_archived: false, embedding_status: 'indexed', description: '' }],
    })
    const result = await client.callTool({ name: 'get_bot_overview', arguments: {} })
    const gaps = (payload(result).gaps as string[]).join('\n')
    expect(gaps).toContain('No primary goal page')
    expect(gaps).toContain('No published FAQs')
    expect(gaps).toContain('No enabled payment methods')
    expect(gaps).toContain('without entry/exit signals: New')
    expect(gaps).toContain('no description')
  })
})
