import { describe, expect, it } from 'vitest'
import { buildDocumentBody } from './document-body'

describe('buildDocumentBody', () => {
  it('fills all three body columns from one markdown source', () => {
    const body = buildDocumentBody('# Hours\n\nWe open at **9am**.\n\n- Mon\n- Tue')
    expect(body.html).toBe('<h1>Hours</h1><p>We open at <strong>9am</strong>.</p><ul><li><p>Mon</p></li><li><p>Tue</p></li></ul>')
    expect(body.text).toBe('Hours\nWe open at 9am.\nMon\nTue')
    expect(body.json.type).toBe('doc')
  })

  it('escapes HTML so document text can never inject markup', () => {
    const body = buildDocumentBody('Use <script>alert(1)</script> carefully')
    expect(body.html).toContain('&lt;script&gt;')
    expect(body.html).not.toContain('<script>')
  })

  it('renders links with a safe rel', () => {
    const body = buildDocumentBody('[site](https://example.com)')
    expect(body.html).toBe('<p><a href="https://example.com" rel="noopener noreferrer nofollow">site</a></p>')
  })
})
