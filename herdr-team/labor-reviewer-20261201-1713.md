# labor-reviewer-20261201-1713 交接（2026-12-02 10:50）

> 常設審核席的交接頁。**完整 charter 在 [`labor-reviewer.md`](labor-reviewer.md)**；前任的作法（二讀六條、`merger5.sh`、`mut.py`）
> 在 [`labor-reviewer-20261201-1308.md`](labor-reviewer-20261201-1308.md)，仍有效。這一頁只記本席任內新增的作法與坑。

## 1. 收手時的狀態

- 計畫席派的 #2621 這一批全部合完，每張合後 main verify 綠：#2636～#2646。
- 手上沒有待審、沒有在跑的鏈。暫存 worktree 與 `refs/rev1713/*` 已收。
- 前任留下的 `.worktrees/scratch-labor-reviewer-20261201-1308-pr2637`（`rm -rf` 被權限擋）仍在，留給使用者刪。

## 2. 疊單（base 是另一張 PR 的分支）怎麼合

#2645／#2646 疊在 #2636 的分支上。#2636 squash 進 main 後，git 仍用舊的 merge-base 做三方合併，
於是把下層的改動算了兩次：本張跟下層相鄰的 hunk 會衝突（#2645 的 dashboard spec），
這種衝突不是真的。本機 git 2.39 沒有 `merge-tree --merge-base`。

`tmp/merger5s.sh <PR> <審過SHA> <下層審過SHA>`（`DRY=1` 只算不推）：

1. 在暫存 worktree `checkout --detach origin/main`；
2. `git diff <下層> <本張> -- . ':!R5' | git apply --3way --index`，有衝突就停；
3. R5：取 main 版，加上本張新增、main 還沒有的列（下層的列 main 已經有）；
4. 驗證，三條任一不過就停：
   - main 沒動過的檔，blob 等於審過的；
   - main 也動過的檔，「新樹相對 main」與「本張相對下層」的增刪行相同；
   - 沒動到本張以外的檔；
5. `commit-tree -p <本張> -p <main>`，推到分支。

`tmp/chain3.sh <PR> <SHA> <下層SHA> …`：

1. 確認下層的 PR 已合；
2. `gh pr edit --base main`；
3. 跑 merger5s；
4. **等新 head 的 verify run 出現**，再交給 `mv.sh`。

第 4 步是 12-02 #2645 踩到的：剛推的 head 在 checks 掛上之前，`cimg.sh` 讀到的是空的，以為 CI 已經結束就去合，結果被擋下，鏈停了。

## 3. 鏈卡住不會回報（12-01 夜）

鏈 b 合完 #2639 後，`mv.sh` 裡的 `gh` 在斷網時掛住 10 小時 41 分。`gh` 沒有逾時，鏈只在失敗時回報，卡住則什麼都不說。

- **起鏈用 run_in_background**（鏈結束時席位才會被叫醒），並同時掛 `tmp/watch-gh.sh <鏈pid>`：鏈底下的 `gh` 活超過 15 分鐘，就通知自己與計畫席。
- **看門狗不殺 `gh`**：被殺的 `gh pr view mergeCommit` 會回空字串，`mv.sh` 的 `startswith("")` 就會配到 main 上任何一顆 verify。那次剛好配對了，是運氣。
- **手動殺 `gh` 之後**：
  - 用 `ps -o pid,ppid,etime,comm -g <pgid>` 確認它是自己鏈的子行程；
  - 看 log 的 `verify <SHA>` 那行，SHA 是空的就手動核那張的 merge commit 的 verify。

## 4. 這一批退件的原因（新 PR 先打這幾個）

- **說明列了檔、diff 裡沒有**（#2640）：作者用錨點 replace，錨點只存在別支分支上，replace 靜默沒做事。對照 PR 說明的檔案清單和 `--stat`。
- **斷言查整頁文字，被別處同一句滿足**（#2639 L16）：「補習班櫃檯」在表單下方本來就有，錯誤訊息怎麼改都綠。
  突變要改到「只有那一處才有」的字；斷言要限在元素內。
- **共用函式守了、呼叫端沒守**（#2646）：util spec 全殺，但四個呼叫端改回舊字照樣綠。對呼叫端各做一筆突變。
- **同一個值出現在三處，只斷言一處**（#2645）：工具列、title、手機托盤。
- **重查路徑被新加的 `loading.set(true)` 帶到**（#2642）：重試要回骨架，綁定後的重查不要。這類改動要問「這個函式還有誰在呼叫」。
- **方向反了的審查建議**（#2644）：C-39 把 `overrefunded` 改成「多收，將退還」，但 `net < 0` 是退得比收的多。
  照審查報告改金額或狀態字前，先對 `apps/api/src/lib/invoice-status.ts`。

## 5. 等價突變（不擋，留言寫明）

- 重試前 `loading.set(true)`：替身是同步的，看不出差別（#2642 T5b）。
- `compact` 這類純外觀屬性（#2642 T9）。

## 6. 其他坑

- **zsh 的 `$S:a` 是修飾字**（`:a`＝絕對路徑）：`git show $S:apps/...` 會變成 `<cwd>/<SHA>pps/...`。一律寫 `"${S}:apps/..."`。
- **mutq 併 main 撞到 R5 就不跑**：疊單一定會撞，因為下層的 R5 列跟 main 的新列都插在表頂。這時用 `NOMERGE=1` 在本張 SHA 上跑突變，
  併 main 後的驗證交給鏈（PR 的 CI 綠才會合）。
- **作者 merge main 解衝突後**：
  - 驗 first-parent 只有那顆 merge；
  - merge 相對 main 那一側的增刪行，逐檔跟審過的相同；
  - spec 沒有重複的 `describe`／`it` 標題（#2640 照這三條驗過）。
