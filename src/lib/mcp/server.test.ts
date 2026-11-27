import { describe, expect, it, vi } from 'vitest'

// The crypto module reads FB_TOKEN_ENCRYPTION_KEY at import time.
vi.mock('@/lib/facebook/crypto', () => ({ decryptToken: (v: string) => v }))
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createWhatStageMcpServer } from './server'
import type { McpContext } from './context'
import { API_KEY_SCOPES, type ApiKeyScope } from '@/lib/api-keys/resolve'

// Protocol-level smoke: a real MCP client talks to the server over an
// in-memory transport. The admin client is a stub that returns nothing, so
// only registration, scope gating, and error shaping are exercised here.
function stubAdmin() {
  const chain: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'is', 'in', 'lt', 'or', 'order', 'limit', 'insert', 'update']) chain[m] = () => chain
  chain.maybeSingle = async () => ({ data: null, error: null })
  chain.single = async () => ({ data: null, error: null })
  chain.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(res)
  return { from: () => chain, storage: { from: () => chain } } as never
}

async function connect(scopes: ApiKeyScope[]) {
  const ctx: McpContext = { admin: stubAdmin(), userId: 'u1', scopes }
  const server = createWhatStageMcpServer(ctx)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(clientTransport)
  return client
}

const EXPECTED_TOOLS = [
  'search_leads', 'get_lead', 'get_lead_timeline', 'list_lead_submissions',
  'get_conversation', 'get_message_attachment',
  'send_message', 'list_action_pages', 'send_action_page',
  'list_saved_messages', 'send_saved_message',
  'list_workspaces', 'list_project_stages', 'list_projects', 'get_project', 'list_lead_projects',
  'create_project', 'update_project', 'move_project', 'archive_project', 'unarchive_project',
  'create_workspace', 'create_project_stage',
  'get_stage_sequence', 'save_stage_sequence',
  'list_knowledge_documents', 'get_knowledge_document', 'create_knowledge_document',
  'update_knowledge_document', 'reindex_knowledge_document', 'search_knowledge',
  'list_faqs', 'create_faq', 'update_faq',
  'list_knowledge_categories', 'create_knowledge_category',
  'list_products', 'get_product', 'save_product',
  'get_chatbot_settings', 'update_chatbot_settings', 'list_personality_templates',
  'set_primary_action_page', 'get_followup_settings', 'update_followup_settings',
  'list_all_action_pages', 'get_action_page', 'describe_action_page_kind',
  'create_action_page', 'update_action_page', 'update_action_page_config',
  'list_action_page_submissions',
  'list_lead_stages', 'save_lead_stage', 'reorder_lead_stages', 'list_lead_fields', 'save_lead_field',
  'list_campaigns', 'get_campaign', 'save_campaign', 'save_funnel_step', 'reorder_funnel_steps',
  'get_recommendation_rules', 'set_recommendation_rules',
  'get_bot_overview', 'test_chatbot_reply', 'list_payment_methods', 'save_payment_method',
  'list_media', 'update_media_asset',
]

const UUID = '11111111-1111-4111-8111-111111111111'
const TOUCHPOINTS = Array.from({ length: 7 }, (_, i) => ({
  enabled: false,
  offset_ms: 60_000 * (i + 1),
  instruction: '',
  media_asset_ids: [],
  action_page_id: null,
}))

// Every write tool, with arguments that pass validation, and the capability
// scope it must demand. Argument validation runs before the scope check, so
// these have to be valid for the gate itself to be exercised.
const WRITE_TOOLS: Array<{ name: string; scope: ApiKeyScope; args: Record<string, unknown> }> = [
  { name: 'send_message', scope: 'send', args: { lead_id: UUID, text: 'hi' } },
  { name: 'send_saved_message', scope: 'send', args: { lead_id: UUID, saved_message_id: UUID } },
  { name: 'create_project', scope: 'projects', args: { lead_id: UUID, title: 'Deal' } },
  { name: 'save_stage_sequence', scope: 'projects', args: { stage_id: UUID, steps: [] } },
  { name: 'create_knowledge_document', scope: 'knowledge', args: { title: 'Hours', markdown: '9-5' } },
  { name: 'create_faq', scope: 'knowledge', args: { question: 'Open?', answer: 'Yes' } },
  { name: 'save_product', scope: 'knowledge', args: { title: 'Cake', slug: 'cake' } },
  { name: 'update_chatbot_settings', scope: 'chatbot', args: { persona: 'Warm' } },
  { name: 'set_primary_action_page', scope: 'chatbot', args: { action_page_id: null } },
  {
    name: 'update_followup_settings',
    scope: 'chatbot',
    args: { enabled: false, ai_enabled: false, touchpoints: TOUCHPOINTS },
  },
  { name: 'create_action_page', scope: 'pages', args: { kind: 'form', title: 'Intake' } },
  { name: 'update_action_page', scope: 'pages', args: { action_page_id: UUID, title: 'Intake' } },
  { name: 'update_action_page_config', scope: 'pages', args: { action_page_id: UUID, config: {} } },
  { name: 'save_lead_stage', scope: 'chatbot', args: { name: 'Qualified' } },
  { name: 'reorder_lead_stages', scope: 'chatbot', args: { ordered_ids: [UUID] } },
  { name: 'save_lead_field', scope: 'chatbot', args: { key: 'budget', label: 'Budget' } },
  { name: 'save_campaign', scope: 'chatbot', args: { name: 'Summer promo' } },
  { name: 'save_funnel_step', scope: 'chatbot', args: { campaign_id: UUID, name: 'Qualify' } },
  { name: 'reorder_funnel_steps', scope: 'chatbot', args: { campaign_id: UUID, ordered_ids: [UUID] } },
  { name: 'set_recommendation_rules', scope: 'chatbot', args: { action_page_id: UUID, rules: null } },
  { name: 'test_chatbot_reply', scope: 'chatbot', args: { message: 'How much?' } },
  { name: 'save_payment_method', scope: 'knowledge', args: { kind: 'gcash', name: 'GCash' } },
  { name: 'update_media_asset', scope: 'knowledge', args: { asset_id: UUID, auto_send: true } },
]

describe('WhatStage MCP server', () => {
  it('lists every tool with a description', async () => {
    const client = await connect([...API_KEY_SCOPES])
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED_TOOLS].sort())
    for (const t of tools) expect(t.description?.length ?? 0).toBeGreaterThan(20)
  })

  it('refuses write tools when the key lacks the scope, as a tool error not a protocol error', async () => {
    const client = await connect(['read'])
    const result = await client.callTool({
      name: 'send_message',
      arguments: { lead_id: '11111111-1111-4111-8111-111111111111', text: 'hi' },
    })
    expect(result.isError).toBe(true)
    expect((result.content as Array<{ text: string }>)[0].text).toContain('"send" scope')
  })

  it('gates every write tool behind its own capability scope', async () => {
    const client = await connect(['read'])
    for (const { name, scope, args } of WRITE_TOOLS) {
      const result = await client.callTool({ name, arguments: args })
      expect(result.isError, name).toBe(true)
      expect(JSON.stringify(result.content), name).toContain(`\\"${scope}\\" scope`)
    }
  })

  it('turns a not-found into a readable tool error', async () => {
    const client = await connect(['read'])
    const result = await client.callTool({
      name: 'get_lead',
      arguments: { lead_id: '11111111-1111-4111-8111-111111111111' },
    })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('Lead not found')
  })

  it('validates arguments before the handler runs', async () => {
    const client = await connect(['read'])
    const result = await client.callTool({ name: 'get_lead', arguments: { lead_id: 'not-a-uuid' } })
    expect(result.isError).toBe(true)
  })
})
