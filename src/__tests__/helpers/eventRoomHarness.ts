import { vi } from 'vitest'
import { EventRoom } from '../../durableObjects/EventRoom'
import type { Env, ServerMessage } from '../../types'

export const FOLDER_ID = '1QvBCmxEWaJAzY0oxmaXkvTQFmxenQ2Y6'

type Listener = (event: any) => void

export class FakeWebSocket {
  readyState = 1
  accepted = false
  throwOnSend = false
  sent: any[] = []
  closed: { code?: number; reason?: string } | null = null
  private listeners: Record<string, Listener[]> = {}

  accept() {
    this.accepted = true
  }

  addEventListener(type: string, listener: Listener) {
    ;(this.listeners[type] ??= []).push(listener)
  }

  send(data: string) {
    if (this.throwOnSend) throw new Error('socket is broken')
    this.sent.push(JSON.parse(data))
  }

  close(code?: number, reason?: string) {
    if (this.closed) throw new Error('already closed')
    this.closed = { code, reason }
    this.readyState = 3
  }

  emit(type: string, event: unknown = {}) {
    for (const listener of this.listeners[type] ?? []) listener(event)
  }

  /** 模擬 client 送訊息過來 */
  receive(message: unknown) {
    this.emit('message', { data: typeof message === 'string' ? message : JSON.stringify(message) })
  }

  ofType<T extends ServerMessage['type']>(type: T): Extract<ServerMessage, { type: T }>[] {
    return this.sent.filter(message => message.type === type)
  }
}

export class FakeStorage {
  data = new Map<string, unknown>()

  async get(key: string | string[]) {
    if (typeof key === 'string') return this.data.get(key)
    return new Map(key.filter(k => this.data.has(k)).map(k => [k, this.data.get(k)]))
  }

  async put(key: string | Record<string, unknown>, value?: unknown) {
    const entries = typeof key === 'string' ? [[key, value] as const] : Object.entries(key)
    for (const [k, v] of entries) {
      if (v === undefined) throw new TypeError(`put() called with undefined value for ${k}`)
      this.data.set(k, structuredClone(v))
    }
  }
}

export class FakeDrive {
  folderName = '婚禮'
  folder: { status: number; body: unknown } | null = null
  files: Record<string, unknown>[] = []
  listing: ((url: URL) => Response | Promise<Response>) | null = null
  listCalls: URL[] = []
  folderCalls: URL[] = []

  fetch = vi.fn(async (input: any): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    if (url.pathname === '/drive/v3/files') {
      this.listCalls.push(url)
      return this.listing ? this.listing(url) : json({ files: this.files })
    }
    if (url.pathname.startsWith('/drive/v3/files/')) {
      this.folderCalls.push(url)
      return this.folder
        ? json(this.folder.body, this.folder.status)
        : json({
            name: this.folderName,
            mimeType: 'application/vnd.google-apps.folder',
            capabilities: { canAddChildren: true },
          })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

export function driveFile(n: number, overrides: Record<string, unknown> = {}) {
  return {
    id: fileId(n),
    createdTime: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(),
    thumbnailLink: `https://lh3.googleusercontent.com/${fileId(n)}-v1=s220`,
    ...overrides,
  }
}

export function fileId(n: number): string {
  return `photo-file-id-${String(n).padStart(12, '0')}`
}

/**
 * Node 沒有 WebSocketPair，Response 也不接受 101；只在測試裡補上
 */
export function installWorkersGlobals(drive: FakeDrive): void {
  const NodeResponse = globalThis.Response
  class WorkersResponse extends NodeResponse {
    constructor(body?: any, init?: any) {
      if (init?.status !== 101) {
        super(body, init)
        return
      }
      super(null, { status: 200 })
      Object.defineProperty(this, 'status', { value: 101 })
      Object.defineProperty(this, 'webSocket', { value: init.webSocket })
    }
  }
  vi.stubGlobal('Response', WorkersResponse)
  vi.stubGlobal(
    'WebSocketPair',
    class {
      0 = new FakeWebSocket()
      1 = new FakeWebSocket()
      constructor() {
        serverSockets.push(this[1])
      }
    }
  )
  vi.stubGlobal('fetch', drive.fetch)
}

const serverSockets: FakeWebSocket[] = []

export function createEnv(overrides: Partial<Env> = {}): Env {
  return {
    GOOGLE_CLIENT_ID: 'client-id',
    GOOGLE_CLIENT_SECRET: 'client-secret',
    SYSTEM_GOOGLE_ACCESS_TOKEN: 'system-token',
    ...overrides,
  } as Env
}

export function createRoom(storage: FakeStorage, env: Env = createEnv()): EventRoom {
  return new EventRoom({ storage, id: { name: undefined } } as any, env)
}

export function roomRequest(
  room: EventRoom,
  method: string,
  path = '/',
  options: { token?: string; body?: unknown; folderId?: string | null } = {}
): Promise<Response> {
  const { token, body, folderId = FOLDER_ID } = options
  const query = folderId ? `?driveFolderId=${encodeURIComponent(folderId)}` : ''
  return room.fetch(
    new Request(`http://internal${path}${query}`, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  )
}

export async function initRoom(room: EventRoom, theme?: string): Promise<string> {
  const response = await roomRequest(room, 'POST', '/init', {
    body: { driveFolderId: FOLDER_ID, title: '婚禮', theme },
  })
  return (await response.json() as { hostToken: string }).hostToken
}

export async function connect(room: EventRoom): Promise<FakeWebSocket> {
  const response = await room.fetch(
    new Request(`http://internal/?driveFolderId=${FOLDER_ID}`, {
      headers: { Upgrade: 'websocket' },
    })
  )
  if (response.status !== 101) throw new Error(`Upgrade refused: ${response.status}`)
  return serverSockets[serverSockets.length - 1]
}

export async function join(
  room: EventRoom,
  sessionId: string,
  role: 'participant' | 'display' = 'participant'
): Promise<FakeWebSocket> {
  const ws = await connect(room)
  ws.receive({ type: 'join', sessionId, role })
  return ws
}

/** 讓排隊中的 promise 跑完，時間不往前走 */
export const flush = () => vi.advanceTimersByTimeAsync(0)
export const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)
