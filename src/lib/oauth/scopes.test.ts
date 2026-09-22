import { describe, expect, it } from 'vitest'
import { API_KEY_SCOPES } from '@/lib/api-keys/resolve'
import { resolveRequestedScopes } from './scopes'

describe('resolveRequestedScopes', () => {
  it('grants everything when no scope is requested', () => {
    expect(resolveRequestedScopes(undefined)).toEqual([...API_KEY_SCOPES])
    expect(resolveRequestedScopes('')).toEqual([...API_KEY_SCOPES])
  })

  it('narrows to the requested subset in canonical order', () => {
    expect(resolveRequestedScopes('projects read')).toEqual(['read', 'projects'])
  })

  it('returns null for an unknown scope', () => {
    expect(resolveRequestedScopes('read admin')).toBeNull()
  })

  it('grants the capability scopes the MCP write tools require', () => {
    expect(resolveRequestedScopes('knowledge chatbot pages')).toEqual([
      'knowledge',
      'chatbot',
      'pages',
    ])
  })
})
