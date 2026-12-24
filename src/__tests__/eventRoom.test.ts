import { DAILY_LIMIT } from '../utils/uploadQuota'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  advance,
  connect,
  createRoom,
  driveFile,
  FakeDrive,
  FakeStorage,
  fileId,
  flush,
  FOLDER_ID,
  initRoom,
  installWorkersGlobals,
  join,
  json,
  roomRequest,
} from './helpers/eventRoomHarness'

const SECOND = 1000
const MINUTE = 60 * SECOND

describe('EventRoom', () => {
  let drive: FakeDrive
  let storage: FakeStorage

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 5, 1) })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    drive = new FakeDrive()
    storage = new FakeStorage()
    installWorkersGlobals(drive)
  })

  afterEach(async () => {
    // 先讓背景同步跑完再拆 stub
    await flush()
    vi.restoreAllMocks()
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const photoIds = (photos: { id: string }[]) => photos.map(photo => photo.id)
  const notify = (room: ReturnType<typeof createRoom>, n: number) =>
    roomRequest(room, 'POST', '/notify-photo', {
      body: {
        driveFileId: fileId(n),
        thumbnailUrl: 'https://lh3.googleusercontent.com/x=s220',
        fullUrl: 'https://lh3.googleusercontent.com/x=s0',
      },
    })

  describe('join', () => {
    it('display 拿得到照片，participant 一律拿到空陣列', async () => {
      drive.files = [driveFile(1)]
      const room = createRoom(storage)
      await initRoom(room, 'night-sky')
      const guest = await join(room, 'guest')
      await flush()
      const display = await join(room, 'display', 'display')

      expect(guest.ofType('joined')[0]).toMatchObject({
        theme: 'night-sky',
        status: 'active',
        photos: [],
      })
      expect(display.ofType('joined')[0]).toMatchObject({
        title: '婚禮',
        photosReady: true,
        photoCount: 1,
        participantCount: 2,
      })
      expect(photoIds(display.ofType('joined')[0].photos)).toEqual([fileId(1)])
    })

    it('最早的前端只送 { sessionId } 也能加入', async () => {
      const room = createRoom(storage)
      const ws = await connect(room)
      ws.receive({ sessionId: 'legacy' })
      expect(ws.ofType('joined')).toHaveLength(1)

      // 之後訊息裡夾帶別的 sessionId 也換不掉身分：用 legacy 再連一次，被取代的還是這條
      ws.receive({ type: 'danmaku', content: '恭喜', sessionId: 'someone-else' })
      await join(room, 'legacy')
      expect(ws.closed?.code).toBe(4001)
    })

    it('還沒 join 就送訊息會被要求重連', async () => {
      const ws = await connect(createRoom(storage))
      ws.receive({ type: 'danmaku', content: '恭喜' })
      expect(ws.ofType('error')[0].code).toBe('SESSION_EXPIRED')
      expect(ws.closed?.code).toBe(4000)
    })

    it('同一個 sessionId 再次加入時，舊連線以 4001 關閉，新連線不受影響', async () => {
      const room = createRoom(storage)
      const older = await join(room, 'guest')
      const newer = await join(room, 'guest')
      expect(older.closed).toEqual({ code: 4001, reason: 'Replaced' })

      older.emit('close')
      newer.receive({ type: 'danmaku', content: '還在' })
      expect(newer.ofType('danmaku')).toHaveLength(1)
      expect(newer.ofType('joined')[0].participantCount).toBe(1)
    })

    it('大量重連不會每人打一次 Drive', async () => {
      const room = createRoom(storage)
      for (let i = 0; i < 50; i++) await join(room, `guest-${i}`)
      await flush()
      expect(drive.folderCalls).toHaveLength(1)
      expect(drive.listCalls).toHaveLength(1)
    })

    it('格式錯誤的訊息只回錯誤，壞掉的 socket 也不會讓處理流程丟錯', async () => {
      const room = createRoom(storage)
      const ws = await join(room, 'guest')
      ws.receive('not json')
      await flush()
      expect(ws.ofType('error')[0].code).toBe('INVALID_MESSAGE')

      ws.throwOnSend = true
      ws.receive('not json')
      await flush()
      expect(ws.closed?.code).toBe(1011)
    })

    it('解出來不像資料夾 ID 的活動不會被開起來', async () => {
      const room = createRoom(storage)
      const response = await roomRequest(room, 'GET', '/', {
        folderId: "x' in parents or name contains 'a",
      })
      expect(response.status).toBe(404)
      expect(drive.fetch).not.toHaveBeenCalled()
    })
  })

  describe('rate limit', () => {
    it('join 之後彈幕限制真的有效，廣播不帶發送者的 sessionId', async () => {
      const room = createRoom(storage)
      const ws = await join(room, 'guest')
      ws.receive({ type: 'danmaku', content: '第一則' })
      ws.receive({ type: 'danmaku', content: '第二則' })

      expect(ws.ofType('danmaku').map(m => m.content)).toEqual(['第一則'])
      expect(JSON.stringify(ws.ofType('danmaku'))).not.toContain('guest')
      expect(ws.ofType('error')[0]).toMatchObject({ code: 'RATE_LIMIT_EXCEEDED', retryAfter: 2000 })

      await advance(2 * SECOND)
      ws.receive({ type: 'danmaku', content: '第三則' })
      expect(ws.ofType('danmaku')).toHaveLength(2)
    })

    it('照片一分鐘最多 20 張', async () => {
      const room = createRoom(storage)
      const ws = await join(room, 'guest')
      for (let i = 0; i < 21; i++) {
        ws.receive({
          type: 'photo_added',
          driveFileId: fileId(i),
          thumbnailUrl: 'https://drive.google.com/thumbnail?id=1',
          fullUrl: 'https://drive.google.com/thumbnail?id=1',
        })
      }
      expect(ws.ofType('error').map(e => e.code)).toEqual(['RATE_LIMIT_EXCEEDED'])
    })

    it.each([
      ['斷線後重連', true],
      ['舊連線還在就重連', false],
    ])('%s不會重置限制', async (_name, closeFirst) => {
      const room = createRoom(storage)
      await join(room, 'someone-else')
      const first = await join(room, 'guest')
      first.receive({ type: 'danmaku', content: '第一則' })
      if (closeFirst) first.emit('close')

      const second = await join(room, 'guest')
      second.receive({ type: 'danmaku', content: '第二則' })
      expect(second.ofType('error')[0].code).toBe('RATE_LIMIT_EXCEEDED')
    })
  })

  describe('上傳額度', () => {
    const reserve = async (room: ReturnType<typeof createRoom>) => {
      const response = await roomRequest(room, 'POST', '/reserve-upload')
      return { status: response.status, body: await response.json() as any }
    }

    it('10 秒內最多 50 張，被擋下的人知道要等多久，時間到了就能再傳', async () => {
      const room = createRoom(storage)
      const results = []
      for (let i = 0; i < 51; i++) results.push(await reserve(room))
      expect(results.filter(r => r.status === 200)).toHaveLength(50)
      expect(results[50]).toMatchObject({ status: 429, body: { error: 'RATE_LIMIT_EXCEEDED' } })
      expect(results[50].body.retryAfter).toBeGreaterThan(0)
      expect(results[50].body.retryAfter).toBeLessThanOrEqual(10 * SECOND)

      await advance(results[50].body.retryAfter)
      expect((await reserve(room)).status).toBe(200)
    })

    it('一天的總量在 DO 重啟後照算，滿了回 409，隔天重新計算', async () => {
      storage.data.set('uploadDay', { startedAt: Date.now(), count: DAILY_LIMIT - 1 })
      expect((await reserve(createRoom(storage))).status).toBe(200)
      expect(await reserve(createRoom(storage))).toMatchObject({
        status: 409,
        body: { error: 'EVENT_PHOTO_LIMIT' },
      })
      await advance(24 * 60 * MINUTE)
      expect((await reserve(createRoom(storage))).status).toBe(200)
    })

    it('計數存不進 storage 時不擋訪客', async () => {
      const room = createRoom(storage)
      storage.put = async () => { throw new Error('storage down') }
      expect((await reserve(room)).status).toBe(200)
    })
  })

  describe('photo_added 來源', () => {
    it('只接受 Google 網域的圖片', async () => {
      const room = createRoom(storage)
      const display = await join(room, 'display', 'display')
      const guest = await join(room, 'guest')
      const send = (n: number, url: string) =>
        guest.receive({ type: 'photo_added', driveFileId: fileId(n), thumbnailUrl: url, fullUrl: url })

      send(1, 'https://evil.example/drive.google.com')
      expect(guest.ofType('error')[0].code).toBe('INVALID_PHOTO')
      expect(display.ofType('photo_added')).toHaveLength(0)

      send(2, 'https://lh3.googleusercontent.com/a=s0')
      expect(display.ofType('photo_added')[0].photo).toMatchObject({
        id: fileId(2),
        sessionId: 'upload',
      })
      expect(guest.ofType('photo_added')).toHaveLength(0)
    })
  })

  describe('DO 重啟', () => {
    it('照片 id 不變、只送一次 photos_synced、theme 與 hostToken 還在', async () => {
      drive.files = [driveFile(2), driveFile(1)]
      const before = createRoom(storage)
      const token = await initRoom(before, 'night-sky')
      const oldDisplay = await join(before, 'display', 'display')
      await flush()
      const idsBefore = photoIds(oldDisplay.ofType('photos_synced')[0].photos)

      const after = createRoom(storage)
      const display = await join(after, 'display', 'display')
      expect(display.ofType('joined')[0]).toMatchObject({
        title: '婚禮',
        theme: 'night-sky',
        photosReady: false,
      })
      await flush()

      expect(display.ofType('photos_synced')).toHaveLength(1)
      expect(photoIds(display.ofType('photos_synced')[0].photos)).toEqual(idsBefore)
      expect(idsBefore).toEqual([fileId(1), fileId(2)])
      expect(display.ofType('photo_added')).toHaveLength(0)

      await advance(MINUTE)
      expect(display.ofType('photos_synced')).toHaveLength(1)

      expect(await initRoom(after)).toBe(token)
      const patched = await roomRequest(after, 'PATCH', '/', { token, body: { theme: 'default' } })
      expect(patched.status).toBe(200)
    })

    it('已結束的活動重啟後還是結束', async () => {
      const before = createRoom(storage)
      const token = await initRoom(before)
      await roomRequest(before, 'DELETE', '/', { token })

      const after = createRoom(storage)
      const response = await roomRequest(after, 'GET')
      expect((await response.json() as any).event.status).toBe('ended')
      const guest = await join(after, 'guest')
      expect(guest.ofType('joined')[0].status).toBe('ended')
    })

    it('部署前就存在的活動（只存了 driveFolderId）第一次認領時補發 token 並套用 theme', async () => {
      await storage.put('driveFolderId', FOLDER_ID)

      const token = await initRoom(createRoom(storage), 'night-sky')
      expect(token).toMatch(/^[\w-]{43}$/)
      expect(await initRoom(createRoom(storage), 'other')).toBe(token)
      expect(storage.data.get('theme')).toBe('night-sky')
    })
  })

  describe('Drive 同步', () => {
    async function syncedDisplay() {
      const room = createRoom(storage)
      const display = await join(room, 'display', 'display')
      await flush()
      expect(display.ofType('photos_synced')).toHaveLength(1)
      return { room, display }
    }
    const lastList = (display: Awaited<ReturnType<typeof join>>) =>
      photoIds(display.ofType('photos_synced').slice(-1)[0].photos)

    it('沒人連線時不同步，最後一人離開就停', async () => {
      const started = vi.spyOn(globalThis, 'setInterval')
      const stopped = vi.spyOn(globalThis, 'clearInterval')
      const room = createRoom(storage)
      await initRoom(room)
      await advance(MINUTE)
      expect(drive.listCalls).toHaveLength(0)
      expect(started).not.toHaveBeenCalled()

      const ws = await join(room, 'guest')
      await advance(10 * SECOND)
      expect(drive.listCalls).toHaveLength(2)

      ws.emit('close')
      await advance(MINUTE)
      expect(drive.listCalls).toHaveLength(2)
      expect(started).toHaveBeenCalledTimes(2)
      expect(stopped.mock.calls.map(([timer]) => timer)).toEqual(
        started.mock.results.map(result => result.value)
      )
    })

    it('沒人連線一陣子後，回來的 display 拿到一次完整清單，不會把錯過的照片當新照片播', async () => {
      drive.files = [driveFile(1)]
      const { room, display } = await syncedDisplay()
      display.emit('close')
      await advance(10 * MINUTE)

      drive.files = [driveFile(2), driveFile(1)]
      const back = await join(room, 'display', 'display')
      expect(back.ofType('joined')[0].photosReady).toBe(false)
      await flush()
      expect(back.ofType('photos_synced')).toHaveLength(1)
      expect(lastList(back)).toEqual([fileId(1), fileId(2)])
      expect(back.ofType('photo_added')).toHaveLength(0)
    })

    it('上一次同步還沒結束就不會再開一次，而且帶著逾時訊號', async () => {
      let release = () => {}
      drive.listing = () => new Promise(resolve => { release = () => resolve(json({ files: [] })) })
      await join(createRoom(storage), 'display', 'display')
      await advance(MINUTE)
      expect(drive.listCalls).toHaveLength(1)
      const init = drive.fetch.mock.calls[0] as unknown as [string, RequestInit]
      expect(init[1].signal).toBeInstanceOf(AbortSignal)

      release()
      await advance(10 * SECOND)
      expect(drive.listCalls).toHaveLength(2)
    })

    it('查詢排除垃圾桶裡的檔案', async () => {
      await syncedDisplay()
      expect(drive.listCalls[0].searchParams.get('q')).toContain('trashed=false')
    })

    it('首次同步之後，新照片才逐張送 photo_added', async () => {
      drive.files = [driveFile(1)]
      const { display } = await syncedDisplay()
      drive.files = [driveFile(2), driveFile(1)]
      await advance(10 * SECOND)
      expect(display.ofType('photo_added').map(m => m.photo.id)).toEqual([fileId(2)])
      expect(display.ofType('photos_synced')).toHaveLength(1)
    })

    it('每次同步都換成新的縮圖網址，30 分鐘後把清單重送給 display', async () => {
      drive.files = [driveFile(1)]
      const { room, display } = await syncedDisplay()
      drive.files = [driveFile(1, { thumbnailLink: 'https://lh3.googleusercontent.com/new=s220' })]
      await advance(10 * SECOND)
      const late = await join(room, 'late', 'display')
      expect(late.ofType('joined')[0].photos[0]).toMatchObject({
        id: fileId(1),
        fullUrl: 'https://lh3.googleusercontent.com/new=s0',
      })

      await advance(29 * MINUTE)
      expect(display.ofType('photos_synced')).toHaveLength(1)
      await advance(MINUTE)
      expect(display.ofType('photos_synced')).toHaveLength(2)
      expect(display.ofType('photos_synced')[1].photos[0].thumbnailUrl).toContain('/new=')
      expect(display.ofType('photo_added')).toHaveLength(0)
    })

    it('從清單消失的照片會移除並重送清單', async () => {
      drive.files = [driveFile(1), driveFile(2)]
      const { display } = await syncedDisplay()
      drive.files = [driveFile(2)]
      await advance(10 * SECOND)
      expect(lastList(display)).toEqual([fileId(2)])
    })

    it('列清單失敗或不完整時不移除任何照片', async () => {
      drive.files = [driveFile(1), driveFile(2)]
      const { room } = await syncedDisplay()
      const responses: (() => Response)[] = [
        () => json({ error: 'backendError' }, 500),
        () => json({ files: [driveFile(1)], incompleteSearch: true }),
        () => json({}),
        () => { throw new DOMException('timed out', 'TimeoutError') },
      ]
      for (const respond of responses) {
        drive.listing = respond
        await advance(10 * SECOND)
      }
      // 第二頁失敗也一樣
      drive.listing = url =>
        url.searchParams.has('pageToken')
          ? json({}, 503)
          : json({ files: [driveFile(1)], nextPageToken: 'p2' })
      await advance(10 * SECOND)

      const check = await join(room, 'check', 'display')
      expect(photoIds(check.ofType('joined')[0].photos)).toEqual([fileId(1), fileId(2)])
    })

    it('剛通知 60 秒內的照片即使還沒出現在清單也不移除', async () => {
      drive.files = [driveFile(1)]
      const { room, display } = await syncedDisplay()
      await notify(room, 9)
      await advance(55 * SECOND)
      expect(display.ofType('photos_synced')).toHaveLength(1)
      await advance(15 * SECOND)
      expect(lastList(display)).toEqual([fileId(1)])
    })

    it('重啟後資料夾一直是空的：第一次不下定論，第二次才告訴投影端確定清空', async () => {
      drive.files = []
      const { display } = await syncedDisplay()
      await advance(30 * SECOND)
      expect(display.ofType('photos_synced').map(m => [m.photos.length, m.confirmedEmpty])).toEqual([
        [0, undefined],
        [0, true],
      ])
    })

    it('突然變成空清單要連續兩次才移除，中間失敗就重新算', async () => {
      drive.files = [driveFile(1)]
      const { display } = await syncedDisplay()
      drive.listing = () => json({ files: [] })
      await advance(10 * SECOND)
      drive.listing = () => json({}, 500)
      await advance(10 * SECOND)
      drive.listing = () => json({ files: [] })
      await advance(10 * SECOND)
      expect(display.ofType('photos_synced')).toHaveLength(1)
      await advance(10 * SECOND)
      expect(lastList(display)).toEqual([])
    })

    it('資料夾改名後廣播 event_updated，一分鐘最多查一次', async () => {
      const { room } = await syncedDisplay()
      const guest = await join(room, 'guest')
      drive.folderName = '春酒'
      await advance(50 * SECOND)
      expect(drive.folderCalls).toHaveLength(1)
      await advance(20 * SECOND)
      expect(drive.folderCalls).toHaveLength(2)
      expect(guest.ofType('event_updated').slice(-1)[0]).toMatchObject({ title: '春酒' })
      expect(storage.data.get('title')).toBe('春酒')
    })
  })

  describe('event_updated', () => {
    it('最多每 5 秒一次，沒變就不送', async () => {
      const room = createRoom(storage)
      await initRoom(room)
      const guest = await join(room, 'guest')
      for (let i = 0; i < 10; i++) await join(room, `other-${i}`)
      await advance(5 * SECOND)
      expect(guest.ofType('event_updated')).toHaveLength(1)
      expect(guest.ofType('event_updated')[0]).toMatchObject({
        title: '婚禮',
        photoCount: 0,
        participantCount: 11,
      })
      await advance(20 * SECOND)
      expect(guest.ofType('event_updated')).toHaveLength(1)
    })
  })

  describe('連線清理', () => {
    it('一條會丟錯的 socket 不影響後面的人', async () => {
      const room = createRoom(storage)
      const broken = await join(room, 'broken')
      const healthy = await join(room, 'healthy')
      broken.throwOnSend = true
      healthy.receive({ type: 'danmaku', content: '恭喜' })
      expect(healthy.ofType('danmaku')).toHaveLength(1)
      expect(broken.closed?.code).toBe(1011)
    })

    it('送過 ping 的連線安靜超過 150 秒就清掉，從沒 ping 過的不動', async () => {
      const room = createRoom(storage)
      const shipped = await join(room, 'shipped-client')
      const pinging = await join(room, 'pinging')
      pinging.receive({ type: 'ping' })
      expect(pinging.ofType('pong')).toHaveLength(1)

      await advance(150 * SECOND)
      expect(pinging.closed).toBeNull()
      await advance(5 * SECOND)
      expect(pinging.closed?.code).toBe(4000)
      await advance(10 * MINUTE)
      expect(shipped.closed).toBeNull()
    })

    it('30 秒內沒 join 的連線會被關掉', async () => {
      const ws = await connect(createRoom(storage))
      await advance(25 * SECOND)
      expect(ws.closed).toBeNull()
      await advance(5 * SECOND)
      expect(ws.closed?.code).toBe(4000)
    })

    it('error 事件會釋放連線名額', async () => {
      const room = createRoom(storage)
      const ws = await join(room, 'guest')
      ws.emit('error')
      const body = await (await roomRequest(room, 'GET')).json() as any
      expect(body.activeConnections).toBe(0)
    })

    it('超過 500 條連線時拒絕，有空位再放行', async () => {
      const room = createRoom(storage)
      const first = await join(room, 'guest-0')
      for (let i = 1; i < 500; i++) await join(room, `guest-${i}`)
      await expect(connect(room)).rejects.toThrow('503')
      first.emit('close')
      await expect(connect(room)).resolves.toBeDefined()
    })
  })

  describe('主辦人權限', () => {
    it('PATCH 依序檢查 token、權限、格式', async () => {
      const room = createRoom(storage)
      const token = await initRoom(room)
      const patch = async (options: { token?: string; body?: unknown }) => {
        const response = await roomRequest(room, 'PATCH', '/', options)
        return [response.status, (await response.json() as any).error]
      }
      expect(await patch({ body: { theme: 'x' } })).toEqual([401, 'HOST_TOKEN_REQUIRED'])
      expect(await patch({ token: 'wrong', body: { theme: 'x' } })).toEqual([403, 'HOST_TOKEN_INVALID'])
      expect(await patch({ token, body: { theme: 'No Good' } })).toEqual([400, 'INVALID_THEME'])
      expect(await patch({ token })).toEqual([400, 'INVALID_THEME'])
      expect(storage.data.get('theme')).toBe('default')
    })

    it('PATCH 成功會存檔並廣播給所有人，回應不含 driveFolderId', async () => {
      const room = createRoom(storage)
      const token = await initRoom(room)
      const guest = await join(room, 'guest')
      const display = await join(room, 'display', 'display')
      const response = await roomRequest(room, 'PATCH', '/', { token, body: { theme: 'night-sky' } })

      const { event } = await response.json() as any
      expect(event.theme).toBe('night-sky')
      expect(event).not.toHaveProperty('driveFolderId')
      expect(storage.data.get('theme')).toBe('night-sky')
      for (const ws of [guest, display]) {
        expect(ws.ofType('theme_changed')[0].theme).toBe('night-sky')
      }
    })

    it('DELETE 沒有正確 token 時活動不受影響', async () => {
      const room = createRoom(storage)
      await initRoom(room)
      const guest = await join(room, 'guest')
      expect((await roomRequest(room, 'DELETE')).status).toBe(401)
      expect((await roomRequest(room, 'DELETE', '/', { token: 'wrong' })).status).toBe(403)
      expect(guest.closed).toBeNull()
    })

    it('沒被認領過的活動，任何 token 都不能操作', async () => {
      const room = createRoom(storage)
      expect((await roomRequest(room, 'DELETE', '/', { token: 'undefined' })).status).toBe(403)
    })

    it('GET 不會洩漏 hostToken、driveFolderId 或照片清單', async () => {
      drive.files = [driveFile(1)]
      const room = createRoom(storage)
      await initRoom(room)
      await join(room, 'guest')
      await flush()
      const body = await (await roomRequest(room, 'GET')).json() as any
      expect(Object.keys(body).sort()).toEqual(['activeConnections', 'event'])
      expect(Object.keys(body.event).sort()).toEqual([
        'createdAt', 'expiresAt', 'id', 'participantCount', 'photoCount', 'status', 'theme', 'title',
      ])
    })

    it('hostToken 存不進去就不發，下次再重新產生', async () => {
      const room = createRoom(storage)
      const put = vi.spyOn(storage, 'put').mockRejectedValueOnce(new Error('disk full'))
      await expect(initRoom(room)).rejects.toThrow('disk full')
      put.mockRestore()
      const token = await initRoom(room)
      expect(storage.data.get('hostToken')).toBe(token)
    })
  })

  describe('結束與復活', () => {
    async function endedRoom() {
      const room = createRoom(storage)
      const token = await initRoom(room)
      const guest = await join(room, 'guest')
      await flush()
      await roomRequest(room, 'DELETE', '/', { token })
      expect(guest.ofType('activity_ended')).toHaveLength(1)
      expect(guest.closed).toEqual({ code: 1000, reason: 'Event ended' })
      return room
    }

    it('participant 連得上但不會復活活動，ping 照回，也不會同步', async () => {
      const room = await endedRoom()
      const calls = drive.listCalls.length
      const guest = await join(room, 'guest')
      expect(guest.ofType('joined')[0].status).toBe('ended')

      guest.receive({ type: 'ping' })
      guest.receive({ type: 'danmaku', content: '還有人嗎' })
      expect(guest.ofType('pong')).toHaveLength(1)
      expect(guest.ofType('error')[0].code).toBe('EVENT_INACTIVE')
      await advance(MINUTE)
      expect(guest.closed).toBeNull()
      expect(drive.listCalls).toHaveLength(calls)
    })

    it('display 加入會復活活動、恢復同步，並通知留在房裡的 participant', async () => {
      const room = await endedRoom()
      const guest = await join(room, 'guest')
      const calls = drive.listCalls.length
      const display = await join(room, 'display', 'display')
      expect(display.ofType('joined')[0].status).toBe('active')
      expect(guest.ofType('joined').map(m => m.status)).toEqual(['ended', 'active'])
      expect(storage.data.get('status')).toBe('active')

      await flush()
      expect(drive.listCalls).toHaveLength(calls + 1)
      await advance(20 * SECOND)
      expect(drive.listCalls).toHaveLength(calls + 3)
    })

    it('結束的活動不給上傳額度', async () => {
      const response = await roomRequest(await endedRoom(), 'POST', '/reserve-upload')
      expect([response.status, (await response.json() as any).error]).toEqual([409, 'EVENT_ENDED'])
    })

    it('結束的活動不收上傳通知；DO 剛被回收時收得到', async () => {
      const room = await endedRoom()
      expect((await notify(room, 1)).status).toBe(409)

      const evicted = createRoom(new FakeStorage())
      expect((await notify(evicted, 1)).status).toBe(200)
    })
  })
})
