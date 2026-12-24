/**
 * 測試還原 fetch stub 之後，還沒跑完的背景同步會拿到真的 fetch 而打到 Google。
 * 在載入任何測試之前就換掉，還原回來的也只會是這一個。
 */
globalThis.fetch = (async (input: any) => {
  throw new Error(`測試不可連外：${typeof input === 'string' ? input : input?.url}`)
}) as typeof fetch
