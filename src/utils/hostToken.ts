export function generateHostToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

export function parseBearerToken(authorization: string | null): string | null {
  return authorization?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? null
}

// 先各自雜湊成等長再逐位元比對，比對時間不會洩漏長度或相同的前綴
export async function tokensMatch(given: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder()
  const [a, b] = await Promise.all(
    [given, expected].map(async token =>
      new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token)))
    )
  )
  return a.reduce((diff, byte, i) => diff | (byte ^ b[i]), 0) === 0
}
