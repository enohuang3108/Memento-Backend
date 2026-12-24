import type { DriveAccess } from '../types'
import type { DriveImage, DriveListing } from '../utils/photoSync'

const FILES_URL = 'https://www.googleapis.com/drive/v3/files'
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder'
const PAGE_SIZE = 1000 // files.list 的單頁上限
const TIMEOUT_MS = 10_000

export const MAX_PHOTOS = 2000

export type FolderCheck =
  | { access: DriveAccess; name?: string }
  | { access: 'denied' | 'not_folder'; name?: undefined }

/**
 * 建立活動前先確認系統帳號看得到、也寫得進這個資料夾
 */
export async function checkFolderAccess(
  folderId: string,
  accessToken: string
): Promise<FolderCheck> {
  const params = new URLSearchParams({
    fields: 'name,mimeType,capabilities(canAddChildren)',
    supportsAllDrives: 'true',
  })
  const response = await driveGet(`${FILES_URL}/${folderId}?${params}`, accessToken)

  if (response.status === 404) return { access: 'denied' }
  if (response.status === 403) {
    // Drive 用同一個 403 表示「呼叫太頻繁」，那不是主辦人的權限問題
    const reason = await response.text()
    return { access: /rateLimitExceeded/i.test(reason) ? 'unknown' : 'denied' }
  }
  if (!response.ok) {
    console.error(`[checkFolderAccess] Drive API returned ${response.status}`)
    return { access: 'unknown' }
  }

  const folder = await response.json() as {
    name?: string
    mimeType?: string
    capabilities?: { canAddChildren?: boolean }
  }
  if (folder.mimeType !== FOLDER_MIME_TYPE) {
    return { access: 'not_folder' }
  }
  return {
    access: folder.capabilities?.canAddChildren === false ? 'readonly' : 'ok',
    name: folder.name,
  }
}

/**
 * 列出資料夾裡的圖片，新的在前。任何一頁失敗就整個丟錯，不回傳半份清單。
 */
export async function listFolderImages(
  folderId: string,
  accessToken: string
): Promise<DriveListing> {
  const files: DriveImage[] = []
  let searchedAll = true
  let pageToken: string | undefined

  do {
    const params = new URLSearchParams({
      // API 預設會把垃圾桶裡的檔案也列出來
      q: `'${folderId}' in parents and mimeType contains 'image/' and trashed=false`,
      fields:
        'files(id,createdTime,thumbnailLink,imageMediaMetadata(width,height)),nextPageToken,incompleteSearch',
      orderBy: 'createdTime desc',
      pageSize: String(PAGE_SIZE),
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      ...(pageToken ? { pageToken } : {}),
    })
    const response = await driveGet(`${FILES_URL}?${params}`, accessToken)
    if (!response.ok) {
      throw new Error(`Drive files.list returned ${response.status}: ${await response.text()}`)
    }

    const page = await response.json() as {
      files?: DriveImage[]
      nextPageToken?: string
      incompleteSearch?: boolean
    }
    if (!Array.isArray(page.files)) {
      throw new Error('Drive files.list returned no files array')
    }

    files.push(...page.files)
    searchedAll = searchedAll && !page.incompleteSearch
    pageToken = page.nextPageToken
  } while (pageToken && files.length < MAX_PHOTOS)

  return {
    files: files.slice(0, MAX_PHOTOS),
    complete: searchedAll && !pageToken && files.length <= MAX_PHOTOS,
  }
}

function driveGet(url: string, accessToken: string): Promise<Response> {
  return fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
}
