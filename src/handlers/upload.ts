/**
 * Photo Upload Handler
 * Handles file uploads from clients and stores them in Google Drive using system OAuth token
 */

import { uploadToGoogleDriveOAuth } from '../services/googleDriveOAuth'
import { getSystemAccessToken } from '../services/systemTokenManager'
import type { Env } from '../types'
import { toFolderId } from '../utils/eventId'

interface UploadResponse {
  driveFileId: string
  thumbnailUrl: string
  fullUrl: string
  width?: number
  height?: number
}

/** message 會原樣顯示給訪客 */
class UploadError extends Error {
  constructor(
    message: string,
    readonly code = 'upload_failed',
    readonly status = 400,
    readonly retryAfter?: number
  ) {
    super(message)
  }
}

/**
 * Parse multipart/form-data
 */
async function parseMultipartFormData(request: Request): Promise<{
  file: ArrayBuffer
  fileName: string
  mimeType: string
  activityId: string
  width?: number
  height?: number
}> {
  const contentType = request.headers.get('Content-Type')
  if (!contentType?.includes('multipart/form-data')) {
    throw new UploadError('上傳格式不正確')
  }

  const formData = await request.formData().catch(() => {
    throw new UploadError('上傳格式不正確')
  })

  const file = formData.get('file') as unknown as File
  const activityId = formData.get('activityId') as string
  const width = formData.get('width')
  const height = formData.get('height')

  if (!file || typeof file === 'string') {
    throw new UploadError('沒有收到照片檔案')
  }

  if (!activityId) {
    throw new UploadError('缺少活動代碼')
  }

  // Validate file type
  if (!file.type.startsWith('image/')) {
    throw new UploadError('只能上傳圖片檔')
  }

  // Validate file size (max 20MB)
  if (file.size > 20 * 1024 * 1024) {
    throw new UploadError('檔案大小不可超過 20MB')
  }

  return {
    file: await file.arrayBuffer(),
    fileName: file.name,
    mimeType: file.type,
    activityId,
    width: width ? parseInt(width as string) : undefined,
    height: height ? parseInt(height as string) : undefined,
  }
}

/**
 * Handle photo upload request
 */
export async function handlePhotoUpload(request: Request, env: Env): Promise<Response> {
  try {
    // Parse form data
    const { file, fileName, mimeType, activityId, width, height } =
      await parseMultipartFormData(request)

    // Decrypt activity ID to get internal Drive Folder ID
    const internalId = await toFolderId(activityId, env)

    if (!internalId) {
      throw new UploadError('活動代碼不正確')
    }

    // Get event data from Durable Object to get folderId
    const durableObjectId = env.EVENT_ROOM.idFromName(internalId)
    const stub = env.EVENT_ROOM.get(durableObjectId)

    // DO 可能剛被回收，要帶 driveFolderId 才能重新開起來
    const folderQuery = `driveFolderId=${encodeURIComponent(internalId)}`
    const reservation = await stub.fetch(
      new Request(`http://internal/reserve-upload?${folderQuery}`, { method: 'POST' })
    )
    if (reservation.status >= 500) {
      throw new Error(`EventRoom returned ${reservation.status}`)
    }
    if (!reservation.ok) {
      const { error, message, retryAfter } = (await reservation.json()) as {
        error: string
        message: string
        retryAfter?: number
      }
      throw new UploadError(message, error, reservation.status, retryAfter)
    }

    // Get system access token (auto-refreshes if needed)
    const accessToken = await getSystemAccessToken(env)

    // Upload to Google Drive using system token
    const result = await uploadToGoogleDriveOAuth(
      { file, fileName, mimeType, folderId: internalId },
      accessToken
    )

    const response: UploadResponse = {
      driveFileId: result.driveFileId,
      thumbnailUrl: result.thumbnailUrl,
      fullUrl: result.fullUrl,
      width,
      height,
    }

    // Notify Durable Object immediately for instant display (reduces 10s delay)
    try {
      await stub.fetch(
        new Request(`http://internal/notify-photo?${folderQuery}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            driveFileId: result.driveFileId,
            thumbnailUrl: result.thumbnailUrl,
            fullUrl: result.fullUrl,
            createdTime: result.createdTime,
            width,
            height,
          }),
        })
      )
    } catch (notifyError) {
      // Log but don't fail the upload - photo will be picked up by polling
      console.error('Failed to notify DO of new photo:', notifyError)
    }

    return new Response(JSON.stringify(response), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  } catch (error) {
    console.error('Upload error:', error)

    // 內部錯誤可能帶著 Drive 的原始回應，不能給訪客看
    const { code, message, status, retryAfter } =
      error instanceof UploadError
        ? error
        : new UploadError('照片上傳失敗，請稍後再試', 'upload_failed', 500)
    return new Response(JSON.stringify({ error: code, message, retryAfter }), {
      status,
      headers: {
        'Content-Type': 'application/json',
        ...(retryAfter ? { 'Retry-After': String(Math.ceil(retryAfter / 1000)) } : {}),
      },
    })
  }
}
