import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/facebook/crypto', () => ({ decryptToken: (v: string) => v }))

// The real saved-message send path runs end to end — lookup, tenant scoping,
// merge tags, layout resolution — and only the Meta dispatch is stubbed. The
// stub invokes `build` the way the real one does, so the test sees the exact
// payload that would reach Messenger.
const dispatched: Array<{ leadId: string; userId: string; spec: unknown }> = []
let dispatchResult: { ok: true } | { ok: false; error: string } = { ok: true }

vi.mock('@/lib/messenger/operator-send', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/messenger/operator-send')>()
  return {
    ...actual,
    dispatchOperatorSendFor: vi.fn(async (args: Parameters<typeof actual.dispatchOperatorSendFor>[0]) => {
      const spec = await args.build({ id: 'thread-1', psid: 'psid-1', page_id: 'page-1' })
      dispatched.push({ leadId: args.leadId, userId: args.userId, spec })
      return dispatchResult
    }),
  }
})

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { API_KEY_SCOPES } from '@/lib/api-keys/resolve'
import { createFakeSupabase, type FakeRow } from '@/lib/testing/fake-supabase'
import { createWhatStageMcpServer } from '../server'

const USER = 'user-1'
const OTHER_USER = 'user-2'
const LEAD_ID = '33333333-3333-4333-8333-333333333333'
const PRICING_ID = '44444444-4444-4444-8444-444444444444'
const HOURS_ID = '55555555-5555-4555-8555-555555555555'
const FOREIGN_ID = '66666666-6666-4666-8666-666666666666'

const SAVED_MESSAGES: FakeRow[] = [
  {
    id: PRICING_ID,
    user_id: USER,
    title: 'Pricing',
    shortcut: 'pricing',
    position: 2,
    created_at: '2026-09-01T00:00:00Z',
    layout: 'buttons',
    body: 'Hi [first_name]! Here are our packages.',
    buttons: [
      { type: 'url', label: 'See packages', url: 'https://example.com/packages' },
      { type: 'postback', label: 'Talk to sales', reply: 'I want to talk to sales' },
    ],
    cards: [],
  },
  {
    id: HOURS_ID,
    user_id: USER,
    title: 'Hours',
    shortcut: null,
    position: 1,
    created_at: '2026-09-02T00:00:00Z',
    layout: 'text',
    body: 'We are open 9am to 6pm, Monday to Saturday.',
    buttons: null,
    cards: null,
  },
  {
    id: FOREIGN_ID,
    user_id: OTHER_USER,
    title: 'Someone else',
    shortcut: null,
    position: 0,
    created_at: '2026-09-01T00:00:00Z',
    layout: 'text',
    body: 'Not yours.',
    buttons: [],
    cards: [],
  },
]

async function connect() {
  const db = createFakeSupabase({
    saved_messages: SAVED_MESSAGES,
    leads: [{ id: LEAD_ID, user_id: USER, name: 'Maria Santos' }],
    action_pages: [],
    media_assets: [],
  })
  const server = createWhatStageMcpServer({ admin: db.client, userId: USER, scopes: [...API_KEY_SCOPES] })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(clientTransport)
  return client
}

function payload(result: unknown): Record<string, unknown> {
  const content = (result as { content: Array<{ text: string }> }).content
  return JSON.parse(content[0].text)
}

beforeEach(() => {
  dispatched.length = 0
  dispatchResult = { ok: true }
})

describe('list_saved_messages', () => {
  it("lists only the caller's saved messages, in the order the operator arranged them", async () => {
    const client = await connect()
    const result = await client.callTool({ name: 'list_saved_messages', arguments: {} })

    expect(result.isError).toBeFalsy()
    const messages = payload(result).saved_messages as Array<Record<string, unknown>>
    expect(messages.map((m) => m.id)).toEqual([HOURS_ID, PRICING_ID])
    expect(messages[0]).toMatchObject({ title: 'Hours', layout: 'text', summary: 'Text', buttons: [], cards: [] })
    expect(messages[1]).toMatchObject({ title: 'Pricing', shortcut: 'pricing', summary: '2 buttons' })
  })
})

describe('send_saved_message', () => {
  it('sends the stored layout with its buttons and merge tags filled in for this lead', async () => {
    const client = await connect()
    const result = await client.callTool({
      name: 'send_saved_message',
      arguments: { lead_id: LEAD_ID, saved_message_id: PRICING_ID },
    })

    expect(payload(result)).toEqual({ ok: true })
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]).toMatchObject({ leadId: LEAD_ID, userId: USER })
    const spec = dispatched[0].spec as { payload: { kind: string; text: string; buttons: unknown[] } }
    expect(spec.payload.kind).toBe('buttons')
    expect(spec.payload.text).toBe('Hi Maria! Here are our packages.')
    expect(spec.payload.buttons).toHaveLength(2)
  })

  it('uses the override text in place of the stored body', async () => {
    const client = await connect()
    await client.callTool({
      name: 'send_saved_message',
      arguments: { lead_id: LEAD_ID, saved_message_id: HOURS_ID, text: 'Open until 8pm today!' },
    })

    const spec = dispatched[0].spec as { payload: { kind: string; text: string } }
    expect(spec.payload).toEqual({ kind: 'text', text: 'Open until 8pm today!' })
  })

  it("refuses another tenant's saved message without sending anything", async () => {
    const client = await connect()
    const result = await client.callTool({
      name: 'send_saved_message',
      arguments: { lead_id: LEAD_ID, saved_message_id: FOREIGN_ID },
    })

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('Saved message not found')
    expect(dispatched).toHaveLength(0)
  })

  it('explains a Meta policy block instead of failing silently', async () => {
    dispatchResult = { ok: false, error: 'policy_blocked:outside_window' }
    const client = await connect()
    const result = await client.callTool({
      name: 'send_saved_message',
      arguments: { lead_id: LEAD_ID, saved_message_id: HOURS_ID },
    })

    expect(payload(result)).toMatchObject({ ok: false, error: 'policy_blocked:outside_window' })
    expect(payload(result).explanation).toContain('7 days')
  })
})
