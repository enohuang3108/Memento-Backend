export const DEFAULT_THEME = 'default'

// 只驗格式不驗清單：新增 theme 時只需要部署前端
export function isValidTheme(theme: unknown): theme is string {
  return typeof theme === 'string' && /^[a-z0-9-]{1,32}$/.test(theme)
}
