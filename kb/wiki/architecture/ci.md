---
title: CI 與小改動快速通道
summary: verify 每次 push 跑哪些檢查；只改字、顏色、間距、動畫秒數的 PR 走 quick/ 分支跳過 a11y，main 上怎麼判斷、哪些情況照跑；a11y 照寬度拆兩份平行，每天排程補掃、紅了開 issue。
category: architecture
tags: [architecture, ci, a11y, workflow]
status: active
updated: 2026-12-30
---

# CI 與小改動快速通道

`verify.yml` 是唯一繞不過的驗證層，每次 push 都跑。它有四個 job：

- `verify`：harness、型別、lint、單元測試、build。
- `seed-reset`。
- `api-contract`。
- `a11y`：axe 加鍵盤走查。

main 上 verify 綠，才會接著跑 migrate 和 deploy（見 [部署](deploying.md)）。

快速通道是擁有者 2026-12-30 定的（#3626）。目標是小改動從定案到上線在 30 分鐘內。

## 誰能走快速通道

**能走**：只改字、顏色、間距、動畫秒數的改動。

**不能走**：

- 動到條件判斷、API、權限、錢、migration、路由；
- 動到共用元件的行為；
- 拿不準的。

拿不準就走一般流程。資格由**審核席確認**，不是作者自己說了算。

## 流程

1. 作者把分支命名成 `quick/` 開頭，例如 `quick/3612-launch-1.8s`。
2. 在 PR 上跑的 CI，除了 a11y 以外照跑：harness、型別、lint、單元測試、build、契約。a11y 的 job 會印「快速通道，跳過 a11y」。
3. 一席審核讀過就排進下一批。不送突變，也不另外單獨預跑。
4. 預跑的分支這樣命名：
   - 整批都是 `quick/` 的 PR：審核席把預跑分支命名成 `quick/premerge-…`，這樣預跑也不等 a11y。
   - 跟一般 PR 混在同一批：預跑分支用一般名字，整批照跑完整檢查。
5. 合進 main 後，每次 push 各自判斷（見下一節）。整次 push 都是 quick 的 PR 才跳過 a11y。

## 怎麼判斷這次 push 能不能跳過 a11y

判斷寫在 `tools/ci/quick-lane.sh`，結果印在 verify 的 `a11y-lane` job。原則是**判斷不出來就照跑**：腳本裡任何一個指令非預期失敗（抓不到 main、`git diff`／`git rev-list`／`merge-base` 失敗、API 失敗）都算照跑，不能當成沒命中，也不能拿可能過期的值（例如 fetch 失敗後留下的 `FETCH_HEAD`）往下算。

| 這次 push 在哪      | 跳過 a11y 的條件                                                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `quick/` 開頭的分支 | 分支名，加上機械保險                                                                                              |
| main                | `before..sha` 的每一顆 commit 都對得到 PR（`GET commits/{sha}/pulls`），那些 PR 的分支全是 `quick/`，加上機械保險 |
| 其他分支            | 不跳過                                                                                                            |

**機械保險。** 這次 push 的 diff 只要碰到下面任何一處，不管分支叫什麼都照跑：

- `apps/api/`、`supabase/`、`packages/`、`.github/`、`tools/`；
- `apps/web/src/app/core/`（guard、interceptor、auth）；
- `apps/web/src/app/shared/`（共用元件、directive、pipe）；
- 管全站的設定與入口：`apps/web/src/app/app.config.ts`、`apps/web/src/main.ts`、`apps/web/src/index.html`；
- 根目錄的 `package.json`、`package-lock.json`（升 PrimeNG 這類依賴會整片改畫面）；
- `apps/web/src/styles.css`（全域色票與 token）；
- 任何 `*.routes.ts`。

**改顏色的界線**（計畫席 2026-12-30 裁）：全域色票與 token 一動全站都變，而對比正是 a11y 在抓的，所以 `styles.css` 不走快速通道。單一元件裡改顏色仍可走，對比退步靠每天的排程補網（隔天會開 issue）。

**在 main 上會照跑的情況**：

- 有一顆 commit 屬於非 quick 的 PR；
- 有一顆 commit 對不到 PR；
- API 失敗；
- push 前那顆是全 0 或不在 repo 裡；
- 這次 push 沒帶進 commit。

squash 合進 main 的那顆 commit 對得到 PR。作者分支被自動刪掉之後，`head.ref` 也照樣讀得到（2026-12-30 對六張已合 PR 實測，結果在 #3626 的 PR 說明）。

**跳過不會讓 deploy 以為失敗**：

- 跳過的是 a11y job 裡的步驟，不是整個 job。
- a11y job 只印理由，結論照樣是 success，所以 verify 整支是 success。
- migrate 接 `workflow_run: [verify]` 的 conclusion，這個條件一行都沒動。

## a11y 照寬度拆兩份平行

掃描本體在 `.github/workflows/a11y.yml`，verify 和每天的排程呼叫同一份。用 matrix 跑兩份：

| check 名字          | 掃什麼                      |
| ------------------- | --------------------------- |
| `a11y / 寬版＋鍵盤` | 1280 寬的 axe，加上鍵盤走查 |
| `a11y / 手機寬`     | 390 寬的 axe                |

拆開後頁面清單和 `tools/a11y-scan/baseline.json` 都沒變。`scan.mjs` 用 `A11Y_WIDTHS` 只掃一寬：

- `--check` 本來就只比「比帳上多」的違規，所以只掃一寬不會誤報另一寬少了。
- `--write-baseline` 在只掃一寬時會直接拒絕，不然會把另一寬的帳洗掉。重寫 baseline 要在本機兩寬都掃。

main 沒有分支保護，也沒有 rulesets，所以沒有 required check。check 名字改了不用動 repo 設定。合併工具（`tools/reviewer-merge/`）看的是 workflow 的 conclusion，不看 check 名字。

## 每天的排程（補上的網）

`.github/workflows/a11y-daily.yml` 每天台北 05:17 對 main 跑 a11y 全套。兩份都掃，不看快速通道。

紅了就開一張 `a11y-failure` 標籤的 issue，做法跟 smoke 一樣：

- 已經有 open 的就不重開。
- 恢復時只關掉 bot 開的那張。

要確認排程真的在跑：`gh run list --workflow a11y-daily.yml --limit 5`，要看到 `event=schedule` 的紀錄。

一般 PR 的 a11y 不變，每次 push 照掃。
