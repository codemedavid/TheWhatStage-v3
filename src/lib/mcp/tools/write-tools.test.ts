import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/facebook/crypto', () => ({ decryptToken: (v: string) => v }))
vi.mock('@/lib/rag', () => ({ enqueueEmbedJob: vi.fn(async () => {}) }))
vi.mock('@/lib/rag/process-now', () => ({ processSourceInline: vi.fn(async () => {}) }))
vi.mock('@/lib/action-pages/rag/sync', () => ({
  syncRealestateToBusinessItems: vi.fn(async () => {}),
  syncSalesToBusinessItems: vi.fn(async () => {}),
}))

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { API_KEY_SCOPES } from '@/lib/api-keys/resolve'
import { createFakeSupabase, type FakeRow } from '@/lib/testing/fake-supabase'
import { createWhatStageMcpServer } from '../server'

process.env.NEXT_PUBLIC_APP_URL ??= 'https://app.test'

const USER = 'user-1'
const PAGE_ID = '11111111-1111-4111-8111-111111111111'
const STAGE_ID = '22222222-2222-4222-8222-222222222222'

// Drive the real tool handlers over the MCP protocol against an in-memory
// database — the closest thing to what a connected assistant actually does.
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

describe('knowledge write tools', () => {
  it('creates a document from markdown and reports that the bot can use it', async () => {
    const { client, db } = await connect({ knowledge_documents: [] })
    const result = await client.callTool({
      name: 'create_knowledge_document',
      arguments: { title: 'Delivery', markdown: '# Delivery\n\nWe deliver **nationwide**.' },
    })

    expect(result.isError).toBeFalsy()
    expect(payload(result).indexed).toBe(true)
    const doc = db.rows('knowledge_documents')[0]
    expect(doc).toMatchObject({ user_id: USER, title: 'Delivery', version: 1 })
    expect(doc.content_html).toContain('<strong>nationwide</strong>')
  })

  it('creates an FAQ that is published by default', async () => {
    const { client, db } = await connect({ knowledge_faqs: [] })
    await client.callTool({
      name: 'create_faq',
      arguments: { question: 'Do you deliver?', answer: 'Yes, nationwide.' },
    })

    expect(db.rows('knowledge_faqs')[0]).toMatchObject({
      user_id: USER,
      question: 'Do you deliver?',
      is_published: true,
    })
  })
})

describe('chatbot write tools', () => {
  it('patches only the fields passed', async () => {
    const { client, db } = await connect({
      chatbot_configs: [{ user_id: USER, persona: 'old persona', instructions: 'keep me' }],
    })
    const result = await client.callTool({
      name: 'update_chatbot_settings',
      arguments: { persona: 'Warm, direct, Taglish', do_rules: ['Always greet by name'] },
    })

    expect(payload(result).changed).toEqual(['persona', 'do_rules'])
    expect(db.rows('chatbot_configs')[0]).toMatchObject({
      persona: 'Warm, direct, Taglish',
      do_rules: ['Always greet by name'],
      instructions: 'keep me',
    })
  })

  it('refuses to make an unpublished page the chatbot goal', async () => {
    const { client, db } = await connect({
      action_pages: [{ id: PAGE_ID, user_id: USER, status: 'draft' }],
      chatbot_configs: [{ user_id: USER }],
    })
    const result = await client.callTool({
      name: 'set_primary_action_page',
      arguments: { action_page_id: PAGE_ID },
    })

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('Publish the action page')
    expect(db.rows('chatbot_configs')[0].primary_action_page_id).toBeUndefined()
  })

  it('rejects a follow-up schedule whose touchpoints run backwards', async () => {
    const { client } = await connect({ chatbot_configs: [{ user_id: USER }] })
    const touchpoints = Array.from({ length: 7 }, (_, i) => ({
      enabled: i < 2,
      // Second enabled touchpoint fires BEFORE the first.
      offset_ms: i === 1 ? 60_000 : 600_000,
      instruction: '',
      media_asset_ids: [],
      action_page_id: null,
    }))
    const result = await client.callTool({
      name: 'update_followup_settings',
      arguments: { enabled: true, ai_enabled: false, touchpoints },
    })

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('must be later than')
  })
})

describe('action page write tools', () => {
  it('creates a page from its kind defaults and returns its public URL', async () => {
    const { client, db } = await connect({ action_pages: [] })
    const result = await client.callTool({
      name: 'create_action_page',
      arguments: { kind: 'form', title: 'Client intake' },
    })

    const page = payload(result).action_page as Record<string, unknown>
    expect(page.kind).toBe('form')
    expect(page.status).toBe('published')
    expect(String(page.public_url)).toContain(String(page.slug))
    expect(page).not.toHaveProperty('signing_secret')
    expect(db.rows('action_pages')).toHaveLength(1)
  })

  it('describes one kind with the JSON Schema its config must satisfy', async () => {
    const { client } = await connect()
    const result = await client.callTool({
      name: 'describe_action_page_kind',
      arguments: { kind: 'booking' },
    })

    const kinds = payload(result).kinds as Array<Record<string, unknown>>
    expect(kinds).toHaveLength(1)
    expect(kinds[0].config_schema).toBeTruthy()
    expect(JSON.stringify(kinds[0].config_schema)).toContain('availability')
  })
})

describe('stage sequence tools', () => {
  it('writes the steps in order for a stage the caller owns', async () => {
    const { client, db } = await connect({
      project_stages: [{ id: STAGE_ID, user_id: USER }],
      project_stage_sequences: [],
      project_stage_sequence_steps: [],
    })
    const result = await client.callTool({
      name: 'save_stage_sequence',
      arguments: {
        stage_id: STAGE_ID,
        enabled: true,
        stage_instructions: 'Chase the quote politely.',
        steps: [
          { delay_minutes: 60, instruction: 'Check if they saw the quote' },
          { delay_minutes: 1440, instruction: 'Offer to answer questions' },
        ],
      },
    })

    expect(result.isError).toBeFalsy()
    const steps = db.rows('project_stage_sequence_steps')
    expect(steps.map((s) => s.position)).toEqual([0, 1])
    expect(steps[0]).toMatchObject({ user_id: USER, delay_minutes: 60, channel: 'messenger' })
  })

  it('refuses a stage owned by another tenant', async () => {
    const { client } = await connect({ project_stages: [{ id: 'stage-1', user_id: 'someone-else' }] })
    const result = await client.callTool({
      name: 'save_stage_sequence',
      arguments: { stage_id: STAGE_ID, steps: [] },
    })

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('Stage not found')
  })
})
