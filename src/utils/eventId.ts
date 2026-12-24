/**
 * 活動網址裡的 ID ⇄ Drive 資料夾 ID
 *
 * 資料夾 ID 等於主辦人的鑰匙，不能讓訪客從網址反推。用 AES-CTR 加密，IV 取自內容的 HMAC：
 * 同一個資料夾永遠得到同一個網址，而且改過的 ID 會驗證失敗。
 */

import { encryptId as encodeLegacyId, decryptId as decodeLegacyId } from './crypto'
import { validateDriveFolderId } from './validation'

const IV_BYTES = 16

export interface EventIdEnv {
  /** Worker secret。沒設定時沿用舊的編碼，活動照常能用但擋不住反推 */
  EVENT_ID_KEY?: string
}

interface Keys {
  cipher: CryptoKey
  mac: CryptoKey
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

// 只快取算好的金鑰，不快取 promise：Workers 不能跨請求共用進行中的工作
const keyCache = new Map<string, Keys>()

async function loadKeys(secret: string): Promise<Keys> {
  const cached = keyCache.get(secret)
  if (cached) return cached

  const root = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, [
    'deriveKey',
  ])
  const params = (info: string) => ({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: new Uint8Array(),
    info: encoder.encode(info),
  })
  const [cipher, mac] = await Promise.all([
    crypto.subtle.deriveKey(
      params('memento/event-id/encrypt'),
      root,
      { name: 'AES-CTR', length: 256 },
      false,
      ['encrypt', 'decrypt']
    ),
    crypto.subtle.deriveKey(
      params('memento/event-id/mac'),
      root,
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign']
    ),
  ])
  const keys = { cipher, mac }
  keyCache.set(secret, keys)
  return keys
}

async function deriveIv(mac: CryptoKey, plain: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', mac, plain)).slice(0, IV_BYTES)
}

const ctr = (iv: Uint8Array) => ({ name: 'AES-CTR', counter: iv, length: 64 })

export async function toPublicId(folderId: string, env: EventIdEnv): Promise<string> {
  if (!env.EVENT_ID_KEY) return encodeLegacyId(folderId)

  const { cipher, mac } = await loadKeys(env.EVENT_ID_KEY)
  const plain = encoder.encode(folderId)
  const iv = await deriveIv(mac, plain)
  const body = new Uint8Array(await crypto.subtle.encrypt(ctr(iv), cipher, plain))
  return toBase64Url(Uint8Array.of(...iv, ...body))
}

/**
 * 解不出合法的資料夾 ID 就回 null。
 * 先試 AES，不是的話再當成舊網址解：已經發出去的活動連結要繼續能用。
 */
export async function toFolderId(publicId: string, env: EventIdEnv): Promise<string | null> {
  if (env.EVENT_ID_KEY) {
    const folderId = await decrypt(publicId, env.EVENT_ID_KEY)
    if (folderId) return folderId
  }
  const legacy = decodeLegacyId(publicId)
  return validateDriveFolderId(legacy) ? legacy : null
}

async function decrypt(publicId: string, secret: string): Promise<string | null> {
  const bytes = fromBase64Url(publicId)
  if (!bytes || bytes.length <= IV_BYTES) return null

  const { cipher, mac } = await loadKeys(secret)
  const iv = bytes.slice(0, IV_BYTES)
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(ctr(iv), cipher, bytes.slice(IV_BYTES))
  )
  const expected = await deriveIv(mac, plain)
  if (expected.reduce((diff, byte, i) => diff | (byte ^ iv[i]), 0) !== 0) return null
  return decoder.decode(plain)
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function fromBase64Url(text: string): Uint8Array | null {
  try {
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
    return Uint8Array.from(binary, char => char.charCodeAt(0))
  } catch {
    return null
  }
}
