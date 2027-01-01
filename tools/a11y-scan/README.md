# a11y-scan — axe 無障礙掃描

易用性第 6 線。CI（`verify.yml` 的 `a11y` job）掃約 45 個畫面（頁面與開啟狀態：帳戶／分校／主選單（桌機頂欄「更多」、手機底部列 ☰ 側邊抽屜）、各種新增與匯入對話框）× 1280／390 兩寬，**serious／critical 比 `baseline.json` 多就擋 PR**。
baseline 只減不增：修掉一條就重寫（`--write-baseline`），不要為了讓 CI 綠而把數字調大。

```sh
npm ci --prefix tools/a11y-scan && npx --prefix tools/a11y-scan playwright install chromium
# 登入連結（一次有效）：login-link.ts 印出 /join?t=…；三個角色各一條
export A11Y_LINKS='{"admin":"…","teacher":"…","parent":"…"}'
# 預設打 web 4200／API 8787；用別的 port 時帶 A11Y_WEB／A11Y_API（工具在瀏覽器層把 8787 轉過去）
node tools/a11y-scan/scan.mjs [--check | --write-baseline]   # 報告落在 tmp/a11y/report.json
```

- 帳號：`admin@demo.clessia.app`、`teacher0001@demo.clessia.app`、`parent03@demo.clessia.app`（seed 內建）。
- 頁面清單在 `scan.mjs` 的 `PAGES`；被導離目標路由會直接報錯，不會拿登入頁去掃。
- `PAGES` 的 `steps` 是開啟狀態（依序點 css 或按鈕名稱）；點不到、被導離目標路由都會 exit 1，不會安靜掃到關著的畫面。鍵盤路徑由各元件 spec 守。
- axe 不查 focus ring；2026-12-11 用 Tab 走過管理端／老師／家長主要頁，沒有 ring 的只有搜尋框（外層容器 `:focus-within` 畫框）。
- `meta-viewport`（`maximum-scale=1`）是 #1867 使用者 10-22 裁的取捨，axe 只給 moderate，不擋。
- `keyboard.mjs`：只用鍵盤走帳戶／分校／手機底部列 ☰（側邊抽屜）／鈴鐺／四個對話框（Enter 開、Esc 關、焦點回觸發鈕）與帳單列的「詳情」；CI 同一個 job，任何一項沒過就紅。
- 對話框焦點回觸發鈕由 `core/dialog-focus-return.ts` 全域處理（PrimeNG DynamicDialog 關閉後焦點會掉到 body）。
- `walk-levels.mjs`：不是 axe。普通、高級各把管理端每一頁走一遍（停在哪、看得到的連結進不進得去、API 有沒有被擋），印出貼 PR 的對照表（#3705）。改分級或加頁時跑；不在 CI。用法見檔頭。
