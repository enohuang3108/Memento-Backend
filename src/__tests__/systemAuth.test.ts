import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getSystemTokenStatus,
  handleSystemAuthCallback,
  initiateSystemAuth,
} from '../handlers/systemAuth'
import type { Env } from '../types'

const ORIGIN = 'https://api.test'
const CURRENT = JSON.stringify({ accessToken: 'current', refreshToken: 'current-refresh' })

let stored: string
let env: Env
let account: string
let tokenResponse: Record<string, unknown>
let calls: string[]
const originalFetch = globalThis.fetch

beforeEach(() => {
  stored = CURRENT
  account = 'system@example.com'
  tokenResponse = { access_token: 'new', refresh_token: 'new-refresh', expires_in: 3600 }
  calls = []
  env = {
    GOOGLE_CLIENT_ID: 'id',
    GOOGLE_CLIENT_SECRET: 'secret',
    SYSTEM_GOOGLE_EMAIL: 'system@example.com',
    SYSTEM_TOKENS: { put: async (_key: string, value: string) => void (stored = value) },
  } as unknown as Env
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    calls.push(url)
    if (url.includes('/token')) return Response.json(tokenResponse)
    if (url.includes('/about')) return Response.json({ user: { emailAddress: account } })
    throw new Error(`沒有預期的請求：${url}`)
  }) as typeof fetch
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  globalThis.fetch = originalFetch
  vi.restoreAllMocks()
})

async function start() {
  const response = await initiateSystemAuth(new Request(`${ORIGIN}/admin/auth/google`), env)
  const cookie = response.headers.get('Set-Cookie') ?? ''
  const state = new URL(response.headers.get('Location') ?? '').searchParams.get('state') ?? ''
  return { response, cookie, state }
}

const callback = (state: string | null, cookie?: string) =>
  handleSystemAuthCallback(
    new Request(
      `${ORIGIN}/admin/auth/google/callback?code=abc${state === null ? '' : `&state=${state}`}`,
      { headers: cookie ? { Cookie: cookie.split(';')[0] } : {} }
    ),
    env
  )

describe('系統授權', () => {
  it('開始時導向 Google，並把一次性驗證碼存在只有伺服器讀得到的 cookie', async () => {
    const first = await start()
    expect(first.response.status).toBe(302)
    expect(first.response.headers.get('Location')).toContain('https://accounts.google.com/')
    expect(first.cookie).toMatch(/HttpOnly; SameSite=Lax;.*; Secure$/)
    expect(first.cookie).toContain(`=${first.state};`)
    expect((await start()).state).not.toBe(first.state)
  })

  it('系統帳號登入後更新授權，驗證碼作廢', async () => {
    const { state, cookie } = await start()
    const response = await callback(state, cookie)
    expect(response.status).toBe(200)
    expect(JSON.parse(stored)).toMatchObject({ accessToken: 'new', refreshToken: 'new-refresh' })
    expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0')
  })

  it('大小寫不同也算同一個帳號', async () => {
    account = 'System@Example.com'
    const { state, cookie } = await start()
    expect((await callback(state, cookie)).status).toBe(200)
  })

  it('別的帳號登入：拒絕，現有授權不變', async () => {
    account = 'attacker@example.com'
    const { state, cookie } = await start()
    const response = await callback(state, cookie)
    expect(response.status).toBe(403)
    expect(stored).toBe(CURRENT)
    expect(await response.text()).not.toContain('system@example.com')
  })

  it('Google 沒說是哪個帳號時也拒絕', async () => {
    account = ''
    const { state, cookie } = await start()
    expect((await callback(state, cookie)).status).toBe(403)
    expect(stored).toBe(CURRENT)
  })

  it('沒有設定系統帳號就一律不收', async () => {
    env.SYSTEM_GOOGLE_EMAIL = undefined
    const { state, cookie } = await start()
    expect((await callback(state, cookie)).status).toBe(500)
    expect(stored).toBe(CURRENT)
  })

  it('驗證碼不符、缺少、或不是這個瀏覽器開始的：不向 Google 換 token', async () => {
    const { state, cookie } = await start()
    for (const [given, sent] of [
      ['attacker-chosen', cookie],
      [null, cookie],
      [state, undefined],
      ['', 'memento_oauth_state='],
    ] as const) {
      expect((await callback(given, sent)).status).toBe(400)
    }
    expect(calls).toEqual([])
    expect(stored).toBe(CURRENT)
  })

  it('沒拿到長期授權時不覆蓋現有的', async () => {
    tokenResponse = { access_token: 'new', expires_in: 3600 }
    const { state, cookie } = await start()
    expect((await callback(state, cookie)).status).toBe(502)
    expect(stored).toBe(CURRENT)
  })
})

describe('授權狀態', () => {
  const status = async (tokens: object | null) => {
    env.SYSTEM_TOKENS = {
      get: async () => tokens && JSON.stringify(tokens),
      put: async () => {},
    } as any
    return (await getSystemTokenStatus(env)).text()
  }
  const expired = { accessToken: 'old', refreshToken: 'r', expiresAt: 1, updatedAt: 1 }

  it('能用就回 ok，而且不透露到期時間等細節', async () => {
    expect(await status({ ...expired, expiresAt: Date.now() + 3600_000 })).toBe('{"status":"ok"}')
    expect(await status({ ...expired, updatedAt: 2 })).toBe('{"status":"ok"}')
  })

  it('沒授權過、或被 Google 撤銷，都要回 needs_auth', async () => {
    expect(await status(null)).toBe('{"status":"needs_auth"}')
    globalThis.fetch = (async () =>
      Response.json({ error: 'invalid_grant' }, { status: 400 })) as typeof fetch
    expect(await status({ ...expired, updatedAt: 3 })).toBe('{"status":"needs_auth"}')
  })
})
