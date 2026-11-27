# Training the bot over MCP

Connect Claude (claude.ai, Claude Desktop, Cursor…) to `https://<app>/api/mcp` and sign in
(Settings → API keys shows the snippet). Every setting the chatbot runs on can then be
read and changed from the chat.

## The loop

1. `get_bot_overview` — the whole bot in one call, plus a `gaps` list (no goal page, no
   FAQs, stages without signals, media without descriptions, unindexed sources…).
2. Change one thing (tools below).
3. `test_chatbot_reply` with a realistic customer message (and earlier turns, or a
   `campaign_id` / `step_id`) — returns the reply, the knowledge it used and the media it
   would attach. Nothing is sent and no lead is touched.
4. Adjust and repeat.

## What each area controls

| Area | Tools | Scope |
|---|---|---|
| Personality & rules | `get_chatbot_settings`, `update_chatbot_settings`, `list_personality_templates` | chatbot |
| Goal | `set_primary_action_page`, `get_recommendation_rules`, `set_recommendation_rules` | chatbot |
| Flow: lead pipeline | `list_lead_stages`, `save_lead_stage`, `reorder_lead_stages`, `list_lead_fields`, `save_lead_field` | chatbot |
| Flow: campaign scripts | `list_campaigns`, `get_campaign`, `save_campaign`, `save_funnel_step`, `reorder_funnel_steps` | chatbot |
| Knowledge | `create/update_knowledge_document`, `create/update_faq`, `search_knowledge`, categories, `save_product` | knowledge |
| Payments | `list_payment_methods`, `save_payment_method` | knowledge |
| Media | `list_media`, `update_media_asset` (description = how the bot matches it; `auto_send`) | knowledge |
| Action pages | `create_action_page`, `update_action_page(_config)`, `describe_action_page_kind` | pages |
| Follow-ups | `get/update_followup_settings`, `get/save_stage_sequence` | chatbot / projects |
| Sandbox | `test_chatbot_reply` (rate-limited, metered like the dashboard Test Chat) | chatbot |

How the flow fits together:

- **Lead stages** are the pipeline the classifier moves a lead through. `entry_signals` /
  `exit_signals` are plain-language cues ("asks for the price", "sent proof of payment");
  `required_fields` are lead-field keys the bot collects before the lead may leave; `kind`
  drives analytics, so set it.
- **Campaigns** are scripts for a slice of leads (enabled + active ones are assigned by
  weight). Their do/don't rules are always added to the chatbot's; `personality_mode:
  custom` also swaps the persona. Each **funnel step** has questions (`requirements`, each
  written to a lead field), rules, an instruction, the page to send and the next step.
- **Recommendation rules** say when the bot may recommend a given action page.

## Deliberately not exposed

Deletes (archive / disable / unpublish instead), file uploads (upload in the dashboard,
then describe the item with `update_media_asset`), saved-message authoring, workflows, and
the per-chat bot mode. `test_chatbot_reply` runs the single-reply path; live chats also
decide stage moves and which action page to send in the same call.
