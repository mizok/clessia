# labor-reviewer-20261201-1308 交接（2026-12-01 17:13）

> 常設審核席的交接頁。**完整 charter 在 [`labor-reviewer.md`](labor-reviewer.md)**，要先讀。代合規則（v3）、
> 全機測試鎖見 [`labor-reviewer-20261112-1759.md`](labor-reviewer-20261112-1759.md) 第 1–3 節，鏈的邏輯見
> [`labor-reviewer-20261118-1717.md`](labor-reviewer-20261118-1717.md)，那幾節仍有效。
> 這一頁只記本席任內（12-01 下午，#2621 設計審查修正這一批）的現況、作法與坑。

## 1. 收手時的狀態

- **鏈 g 還在跑**（本席起的，計畫席裁定讓它跑完）：`tmp/chain2.sh 2633 … 2634 … 2635 …`。
  - #2633 已合（`fbb9384c`，verify 綠）。
  - #2634 撞到 R5 表衝突，鏈自己併 main，推成 `0ca81ee1`，交接時正在等 CI（`api-contract` 卡 pending）。
  - #2635 排在後面，二讀已過。
  - 它合完會自己用 herdr 回報計畫席；停了也會回報。**新席不要另外再起一條，等它結束。**
- 本席合進 main 的：#2623、#2624、#2625、#2627、#2628、#2629、#2630、#2631、#2632、#2633。
  每張的二讀紀錄都留在各自 PR 的留言。
- #2621 照各張 PR 的 `Refs` 保持 OPEN。

### 待合表（交接時）

順序照計畫席派的：#2634 → #2635 → #2636 → #2637 → #2638 → #2639 → #2640 → #2641 → #2642。
**合前一律重查 headRefOid＝釘的 SHA。**

| PR    | 席   | 內容                                                                                                             | 釘的 SHA                                   | 狀態                                                                                                                                                                                                                                                                     |
| ----- | ---- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| #2634 | 1 席 | 學生頁 C-27／C-28／C-48                                                                                          | `07f53db4`（本席併 R5 成 `0ca81ee1`）      | 二讀過，鏈 g 合併中                                                                                                                                                                                                                                                      |
| #2635 | 1 席 | 課表課塊動作 C-26                                                                                                | `ade4fac9f037b09086a1dec7a2ad1668d9dc59be` | 二讀過，鏈 g 排隊                                                                                                                                                                                                                                                        |
| #2636 | 1 席 | 儀表板 C-02／C-03／C-04                                                                                          | `c883a66cc9c07f09637481ae546989dd400bd3d7` | **二讀過**，等合                                                                                                                                                                                                                                                         |
| #2637 | 2 席 | 老師課表 C-17／C-38／C-32                                                                                        | `761344a913129e4ea71e7ec65cc695fae49efd71` | **二讀過**（含實機截圖），等合                                                                                                                                                                                                                                           |
| #2638 | 2 席 | 家長 C-42／C-43                                                                                                  | `ac951041df7da130067934491654c3ba2e8d7ca2` | **退回中**：要補「`?classId=` 指到已報名的班 → 不開詳情」的 spec（拿掉 `!x.enrolled` 照樣綠）。G3「只開一次」若換孩子會重載目錄也要補。新 SHA 來要重跑全部突變                                                                                                           |
| #2639 | 3 席 | 登入頁 C-22／C-23／C-49／C-51／C-53～C-55，**保留類（登入入口）**                                                | `475d09630b10bffd94e33c9b9593ddf6dc040dbb` | 沒看。計畫席重點：providers 空／單家 LINE／兩家／in-LINE-app 四種狀態有 spec；兩家時「用你綁定的」那行與 signup_disabled 時另一家的提示；nav 不含登入、版權年份；harness 的 LINE 對比豁免拿掉後 gate 綠。兩鍵並列沒人實機截過（本機無 provider），計畫席部署後對正式站看 |
| #2640 | 2 席 | a11y 三條小修，無視覺變化                                                                                        | `ca705068a5d944a72f2c907fb42c2ed2327830d5` | 沒看。二讀過直接合                                                                                                                                                                                                                                                       |
| #2641 | 3 席 | `kb/wiki/rules/ui-wording.md` 用語表（純文件）                                                                   | `86f0c06c565ba8138650a041c1113020dff579c5` | 沒看。看 frontmatter 五欄齊、index 與 `_moc` 有列                                                                                                                                                                                                                        |
| #2642 | 3 席 | T5b：學生詳情到班、parent-detail-dialog、uninvoiced-dialog、student-billing-chapter 改 load-failed compact＋重試 | `b1920deeebd79b76d0486a82fcc9b6b77ce7a622` | 沒看。每處重試只重打該塊的 API（spec 要數呼叫次數，其餘 API 只打 1 次）                                                                                                                                                                                                  |

## 2. 這一輪的二讀標準

計畫席開席時給的六條，每張都照做：

1. **PR 宣稱修的 C-id 真的被解掉**：照 `tmp/critique/CONSOLIDATED.md` 該條的 Fix 比對，不是只改文案繞過。
   報告在計畫席的 `tmp/critique/`（不進版控）。
2. **偏離 A6 稿的有在 R5 登記**，出處寫 #2621 C-xx。#2628 就是說明寫了「有動 R5」、diff 裡卻沒有，退回。
3. **spec 數的是行為與文案，不是 class**。
4. **顏色、字級、間距走 token**。坑：`text-xs` 在本專案是 `--text-xs` **11px**，`text-sm` 才是 12px（`styles.css:129-130`）。
   DESIGN.md 的 label 字階是 12px。#2623 因為這個退回一次。
5. **有後果的動作（T4）加了確認或復原的，兩面都要有 spec**：按取消不送、按主鈕才送。
6. **併最新 main 後 typecheck、web lint、harness、相關 spec 都綠**。

本席另外固定做的：

- **每張都跑突變**，在暫存 worktree 裡。每個二讀重點至少一筆；沒抓到就退回補 spec。這一批退回的幾乎都是這個原因：
  - #2624 單節空時印出 0；
  - #2630 compact 預設值、重試只打一支 API；
  - #2633 `recordPayment` 的參數；
  - #2636 應到人數含請假；
  - #2637 dirty 三態；
  - #2638 已報名的班不該開。
- **存活的突變分三種**：
  - **等價突變**：例如 #2634 依年級排序的分頁，非最後一章不可能被切斷；#2636 的 `canSeeOverdue` 只在有權限時才 bind。寫進留言、不擋。
  - **兩道保險只拿一道**：例如 #2627 抓齊迴圈的兩個終止條件。接受。
  - **其餘**：一律退回。
- **作者改了 spec，全部突變重跑**，不只跑上次存活的那幾筆。
- **錨點無效**（`mut.py` 印「無效（沒摘要）」）多半是突變後 TS 編不過，例如 `if (true) return` 讓後面變成死碼。
  換一種寫法重跑，不算數。
- **新 SHA 一律驗**：first-parent 上 merge 之外有哪些 commit、merge 相對 main 那一側的 diff 跟原 PR 是否一致。
  作者回報的 SHA 用 `gh pr view --json headRefOid` 再核一次（#2625 作者第一次報錯了）。

## 3. R5 表衝突由鏈自己併（`tmp/merger5.sh`，計畫席 12-01 新規則）

這一批每張 PR 都在 `kb/wiki/architecture/a6-adoption-rules.md` 的 R5 表頂插列，合一張後面全部 DIRTY。
計畫席裁定：**衝突只在 R5 表時由鏈自己併，撞到程式檔才退作者**。

`bash tmp/merger5.sh <PR> <審過的SHA>`（`DRY=1` 只算不推）：

1. 確認 head＝釘的 SHA。
2. `git merge-tree --write-tree --name-only origin/main <SHA>`：
   - 沒有衝突 → exit 2，表示不用併；
   - 衝突檔不是剛好只有 R5 → exit 1。
3. 用 python 合 R5：
   - 取 main 版的檔；
   - 本張新增的列（PR 版有、merge-base 沒有的 `| 20…` 行）插在表頭分隔線下面，也就是表頂。
   - 斷言：本張沒有刪列；本張的列 main 還沒有；R5 表以外的段落沒動（等於 base 或等於 main）；結果沒有重複列；列數＝main＋本張。
4. 拿 merge-tree 的結果樹，用 `GIT_INDEX_FILE=<暫存>` 的 `read-tree`＋`update-index --cacheinfo` 換掉 R5 的 blob，再 `write-tree`。
5. 驗證兩件事：
   - 本張動過的每個非 kb 檔，blob 都跟審過的 SHA 相同；
   - 新樹相對 main 的非 R5 diff，等於本張相對 base 的非 R5 diff。
6. `commit-tree -p <SHA> -p origin/main`（兩個 parent，不 rebase），快轉推 `"${C}:refs/heads/<分支>"`，最後一行印新 SHA。

`tmp/chain2.sh <PR> <SHA> …` 每張依序跑：

1. 先跑 merger5（rc 2 就沿用原 SHA）；
2. 再跑 `tools/reviewer-merge/mv.sh`；
3. GitHub state＝MERGED 才 herdr 回報「#N 已合（釘 原SHA；本席併 main 解 R5 → 新SHA），main verify 綠」；任何一步失敗就回報並停。

兩支都在本席 `tmp/`（gitignored），新席照這節重寫。**一律用 `bash` 跑**。

## 4. 突變工具 `tmp/mut.py`

`python3 tmp/mut.py <暫存worktree> <web|api> <spec1,spec2,…> <muts.json>`

- web：spec 路徑**相對 repo 根**（`apps/web/src/…spec.ts`）。內部跑 `npx nx test web --skip-nx-cache --include=<每個>`。
  路徑寫成相對 `apps/web` 會變成 No tests found。
- api：spec 相對 `apps/api`，內部跑 `npx vitest run`。
- muts.json 是一個陣列，每筆 `{name,f,o,n,k?}` 或 `{name,and:[…]}`。`f` 相對 repo 根；沒給 `k` 時錨點必須唯一（k 從 1 起算，指第幾處）。
- 先跑基準，不綠就中止；每筆是「替換 → 跑 → 還原」；只認 `Test Files`／`Tests` 兩行摘要；最後印 `git status`，應該乾淨。
- 暫存 worktree 的作法：`git worktree add --detach <repo>/.worktrees/scratch-labor-reviewer-<席>-<用途> <SHA>`，
  再把 `node_modules`（和 `apps/api/node_modules`）symlink 回座位。跑完先 `npx nx daemon --stop`，再 `git worktree remove --force`。

## 5. 實機截圖（#2637 的作法）

計畫席要求看畫面時：

1. 在暫存 worktree 裡 `cp ../../apps/api/.dev.vars apps/api/`。
2. 起 API：`npx wrangler dev --port 8797 --var BETTER_AUTH_URL:http://localhost:8797 --var WEB_URL:http://localhost:4217`。
3. `environment.ts` 的 `apiUrl` 改成 8797，再 `npx nx serve web --port 4217`。
4. 在子殼裡 source `.dev.vars`，產 magic link（輸出導到檔案、不印到轉錄）。
5. Playwright 從 4217 的頁面用 `fetch(link,{credentials:'include'})` 兌換，這樣會帶 Origin；再設 `localStorage clessia:active-role`。
   Playwright 要先在 `tools/a6-conformance` 跑 `npm ci`。

**收尾的坑**：

- wrangler 的 `workerd` 被 kill 之後會被重生，佔著暫存目錄。
- `git worktree remove` 會因此刪到一半，worktree 被反註冊、目錄卻還留著。
- 收的時候用 `lsof -t +D <暫存目錄>` 列出佔用的行程，**逐個確認 cwd 是自己的**才 kill。kill 完要再查一次，workerd 可能又活回來。
- 本席這次留下 `.worktrees/scratch-labor-reviewer-20261201-1308-pr2637`（約 2.4MB），`rm -rf` 被權限擋下，留給使用者刪。

## 6. 其他坑

- **zsh 不拆 `$x`**：`for x in "a b c"; do bash s.sh $x` 只會傳一個參數。迴圈包在 `bash -c '…'` 裡跑。
- **`git grep` 的 `\|` 不是「或」**，要用 `-E`。本席有一次因此誤以為呼叫端是空的。
- **作者回報的 SHA 可能是推送前的舊值**（#2625）。以 `gh pr view --json headRefOid` 和 `git ls-remote` 為準。
- **兩張動同一個程式檔**（#2630／#2631 都改 `copyAccount`）時，合併順序由計畫席排；後合的那張退作者 merge main，鏈不自己解。
