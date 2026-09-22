-- MCP capability scopes: knowledge, chatbot, pages.
--
-- The MCP server grew write tools for the knowledge base, the chatbot's brain
-- (persona / instructions / rules / settings) and action pages. Each is gated
-- by its own scope so a narrow key stays narrow.
--
-- Grants that already carry the full legacy set {read,send,projects} were
-- issued as "everything this account can do", so they are widened in place —
-- otherwise every connected client would have to be re-authorized to see the
-- new tools. Narrower grants (a subset of the legacy set) are left untouched.
-- Idempotent: re-running only re-applies the same array value.

alter table public.api_keys
  alter column scopes set default '{read,send,projects,knowledge,chatbot,pages}';

update public.api_keys
set scopes = '{read,send,projects,knowledge,chatbot,pages}'
where revoked_at is null
  and scopes @> '{read,send,projects}';

update public.oauth_tokens
set scopes = '{read,send,projects,knowledge,chatbot,pages}'
where revoked_at is null
  and scopes @> '{read,send,projects}';
