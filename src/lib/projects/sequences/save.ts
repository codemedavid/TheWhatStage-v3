// Per-stage follow-up sequence writes, shared by the projects dashboard and
// the MCP server.
//
// Saving is two phases: the config (always persisted) and the enrolment
// side-effect (best effort). A failure to enrol existing cards must never
// discard a sequence the operator just wrote.

import type { SupabaseClient } from '@supabase/supabase-js'
import type { SequenceInput } from '@/app/(app)/dashboard/projects/_lib/schemas'
import { cancelStageSequenceRuns, clearStageRunDrafts, seedStageProjectsImmediate } from './seed'

/** Reject stage ids the caller does not own before any service-role write. */
export async function assertStageOwnedBy(
  supabase: SupabaseClient,
  userId: string,
  stageId: string,
): Promise<void> {
  const { data, error } = await supabase
    .from('project_stages')
    .select('id')
    .eq('id', stageId)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  if (!data) throw new Error('Stage not found')
}

/** Upsert the sequence config and fully replace its steps. */
export async function writeStageSequence(
  supabase: SupabaseClient,
  userId: string,
  input: SequenceInput,
): Promise<{ sequenceId: string }> {
  const { data: seq, error: seqErr } = await supabase
    .from('project_stage_sequences')
    .upsert(
      {
        user_id: userId,
        stage_id: input.stage_id,
        enabled: input.enabled,
        stage_instructions: input.stage_instructions?.trim() || null,
        do_rules: input.do_rules,
        dont_rules: input.dont_rules,
      },
      { onConflict: 'stage_id' },
    )
    .select('id')
    .single<{ id: string }>()
  if (seqErr || !seq) throw new Error(seqErr?.message ?? 'Could not save the sequence.')

  const { error: delErr } = await supabase
    .from('project_stage_sequence_steps')
    .delete()
    .eq('sequence_id', seq.id)
  if (delErr) throw delErr

  if (input.steps.length > 0) {
    const { error: insErr } = await supabase.from('project_stage_sequence_steps').insert(
      input.steps.map((s, position) => ({
        user_id: userId,
        sequence_id: seq.id,
        position,
        delay_minutes: s.delay_minutes,
        instruction: s.instruction,
        manual_message: s.manual_message?.trim() || null,
        fallback_message: s.fallback_message?.trim() || null,
        channel: s.channel,
        enabled: s.enabled,
        media_asset_ids: s.media_asset_ids,
      })),
    )
    if (insErr) throw insErr
  }
  return { sequenceId: seq.id }
}

/**
 * Enrol (or unenrol) the projects already sitting in the stage. Uses the
 * service-role client, matching the cron/worker path. Best effort: returns how
 * many cards were newly enrolled, 0 when the side-effect failed.
 */
export async function applyStageSequenceEnrolment(
  admin: SupabaseClient,
  userId: string,
  input: SequenceInput,
): Promise<number> {
  try {
    // An all-disabled sequence sends nothing, so treat it like "off".
    const hasEnabledStep = input.steps.some((s) => s.enabled)
    if (input.enabled && hasEnabledStep) {
      // Steps were just replaced, so in-flight runs cache drafts keyed by the
      // OLD ordinals — invalidate them before (re-)seeding.
      await clearStageRunDrafts(admin, userId, input.stage_id)
      return await seedStageProjectsImmediate(admin, { userId, stageId: input.stage_id })
    }
    await cancelStageSequenceRuns(admin, userId, input.stage_id, 'stage sequence disabled')
    return 0
  } catch (e) {
    console.error('[stage-sequence] enrollment side-effect failed (config still saved)', e)
    return 0
  }
}
