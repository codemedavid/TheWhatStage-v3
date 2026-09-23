import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { McpContext } from './context'
import { registerLeadTools } from './tools/leads'
import { registerConversationTools } from './tools/conversation'
import { registerMessagingTools } from './tools/messaging'
import { registerProjectTools } from './tools/projects'
import { registerKnowledgeTools } from './tools/knowledge'
import { registerChatbotTools } from './tools/chatbot'
import { registerActionPageTools } from './tools/action-pages'
import { registerBusinessTools } from './tools/business'
import { registerSequenceTools } from './tools/sequences'

export const MCP_SERVER_NAME = 'whatstage'
export const MCP_SERVER_VERSION = '2.0.0'

const INSTRUCTIONS = `WhatStage is a Messenger CRM with an AI chatbot that talks to the business's customers on their Facebook Page.
Leads are those customers; projects are deals/jobs attached to a lead and tracked on kanban boards (workspaces with stages).

Working a conversation: search_leads → get_lead / get_conversation → get_message_attachment for any image or file you need to see → send_message to reply as the human operator (or list_saved_messages → send_saved_message to send one of the operator's pre-written replies, with its buttons and cards, when one fits) → create_project / move_project to track the deal. Sending a message pauses the AI chatbot on that thread for the business's takeover window, and Meta only allows operator replies within 7 days of the customer's last message.

Building the bot itself:
- Knowledge — create_knowledge_document (long-form material) and create_faq (short exact answers) feed the retriever; search_knowledge shows what the bot would actually find for a question, so use it to check your work. save_product adds something it can recommend.
- Brain — get_chatbot_settings / update_chatbot_settings hold the persona, instructions, do/don't rules and reply shaping. Patch only the fields you mean to change.
- Action pages — create_action_page then update_action_page_config build the form, booking page, quiz, sales page or listing the bot sends; set_primary_action_page makes one the goal every conversation drives toward.
- Follow-ups — update_followup_settings is the silent nudge schedule for quiet leads; save_stage_sequence is the per-stage sequence that runs while a deal sits in a project stage. Stage text is shared by every card in that stage, so per-customer facts belong on the project (update_project's ai_instructions), never in the stage step.

Prefer reading the current value before writing: most update tools replace lists wholesale.`

// One server per request: the route is stateless and the tools close over the
// authenticated tenant, so nothing is shared between API keys.
export function createWhatStageMcpServer(ctx: McpContext): McpServer {
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    { instructions: INSTRUCTIONS },
  )
  registerLeadTools(server, ctx)
  registerConversationTools(server, ctx)
  registerMessagingTools(server, ctx)
  registerProjectTools(server, ctx)
  registerSequenceTools(server, ctx)
  registerKnowledgeTools(server, ctx)
  registerBusinessTools(server, ctx)
  registerChatbotTools(server, ctx)
  registerActionPageTools(server, ctx)
  return server
}
