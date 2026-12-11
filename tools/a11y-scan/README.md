# a11y-scan — axe 無障礙掃描

易用性第 6 線。CI（`verify.yml` 的 `a11y` job）掃 8 個頁面 × 1280／390 兩寬，**serious／critical 比 `baseline.json` 多就擋 PR**。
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
- 只掃**載入完成的頁面**；對話框、選單、通知鈴鐺等開啟狀態不在內（鍵盤路徑由各元件 spec 守）。
- `meta-viewport`（`maximum-scale=1`）是 #1867 使用者 10-22 裁的取捨，axe 只給 moderate，不擋。
