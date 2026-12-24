import { describe, expect, it } from 'vitest'
import { generateHostToken, parseBearerToken, tokensMatch } from '../utils/hostToken'
import { escapeHtml } from '../utils/html'
import { isGooglePhotoUrl } from '../utils/photoUrl'
import { isValidTheme } from '../utils/theme'

describe('isGooglePhotoUrl', () => {
  it.each([
    'https://googleusercontent.com/a',
    'https://lh3.googleusercontent.com/a=s0',
    'https://drive.google.com/thumbnail?id=1',
    'https://lh3.google.com/a',
  ])('接受 %s', url => expect(isGooglePhotoUrl(url)).toBe(true))

  it.each([
    'http://drive.google.com/a',
    'https://evilgoogleusercontent.com/a',
    'https://drive.google.com.evil.example/a',
    'https://drive.google.com@evil.example/a',
    'https://evil.example/?u=drive.google.com',
    'https://google.com/a',
    'javascript:alert(1)//drive.google.com',
    'not a url',
    undefined,
    { toString: () => 'https://drive.google.com/a' },
  ])('拒絕 %s', url => expect(isGooglePhotoUrl(url)).toBe(false))
})

describe('hostToken', () => {
  it('每次產生不同的 token', () => {
    const [a, b] = [generateHostToken(), generateHostToken()]
    expect(a).toMatch(/^[\w-]{43}$/)
    expect(a).not.toBe(b)
  })

  it('只有完全相同才算符合', async () => {
    expect(await tokensMatch('secret', 'secret')).toBe(true)
    expect(await tokensMatch('secret', 'secreT')).toBe(false)
    expect(await tokensMatch('secret', 'secret-longer')).toBe(false)
  })

  it('解析 Authorization header', () => {
    expect(parseBearerToken('Bearer abc')).toBe('abc')
    expect(parseBearerToken('Basic abc')).toBeNull()
    expect(parseBearerToken('Bearer ')).toBeNull()
    expect(parseBearerToken(null)).toBeNull()
  })
})

describe('isValidTheme', () => {
  it('只收小寫英數與連字號，1 到 32 字', () => {
    expect(isValidTheme('night-sky-2')).toBe(true)
    for (const theme of ['', 'Night', 'a b', 'a'.repeat(33), 'night\n', 5, null]) {
      expect(isValidTheme(theme)).toBe(false)
    }
  })
})

describe('escapeHtml', () => {
  it('跳脫所有能離開文字或屬性的字元', () => {
    expect(escapeHtml(`<a href="x" id='y'>&`)).toBe(
      '&lt;a href=&quot;x&quot; id=&#39;y&#39;&gt;&amp;'
    )
  })
})
