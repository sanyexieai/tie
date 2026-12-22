import { describe, expect, it } from 'vitest'
import { parseInviteToken, shareWebLink } from './collab'

describe('share web link', () => {
  const token = 'a'.repeat(32)

  it('builds a browser url and still accepts it as an invite', () => {
    expect(shareWebLink('https://3ye.co:32810/', token)).toBe(`https://3ye.co:32810/s/${token}`)
    expect(parseInviteToken(`https://3ye.co:32810/s/${token}`)).toBe(token)
    expect(parseInviteToken(`#/invite/${token}`)).toBe(token)
    expect(parseInviteToken(token)).toBe(token)
  })
})