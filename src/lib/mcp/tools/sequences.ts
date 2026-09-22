import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { fetchStageSequence } from '@/app/(app)/dashboard/projects/_lib/queries'
import { SequenceInput } from '@/app/(app)/dashboard/projects/_lib/schemas'
import {
  applyStageSequenceEnrolment,
  assertStageOwnedBy,
  writeStageSequence,
} from '@/lib/projects/sequences/save'
import { defineTool } from '../define-tool'
import { jsonResult, McpToolError, type McpContext } from '../context'

const STEP_TEXT_MAX = 1000
const MAX_STEPS = 10
const MAX_DELAY_MINUTES = 525_600

export function registerSequenceTools(server: McpServer, ctx: McpContext): void {
  defineTool(server, ctx, {
    name: 'get_stage_sequence',
    title: 'Get a stage follow-up sequence',
    description:
      'The follow-up sequence attached to one project stage: whether it is on, the stage-wide AI guidance and do/don\'t rules, and each timed step. Every project that enters the stage runs this sequence until the customer replies. Read-only.',
    input: { stage_id: z.string().uuid() },
    annotations: { readOnlyHint: true },
  }, async ({ stage_id }) => {
    await assertStageOwnedBy(ctx.admin, ctx.userId, stage_id)
    return jsonResult({ sequence: await fetchStageSequence(ctx.admin, ctx.userId, stage_id) })
  })

  defineTool(server, ctx, {
    name: 'save_stage_sequence',
    title: 'Save a stage follow-up sequence',
    description:
      'Write the follow-up sequence for a project stage. Steps REPLACE the existing ones in the order given, each firing delay_minutes after the previous touch. Keep instructions generic: they apply to every card in the stage, so customer-specific facts belong in that project\'s ai_instructions (put them there with update_project) — a name or detail typed here leaks into everyone\'s follow-up. manual_message is sent verbatim with no AI; leave it empty to have the step drafted from the chatbot brain, this stage\'s guidance and the project\'s own facts. Saving enrols the cards already sitting in the stage, or cancels their in-flight runs when you turn the sequence off.',
    scope: 'projects',
    input: {
      stage_id: z.string().uuid(),
      enabled: z.boolean().default(true),
      stage_instructions: z.string().trim().max(STEP_TEXT_MAX).nullable().optional()
        .describe('How to communicate while a card sits in this stage. Stage-wide, layered on the chatbot brain.'),
      do_rules: z.array(z.string().trim().min(1).max(STEP_TEXT_MAX)).max(20).default([]),
      dont_rules: z.array(z.string().trim().min(1).max(STEP_TEXT_MAX)).max(20).default([]),
      steps: z
        .array(
          z.object({
            delay_minutes: z.number().int().min(0).max(MAX_DELAY_MINUTES)
              .describe('Wait after the previous touch (or after entering the stage for the first step).'),
            enabled: z.boolean().default(true),
            instruction: z.string().trim().min(1).max(STEP_TEXT_MAX)
              .describe('The goal of this touch, e.g. "check if they still need the quote".'),
            manual_message: z.string().trim().max(STEP_TEXT_MAX).nullable().optional()
              .describe('Sent verbatim, no AI. Leave empty for a drafted message.'),
            fallback_message: z.string().trim().max(STEP_TEXT_MAX).nullable().optional()
              .describe('Sent when drafting fails, so a touch is never silently dropped.'),
            media_asset_ids: z.array(z.string().uuid()).max(3).default([]),
          }),
        )
        .max(MAX_STEPS),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  }, async (args) => {
    const parsed = SequenceInput.safeParse({
      ...args,
      steps: args.steps.map((s) => ({ ...s, channel: 'messenger' as const })),
    })
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new McpToolError(`${issue.path.join('.') || 'input'}: ${issue.message}`)
    }

    await assertStageOwnedBy(ctx.admin, ctx.userId, parsed.data.stage_id)
    await writeStageSequence(ctx.admin, ctx.userId, parsed.data)
    const seeded = await applyStageSequenceEnrolment(ctx.admin, ctx.userId, parsed.data)

    return jsonResult({
      sequence: await fetchStageSequence(ctx.admin, ctx.userId, parsed.data.stage_id),
      enrolled_projects: seeded,
    })
  })
}
