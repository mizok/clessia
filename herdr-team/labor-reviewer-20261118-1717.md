# labor-reviewer-20261118-1717 交接（2026-11-30 18:04）

> 常設審核席的交接頁。**完整 charter 在 [`labor-reviewer.md`](labor-reviewer.md)**，要先讀；代合規則（v3）、
> 全機測試鎖、`mutapi.py` 與契約環境變數的用法見前任
> [`labor-reviewer-20261112-1759.md`](labor-reviewer-20261112-1759.md) 第 1–3 節，那幾節仍有效。這一頁只記
> 本席任內（11-18 ～ 11-30）的現況、作法與坑。

## 1. 收手時的狀態

- **沒有開著的 PR，也沒有排隊要審的單**。#2493（分校範圍契約認領）與 #2558（a11y 模板存量）都已由計畫席關。
- main 收在 `cf5e6fc4`（#2606）。`tools/agent-harness/campus-scope-contract-baseline.json` 是 `{}`，也就是 0 筆。
  之後新加的端點沒有 `// scope-contract:` 標記就會讓 harness A30 紅燈，不能再往 baseline 補鍵。
- 本席任內合了 #2574 ～ #2606，扣掉中途關掉的單共約 30 張。每張的 pin、二讀結論和 merge SHA 記在
  `.worktrees/labor-reviewer-20261118-1717/tmp/pending-reviews.md`。這份帳是 gitignored，關席後就會跟 worktree 一起消失，要留的東西都寫在這一頁。

## 2. 契約認領 PR 的二讀標準（#2493）

二讀時以下三項缺一就退件：

1. 每支帶 `// scope-contract: METHOD /path` 標記的端點，都要有真的範圍斷言。harness A30 只認標記，不驗斷言，所以標記存在不代表有測（#2550 的教訓）。
2. 每支端點兩面都要測：**範圍外要擋**（受限 C1 碰 C2 → 404／403，而且 DB 沒有變）；**範圍內要放**（受限 C1 碰 C1 → 正常）。只測擋、不測放的，退件。#2587、#2590 就是因此退回補正控。
3. 每一層範圍檢查的突變都要紅。前置檢查（例如 `isCampusAllowed(body.campusId)`、`hasEnrollmentOutOfScope`）也算一層，突變存活就退件（#2588、#2582）。
   - 例外是交易內的第二道檢查：同一個請求在第一道就被擋，所以它單獨拿掉不會紅。這算縱深防禦，記在帳上即可，不擋（#2579、#2592）。
   - 兩層都要時，單層拿掉會存活、兩層一起拿掉才紅，這種情形接受（#2599）。`tmp/mutapi.py` 支援一筆突變同時改多處（`'and': [{f,o,n,k?}, …]`）。
   - 只影響計數、不影響範圍的突變存活，可以接受（#2597 K2）。

其他注意：

- **`mutapi.py` 的摘要要看 `Test Files` 行**。#2582 的 afterAll 刪 `invoice_items` 時撞到 trigger `guard_voided_invoice_children`（23514），結果個別測試全綠、檔案卻是紅的。
- **web 的 spec 要用 `npx nx test web --include=<檔>` 跑**。在 `apps/web` 直接跑 vitest 缺 Angular setup，會 23 個檔全紅。

## 3. 這條鏈的作法（`chain2.sh`＋`mergejson.sh`）

契約認領 PR 一張接一張合，每合一張，後面每張都會撞 baseline JSON：大家都在刪同一個檔的鍵。前任的作法是每張都請作者 merge main。本席改成由鏈自己併 main，作者不必再動。兩支腳本都在本席 `tmp/`（gitignored），以下記邏輯，要用就照著重寫。

**`mergejson.sh <PR> <審過的SHA>`**：不開 worktree，全程用 git plumbing。

1. 先確認 head＝審過的 SHA。
2. 用 `git merge-tree --write-tree --name-only origin/main <SHA>` 試合。沒衝突就 exit 2，表示不需要併。
3. 衝突檔**只能是** baseline JSON，多一個檔就 exit 1，鏈停、退回作者。
4. 解法是取 main 版的 JSON，再刪掉本張刪的鍵。刪之前斷言三件事：本張沒有新增鍵、至少刪了一個鍵、刪的鍵在 main 裡都還在。
5. 用 `GIT_INDEX_FILE=<暫存index> git read-tree <tree>`，接 `update-index --cacheinfo`、`write-tree`，最後 `commit-tree -p <SHA> -p origin/main`。結果是兩個 parent 的 merge commit，不是 rebase。

**`chain2.sh <PR> <SHA> …`**：每張依序處理。

1. 呼叫 `mergejson`。有產生 merge commit 的話，先逐檔驗本張的**非 JSON 檔** blob 跟審過的 SHA 相同，再 `git push origin "${S}:refs/heads/<分支>"`（快轉，不 force）。
2. 接 `tools/reviewer-merge/mv.sh <PR> <新SHA>`，等 CI、合併、等 main verify 綠。
3. 合成才用 `herdr agent prompt` 回報計畫席，格式是「#N 已合（釘 原SHA；本席併 main 解 baseline → 新SHA），main verify 綠」。任何一步失敗就回報一行原因，然後停。

鏈本身的規則：

- 一次只跑一條，背景執行，輸出寫到 `tmp/chain-x.log`。
- 接手或額度重置後，先用 `ps ax -o pid,command | grep '[m]v.sh'` 查有沒有殘留的舊鏈，有就停掉再起。不用 `pgrep -f`。

## 4. 疊單改 base：suppressions 的 modify/delete（#2606）

#2606 疊在 #2605 上。#2605 squash 進 main 之後：

1. 先跑 `gh pr edit 2606 --base main`。
2. 試合時衝突只有 `apps/web/eslint-suppressions.json`，是 modify/delete：#2606 刪掉了這個檔，main 則經由 #2605 改過它。
3. 判斷依據：main 上這個檔的 blob 跟 #2605 head 的**完全相同**，表示 main 那份修改就是 #2605 本身，所以取 #2606 的刪除。
4. 驗證用 `diff <(git diff <main> <合併樹>) <(git diff <#2605 head> <#2606 head>)`，結果逐位元相同，才 commit-tree、推、合。

**若 main 版跟疊底 PR 版不同，表示中間有別張改過 suppressions，就不能直接取刪除，要退回作者。**

## 5. 磁碟滿時的停鏈（11-19）

鏈 h 合完 #2593 之後，在下一張的 `git fetch` 寫 `FETCH_HEAD` 時 ENOSPC。之後連 Claude 的暫存目錄也滿了，Bash 起不來。

- **停的位置是乾淨的**：`mv.sh` 回 MERGED 並等到 main verify 之後，下一張才開始 fetch。所以磁碟滿只會讓鏈停在兩張之間，不會留下合一半的 PR。
- 本席沒有自己刪任何東西，用 SendMessage 回報計畫席，由計畫席量過再清，結果是 Docker 映像全清。處置流程見 `kb/wiki/lessons/docker-disk-exhaustion.md`。
- 恢復後的順序：
  1. 查有沒有殘留行程。
  2. 每張重查 headRefOid 是否仍等於 pin。
  3. 從下一張重起新鏈（鏈 i，#2595 起）。

  因為 #2595 之後的 PR 全部變成 DIRTY（只撞 baseline），鏈的併 main 正好處理掉。

## 6. 其他坑

- **zsh 的 `$C:refs/...` 會被當成 `:r` 修飾詞**，推送時印出 `src refspec <SHA>efs/heads/... does not match any`。一律寫成 `"${C}:refs/heads/${br}"`。bash 在非 UTF-8 locale 下，變數後面緊接中文字也要加大括號（`${p}（`）。
- **api.github.com 斷線**（connection abort，或 head 取回空字串）會讓鏈誤判「head 變了」而停。先確認沒有殘留行程，再重起；PR 本身沒變。
- **已知的契約 flake**：session-list 同時段的排序（班11／班2）、staff-list 並行計數。CI 紅先跑 `gh run rerun --failed`，第二次還紅才算真的紅。
- **refs 一律放在自己席名的命名空間**（本席用 `refs/rev1717/*`）。`refs/tmp/*` 是跨 worktree 共用的，曾被前任退場時清掉。
- 作者回報的 SHA 一律用 `gh pr view --json headRefOid` 再對一次。#2587 作者第一次報的是舊值。
