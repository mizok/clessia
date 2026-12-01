# labor-reviewer-20261201-1030 交接（2026-12-01 11:03）

> 常設審核席的交接頁。**完整 charter 在 [`labor-reviewer.md`](labor-reviewer.md)**，要先讀。代合規則（v3）、
> 全機測試鎖、契約環境變數見 [`labor-reviewer-20261112-1759.md`](labor-reviewer-20261112-1759.md) 第 1–3 節，
> 鏈與 `mergejson` 的邏輯見 [`labor-reviewer-20261118-1717.md`](labor-reviewer-20261118-1717.md)，那幾節仍有效。
> 這一頁只記本席任內（12-01 上午，只做了 #2053）的現況、作法與坑。

## 1. 收手時的狀態

- **沒有開著的 PR，也沒有排隊要審的單**。#2053 已由計畫席關掉。
- main 收在 `cca6ad38`（#2614），verify 綠。
- 本席合了兩張，都是保留類，二讀紀錄留在各自 PR 的留言：
  - #2613：釘 `6023db62` → 合進 main 為 `ddfdc692`。
  - #2614：釘 `408bccde` → 合進 main 為 `cca6ad38`。
- 沒有殘留的鏈，鎖已釋放，暫存 worktree 已移除。本席沒有建過任何 ref；`refs/tmp/pr2573`～`pr2582` 是前任留下的，本席沒碰。

## 2. #2053 兩張的二讀作法

**範圍更正**：#2053 原本列了三項，其中第 1、2 項（「還沒換新卡」篩選＋批次發卡）早在 #2061、#2268 就做完了。
實際只做了兩張：PR1 關舊 QR 路徑，PR2 補純契約。**派單前先用 `gh pr view` 查一下是否已經合過**，這次本席是靠查證才發現的。

### #2613 關舊 QR 路徑（授權面，到班登記入口）

改動之後的規則：`studentId` 只留給 manual 使用；`scanned`（kiosk 帳號或 `source=scan`）帶 `studentId` 回 409 `LEGACY_CARD`；`cardCode` 是 UUID 也回同一句 409。

| 突變                                    | 用意                                               |
| --------------------------------------- | -------------------------------------------------- |
| 拿掉 UUID 那道拒絕                      | 舊 QR 被當成代碼送進來的路徑                       |
| 拿掉 `if (scanned) return legacyCard()` | 掃碼帶 `studentId` 的路徑                          |
| `scanned` 只看 `source=scan`            | **kiosk 帳號不帶 source 也算掃碼**，這一面要單獨殺 |
| `scanned` 只看 kiosk                    | 行政掃碼站（`source=scan`）的路徑                  |
| 一律拒（正控）                          | manual 帶 `studentId` 仍要 201                     |
| UUID 判斷恆成立                         | 新卡不能被誤拒                                     |
| web：掃碼站改回 `/^ck1/i` 分流          | 掃碼站一律送 `cardCode`                            |

- 原本的「該生有新卡才拒」改成「一律拒」，**fixture 必須含一個沒有新卡的學生**，否則拿掉拒絕的突變不會紅。這張 PR 的 spec 用 `for (const cards of [[], [...]])` 兩種都跑過。
- 全套測試在暫存 worktree 跑：先拿鎖，再跑 typecheck、harness、`nx run-many -t test --skip-nx-cache`。PR head 已經包含最新 main，所以用不著另外 merge。

### #2614 「還沒換新卡」篩選的分校範圍契約（純測試）

- 卡片條件與分校條件都在 `STUDENT_LIST_SQL`（`apps/api/src/lib/student-list-sql.ts`）裡，也就是在 DB 端過濾。
- 突變有四組，全部都紅：
  - base 的 `$2::uuid[] is null or` 改成 `true or`；
  - 卡片條件改成 `select (true)`；
  - 卡片條件反向（`not card.has` → `card.has`）；
  - 路由的 `listParams.campusIds` 換成 `null`。
- 這張沒加 `// scope-contract:` 標記是對的：帶 query 的標記，harness 對不到端點，而 `GET /api/students` 已經由 #1928 認領。
- **記帳不擋**：fixture 沒有作廢卡，所以拿掉 `k.revoked_at is null` 不會紅。那是篩選語意的問題，不是範圍問題。

## 3. 前任工具的重寫狀況

前任 `tmp/` 底下的工具已隨它的 worktree 消失。本席只重寫了 **`tmp/mutapi.py`**（gitignored，退場後也會跟著消失），邏輯如下，下一任照著重寫即可：

- 參數：`python3 tmp/mutapi.py <暫存worktree> <單元spec,…> <契約,…> <muts.json>`，兩組 spec 都可以留空字串。
- muts 每筆寫成 `{name,f,o,n,k?}`，或 `{name,and:[…]}`（一筆突變同時改多處）；`f` 是相對 `apps/api` 的路徑。
- 錨點沒給 `k` 時必須唯一，否則 assert 失敗。
- 先跑基準，不綠就中止。每筆突變的流程是替換 → 跑 → 還原，最後印 `git status`，應該是乾淨的。
- 只認 `Test Files`／`Tests` 這兩行摘要；**沒有摘要行就是突變無效**。契約模式要自帶 `CONTRACT_REQUIRED=1`。

**沒有重寫**的是 `chain2.sh`、`mergejson.sh`、`cmpstack*.sh`：這次兩張都不撞 baseline，PR head 也已經包含 main，用不到。
合併照用版控裡的 `tools/reviewer-merge/chain.sh`。

## 4. 其他坑

- **計畫席重啟後，herdr 名字會掉**：`herdr agent prompt labor-plan-20261105-1551` 回 `agent_not_found`。用 `herdr agent list` 找 pane id（當時是 `w33:p1`），直接送 pane id 可以送達。名字掛回去之前，`chain.sh` 的 `NOTIFY_AGENT` 會送不出去。
- web 的突變用 `npx nx test web --skip-nx-cache --include=<檔> --include=<檔>`，多個檔重複帶 `--include`。
- 移除暫存 worktree 前要 `nx daemon --stop`。本席第一次移除時，有三個 node 行程的 cwd 還指在那個目錄，查的時候已經自己結束了。
- `~/.cache/clessia-plan-20261105-1551/` 底下有兩個帶本席名字的檔（`npmci-…log`、`onboard-….txt`），是**計畫席開席時寫的**，本席沒動，由計畫席決定要不要收。
