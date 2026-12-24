# Memento Backend API

基於 Cloudflare Workers + Durable Objects 的即時照片牆後端服務。

## 🚀 快速開始

### 安裝依賴

```bash
pnpm install
```

### 本地開發

```bash
# 連線 Cloudflare 開發環境
pnpm dev

# 純本地模式（不連線 Cloudflare）
pnpm dev:local
```

開發伺服器會在 `http://localhost:8787` 啟動。

### 環境變數

複製範本並填入你的憑證：

```bash
cp .dev.vars.example .dev.vars
```

編輯 `.dev.vars`：

```env
GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your-client-secret
CORS_ALLOWED_ORIGINS=http://localhost:3000,http://localhost:5173
EVENT_ID_KEY=local-dev-only
```

### 活動網址的金鑰（EVENT_ID_KEY）

活動網址裡的 ID 是加密過的 Drive 資料夾 ID。知道資料夾 ID 就等於主辦人，所以金鑰放在 Worker 的 secret，不能進 repo。

```bash
scripts/set-event-id-key.sh beta
scripts/set-event-id-key.sh production
```

- 腳本會產生金鑰、備份到 macOS 鑰匙圈，再上傳到 Cloudflare。重跑會沿用鑰匙圈裡的同一把。
- 上傳後 Worker 會立刻重新部署並斷開連線，不要在活動進行中跑。
- 換掉金鑰，用舊金鑰產生的活動網址會全部失效。
- 沒設定時沿用舊編碼。設定之後，改版前發出去的網址仍然能用。

## 📦 專案架構

```
backend/
├── src/
│   ├── durableObjects/
│   │   └── EventRoom.ts          # Durable Object - 活動房間
│   ├── handlers/
│   │   ├── events.ts              # 活動 CRUD
│   │   ├── upload.ts              # 照片上傳
│   │   └── systemAuth.ts          # 系統授權
│   ├── services/
│   │   ├── googleDriveOAuth.ts    # Google Drive 整合
│   │   └── systemTokenManager.ts  # Token 管理
│   ├── models/                    # 資料模型
│   ├── utils/                     # 工具函式
│   ├── types.ts                   # TypeScript 型別
│   └── index.ts                   # 主要入口
├── wrangler.toml                  # Cloudflare 配置
└── package.json
```

## 🔌 API 端點

錯誤一律是 `{ error, message }` JSON，並帶 CORS header。

### 活動管理

| 端點 | 說明 |
| --- | --- |
| `POST /events` | 建立活動，body `{ driveFolderId, theme? }`，回 201 `{ event, hostToken, qrCodeUrl, driveAccess }` |
| `GET /events/:id` | 取得活動，回 `{ event, activeConnections }` |
| `PATCH /events/:id` | 改 theme，body `{ theme }`，回 `{ event }`。需要 hostToken |
| `DELETE /events/:id` | 結束活動，回 `{ success, event }`。需要 hostToken |

`event` 的形狀在所有端點都一樣，不含 `driveFolderId`：

```ts
{ id, title?, createdAt, expiresAt?, status: 'active' | 'ended', photoCount, participantCount, theme }
```

**hostToken**：帶在 `Authorization: Bearer <hostToken>`。沒帶回 401 `HOST_TOKEN_REQUIRED`，不符回 403 `HOST_TOKEN_INVALID`。同一個資料夾再 `POST /events` 一次會拿到同一把，已經設定的 theme 不會被蓋掉。

**theme**：只驗格式 `^[a-z0-9-]{1,32}$`，不符回 400 `INVALID_THEME`。沒指定時是 `default`。

**driveAccess**：建立前會先查 Drive。

| Drive 的結果 | 回應 |
| --- | --- |
| 看得到也寫得進去 | 201，`driveAccess: 'ok'` |
| 不能新增檔案 | 201，`driveAccess: 'readonly'` |
| 系統帳號沒授權、逾時、5xx | 201，`driveAccess: 'unknown'` |
| 403 / 404 | 422 `DRIVE_FOLDER_DENIED`，不建立 |
| 不是資料夾 | 422 `DRIVE_NOT_A_FOLDER`，不建立 |

### WebSocket

`GET /events/:id/ws`。連線後 30 秒內要送 `join`。

client → server：`join { sessionId, role }`、`ping`、`danmaku { content }`、`photo_added { driveFileId, thumbnailUrl, fullUrl, width?, height? }`（給舊版前端用，只接受 Google 的圖片網域）

server → client：

| type | 欄位 | 收件人 |
| --- | --- | --- |
| `joined` | `activityId, title?, theme, status, photos, photosReady, photoCount, participantCount, timestamp` | 本人；participant 的 `photos` 一律是 `[]` |
| `photos_synced` | `photos, timestamp`（完整清單） | display；首次同步完成、有照片被移除、或距離上次超過 30 分鐘 |
| `photo_added` | `photo` | display |
| `theme_changed` | `theme, timestamp` | 全部 |
| `event_updated` | `title?, photoCount, participantCount, timestamp` | 全部；有變才送，最多每 5 秒一次 |
| `danmaku` | `id, content, sessionId, timestamp` | 全部 |
| `activity_ended` | `activityId, reason, timestamp` | 全部 |
| `pong` | | 本人 |
| `error` | `code, message, retryAfter?` | 本人 |

`photo.id` 等於 `driveFileId`，`photos` 依 `uploadedAt`（Drive 的 `createdTime`）由舊到新排序。

| close code | 意思 |
| --- | --- |
| `1000 Event ended` | 活動結束，不要自動重連 |
| `4000 Session expired` | 沒有 join，或送過 `ping` 之後安靜超過 150 秒 |
| `4001 Replaced` | 同一個 `sessionId` 有新連線 |

活動結束後只有 `role: 'display'` 的 join 能讓它復活。participant 還是連得上，會收到 `status: 'ended'`，復活時會再收到一次 `joined`。

### 上傳

- `POST /upload` - 上傳照片到 Google Drive（multipart：`file, activityId, width?, height?`）。活動已結束回 409 `EVENT_ENDED`

### 系統管理

- `GET /admin/auth/google` - 用瀏覽器打開，登入系統帳號後更新授權。只接受 `SYSTEM_GOOGLE_EMAIL`（`wrangler.toml`）那個帳號，其他帳號登入不會改到授權
- `GET /admin/auth/google/callback` - OAuth 回調
- `GET /admin/token/status` - 系統授權能不能用：`{"status":"ok"}` 或 `{"status":"needs_auth"}`（要重新授權）

### Health Check

- `GET /health` - 健康檢查

## 🏗️ 核心技術

### Durable Objects

每個活動使用獨立的 Durable Object 實例：

- **即時通訊**: WebSocket 連線管理
- **自動重啟**: Display 連接到已結束的活動時自動重新啟動
- **自動同步**: 有人連線時每 10 秒從 Google Drive 同步照片，包含移除主辦人刪掉的照片
- **狀態保存**: theme、hostToken、標題與活動狀態存在 `state.storage`，DO 被回收後會還原
- **速率限制**: 照片 (20/60s)、彈幕 (1/2s)
- **連線上限**: 500 並發連線 per DO

### KV Namespace

- `SYSTEM_TOKENS`: 儲存系統級 OAuth Token

## 🧪 測試

```bash
# 執行測試
pnpm test

# 型別檢查
npx tsc --noEmit

# 建置測試
pnpm build
```

## 🚀 部署

### 使用 GitHub Actions（推薦）

詳見 [DEPLOYMENT.md](.github/DEPLOYMENT.md)

**Production:**

```bash
git tag v1.0.0
git push origin v1.0.0
```

**Beta:**

```bash
git tag v1.0.0b1
git push origin v1.0.0b1
```

### 手動部署

```bash
# Beta 環境
pnpm deploy:beta

# Production 環境
pnpm deploy:production
```

## 🌍 環境配置

| 環境        | 名稱                     | 網域                       |
| ----------- | ------------------------ | -------------------------- |
| Development | `memento-api-dev`        | localhost:8787             |
| Beta        | `memento-api-beta`       | beta.memento-api.oddlab.cc |
| Production  | `memento-api-production` | memento-api.oddlab.cc      |

## 📝 開發規範

- 使用 TypeScript 嚴格模式
- 遵循 Functional Programming 原則
- 使用 pnpm 管理依賴
- Commit message 使用繁體中文

## 🔐 安全性

- ✅ ID 加密/解密（公開 ID vs 內部 ID）
- ✅ CORS 白名單控制
- ✅ 輸入驗證與清理
- ✅ 髒話過濾
- ✅ 速率限制

## 📚 相關連結

- [Cloudflare Workers 文件](https://developers.cloudflare.com/workers/)
- [Durable Objects 文件](https://developers.cloudflare.com/durable-objects/)
- [Wrangler CLI 文件](https://developers.cloudflare.com/workers/wrangler/)
- [專案部署指南](.github/DEPLOYMENT.md)

## 📄 授權

Private Project
