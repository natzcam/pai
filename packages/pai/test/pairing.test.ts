import { describe, expect, it } from 'vitest'
import { newToken, readToken } from '../src/pairing.js'

describe('pairing codes', () => {
  it('are 20 characters in groups of four, read forgivingly, with a typo check', () => {
    const token = newToken()
    expect(token).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){4}[0-9A-HJKMNP-TV-Z]{4}$/)
    expect(newToken()).not.toBe(token)
    const p = readToken(token)
    expect(p.token).toBe(token)
    // Case, spaces, dashes, and O/I/L for 0/1 don't matter.
    expect(readToken(` ${token.toLowerCase().replace(/-/g, ' ')} `).topic).toEqual(p.topic)
    expect(readToken(token.replace(/0/g, 'O').replace(/1/g, 'l')).token).toBe(token)
    expect(readToken('0000-0000-0000-0000-0000').auth).not.toEqual(p.auth)
    expect(() => readToken('abc')).toThrow(/not a pai pairing code/)
    expect(() => readToken('UUUU-0000-0000-0000-0000')).toThrow(/not a pai pairing code/)
    // Any one character wrong is caught.
    const raw = token.replace(/-/g, '')
    for (let i = 0; i < raw.length; i++) {
      const wrong = raw.slice(0, i) + (raw[i] === 'A' ? 'B' : 'A') + raw.slice(i + 1)
      expect(() => readToken(wrong)).toThrow(/typo/)
    }
  })
})
