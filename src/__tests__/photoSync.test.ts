import { describe, expect, it } from 'vitest'
import type { Photo } from '../types'
import { diffPhotos, type DriveListing, type PhotoDiffInput } from '../utils/photoSync'
import { driveFile, fileId } from './helpers/eventRoomHarness'

const NOW = Date.UTC(2026, 5, 1)

const listing = (ids: number[], complete = true): DriveListing => ({
  files: ids.map(n => driveFile(n)),
  complete,
})

const diff = (input: Partial<PhotoDiffInput>) =>
  diffPhotos({
    current: [],
    listing: listing([]),
    activityId: 'event',
    notifiedAt: new Map(),
    emptyListings: 0,
    listedAt: NOW,
    ...input,
  })

const photosOf = (ids: number[]): Photo[] => diff({ listing: listing(ids) }).photos
const ids = (photos: Photo[]) => photos.map(photo => photo.id)

describe('diffPhotos', () => {
  it('id 等於 driveFileId，uploadedAt 用 createdTime，由舊到新排序', () => {
    const { photos } = diff({ listing: listing([3, 1, 2]) })
    expect(ids(photos)).toEqual([fileId(1), fileId(2), fileId(3)])
    expect(photos[0].driveFileId).toBe(photos[0].id)
    expect(photos[0].uploadedAt).toBe(Date.parse(driveFile(1).createdTime))
  })

  it('刷新網址時保留上傳者與尺寸', () => {
    const current = photosOf([1]).map(photo => ({ ...photo, sessionId: 'guest', width: 800 }))
    const file = driveFile(1, {
      thumbnailLink: 'https://lh3.googleusercontent.com/new=s220',
      imageMediaMetadata: { width: 600 },
    })
    const result = diff({ current, listing: { files: [file], complete: true } })
    expect(result.photos[0]).toMatchObject({
      sessionId: 'guest',
      width: 800,
      thumbnailUrl: 'https://lh3.googleusercontent.com/new=s220',
      fullUrl: 'https://lh3.googleusercontent.com/new=s0',
    })
    expect(result.added).toEqual([])
    expect(result.removed).toEqual([])
  })

  it('清單不完整時保留沒列到的照片，仍會加入新照片', () => {
    const result = diff({ current: photosOf([1, 2]), listing: listing([2, 3], false) })
    expect(ids(result.photos)).toEqual([fileId(1), fileId(2), fileId(3)])
    expect(ids(result.added)).toEqual([fileId(3)])
  })

  it('60 秒的寬限從開始列清單的時間算', () => {
    const current = photosOf([1, 2])
    const withNotice = (time: number) =>
      ids(diff({ current, listing: listing([2]), notifiedAt: new Map([[fileId(1), time]]) }).removed)
    expect(withNotice(NOW - 59_999)).toEqual([])
    expect(withNotice(NOW - 60_000)).toEqual([fileId(1)])
  })

  it('空清單第二次才算數；不完整的空清單不計數', () => {
    const current = photosOf([1])
    const first = diff({ current })
    expect(first.photos).toHaveLength(1)
    expect(diff({ current, emptyListings: first.emptyListings }).photos).toEqual([])

    const partial = diff({ current, emptyListings: 1, listing: listing([], false) })
    expect(partial.photos).toHaveLength(1)
    expect(partial.emptyListings).toBe(0)
  })
})
