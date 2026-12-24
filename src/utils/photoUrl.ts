const PHOTO_HOSTS = ['googleusercontent.com', 'drive.google.com', 'lh3.google.com']

/**
 * 訪客送來的網址會直接上投影幕，只放行 Google 的圖片網域
 */
export function isGooglePhotoUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false
  try {
    const { protocol, hostname } = new URL(url)
    return (
      protocol === 'https:' &&
      PHOTO_HOSTS.some(host => hostname === host || hostname.endsWith(`.${host}`))
    )
  } catch {
    return false
  }
}

/**
 * uc 與 webContentLink 會被 CORS / OpaqueResponseBlocking 擋掉，所以一律用縮圖網址
 */
export function buildPhotoUrls(
  fileId: string,
  thumbnailLink?: string
): { thumbnailUrl: string; fullUrl: string } {
  if (!thumbnailLink) {
    const base = `https://drive.google.com/thumbnail?id=${fileId}`
    // 不用 s0：那是 5–20MB 的原圖，現場網路撐不住
    return { thumbnailUrl: `${base}&sz=w400`, fullUrl: `${base}&sz=w1920` }
  }
  return {
    thumbnailUrl: thumbnailLink,
    fullUrl: thumbnailLink.replace(/=s\d+$/, '=s0'),
  }
}
