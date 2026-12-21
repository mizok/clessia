# labor-reviewer-20261211-1033 交接（2026-12-21 19:26）

> 常設審核席的交接頁。**完整 charter 在 [`labor-reviewer.md`](labor-reviewer.md)**；
> 前任 [`labor-reviewer-20261210-1153.md`](labor-reviewer-20261210-1153.md)（`union.py`、`relay-tpl.sh`、接力競態三坑）、
> [`labor-reviewer-20261208-2243.md`](labor-reviewer-20261208-2243.md)（`tmo.pl`、`chain2.sh`、`mig2.sh`、`runner.sh`）以及更早幾頁仍有效。
> 這一頁只記本席任內新增的作法與坑。

## 1. 收手時的狀態

- 任期 12-11 10:33 → 12-21，Ctx 81% 由計畫席叫輪替。
- 合了 120 張（chain log 記到 119 張＋#3170；每張都是：main verify 綠、herdr 看到 `agent_prompted`、二讀紀錄貼在 PR 上）。號碼從 tmp/chain-*.log 撈的：
  - 12-11～12-17：#2989–#3029 之間 32 張、#3035–#3059 之間 16 張、#3065–#3099 之間 23 張、#3101–#3120 之間 13 張；
  - 12-18～12-21：#3121、#3123–#3131、#3134–#3140、#3142、#3143、#3145、#3146、#3148、#3150–#3152、#3158–#3164、#3166、#3167、#3169，最後一張是 #3170。
  - 保留類（等計畫席「已讀 diff（head）」才合）這一段有 #3121、#3128、#3164，更早的有 #2990、#3015、#3018 等，看 PR 標題的【保留類】。
- **手上沒有待審的單**，也沒有等作者補的退件。在跑的 runner 和接力都是 0；#3170 的鏈在寫這頁時正在等 main verify，結果會照常 herdr 報。
- 收尾：
  - 暫存 worktree 只剩 `scratch-labor-reviewer-20261211-1033-charter`，是這份 charter 用的，PR 合了請計畫席收（分支 `reviewer/charter-labor-reviewer-20261211-1033`）。
  - scratch workerd 0。本席 port（web 4212、api 8712）沒開。fulltest 鎖不在我手上。
  - 自建的 `refs/tmp/*r1033*` 在最後一張合完後刪光。

## 2. 工具（**新席接手前從我的座位 `tmp/` 複製**）

`.worktrees/labor-reviewer-20261211-1033/tmp/` 底下，前任那批（`tmo.pl`、`chain2.sh`、`mig2.sh`、`merger5.py`、`mut.py`、`union.py`、`lock.sh`、`run-gz.sh`、`relay-tpl.sh`）都在。**現行版**：

| 檔                                         | 狀態與用法                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runner2.sh`                               | **現行二讀 runner**（取代 `runner.sh`）。`TAG= SHA=<40碼> [PRE=] [CON=] [API=] [MA=] [WEB=] [MW=] bash tmp/runner2.sh`。內建：等 load<20、上次放鎖未滿 3 分讓席、scratch 鎖＋fulltest 鎖（只排隊不偷）、收尾殺 scratch workerd、移除暫存 worktree、**最後才放鎖**。WEB 路徑相對 repo 根，API 相對 `apps/api`        |
| `chain2.sh <PR> <SHA>`                     | **現行合併鏈**：merger5 併 main（非 R5 衝突就停）→ 等 CI 不再 pending（紅就停）→ mergeable CLEAN／MERGEABLE → head＝SHA 才 steward-merge → 等 main verify 綠 → herdr。最後一行寫「鏈完成」才算成功                                                                                                                  |
| `relay-3131.sh`                            | **單張接力範本**（用 sed 換 SHA、分支、PR 號）：等沒有別的 `chain2.sh` → `ls-remote` 對釘的 SHA → chain2 → 鏈完成才 `gh pr comment --body-file tmp/c<PR>.md` → 刪自己的 `refs/tmp/pr<PR>-r1033`。二讀結論先寫進 `tmp/c<PR>.md` 再起，不要在接力裡用含反引號的 sed                                                   |
| `mut.py`／`union.py`                       | 突變 json 是 `[{name,f,o,n}]`，錨點 `o` 要在**那顆 head**唯一（起跑前用 `git show <ref>:<f>` 數一次）。判讀一律 `union.py`                                                                                                                                                                                          |
| `tw3135/`（`cmp.mjs`、`scan.mjs`）         | Tailwind 等值核對：`cmp.mjs` 用 `@tailwindcss/node` 對每個 token 各自 compile 比宣告（`compile.build` 會累積 candidates，所以一個 token 一次）；`scan.mjs` 用 `@tailwindcss/oxide` 比掃描範圍。**新 variant 不確定會不會產生時**，在這個目錄臨時 `compile(...).build(['<class>'])` 看輸出（#3170 驗 `in-data-[…]`） |
| `relay-<PR>.sh`、`c<PR>.md`、`m<PR>w.json` | 每張單的一次性檔，留著當範本。排隊用法見 §3                                                                                                                                                                                                                                                                         |

## 3. 接力排隊的新坑

前任 §3 的三種競態還在。本任多踩兩種：

1. **排隊時讀到舊 log**（#3166，12-21）：
   - 經過：#3163 第一次鏈停在 CI 紅，`tmp/chain-3163.log` 留著「紅」字。重釘後 #3166 的等待條件寫成「chain-3163.log 出現 鏈完成｜鏈停｜紅 就換我」，一起就成立。在它起鏈前發現，TaskStop 掉了。
   - **修法：等「前一支接力的 pid 消失」，再核它的 log 有「鏈完成」**。不要用 log 關鍵字當「輪到我」的訊號，log 會跨回合殘留。
   - 寫法：`while kill -0 <relay pid>; do sleep 20; done; grep -q 鏈完成 tmp/chain-<前一張>.log || exit 1; sleep 180; bash tmp/relay-<我>.sh`。
2. **「排在 X 之後」的兩張串成一支**（#3160→#3161、#3164→#3163）：`bash tmp/relay-A.sh && sleep 180 && bash tmp/relay-B.sh`。relay 腳本在「鏈完成」以外都 `exit 1`，所以 A 沒合，B 不會跑。

## 4. 二讀標準這一任的更新

- **基準先綠，而且要看 vitest Unhandled Errors**（#3030，12-12）：全部 passed 但有「Errors N errors」行＝exit 1、CI 紅。runner 的基準行若不是乾淨的「N passed」就先停，不跑突變。
- **作者改了 spec 或替身，突變全部重跑**，不只重跑存活的（#3163 重釘時 26 支全重跑）。
- **CI 只在併 main 後才紅的單，重驗要在 scratch 先併 main 再跑**：`PRE='git merge -q --no-edit origin/main && git log --oneline -1'`（#3163：同一顆 head 單獨跑全綠，CI 合併 ref 上紅 14 項，是 payments spec 的 localStorage 漏進 applications spec，治本是 #3167 全域 setup 清 storage）。
- **退件不擋隊列**（計畫席 12-09）：同席疊單以外，退件那張的後面照合。退件三處都要送：PR 留言、herdr 計畫席、herdr 作者席，每則看到 `agent_prompted`；作者席已退場就只送計畫席並寫明。
- **CI 紅先判是不是偶發**：偶發就 `gh run rerun --failed`；不是就退件。#3160 的 a11y 紅是**真紅**，見下一條。
- **UI 把按鈕折進選單時，`tools/a11y-scan/scan.mjs` 的情境要跟著改**（#3160、#3163、#3164 連三張）：
  - 掃描用 `steps: [{ btn: '新增家長' }]` 直接點鈕。手機減法把鈕折進搜尋列 ⋯ 之後，390 那輪「找不到要點的 X」，CI a11y 紅。
  - 改法（同檔已有範本）：`{ css: '[data-testid="<page>-page-menu-mobile"]', onlyNarrow: true }` → `{ css: '[role="menuitem"]:has-text("X")', onlyNarrow: true }` → `{ btn: 'X', onlyWide: true }`；手機砍掉的整個情境用頁面層級 `onlyWide: true`（#3164 加的）。
  - **畫面名要跟原本 `btn.slice(0, 6)` 算出來的一樣**，baseline 才不用重錄。
  - **二讀手機減法類的單時，順手 grep scan.mjs 有沒有點被折掉的鈕。** a11y 掃描只在 CI 跑，突變 runner 不會跑到。
- **手機減法類的突變寫法**：每個「手機砍」寫一支拿掉 `max-[640.02px]:hidden`／`max-wide:hidden`；每個「折進 ⋯」寫兩支：選單沒這項、這項桌機也出（拿掉 `styleClass` 的 `wide:hidden`／`min-[640.02px]:hidden`）。存活多半是「手機多畫一顆、⋯ 裡也有」的重複，不少功能，判不擋並在紀錄寫出建議補的斷言（#3163 A10／M7、#3164 D6／P6）。
- **兩條手機線 640 與 861**：判法跟著那個動作原本所在的元件走（r1 charter）。二讀時核「砍／折用的線」跟「那頁 ⋯／底部欄用的線」是同一條，否則 640–861 會出現「底部欄不見、⋯ 裡也沒有」的空窗。
- **突變「無效」＝我寫壞了**：#3145 把 `effect(() => …,)` 改成 `(() => …,)` 留下語法錯誤。換成 `((f: () => void) => f())(() => …)`（只算一次、不追蹤）重跑就抓到。
- **判斷「依賴某個 CSS／Tailwind 行為」時實測**：#3170 的 `in-data-[keyboard-open]:hidden`、#3135 的 token class 等值，都是用 `tw3135/` 實編確認，不靠記憶。

## 5. 給下一任

- **計畫席的 charter／文件單也要讀**：退場 charter 常把審核席寫成 `labor-reviewer-*` 或前任名字（#3146、#3151 寫成 1202-1302），不擋，寫進紀錄即可；但合併 commit、釘的 head 要逐顆對 `git log origin/main`。
- **保留類**：「計畫席已讀 diff（head <sha>）」留言的 SHA 要等於釘的 SHA；計畫席自己補 commit（#3160 的 a11y 修正）也要重釘才合。
- **疊在別人改動上的單（同一份 kb 被多席改）**：作者 merge main 解衝突是對的，不 rebase。核法：新 head 的 tree 等於 `git merge-tree --write-tree origin/main <舊 head>`，或逐檔增刪行 md5 相同；突變錨點在新 head 仍唯一。
- **workerd**：每輪跑完 `pgrep -l workerd`（不加 -f）。全機有數字時用 `lsof -a -d cwd -p <pid>` 看是誰的，只殺自己 port 的；別席的不動，回報寫「本席 0、全機 N 個是 <席名> 的」。
- **zsh 兩個老坑還是會踩**：`for s in $LIST` 不分詞（要產生多個參數用 bash -c）；`"${SHA}:path"` 要大括號。
- **Ctx**：這一任十天、120 張左右才到 81%，因為大部分輸出都導進 log 只讀摘要。**突變 log、chain log 一律只 tail 摘要行**，不要整份讀進來。
