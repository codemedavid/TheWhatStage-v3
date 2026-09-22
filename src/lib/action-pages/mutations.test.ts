import { describe, expect, it, vi } from 'vitest'

vi.mock('./rag/sync', () => ({
  syncRealestateToBusinessItems: vi.fn(async () => {}),
  syncSalesToBusinessItems: vi.fn(async () => {}),
}))

import { createFakeSupabase } from '@/lib/testing/fake-supabase'
import { createActionPageFor, normalizeConfigForKind, updateActionPageFor } from './mutations'

const USER = 'user-1'

function page(overrides: Record<string, unknown> = {}) {
  return {
    id: 'page-1',
    user_id: USER,
    kind: 'form',
    slug: 'intake-abc123',
    title: 'Intake',
    status: 'draft',
    ...overrides,
  }
}

function edit(overrides: Record<string, unknown> = {}) {
  return {
    id: 'page-1',
    title: 'Intake',
    slug: 'intake-abc123',
    status: 'published' as const,
    pipeline_rules: [],
    ...overrides,
  }
}

describe('createActionPageFor', () => {
  it('seeds the row from the kind defaults with a unique slug', async () => {
    const db = createFakeSupabase({ action_pages: [] })
    const created = await createActionPageFor(db.client, USER, { kind: 'booking', title: 'Book a call' })

    const row = db.rows('action_pages')[0]
    expect(created.slug).toMatch(/^book-a-call-[a-z0-9]{6}$/)
    expect(row).toMatchObject({ user_id: USER, kind: 'booking', status: 'published' })
    expect(row.cta_label).toBe('Book a slot')
    expect((row.config as { appointment: { duration_min: number } }).appointment.duration_min).toBe(30)
  })
})

describe('normalizeConfigForKind', () => {
  it('fills defaults and strips junk for a known kind', () => {
    const config = normalizeConfigForKind('form', { blocks: [], nonsense: true }) as Record<string, unknown>
    expect(config).not.toHaveProperty('nonsense')
    expect(config).toHaveProperty('submit_button_label')
  })

  it('passes an unparsed kind through untouched', () => {
    expect(normalizeConfigForKind('catalog', { anything: 1 })).toEqual({ anything: 1 })
  })
})

describe('updateActionPageFor', () => {
  it('writes the edit and reports the previous slug', async () => {
    const db = createFakeSupabase({ action_pages: [page()], chatbot_configs: [] })
    const result = await updateActionPageFor(db.client, USER, edit({ slug: 'intake-new123', status: 'draft' }))

    expect(result.previousSlug).toBe('intake-abc123')
    expect(db.rows('action_pages')[0].slug).toBe('intake-new123')
  })

  it('adopts the first published page as the chatbot primary goal', async () => {
    const db = createFakeSupabase({ action_pages: [page()], chatbot_configs: [] })
    const result = await updateActionPageFor(db.client, USER, edit())

    expect(result.goalChanged).toBe(true)
    expect(result.primaryGoalPrompt).toBeNull()
    expect(db.rows('chatbot_configs')[0].primary_action_page_id).toBe('page-1')
  })

  it('asks before switching when another page is already the goal', async () => {
    const db = createFakeSupabase({
      action_pages: [page()],
      chatbot_configs: [{ user_id: USER, primary_action_page_id: 'other-page' }],
    })
    const result = await updateActionPageFor(db.client, USER, edit())

    expect(result.primaryGoalPrompt).toBe('switch')
    expect(db.rows('chatbot_configs')[0].primary_action_page_id).toBe('other-page')
  })

  it('clears the goal when the goal page stops being published', async () => {
    const db = createFakeSupabase({
      action_pages: [page({ status: 'published' })],
      chatbot_configs: [{ user_id: USER, primary_action_page_id: 'page-1' }],
    })
    const result = await updateActionPageFor(db.client, USER, edit({ status: 'archived' }))

    expect(result.goalChanged).toBe(true)
    expect(db.rows('chatbot_configs')[0].primary_action_page_id).toBeNull()
  })

  it('normalizes the config against the stored kind, not a caller-supplied one', async () => {
    const db = createFakeSupabase({ action_pages: [page({ kind: 'form' })], chatbot_configs: [] })
    await updateActionPageFor(db.client, USER, edit({ status: 'draft', config: { blocks: [], junk: 1 } }))

    expect(db.rows('action_pages')[0].config).not.toHaveProperty('junk')
  })
})
