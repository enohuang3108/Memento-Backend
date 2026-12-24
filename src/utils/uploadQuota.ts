/**
 * 每場活動的上傳額度。照片都算在系統帳號的雲端空間裡，被灌爆的話所有活動都傳不了。
 *
 * 只看活動、不看 IP：同一個場地的訪客會共用一個 Wi-Fi IP，用 IP 限制會擋到真的訪客。
 */

const BURST_LIMIT = 50
const BURST_WINDOW_MS = 10_000

/** 一場活動最多 500 人，平均每人 10 張 */
export const DAILY_LIMIT = 5000
const DAY_MS = 24 * 60 * 60 * 1000

export interface DailyUploads {
  startedAt: number
  count: number
}

export interface UploadUsage {
  recent: number[]
  day: DailyUploads | null
}

export type Reservation =
  | { allowed: true; usage: UploadUsage }
  | { allowed: false; reason: 'burst'; retryAfter: number }
  | { allowed: false; reason: 'daily' }

export function reserveUpload(usage: UploadUsage, now: number): Reservation {
  const day =
    usage.day && now - usage.day.startedAt < DAY_MS ? usage.day : { startedAt: now, count: 0 }
  if (day.count >= DAILY_LIMIT) return { allowed: false, reason: 'daily' }

  const recent = usage.recent.filter(time => now - time < BURST_WINDOW_MS)
  if (recent.length >= BURST_LIMIT) {
    return { allowed: false, reason: 'burst', retryAfter: BURST_WINDOW_MS - (now - recent[0]) }
  }

  return {
    allowed: true,
    usage: { recent: [...recent, now], day: { ...day, count: day.count + 1 } },
  }
}
