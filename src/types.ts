// Core domain types based on data-model.md

export interface Event {
  id: string // Encrypted activity code (public ID)
  title?: string
  createdAt: number
  expiresAt?: number
  status: 'active' | 'ended'
  photoCount: number
  participantCount: number
  theme: string
}

// DO 內部狀態。driveFolderId 等同主辦人身分，不能放進任何公開回應
export interface EventRecord extends Omit<Event, 'photoCount' | 'participantCount'> {
  driveFolderId: string
}

export type DriveAccess = 'ok' | 'readonly' | 'unknown'

export interface Photo {
  id: string // 等於 driveFileId，DO 重啟後才不會變
  activityId: string
  sessionId: string
  driveFileId: string
  thumbnailUrl: string
  fullUrl: string
  uploadedAt: number
  width?: number
  height?: number
}

export interface DanmakuMessage {
  id: string // ULID
  content: string
  sessionId: string
  timestamp: number
}

// WebSocket message types
export type ClientMessage =
  | { type: 'join'; sessionId: string; role: 'participant' | 'display' }
  | { type: 'photo_added'; driveFileId: string; thumbnailUrl: string; fullUrl: string; width?: number; height?: number }
  | { type: 'danmaku'; content: string }
  | { type: 'ping' }

export type ServerMessage =
  | {
      type: 'joined'
      activityId: string
      title?: string
      theme: string
      status: Event['status']
      photos: Photo[]
      photosReady: boolean
      photoCount: number
      participantCount: number
      timestamp: number
    }
  // confirmedEmpty：連續兩次列出空清單，確定是主辦人刪光了，不是 Drive 或重啟造成的
  | { type: 'photos_synced'; photos: Photo[]; confirmedEmpty?: true; timestamp: number }
  | { type: 'photo_added'; photo: Photo }
  | { type: 'theme_changed'; theme: string; timestamp: number }
  | { type: 'event_updated'; title?: string; photoCount: number; participantCount: number; timestamp: number }
  // 不帶發送者的 sessionId：拿到它就能冒充對方重連，把人踢下線
  | { type: 'danmaku'; id: string; content: string; timestamp: number }
  | { type: 'activity_ended'; activityId: string; reason: string; timestamp: number }
  | { type: 'pong' }
  | { type: 'error'; code: string; message: string; retryAfter?: number }

// API request/response types
export interface CreateEventRequest {
  driveFolderId: string // Required: Google Drive folder ID for photo storage
  theme?: string
}

export interface CreateEventResponse {
  event: Event
  hostToken: string
  qrCodeUrl: string
  driveAccess: DriveAccess
}

export interface AddPhotoRequest {
  driveFileId: string
  thumbnailUrl: string
  fullUrl: string
  sessionId: string
  width?: number
  height?: number
}

export interface AddPhotoResponse {
  photo: Photo
}

export interface GetPhotosResponse {
  photos: Photo[]
  total: number
  hasMore: boolean
}

export interface ActivityStatistics {
  activityId: string
  photoCount: number
  participantCount: number
  activeConnections: number
  totalDanmakuSent: number
}

export interface ApiError {
  error: string
  message: string
  details?: Record<string, unknown>
}

// Cloudflare Workers environment bindings
export interface Env {
  EVENT_ROOM: DurableObjectNamespace
  CORS_ALLOWED_ORIGINS?: string

  // Google OAuth 2.0 credentials
  GOOGLE_CLIENT_ID: string
  GOOGLE_CLIENT_SECRET: string
  /** 只有這個 Google 帳號能更新系統授權 */
  SYSTEM_GOOGLE_EMAIL?: string

  /** 加密活動網址用（見 utils/eventId.ts）。換掉它，用它產生過的活動網址全部失效 */
  EVENT_ID_KEY?: string
  // System-level tokens (stored in KV or secrets)
  SYSTEM_TOKENS?: KVNamespace
  SYSTEM_GOOGLE_REFRESH_TOKEN?: string
  SYSTEM_GOOGLE_ACCESS_TOKEN?: string
  SYSTEM_GOOGLE_TOKEN_EXPIRY?: string
}

// Re-export Cloudflare Workers types
import type {
  DurableObjectNamespace as DONamespace,
  DurableObjectState as DOState,
  KVNamespace as KVNs
} from '@cloudflare/workers-types'

export type DurableObjectNamespace = DONamespace
export type DurableObjectState<T = Record<string, never>> = DOState<T>
export type KVNamespace = KVNs
