import { describe, expect, it } from 'vitest'
import { encryptId as encodeLegacyId } from '../utils/crypto'
import { toFolderId, toPublicId } from '../utils/eventId'

const FOLDER = '1QvBCmxEWaJAzY0oxmaXkvTQFmxenQ2Y6'
const env = { EVENT_ID_KEY: 'test-key-a' }

const bytesOf = (id: string) =>
  Uint8Array.from(atob(id.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))

/** 舊編碼的弱點：自己建一個活動，拿資料夾 ID 和網址 XOR 就得到金鑰，再拿去解別人的網址 */
function xorAttack(knownFolder: string, knownId: string, targetId: string): string {
  const known = bytesOf(knownId)
  return Array.from(bytesOf(targetId), (byte, i) =>
    String.fromCharCode(byte ^ known[i] ^ knownFolder.charCodeAt(i))
  ).join('')
}

describe('活動網址加密', () => {
  it('加密後能還原，同一個資料夾永遠得到同一個網址', async () => {
    const id = await toPublicId(FOLDER, env)
    expect(id).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(await toPublicId(FOLDER, env)).toBe(id)
    expect(await toFolderId(id, env)).toBe(FOLDER)
  })

  it('知道自己活動的資料夾與網址，也推不出別人的', async () => {
    const mine = '1MyOwnFolderIdUsedForTheAttack_00'
    expect(xorAttack(mine, encodeLegacyId(mine), encodeLegacyId(FOLDER))).toBe(FOLDER)
    expect(
      xorAttack(mine, await toPublicId(mine, env), await toPublicId(FOLDER, env))
    ).not.toContain(FOLDER.slice(0, 6))
  })

  it('改過任何一個字元都解不回原本的資料夾', async () => {
    const id = await toPublicId(FOLDER, env)
    // 最後一個字元有幾個位元不帶資料，改了不影響內容，所以不測它
    for (let i = 0; i < id.length - 1; i += 4) {
      const changed = id.slice(0, i) + (id[i] === 'A' ? 'B' : 'A') + id.slice(i + 1)
      expect(await toFolderId(changed, env)).toBeNull()
    }
  })

  it('用別把金鑰加密的網址解不開', async () => {
    const id = await toPublicId(FOLDER, { EVENT_ID_KEY: 'test-key-b' })
    expect(await toFolderId(id, env)).toBeNull()
  })

  it('改版前發出去的網址繼續能用', async () => {
    expect(await toFolderId(encodeLegacyId(FOLDER), env)).toBe(FOLDER)
  })

  it('沒設定金鑰時沿用舊編碼，活動照常能開', async () => {
    const id = await toPublicId(FOLDER, {})
    expect(id).toBe(encodeLegacyId(FOLDER))
    expect(await toFolderId(id, {})).toBe(FOLDER)
  })

  it.each(['', 'invalid-id', '%%%', '_'.repeat(200)])('亂填的 ID %j 回 null，不丟錯', async id => {
    expect(await toFolderId(id, env)).toBeNull()
    expect(await toFolderId(id, {})).toBeNull()
  })
})
