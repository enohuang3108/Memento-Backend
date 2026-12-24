import { listFolderImages } from '../services/driveFolder'
import { getFolderName } from '../services/googleDriveOAuth'
import { getSystemAccessToken } from '../services/systemTokenManager'
import type {
  ClientMessage,
  DurableObjectState,
  Env,
  EventRecord,
  Photo,
  Event as PublicEvent,
  ServerMessage,
} from '../types'
import { toPublicId } from '../utils/eventId'
import { generateHostToken, parseBearerToken, tokensMatch } from '../utils/hostToken'
import { diffPhotos, LISTING_LAG_MS, sortByUploadTime, type DriveListing } from '../utils/photoSync'
import { isGooglePhotoUrl } from '../utils/photoUrl'
import { filterProfanity } from '../utils/profanityFilter'
import {
  checkRateLimit,
  createRateLimitState,
  DEFAULT_RATE_LIMIT_CONFIG,
  recordAction,
  type RateLimitState,
} from '../utils/rateLimiter'
import { DEFAULT_THEME, isValidTheme } from '../utils/theme'
import { reserveUpload, type DailyUploads, type UploadUsage } from '../utils/uploadQuota'
import { generateULID } from '../utils/ulid'
import {
  validateDanmakuContent,
  validateDriveFolderId,
  validatePhotoUpload,
} from '../utils/validation'

const MAX_CONNECTIONS = 500
const EVENT_LIFETIME_MS = 24 * 60 * 60 * 1000

const SYNC_INTERVAL_MS = 10_000
const HOUSEKEEPING_INTERVAL_MS = 5_000 // 也是 event_updated 的最短間隔
const TITLE_REFRESH_INTERVAL_MS = 60_000
const FULL_LIST_INTERVAL_MS = 30 * 60_000
/** 同步停了這麼久之後，手上的清單就當作過時，重新整份同步 */
const STALE_LIST_MS = 60_000

const JOIN_TIMEOUT_MS = 30_000
const SILENCE_TIMEOUT_MS = 150_000
const MAX_SESSION_ID_LENGTH = 128

const WS_OPEN = 1

const STORAGE_KEYS = [
  'driveFolderId',
  'title',
  'status',
  'createdAt',
  'expiresAt',
  'theme',
  'hostToken',
  'uploadDay',
]

type Role = 'participant' | 'display'

interface Connection {
  ws: WebSocket
  sessionId: string | null // null = 還沒 join
  role: Role
  connectedAt: number
  lastSeenAt: number
  hasPinged: boolean
}

/**
 * EventRoom Durable Object
 *
 * Manages state and WebSocket connections for a single event/activity.
 * Each event gets its own DO instance, named by its Drive folder ID.
 */
export class EventRoom {
  private event: EventRecord | null = null
  private hostToken: string | null = null

  private photos: Photo[] = []
  private photosReady = false
  private notifiedAt: Map<string, number> = new Map() // driveFileId -> 收到通知的時間
  private emptyListings = 0
  private uploads: UploadUsage = { recent: [], day: null }

  private connections: Map<WebSocket, Connection> = new Map()
  private sessions: Map<string, Connection> = new Map()
  private rateLimits: Map<string, RateLimitState> = new Map()

  private syncTimer: ReturnType<typeof setInterval> | null = null
  private housekeepingTimer: ReturnType<typeof setInterval> | null = null
  private syncing = false
  private lastSyncedAt = 0
  private lastFullListAt = 0
  private lastTitleCheckAt = 0
  private lastEventUpdate = ''

  constructor(
    private state: DurableObjectState<Record<string, never>>,
    private env: Env
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const folderId = url.searchParams.get('driveFolderId')

    if (request.headers.get('Upgrade') === 'websocket') {
      return this.handleWebSocketUpgrade(folderId)
    }

    switch (`${request.method} ${url.pathname}`) {
      case 'POST /init':
        return this.handleInitEvent(request)
      case 'GET /':
        return this.handleGetEvent(folderId)
      case 'PATCH /':
        return this.handleUpdateEvent(request, folderId)
      case 'DELETE /':
        return this.handleEndEvent(request, folderId)
      case 'POST /reserve-upload':
        return this.handleReserveUpload(folderId)
      case 'POST /notify-photo':
        return this.handleNotifyPhoto(request, folderId)
      default:
        return new Response('Not found', { status: 404 })
    }
  }

  // ---------------------------------------------------------------- HTTP

  /**
   * hostToken 只從這裡發出去：能貼出資料夾 ID 的人就是主辦人
   */
  private async handleInitEvent(request: Request): Promise<Response> {
    const body = await request.json() as {
      title?: string
      driveFolderId?: string
      theme?: string
    }
    const existed =
      this.event !== null ||
      (await this.state.storage.get<string>('driveFolderId')) !== undefined

    const event = await this.restoreEvent(body.driveFolderId ?? null)
    if (!event) {
      return errorResponse('INVALID_DRIVE_FOLDER_ID', 'driveFolderId is required', 400)
    }

    // 部署這版之前就存在的活動沒有 token，第一次被認領時補發
    const isFirstClaim = this.hostToken === null
    const hostToken = this.hostToken ?? generateHostToken()
    this.hostToken = hostToken

    if (body.title) event.title = body.title
    if (isFirstClaim && isValidTheme(body.theme)) event.theme = body.theme

    try {
      await this.persist({
        driveFolderId: event.driveFolderId,
        title: event.title,
        status: event.status,
        createdAt: event.createdAt,
        expiresAt: event.expiresAt,
        theme: event.theme,
        hostToken,
      })
    } catch (error) {
      // 沒存進去的 token 重啟後就失效，不能發給主辦人
      if (isFirstClaim) this.hostToken = null
      throw error
    }

    if (existed) {
      return jsonResponse({ error: 'Event already initialized', hostToken }, 409)
    }
    return jsonResponse({ event: this.toPublicEvent(event), hostToken })
  }

  private async handleGetEvent(folderId: string | null): Promise<Response> {
    const event = await this.restoreEvent(folderId)
    if (!event) return eventNotFound()

    if (!event.title) {
      await this.refreshTitle(event)
    }

    return jsonResponse({
      event: this.toPublicEvent(event),
      activeConnections: this.connections.size,
    })
  }

  private async handleUpdateEvent(request: Request, folderId: string | null): Promise<Response> {
    const event = await this.restoreEvent(folderId)
    if (!event) return eventNotFound()

    const denied = await this.rejectUnlessHost(request)
    if (denied) return denied

    const body = await request.json().catch(() => null) as { theme?: unknown } | null
    const theme = body?.theme
    if (!isValidTheme(theme)) {
      return errorResponse('INVALID_THEME', '主題格式不正確', 400)
    }

    await this.persist({ theme })
    event.theme = theme
    this.broadcast({ type: 'theme_changed', theme, timestamp: Date.now() })

    return jsonResponse({ event: this.toPublicEvent(event) })
  }

  private async handleEndEvent(request: Request, folderId: string | null): Promise<Response> {
    const event = await this.restoreEvent(folderId)
    if (!event) return eventNotFound()

    const denied = await this.rejectUnlessHost(request)
    if (denied) return denied

    // 要存下來，不然 DO 重啟後會變回 active
    await this.persist({ status: 'ended' })
    event.status = 'ended'

    this.broadcast({
      type: 'activity_ended',
      activityId: event.id,
      reason: 'Host ended the event',
      timestamp: Date.now(),
    })
    for (const conn of [...this.connections.values()]) {
      this.closeConnection(conn, 1000, 'Event ended')
    }

    return jsonResponse({ success: true, event: this.toPublicEvent(event) })
  }

  /**
   * 上傳前先登記。沒過就不碰 Drive
   */
  private async handleReserveUpload(folderId: string | null): Promise<Response> {
    const event = await this.restoreEvent(folderId)
    if (!event) return eventNotFound()
    if (event.status !== 'active') {
      return errorResponse('EVENT_ENDED', '活動已結束，無法再上傳照片', 409)
    }

    const reservation = reserveUpload(this.uploads, Date.now())
    if (!reservation.allowed) {
      return reservation.reason === 'daily'
        ? errorResponse('EVENT_PHOTO_LIMIT', '這場活動今天的照片已經收滿了', 409)
        : jsonResponse(
            {
              error: 'RATE_LIMIT_EXCEEDED',
              message: '上傳的人比較多，請稍後再試',
              retryAfter: reservation.retryAfter,
            },
            429
          )
    }

    this.uploads = reservation.usage
    // 存不進去只是重啟後少算幾張，不能因此擋住訪客
    await this.persist({ uploadDay: this.uploads.day }).catch(error =>
      console.error('[EventRoom] Failed to persist upload count:', error)
    )
    return jsonResponse({ success: true })
  }

  /**
   * 上傳完成立刻通知，不用等下一次 Drive 同步
   */
  private async handleNotifyPhoto(request: Request, folderId: string | null): Promise<Response> {
    const event = await this.restoreEvent(folderId)
    if (!event) return eventNotFound()
    if (event.status !== 'active') {
      return errorResponse('EVENT_ENDED', 'Event is not active', 409)
    }

    const body = await request.json() as {
      driveFileId: string
      thumbnailUrl: string
      fullUrl: string
      createdTime?: string
      width?: number
      height?: number
    }
    const createdAt = Date.parse(body.createdTime ?? '')
    const added = this.addPhoto(event, {
      id: body.driveFileId,
      activityId: event.id,
      sessionId: 'upload',
      driveFileId: body.driveFileId,
      thumbnailUrl: body.thumbnailUrl,
      fullUrl: body.fullUrl,
      uploadedAt: Number.isNaN(createdAt) ? Date.now() : createdAt,
      width: toDimension(body.width),
      height: toDimension(body.height),
    })

    return jsonResponse({ success: true, duplicate: !added })
  }

  private async rejectUnlessHost(request: Request): Promise<Response | null> {
    const token = parseBearerToken(request.headers.get('Authorization'))
    if (!token) {
      return errorResponse('HOST_TOKEN_REQUIRED', '只有主辦人可以執行這個操作', 401)
    }
    if (!this.hostToken || !(await tokensMatch(token, this.hostToken))) {
      return errorResponse('HOST_TOKEN_INVALID', '主辦人憑證無效，請重新貼上資料夾連結取得權限', 403)
    }
    return null
  }

  // ----------------------------------------------------------- WebSocket

  private async handleWebSocketUpgrade(folderId: string | null): Promise<Response> {
    const event = await this.restoreEvent(folderId)
    if (!event) {
      return new Response('Event not found', { status: 404 })
    }

    if (this.connections.size >= MAX_CONNECTIONS) {
      this.sweepConnections()
    }
    if (this.connections.size >= MAX_CONNECTIONS) {
      console.error(`[EventRoom] Connection limit reached: ${MAX_CONNECTIONS}`)
      return new Response('Too many connections', { status: 503 })
    }

    const pair = new (globalThis as any).WebSocketPair()
    const client = pair[0]
    const server = pair[1] as WebSocket
    ;(server as any).accept()

    const now = Date.now()
    const conn: Connection = {
      ws: server,
      sessionId: null,
      role: 'participant',
      connectedAt: now,
      lastSeenAt: now,
      hasPinged: false,
    }
    this.connections.set(server, conn)

    server.addEventListener('message', (message: MessageEvent) => {
      this.handleMessage(conn, message.data).catch(error => {
        console.error('[EventRoom] WebSocket message error:', error)
        this.sendError(conn, 'INVALID_MESSAGE', 'Invalid message format')
      })
    })
    // 對方關閉後這一端也要關，不然連線會停在半關閉狀態
    server.addEventListener('close', () => this.closeConnection(conn, 1000, 'Closed'))
    server.addEventListener('error', () => this.closeConnection(conn, 1011, 'WebSocket error'))

    this.startTimers()

    return new Response(null, { status: 101, webSocket: client } as any)
  }

  private async handleMessage(conn: Connection, data: unknown): Promise<void> {
    // 已經被取代或清掉的連線，close 完成前可能還會送來訊息
    if (!this.connections.has(conn.ws) || !this.event) return
    conn.lastSeenAt = Date.now()

    const message = JSON.parse(data as string) as ClientMessage & { sessionId?: unknown }

    if (message.type === 'join') {
      if (!isValidSessionId(message.sessionId)) {
        this.sendError(conn, 'INVALID_MESSAGE', 'Invalid sessionId')
        return
      }
      return this.handleJoin(conn, message.sessionId, message.role === 'display' ? 'display' : 'participant')
    }

    if (!conn.sessionId) {
      // 最早上線的前端只送 { sessionId }，沒有 type
      if (isValidSessionId(message.sessionId)) {
        return this.handleJoin(conn, message.sessionId, 'participant')
      }
      this.sendError(conn, 'SESSION_EXPIRED', 'Session expired, please reconnect')
      this.closeConnection(conn, 4000, 'Session expired')
      return
    }

    // 活動結束後連線還留著，心跳要照回，不然前端會以為斷線而一直重連
    if (message.type === 'ping') {
      conn.hasPinged = true
      this.send(conn, { type: 'pong' })
      return
    }

    if (this.event.status !== 'active') {
      this.sendError(conn, 'EVENT_INACTIVE', 'Event is not active')
      return
    }

    switch (message.type) {
      case 'photo_added':
        return this.handlePhotoAdded(conn, conn.sessionId, this.event, message)
      case 'danmaku':
        return this.handleDanmaku(conn, conn.sessionId, message)
      default:
        this.sendError(conn, 'UNKNOWN_MESSAGE_TYPE', 'Unknown message type')
    }
  }

  private async handleJoin(conn: Connection, sessionId: string, role: Role): Promise<void> {
    const event = this.event!

    if (conn.sessionId && conn.sessionId !== sessionId) {
      this.sessions.delete(conn.sessionId)
    }
    const previous = this.sessions.get(sessionId)
    conn.sessionId = sessionId
    conn.role = role
    this.sessions.set(sessionId, conn)
    if (previous && previous !== conn) {
      this.closeConnection(previous, 4001, 'Replaced')
    }

    const shouldRevive = role === 'display' && event.status === 'ended'
    if (shouldRevive) {
      event.status = 'active'
      event.expiresAt = Date.now() + EVENT_LIFETIME_MS
      this.markListStale()
    }

    this.sendJoined(conn, event)

    if (shouldRevive) {
      console.log(`[EventRoom] Event revived by display: ${event.id}`)
      // event_updated 沒有 status，留在房裡的訪客要靠 joined 才知道活動復活
      for (const other of [...this.sessions.values()]) {
        if (other !== conn) this.sendJoined(other, event)
      }
      this.runSync()
      await this.persist({ status: event.status, expiresAt: event.expiresAt })
        .catch(error => console.error('[EventRoom] Failed to persist revival:', error))
    }
  }

  private sendJoined(conn: Connection, event: EventRecord): void {
    this.send(conn, {
      type: 'joined',
      activityId: event.id,
      title: event.title,
      theme: event.theme,
      status: event.status,
      photos: conn.role === 'display' ? this.photos : [],
      photosReady: this.photosReady,
      photoCount: this.photos.length,
      participantCount: this.sessions.size,
      timestamp: Date.now(),
    })
  }

  private handlePhotoAdded(
    conn: Connection,
    sessionId: string,
    event: EventRecord,
    message: Extract<ClientMessage, { type: 'photo_added' }>
  ): void {
    const { valid, errors } = validatePhotoUpload(message)
    if (!valid) {
      this.sendError(conn, 'INVALID_PHOTO', errors.join(', '))
      return
    }
    if (!isGooglePhotoUrl(message.thumbnailUrl) || !isGooglePhotoUrl(message.fullUrl)) {
      this.sendError(conn, 'INVALID_PHOTO', 'Photo URL must be hosted by Google')
      return
    }

    // 舊版前端上傳後會再送一次，多半已經由 /notify-photo 加過了
    if (this.hasPhoto(message.driveFileId)) return

    if (!this.consumeRateLimit(conn, sessionId, 'photo', 'Too many photo uploads. Please wait.')) {
      return
    }

    this.addPhoto(event, {
      id: message.driveFileId,
      activityId: event.id,
      sessionId: 'upload',
      driveFileId: message.driveFileId,
      thumbnailUrl: message.thumbnailUrl,
      fullUrl: message.fullUrl,
      uploadedAt: Date.now(),
      width: toDimension(message.width),
      height: toDimension(message.height),
    })
  }

  private handleDanmaku(
    conn: Connection,
    sessionId: string,
    message: Extract<ClientMessage, { type: 'danmaku' }>
  ): void {
    const { valid, errors } = validateDanmakuContent(message.content)
    if (!valid) {
      this.sendError(conn, 'INVALID_DANMAKU', errors.join(', '))
      return
    }
    if (!filterProfanity(message.content).clean) {
      this.sendError(conn, 'PROFANITY_DETECTED', 'Message contains inappropriate content')
      return
    }
    if (
      !this.consumeRateLimit(
        conn,
        sessionId,
        'danmaku',
        'Please wait before sending another message'
      )
    ) {
      return
    }

    // NO STORAGE - ephemeral only
    this.broadcast({
      type: 'danmaku',
      id: generateULID(),
      content: message.content,
      timestamp: Date.now(),
    })
  }

  private consumeRateLimit(
    conn: Connection,
    sessionId: string,
    action: 'photo' | 'danmaku',
    deniedMessage: string
  ): boolean {
    const limits = this.rateLimits.get(sessionId) ?? createRateLimitState()
    const { allowed, retryAfter } = checkRateLimit(limits, action)
    if (!allowed) {
      this.sendError(conn, 'RATE_LIMIT_EXCEEDED', deniedMessage, retryAfter)
      return false
    }
    this.rateLimits.set(sessionId, recordAction(limits, action))
    return true
  }

  // ----------------------------------------------------------- Broadcast

  private send(conn: Connection, message: ServerMessage): void {
    this.sendRaw(conn, JSON.stringify(message))
  }

  private sendError(conn: Connection, code: string, message: string, retryAfter?: number): void {
    this.send(conn, { type: 'error', code, message, retryAfter })
  }

  private sendRaw(conn: Connection, data: string): void {
    if (conn.ws.readyState !== WS_OPEN) return
    try {
      conn.ws.send(data)
    } catch (error) {
      // 一條壞掉的連線不能擋住後面所有人
      console.error('[EventRoom] Failed to send, dropping connection:', error)
      this.closeConnection(conn, 1011, 'Send failed')
    }
  }

  private broadcast(message: ServerMessage, role?: Role): void {
    const data = JSON.stringify(message)
    for (const conn of [...this.sessions.values()]) {
      if (!role || conn.role === role) this.sendRaw(conn, data)
    }
  }

  // --------------------------------------------------------- Connections

  private closeConnection(conn: Connection, code: number, reason: string): void {
    this.connections.delete(conn.ws)
    // 同一個 sessionId 可能已經換成新連線，別把新的刪掉
    if (conn.sessionId && this.sessions.get(conn.sessionId) === conn) {
      this.sessions.delete(conn.sessionId)
    }
    if (this.connections.size === 0) this.stopTimers()

    try {
      conn.ws.close(code, reason)
    } catch {
      // 已經關掉的連線再關一次會丟錯
    }
  }

  private sweepConnections(): void {
    const now = Date.now()
    for (const conn of [...this.connections.values()]) {
      const neverJoined = !conn.sessionId && now - conn.connectedAt >= JOIN_TIMEOUT_MS
      // 舊版前端從來不送 ping，安靜不代表斷線
      const wentSilent = conn.hasPinged && now - conn.lastSeenAt > SILENCE_TIMEOUT_MS
      if (neverJoined || wentSilent) {
        this.closeConnection(conn, 4000, 'Session expired')
      }
    }
  }

  private pruneRateLimits(): void {
    const now = Date.now()
    const { photoWindow, danmakuWindow } = DEFAULT_RATE_LIMIT_CONFIG
    for (const [sessionId, limits] of this.rateLimits) {
      const inUse =
        limits.photoUploads.some(t => now - t < photoWindow) ||
        limits.danmakuSends.some(t => now - t < danmakuWindow)
      if (!inUse) this.rateLimits.delete(sessionId)
    }
  }

  // -------------------------------------------------------------- Timers

  /** 只在有人連線時才跑，沒人連線的 DO 才能被回收 */
  private startTimers(): void {
    if (this.syncTimer !== null) return

    this.markListStale()
    this.lastEventUpdate = this.eventUpdateSnapshot()
    this.syncTimer = setInterval(() => this.runSync(), SYNC_INTERVAL_MS)
    this.housekeepingTimer = setInterval(() => this.runHousekeeping(), HOUSEKEEPING_INTERVAL_MS)
    this.runSync()
  }

  private stopTimers(): void {
    if (this.syncTimer !== null) clearInterval(this.syncTimer)
    if (this.housekeepingTimer !== null) clearInterval(this.housekeepingTimer)
    this.syncTimer = null
    this.housekeepingTimer = null
  }

  private runHousekeeping(): void {
    this.sweepConnections()
    this.pruneRateLimits()

    const snapshot = this.eventUpdateSnapshot()
    if (snapshot !== this.lastEventUpdate) {
      this.lastEventUpdate = snapshot
      this.broadcast({ type: 'event_updated', ...JSON.parse(snapshot), timestamp: Date.now() })
    }
  }

  private eventUpdateSnapshot(): string {
    return JSON.stringify({
      title: this.event?.title,
      photoCount: this.photos.length,
      participantCount: this.sessions.size,
    })
  }

  // -------------------------------------------------------------- Photos

  private hasPhoto(driveFileId: string): boolean {
    return this.photos.some(photo => photo.driveFileId === driveFileId)
  }

  private addPhoto(event: EventRecord, photo: Photo): boolean {
    if (this.hasPhoto(photo.driveFileId)) return false

    this.photos = sortByUploadTime([...this.photos, photo])
    this.notifiedAt.set(photo.driveFileId, Date.now())
    this.broadcast({ type: 'photo_added', photo }, 'display')
    return true
  }

  private markListStale(): void {
    if (Date.now() - this.lastSyncedAt > STALE_LIST_MS) this.photosReady = false
  }

  private runSync(): void {
    this.syncPhotosFromDrive().catch(error => {
      // 列清單失敗就維持現有照片，也不能算進「連續兩次空清單」
      this.emptyListings = 0
      console.error('[EventRoom] Photo sync failed:', error)
    })
  }

  private async syncPhotosFromDrive(): Promise<void> {
    const event = this.event
    if (this.syncing || event?.status !== 'active') return

    this.syncing = true
    try {
      const listedAt = Date.now()
      const accessToken = await getSystemAccessToken(this.env)
      const listing = await listFolderImages(event.driveFolderId, accessToken)
      this.applyListing(event, listing, listedAt)
      await this.refreshTitle(event)
    } finally {
      this.syncing = false
    }
  }

  private applyListing(event: EventRecord, listing: DriveListing, listedAt: number): void {
    const { photos, added, removed, emptyListings } = diffPhotos({
      current: this.photos,
      listing,
      activityId: event.id,
      notifiedAt: this.notifiedAt,
      emptyListings: this.emptyListings,
      listedAt,
    })
    this.photos = photos
    this.emptyListings = emptyListings
    for (const [fileId, time] of this.notifiedAt) {
      if (time <= listedAt - LISTING_LAG_MS) this.notifiedAt.delete(fileId)
    }

    const now = Date.now()
    const isFirstSync = !this.photosReady
    this.photosReady = true
    this.lastSyncedAt = now

    // 第一次同步拿到的都是舊照片，逐張送會被投影頁當成剛上傳的重播一輪
    if (!isFirstSync) {
      for (const photo of added) {
        this.broadcast({ type: 'photo_added', photo }, 'display')
      }
    }
    const confirmedEmpty = photos.length === 0 && emptyListings >= 2
    if (
      isFirstSync ||
      removed.length > 0 ||
      (confirmedEmpty && emptyListings === 2) ||
      now - this.lastFullListAt >= FULL_LIST_INTERVAL_MS
    ) {
      this.lastFullListAt = now
      this.broadcast(
        {
          type: 'photos_synced',
          photos,
          ...(confirmedEmpty ? { confirmedEmpty: true as const } : {}),
          timestamp: now,
        },
        'display'
      )
    }
  }

  // --------------------------------------------------------------- Event

  /** 資料夾名稱就是活動標題。整個房間一分鐘最多問一次 Drive */
  private async refreshTitle(event: EventRecord): Promise<void> {
    const now = Date.now()
    if (now - this.lastTitleCheckAt < TITLE_REFRESH_INTERVAL_MS) return
    this.lastTitleCheckAt = now

    try {
      const accessToken = await getSystemAccessToken(this.env)
      const title = await getFolderName(event.driveFolderId, accessToken)
      if (title && title !== event.title) {
        event.title = title
        await this.persist({ title })
      }
    } catch (error) {
      console.error('[EventRoom] Failed to refresh title:', error)
    }
  }

  /**
   * 從 storage 還原活動。沒存過的活動也能從資料夾 ID 直接開起來。
   */
  private async restoreEvent(providedFolderId: string | null): Promise<EventRecord | null> {
    if (this.event) return this.event

    const stored = await this.state.storage.get<unknown>(STORAGE_KEYS)
    // 公開 ID 可以任意偽造，解出來的字串會拼進 Drive 查詢，格式不對就不收
    const folderId = [providedFolderId, stored.get('driveFolderId'), this.state.id.name].find(
      (id): id is string => typeof id === 'string' && validateDriveFolderId(id)
    )
    if (!folderId) return null

    const id = await toPublicId(folderId, this.env)
    // 上面等待的時候別的請求可能已經還原好了，不能蓋掉它
    if (this.event) return this.event

    const now = Date.now()
    const status = stored.get('status') === 'ended' ? 'ended' : 'active'
    const expiresAt = stored.get('expiresAt') as number | undefined
    const theme = stored.get('theme')

    this.hostToken = (stored.get('hostToken') as string | undefined) ?? null
    this.uploads = {
      recent: [],
      day: (stored.get('uploadDay') as DailyUploads | undefined) ?? null,
    }
    this.event = {
      id,
      title: stored.get('title') as string | undefined,
      createdAt: (stored.get('createdAt') as number | undefined) ?? now,
      expiresAt:
        expiresAt && (expiresAt > now || status === 'ended') ? expiresAt : now + EVENT_LIFETIME_MS,
      status,
      driveFolderId: folderId,
      theme: isValidTheme(theme) ? theme : DEFAULT_THEME,
    }
    return this.event
  }

  private async persist(values: Record<string, unknown>): Promise<void> {
    const defined = Object.entries(values).filter(([, value]) => value !== undefined)
    await this.state.storage.put(Object.fromEntries(defined))
  }

  private toPublicEvent(event: EventRecord): PublicEvent {
    return {
      id: event.id,
      title: event.title,
      createdAt: event.createdAt,
      expiresAt: event.expiresAt,
      status: event.status,
      photoCount: this.photos.length,
      participantCount: this.sessions.size,
      theme: event.theme,
    }
  }
}

function isValidSessionId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_SESSION_ID_LENGTH
}

function toDimension(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) > 0 ? (value as number) : undefined
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function errorResponse(error: string, message: string, status: number): Response {
  return jsonResponse({ error, message }, status)
}

function eventNotFound(): Response {
  return errorResponse('EVENT_NOT_FOUND', '找不到活動', 404)
}
