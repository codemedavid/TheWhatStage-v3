import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
  fetchActionPage,
  fetchActionPages,
  fetchSubmissions,
  type ActionPageRow,
} from '@/app/(app)/dashboard/action-pages/_lib/queries'
import { UpdateActionPageInput } from '@/app/(app)/dashboard/action-pages/_lib/schemas'
import { ACTION_PAGE_KINDS, KIND_REGISTRY, type ActionPageKind } from '@/lib/action-pages/kinds'
import { actionPageConfigJsonSchema } from '@/lib/action-pages/config-schemas'
import { createActionPageFor, updateActionPageFor } from '@/lib/action-pages/mutations'
import { publicActionPageUrl } from '@/lib/action-pages/urls'
import { defineTool } from '../define-tool'
import { jsonResult, McpToolError, type McpContext } from '../context'

const SUBMISSIONS_MAX = 200

// The public URL needs NEXT_PUBLIC_APP_URL; a deployment missing it should
// still be able to read and edit pages.
function safePublicUrl(slug: string): string | null {
  try {
    return publicActionPageUrl(slug)
  } catch {
    return null
  }
}

// The signing secret is a server-side credential; it never leaves the app.
function presentPage(page: ActionPageRow) {
  const { signing_secret: _s, ...rest } = page
  void _s
  return { ...rest, public_url: safePublicUrl(page.slug) }
}

async function loadPageOrThrow(ctx: McpContext, pageId: string): Promise<ActionPageRow> {
  const page = await fetchActionPage(ctx.admin, ctx.userId, pageId)
  if (!page) throw new McpToolError('Action page not found.')
  return page
}

export function registerActionPageTools(server: McpServer, ctx: McpContext): void {
  defineTool(server, ctx, {
    name: 'list_all_action_pages',
    title: 'List every action page',
    description:
      'Every action page including drafts and archived ones, with kind, status and submission count. Use this when editing (list_action_pages only shows the published ones a bot can send). Read-only.',
    input: {},
    annotations: { readOnlyHint: true },
  }, async () => jsonResult({ action_pages: await fetchActionPages(ctx.admin, ctx.userId) }))

  defineTool(server, ctx, {
    name: 'get_action_page',
    title: 'Get action page',
    description:
      'One action page in full: its kind-specific config (the actual page content), pipeline rules, Messenger CTA label, bot send instructions, notification echo, status and public URL. Read this before editing anything. Read-only.',
    input: { action_page_id: z.string().uuid() },
    annotations: { readOnlyHint: true },
  }, async ({ action_page_id }) =>
    jsonResult({ action_page: presentPage(await loadPageOrThrow(ctx, action_page_id)) }))

  defineTool(server, ctx, {
    name: 'describe_action_page_kind',
    title: 'Describe an action page kind',
    description:
      'What a kind of action page is for and the exact shape of its config: the starter config it is created with, plus its defaults for the Messenger CTA, the post-submission echo and the "send when" instructions. Ask for one kind to also get the JSON Schema of its config — read that before calling update_action_page_config so the config you write validates. Read-only.',
    input: {
      kind: z.enum(ACTION_PAGE_KINDS).optional()
        .describe('Omit for a summary of every kind; pass one to also get its config JSON Schema.'),
    },
    annotations: { readOnlyHint: true },
  }, async ({ kind }) => {
    const kinds = (kind ? [kind] : ACTION_PAGE_KINDS) as readonly ActionPageKind[]
    return jsonResult({
      kinds: kinds.map((k) => {
        const meta = KIND_REGISTRY[k]
        return {
          kind: k,
          label: meta.label,
          blurb: meta.blurb,
          supports_embed: meta.supportsEmbed,
          supports_followups: !!meta.supportsFollowups,
          default_status_on_create: meta.defaultStatusOnCreate,
          default_cta_label: meta.defaultCtaLabel,
          default_notification_text: meta.defaultNotificationText,
          default_bot_send_instructions: meta.defaultBotSendInstructions,
          default_pipeline_rules: meta.defaultPipelineRules,
          starter_config: meta.defaultConfig,
          // Only when one kind was asked for: five schemas at once is a lot of
          // context for what is usually an orientation call.
          ...(kind ? { config_schema: actionPageConfigJsonSchema(k) } : {}),
        }
      }),
    })
  })

  defineTool(server, ctx, {
    name: 'create_action_page',
    title: 'Create action page',
    description:
      'Create an action page of one kind (form, booking, qualification, sales, catalog, realestate), seeded with that kind\'s starter config, pipeline rule, CTA label and echo text. Most kinds are published on create; fill the content with update_action_page_config next. Returns the new page including its public URL.',
    scope: 'pages',
    input: {
      kind: z.enum(ACTION_PAGE_KINDS),
      title: z.string().trim().min(1).max(120),
      description: z.string().trim().max(2000).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  }, async ({ kind, title, description }) => {
    const created = await createActionPageFor(ctx.admin, ctx.userId, {
      kind,
      title,
      description: description ?? null,
    })
    return jsonResult({ action_page: presentPage(await loadPageOrThrow(ctx, created.id)) })
  })

  defineTool(server, ctx, {
    name: 'update_action_page',
    title: 'Update action page settings',
    description:
      'Change a page\'s settings: title, description, slug (its public URL), status (draft / published / archived), Messenger CTA label, the "send when" instructions the bot follows, the echo sent after a submission, the CAPI event, and the pipeline rules that move a lead when an outcome fires. Only the fields you pass change. Use update_action_page_config for the page content itself.',
    scope: 'pages',
    input: {
      action_page_id: z.string().uuid(),
      title: z.string().trim().min(1).max(120).optional(),
      description: z.string().trim().max(2000).nullable().optional(),
      slug: z.string().trim().toLowerCase().min(3).max(80).optional()
        .describe('Lowercase letters, digits and dashes. Changing it changes the public URL.'),
      status: z.enum(['draft', 'published', 'archived']).optional(),
      cta_label: z.string().trim().min(1).max(50).nullable().optional(),
      bot_send_instructions: z.string().trim().max(2000).nullable().optional(),
      notification_text: z.string().trim().max(640).nullable().optional()
        .describe('Messenger echo after a successful submission. Supports {{fb.name}}-style placeholders.'),
      echo_payment_proof: z.boolean().optional(),
      capi_event_name_override: z.string().nullable().optional(),
      pipeline_rules: z
        .array(
          z.object({
            outcome: z.string().trim().min(1).max(40),
            to_stage_id: z.string().uuid().nullable(),
            reason: z.string().max(200).optional(),
            notify_text: z.string().max(640).optional(),
          }),
        )
        .max(20)
        .optional()
        .describe('Replaces the whole list. to_stage_id is a project stage id from list_project_stages.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async (args) => {
    const page = await loadPageOrThrow(ctx, args.action_page_id)
    const notification =
      args.notification_text !== undefined || args.echo_payment_proof !== undefined
        ? {
            text: args.notification_text ?? page.notification_template?.text,
            echo_payment_proof: args.echo_payment_proof ?? page.notification_template?.echo_payment_proof,
          }
        : page.notification_template

    const merged = {
      id: page.id,
      title: args.title ?? page.title,
      description: args.description !== undefined ? args.description : page.description,
      slug: args.slug ?? page.slug,
      status: args.status ?? page.status,
      pipeline_rules: args.pipeline_rules ?? page.pipeline_rules,
      capi_event_name_override:
        args.capi_event_name_override !== undefined
          ? args.capi_event_name_override
          : page.capi_event_name_override,
      notification_template: notification ?? null,
      cta_label: args.cta_label !== undefined ? args.cta_label : page.cta_label,
      bot_send_instructions:
        args.bot_send_instructions !== undefined ? args.bot_send_instructions : page.bot_send_instructions,
    }
    const parsed = UpdateActionPageInput.safeParse(merged)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new McpToolError(`${issue.path.join('.') || 'input'}: ${issue.message}`)
    }

    const result = await updateActionPageFor(ctx.admin, ctx.userId, parsed.data)
    return jsonResult({
      action_page: presentPage(await loadPageOrThrow(ctx, page.id)),
      chatbot_goal: goalNote(result.primaryGoalPrompt, result.goalChanged),
    })
  })

  defineTool(server, ctx, {
    name: 'update_action_page_config',
    title: 'Update action page content',
    description:
      'Replace the page content — the kind-specific config: form blocks, booking availability, quiz questions and scoring, sales copy and pricing, property listings. Get the current config with get_action_page and the expected shape with describe_action_page_kind, then send the WHOLE config back (it replaces, not merges). Unknown or invalid fields are stripped by the kind\'s parser rather than rejected, so re-read the page afterwards to see what was stored. Product and property pages also re-sync into the chatbot\'s knowledge.',
    scope: 'pages',
    input: {
      action_page_id: z.string().uuid(),
      config: z.record(z.string(), z.unknown()),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ action_page_id, config }) => {
    const page = await loadPageOrThrow(ctx, action_page_id)
    const parsed = UpdateActionPageInput.safeParse({
      id: page.id,
      title: page.title,
      description: page.description,
      slug: page.slug,
      status: page.status,
      pipeline_rules: page.pipeline_rules,
      capi_event_name_override: page.capi_event_name_override,
      notification_template: page.notification_template,
      cta_label: page.cta_label,
      bot_send_instructions: page.bot_send_instructions,
      config,
    })
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new McpToolError(`${issue.path.join('.') || 'config'}: ${issue.message}`)
    }
    await updateActionPageFor(ctx.admin, ctx.userId, parsed.data)
    const saved = await loadPageOrThrow(ctx, page.id)
    return jsonResult({ kind: saved.kind, config: saved.config })
  })

  defineTool(server, ctx, {
    name: 'list_action_page_submissions',
    title: 'List action page submissions',
    description:
      'What customers actually submitted on one action page, newest first, with the lead behind each submission and the outcome that fired. Read-only.',
    input: {
      action_page_id: z.string().uuid(),
      limit: z.number().int().min(1).max(SUBMISSIONS_MAX).default(50),
    },
    annotations: { readOnlyHint: true },
  }, async ({ action_page_id, limit }) => {
    await loadPageOrThrow(ctx, action_page_id)
    return jsonResult({ submissions: await fetchSubmissions(ctx.admin, ctx.userId, action_page_id, limit) })
  })
}

function goalNote(prompt: 'offer' | 'switch' | null, changed: boolean): string {
  if (changed) return 'This page is now the chatbot\'s primary goal.'
  if (prompt === 'switch') {
    return 'Another page is currently the chatbot goal. Call set_primary_action_page to switch.'
  }
  if (prompt === 'offer') {
    return 'No chatbot goal is set. Call set_primary_action_page if this page should be it.'
  }
  return 'Unchanged.'
}
