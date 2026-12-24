import type { Photo } from '../types'
import { buildPhotoUrls } from './photoUrl'

export interface DriveImage {
  id: string
  createdTime?: string
  thumbnailLink?: string
  imageMediaMetadata?: { width?: number; height?: number }
}

export interface DriveListing {
  files: DriveImage[]
  /** false = 清單被截斷或 Drive 自己說沒查完，不能拿來判斷「照片不見了」 */
  complete: boolean
}

export interface PhotoDiffInput {
  current: Photo[]
  listing: DriveListing
  activityId: string
  /** driveFileId -> 收到上傳通知的時間 */
  notifiedAt: ReadonlyMap<string, number>
  /** 到上一次為止，連續幾次列出空清單 */
  emptyListings: number
  /** 開始列清單的時間，不是列完的時間 */
  listedAt: number
}

export interface PhotoDiff {
  photos: Photo[]
  added: Photo[]
  removed: Photo[]
  emptyListings: number
}

/** 剛上傳的檔案可能晚一點才出現在 files.list */
export const LISTING_LAG_MS = 60_000

export function sortByUploadTime(photos: Photo[]): Photo[] {
  return [...photos].sort(
    (a, b) => a.uploadedAt - b.uploadedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )
}

export function diffPhotos(input: PhotoDiffInput): PhotoDiff {
  const { current, listing, activityId, notifiedAt, listedAt } = input
  const known = new Map(current.map(photo => [photo.driveFileId, photo]))
  const listed = new Map(
    listing.files.map(file => [
      file.id,
      toPhoto(file, known.get(file.id), activityId, listedAt),
    ])
  )

  const isEmpty = listing.complete && listed.size === 0
  const emptyListings = isEmpty ? input.emptyListings + 1 : 0

  // 單獨一次空清單比較像 Drive 出錯，不像主辦人刪光照片
  const canRemove = listing.complete && (!isEmpty || emptyListings >= 2)
  const isRecent = (photo: Photo) =>
    (notifiedAt.get(photo.driveFileId) ?? -Infinity) > listedAt - LISTING_LAG_MS

  const missing = current.filter(photo => !listed.has(photo.driveFileId))
  const removed = canRemove ? missing.filter(photo => !isRecent(photo)) : []
  const removedIds = new Set(removed.map(photo => photo.driveFileId))
  const kept = missing.filter(photo => !removedIds.has(photo.driveFileId))

  const photos = sortByUploadTime([...listed.values(), ...kept])
  return {
    photos,
    added: photos.filter(photo => !known.has(photo.driveFileId)),
    removed,
    emptyListings,
  }
}

function toPhoto(
  file: DriveImage,
  existing: Photo | undefined,
  activityId: string,
  fallbackTime: number
): Photo {
  const createdAt = Date.parse(file.createdTime ?? '')
  return {
    id: file.id,
    activityId,
    sessionId: existing?.sessionId ?? 'system',
    driveFileId: file.id,
    // thumbnailLink 幾小時就過期，已經有的照片也要換成這次拿到的網址
    ...buildPhotoUrls(file.id, file.thumbnailLink),
    uploadedAt: Number.isNaN(createdAt) ? existing?.uploadedAt ?? fallbackTime : createdAt,
    width: existing?.width ?? file.imageMediaMetadata?.width,
    height: existing?.height ?? file.imageMediaMetadata?.height,
  }
}
