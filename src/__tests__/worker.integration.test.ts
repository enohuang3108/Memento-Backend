import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EventRoom } from '../durableObjects/EventRoom'
import worker from '../index'
import { listFolderImages } from '../services/driveFolder'
import { getSystemAccessToken } from '../services/systemTokenManager'
import type { Env } from '../types'
import { encryptId } from '../utils/crypto'
import {
  createEnv,
  createRoom,
  driveFile,
  FakeDrive,
  FakeStorage,
  FOLDER_ID,
  installWorkersGlobals,
  json,
} from './helpers/eventRoomHarness'

const ORIGIN = 'http://localhost:3000'
const PUBLIC_ID = encryptId(FOLDER_ID)

/**
 * 從 Worker 入口打到真正的 EventRoom，只有 Google 是假的
 */
describe('Worker 端到端', () => {
  let drive: FakeDrive
  let env: Env
  let storage: FakeStorage
  let room: EventRoom
  let upload: { permission: () => Response; info: () => Response; uploads: number }

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    drive = new FakeDrive()
    installWorkersGlobals(drive)
    upload = {
      uploads: 0,
      permission: () => json({}),
      info: () => json({ thumbnailLink: 'https://lh3.googleusercontent.com/new=s220' }),
    }
    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      const url = String(input)
      if (url.includes('/upload/drive/')) {
        upload.uploads++
        return json({ id: 'uploaded-file-id-0001' })
      }
      if (url.includes('/permissions')) return upload.permission()
      if (url.includes('uploaded-file-id-0001?')) return upload.info()
      return (drive.fetch as any)(input, init)
    })
    storage = new FakeStorage()
    env = createEnv({ CORS_ALLOWED_ORIGINS: ORIGIN })
    room = createRoom(storage, env)
    env.EVENT_ROOM = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: (request: Request) => room.fetch(request) }),
    } as any
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const evict = () => { room = createRoom(storage, env) }

  async function call(method: string, path: string, options: { body?: any; token?: string } = {}) {
    const isForm = options.body instanceof FormData
    const response = await worker.fetch(
      new Request(`http://api.test${path}`, {
        method,
        headers: {
          Origin: ORIGIN,
          ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        },
        body: isForm ? options.body : options.body && JSON.stringify(options.body),
      }),
      env
    )
    return { status: response.status, headers: response.headers, body: await response.json() as any }
  }

  const create = (theme?: string) =>
    call('POST', '/events', { body: { driveFolderId: FOLDER_ID, theme } })

  function uploadPhoto() {
    const form = new FormData()
    form.append('file', new File(['x'], 'a.png', { type: 'image/png' }) as any)
    form.append('activityId', PUBLIC_ID)
    return call('POST', '/upload', { body: form })
  }

  describe('POST /events', () => {
    it('建立活動，回傳 hostToken 與 driveAccess，不含 driveFolderId', async () => {
      const { status, body } = await create('night-sky')
      expect(status).toBe(201)
      expect(body.event).toMatchObject({ id: PUBLIC_ID, title: '婚禮', theme: 'night-sky' })
      expect(body.hostToken).toMatch(/^[\w-]{43}$/)
      expect(body.driveAccess).toBe('ok')
      expect(JSON.stringify(body)).not.toContain(FOLDER_ID)

      const params = drive.folderCalls[0].searchParams
      expect(params.get('fields')).toBe('name,mimeType,capabilities(canAddChildren)')
      expect(params.get('supportsAllDrives')).toBe('true')
    })

    it('同一個資料夾再貼一次（含 DO 重啟後）拿到同一把 token，theme 不會被蓋掉', async () => {
      const first = await create('night-sky')
      const second = await create('other')
      evict()
      const third = await create()
      for (const again of [second, third]) {
        expect(again.status).toBe(201)
        expect(again.body.hostToken).toBe(first.body.hostToken)
        expect(again.body.event.theme).toBe('night-sky')
      }
    })

    it('Drive 說呼叫太頻繁（也是 403）時照常建立，不怪主辦人沒給權限', async () => {
      drive.folder = {
        status: 403,
        body: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } },
      }
      const { status, body } = await create()
      expect([status, body.driveAccess]).toEqual([201, 'unknown'])
    })

    it.each([403, 404])('Drive 回 %i 時不建立活動', async driveStatus => {
      drive.folder = { status: driveStatus, body: {} }
      const { status, body } = await create()
      expect([status, body.error]).toEqual([422, 'DRIVE_FOLDER_DENIED'])
      expect(storage.data.size).toBe(0)
    })

    it('連結不是資料夾', async () => {
      drive.folder = { status: 200, body: { name: 'a.png', mimeType: 'image/png' } }
      const { status, body } = await create()
      expect([status, body.error]).toEqual([422, 'DRIVE_NOT_A_FOLDER'])
      expect(storage.data.size).toBe(0)
    })

    it('唯讀資料夾照常建立', async () => {
      drive.folder = {
        status: 200,
        body: {
          name: '婚禮',
          mimeType: 'application/vnd.google-apps.folder',
          capabilities: { canAddChildren: false },
        },
      }
      const { status, body } = await create()
      expect([status, body.driveAccess]).toEqual([201, 'readonly'])
    })

    it.each<[string, () => void]>([
      ['5xx', () => { drive.folder = { status: 503, body: {} } }],
      ['逾時', () => { drive.fetch.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError')) }],
      ['系統沒授權', () => { delete env.SYSTEM_GOOGLE_ACCESS_TOKEN }],
    ])('%s 照常建立，driveAccess 是 unknown', async (_name, arrange) => {
      arrange()
      const { status, body } = await create()
      expect([status, body.driveAccess]).toEqual([201, 'unknown'])
      expect(body.hostToken).toBeTruthy()
    })

    it('theme 格式不對就拒絕', async () => {
      const { status, body } = await create('Not Valid')
      expect([status, body.error]).toEqual([400, 'INVALID_THEME'])
    })
  })

  describe('PATCH / DELETE', () => {
    it('DO 重啟後仍用同一把 token 操作', async () => {
      const { body: { hostToken: token } } = await create()
      evict()
      const patched = await call('PATCH', `/events/${PUBLIC_ID}`, { token, body: { theme: 'night-sky' } })
      expect([patched.status, patched.body.event.theme]).toEqual([200, 'night-sky'])

      evict()
      const ended = await call('DELETE', `/events/${PUBLIC_ID}`, { token })
      expect([ended.status, ended.body.event.status]).toEqual([200, 'ended'])
    })

    it('權限錯誤原樣傳回並帶 CORS header', async () => {
      await create()
      for (const method of ['PATCH', 'DELETE']) {
        const missing = await call(method, `/events/${PUBLIC_ID}`)
        expect([missing.status, missing.body.error]).toEqual([401, 'HOST_TOKEN_REQUIRED'])
        const wrong = await call(method, `/events/${PUBLIC_ID}`, { token: 'nope' })
        expect([wrong.status, wrong.body.error]).toEqual([403, 'HOST_TOKEN_INVALID'])
        expect(wrong.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN)
      }
    })
  })

  describe('CORS 與未預期錯誤', () => {
    it('preflight 允許 PATCH', async () => {
      const response = await worker.fetch(
        new Request('http://api.test/events/x', { method: 'OPTIONS', headers: { Origin: ORIGIN } }),
        env
      )
      expect(response.headers.get('Access-Control-Allow-Methods')).toContain('PATCH')
    })

    it('handler 外的例外也回 JSON 並帶 CORS header', async () => {
      env.EVENT_ROOM = { idFromName: () => { throw new Error('binding down') } } as any
      const response = await worker.fetch(
        new Request(`http://api.test/events/${PUBLIC_ID}/ws`, {
          headers: { Origin: ORIGIN, Upgrade: 'websocket' },
        }),
        env
      )
      const { status, headers } = response
      const body = await response.json() as any
      expect([status, body.error]).toEqual([500, 'INTERNAL_ERROR'])
      expect(headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN)
    })
  })

  describe('POST /upload', () => {
    it('DO 剛被回收也能上傳，回應形狀不變', async () => {
      const { status, body } = await uploadPhoto()
      expect(status).toBe(200)
      expect(body).toEqual({
        driveFileId: 'uploaded-file-id-0001',
        thumbnailUrl: 'https://lh3.googleusercontent.com/new=s220',
        fullUrl: 'https://lh3.googleusercontent.com/new=s0',
      })
      const { body: { event } } = await call('GET', `/events/${PUBLIC_ID}`)
      expect(event.photoCount).toBe(1)
    })

    it('已結束的活動在碰 Drive 之前就拒絕', async () => {
      const { body: { hostToken: token } } = await create()
      await call('DELETE', `/events/${PUBLIC_ID}`, { token })
      const { status, headers, body } = await uploadPhoto()
      expect([status, body.error]).toEqual([409, 'EVENT_ENDED'])
      expect(headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN)
      expect(upload.uploads).toBe(0)
    })

    it('太多人同時上傳時回 429 並附上等待時間，不碰 Drive', async () => {
      for (let i = 0; i < 50; i++) await uploadPhoto()
      const { status, headers, body } = await uploadPhoto()
      expect([status, body.error]).toEqual([429, 'RATE_LIMIT_EXCEEDED'])
      expect(body.retryAfter).toBeGreaterThan(0)
      expect(Number(headers.get('Retry-After'))).toBeGreaterThan(0)
      expect(upload.uploads).toBe(50)
    })

    it('設定公開權限或讀回資訊失敗只記 log，不讓上傳失敗', async () => {
      upload.permission = () => json({ error: 'sharing disabled' }, 403)
      upload.info = () => json({}, 500)
      const { status, body } = await uploadPhoto()
      expect(status).toBe(200)
      expect(body.fullUrl).toBe('https://drive.google.com/thumbnail?id=uploaded-file-id-0001&sz=w1920')
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to share'),
        expect.stringContaining('sharing disabled')
      )
    })

    it('格式錯誤回 JSON', async () => {
      const { status, body } = await call('POST', '/upload', { body: { not: 'a form' } })
      expect([status, body.error]).toEqual([400, 'upload_failed'])
    })
  })

  it('OAuth callback 不會把 error 參數當成 HTML', async () => {
    const response = await worker.fetch(
      new Request(`http://api.test/admin/auth/google/callback?error=${encodeURIComponent('<script>alert(1)</script>')}`),
      env
    )
    const html = await response.text()
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
  })

  describe('listFolderImages', () => {
    it('翻頁合併，達到 2000 張上限時標記為不完整', async () => {
      const page = (from: number, count: number, nextPageToken?: string) =>
        json({ files: Array.from({ length: count }, (_, i) => driveFile(from + i)), nextPageToken })

      drive.listing = url => (url.searchParams.get('pageToken') ? page(1000, 5) : page(0, 1000, 'p2'))
      const all = await listFolderImages(FOLDER_ID, 'token')
      expect([all.files.length, all.complete]).toEqual([1005, true])

      drive.listing = () => page(0, 1000, 'more')
      const capped = await listFolderImages(FOLDER_ID, 'token')
      expect([capped.files.length, capped.complete]).toEqual([2000, false])
    })
  })

  describe('token 刷新', () => {
    const expiring = (refreshToken: string) =>
      JSON.stringify({ refreshToken, accessToken: 'old', expiresAt: Date.now(), updatedAt: 0 })

    it('KV 寫入失敗不影響請求，也不會每次都重新刷新；重新授權後不沿用舊 token', async () => {
      let stored = expiring('account-a')
      env.SYSTEM_TOKENS = {
        get: async () => stored,
        put: async () => { throw new Error('KV PUT failed: 429 Too Many Requests') },
      } as any
      const refresh = vi.fn(async () => json({ access_token: 'fresh-a', expires_in: 3600 }))
      vi.stubGlobal('fetch', refresh)

      expect(await getSystemAccessToken(env)).toBe('fresh-a')
      expect(await getSystemAccessToken(env)).toBe('fresh-a')
      expect(refresh).toHaveBeenCalledTimes(1)

      stored = expiring('account-b')
      refresh.mockImplementation(async () => json({ access_token: 'fresh-b', expires_in: 3600 }))
      expect(await getSystemAccessToken(env)).toBe('fresh-b')
    })
  })
})
