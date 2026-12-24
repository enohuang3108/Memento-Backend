import type {
  ApiError,
  CreateEventRequest,
  CreateEventResponse,
  Env,
  Event,
} from '../types'
import { toFolderId, toPublicId } from '../utils/eventId'
import { isValidTheme } from '../utils/theme'
import { validateDriveFolderId } from '../utils/validation'
import { checkFolderAccess, type FolderCheck } from '../services/driveFolder'
import { getSystemAccessToken } from '../services/systemTokenManager'

/**
 * Create a new event/activity
 * POST /events
 */
export async function createEvent(request: Request, env: Env): Promise<Response> {
  try {
    const body = await request.json() as CreateEventRequest

    // Validate Google Drive Folder ID (required)
    if (!body.driveFolderId) {
      return errorResponse('MISSING_DRIVE_FOLDER_ID', 'Google Drive Folder ID is required', 400)
    }

    if (!validateDriveFolderId(body.driveFolderId)) {
      return errorResponse('INVALID_DRIVE_FOLDER_ID', 'Invalid Google Drive Folder ID format', 400)
    }

    if (body.theme !== undefined && !isValidTheme(body.theme)) {
      return errorResponse('INVALID_THEME', '主題格式不正確', 400)
    }

    const folder = await checkFolder(body.driveFolderId, env)
    if (folder.access === 'denied') {
      return errorResponse(
        'DRIVE_FOLDER_DENIED',
        '無法存取這個 Google Drive 資料夾，請確認連結正確，並已共用給系統帳號',
        422
      )
    }
    if (folder.access === 'not_folder') {
      return errorResponse('DRIVE_NOT_A_FOLDER', '這個連結不是 Google Drive 資料夾', 422)
    }

    // Use Drive Folder ID as the internal Activity ID
    const internalId = body.driveFolderId

    // Encrypted ID for public use (URL, QR Code)
    const publicId = await toPublicId(internalId, env)

    // Get DO stub and initialize event
    const durableObjectId = env.EVENT_ROOM.idFromName(internalId)
    const stub = env.EVENT_ROOM.get(durableObjectId)

    // Initialize event in DO
    const initRequest = new Request('http://internal/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: folder.name,
        driveFolderId: body.driveFolderId,
        theme: body.theme,
      }),
    })

    const initResponse = await stub.fetch(initRequest)

    if (!initResponse.ok && initResponse.status !== 409) {
      const error = await initResponse.json() as ApiError
      return errorResponse('INIT_FAILED', error.message || 'Failed to initialize event', 500)
    }

    // 活動已存在時也會給同一把 hostToken，主辦人換裝置靠這條路取回權限
    const initData = await initResponse.json() as { event?: Event; hostToken: string }
    let event = initData.event

    if (initResponse.status === 409) {
      const getResponse = await stub.fetch(
        new Request(roomUrl(internalId), { method: 'GET' })
      )
      if (!getResponse.ok) {
        return errorResponse('FETCH_FAILED', 'Failed to fetch existing event', 500)
      }
      event = (await getResponse.json() as { event: Event }).event
    }

    if (!event) {
      return errorResponse('INIT_FAILED', 'Failed to initialize event', 500)
    }

    // Generate QR code URL (pointing to participant page with Encrypted ID)
    const baseUrl = getBaseUrl(request)
    const qrCodeUrl = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(
      `${baseUrl}/event/${publicId}`
    )}`

    const response: CreateEventResponse = {
      event,
      hostToken: initData.hostToken,
      qrCodeUrl,
      driveAccess: folder.access,
    }

    return new Response(JSON.stringify(response), {
      status: 201,
      headers: { 'Content-Type': 'application/json' },
    })
  } catch (error) {
    console.error('Create event error:', error)
    return errorResponse('INTERNAL_ERROR', 'Failed to create event', 500)
  }
}

/**
 * Get event details
 * GET /events/:activityId
 */
export async function getEvent(activityId: string, env: Env): Promise<Response> {
  try {
    // Decrypt the public ID to get the internal Drive Folder ID
    const internalId = await toFolderId(activityId, env)

    if (!internalId) {
       return errorResponse('INVALID_ACTIVITY_ID', 'Invalid activity code', 400)
    }

    // Get DO stub
    const durableObjectId = env.EVENT_ROOM.idFromName(internalId)
    const stub = env.EVENT_ROOM.get(durableObjectId)

    // Get event from DO (with driveFolderId for auto-restart)
    const doRequest = new Request(roomUrl(internalId), { method: 'GET' })

    const doResponse = await stub.fetch(doRequest)
    if (!doResponse.ok) {
      if (doResponse.status === 404) {
        return errorResponse('EVENT_NOT_FOUND', 'Event not found', 404)
      }
      return errorResponse('FETCH_FAILED', 'Failed to fetch event', 500)
    }

    const data = await doResponse.json()
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  } catch (error) {
    console.error('Get event error:', error)
    return errorResponse('INTERNAL_ERROR', 'Failed to get event', 500)
  }
}

/**
 * Update event settings (host only)
 * PATCH /events/:activityId
 */
export async function updateEvent(
  activityId: string,
  request: Request,
  env: Env
): Promise<Response> {
  try {
    const internalId = await toFolderId(activityId, env)

    if (!internalId) {
      return errorResponse('INVALID_ACTIVITY_ID', 'Invalid activity code', 400)
    }

    const stub = env.EVENT_ROOM.get(env.EVENT_ROOM.idFromName(internalId))
    const doResponse = await stub.fetch(
      new Request(roomUrl(internalId), {
        method: 'PATCH',
        headers: hostHeaders(request.headers.get('Authorization')),
        body: await request.text(),
      })
    )
    return doResponse.status >= 500
      ? errorResponse('UPDATE_FAILED', 'Failed to update event', 500)
      : relay(doResponse)
  } catch (error) {
    console.error('Update event error:', error)
    return errorResponse('INTERNAL_ERROR', 'Failed to update event', 500)
  }
}

/**
 * End an event (host only)
 * DELETE /events/:activityId
 */
export async function endEvent(
  activityId: string,
  env: Env,
  authorization: string | null = null
): Promise<Response> {
  try {
    // Decrypt the public ID to get the internal Drive Folder ID
    const internalId = await toFolderId(activityId, env)

    if (!internalId) {
       return errorResponse('INVALID_ACTIVITY_ID', 'Invalid activity code', 400)
    }

    // Get DO stub
    const durableObjectId = env.EVENT_ROOM.idFromName(internalId)
    const stub = env.EVENT_ROOM.get(durableObjectId)

    // End event in DO
    const doRequest = new Request(roomUrl(internalId), {
      method: 'DELETE',
      headers: hostHeaders(authorization),
    })

    const doResponse = await stub.fetch(doRequest)
    if (!doResponse.ok) {
      if (doResponse.status === 404) {
        return errorResponse('EVENT_NOT_FOUND', 'Event not found', 404)
      }
      if (doResponse.status === 401 || doResponse.status === 403) {
        return relay(doResponse)
      }
      return errorResponse('END_FAILED', 'Failed to end event', 500)
    }

    const data = await doResponse.json()
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  } catch (error) {
    console.error('End event error:', error)
    return errorResponse('INTERNAL_ERROR', 'Failed to end event', 500)
  }
}

/**
 * 查不出結果（沒授權、逾時、Drive 掛掉）不擋主辦人建立活動
 */
async function checkFolder(folderId: string, env: Env): Promise<FolderCheck> {
  try {
    return await checkFolderAccess(folderId, await getSystemAccessToken(env))
  } catch (error) {
    console.error('[createEvent] Failed to check Drive folder:', error)
    return { access: 'unknown' }
  }
}

/** DO 被回收後要靠 driveFolderId 重新開起來，所以每次都要帶 */
function roomUrl(internalId: string): string {
  return `http://internal/?driveFolderId=${encodeURIComponent(internalId)}`
}

function hostHeaders(authorization: string | null): Record<string, string> {
  return authorization ? { Authorization: authorization } : {}
}

async function relay(response: Response): Promise<Response> {
  return new Response(await response.text(), {
    status: response.status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/**
 * Extract base URL from request
 */
function getBaseUrl(request: Request): string {
  const url = new URL(request.url)
  return `${url.protocol}//${url.host}`
}

/**
 * Create error response
 */
function errorResponse(code: string, message: string, status: number): Response {
  const error: ApiError = {
    error: code,
    message,
  }

  return new Response(JSON.stringify(error), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}
