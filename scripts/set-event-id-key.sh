#!/bin/bash
# 產生 EVENT_ID_KEY、備份到 macOS 鑰匙圈，再存進 Cloudflare Worker secret。金鑰不會印在畫面上。
# 由人執行，不給 agent 跑：上傳後 Worker 會立刻重新部署。
# 用法：scripts/set-event-id-key.sh beta|production
set -euo pipefail

environment="${1:-}"
case "${environment}" in
  beta | production) ;;
  *) echo "用法：$0 beta|production" >&2; exit 1 ;;
esac

cd "$(dirname "$0")/.."
service="memento-event-id-key"

# 重跑時沿用同一把，不然已經發出去的活動網址會全部失效
if key="$(security find-generic-password -s "${service}" -a "${environment}" -w 2>/dev/null)"; then
  echo "沿用鑰匙圈裡既有的金鑰（${service} / ${environment}）"
else
  key="$(openssl rand -base64 32)"
  # 從 stdin 餵指令，金鑰才不會出現在 ps 的參數裡
  printf 'add-generic-password -s %s -a %s -w "%s"\n' "${service}" "${environment}" "$key" | security -i
  if [ "$(security find-generic-password -s "${service}" -a "${environment}" -w)" != "$key" ]; then
    echo "鑰匙圈備份失敗，沒有上傳" >&2
    exit 1
  fi
  echo "已產生新金鑰並備份到鑰匙圈（${service} / ${environment}）"
fi

# 空值也會上傳成功，先擋下來
if [ "${#key}" -lt 40 ]; then
  echo "金鑰長度不對，沒有上傳" >&2
  exit 1
fi

printf '%s' "$key" | node_modules/.bin/wrangler secret put EVENT_ID_KEY --config wrangler.toml --env "${environment}"
echo "完成：${environment} 的 EVENT_ID_KEY 已上傳"
