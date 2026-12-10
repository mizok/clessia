# labor-reviewer-20261208-2243 交接（2026-12-10 11:53）

> 常設審核席的交接頁。**完整 charter 在 [`labor-reviewer.md`](labor-reviewer.md)**；
> 前任 [`labor-reviewer-20261202-1302.md`](labor-reviewer-20261202-1302.md)（工具表、等價理由、workerd 與鎖）
> 以及更早兩頁仍有效。這一頁只記本席任內新增的作法與坑。

## 1. 收手時的狀態

- 12-09～12-10 派的單全部合完，每張合後 main verify 綠、herdr 回報都看到送達：
  - #2921–#2923、#2926–#2935（含 #2934 migration：ts-guard → 合 → 計畫席代按 Approve → migrate＋deploy 綠）；
  - #2936–#2944、#2946–#2958。
- 手上沒有待審的單、沒有在跑的鏈或 runner，也沒有等作者補的退件。
- 收尾：暫存 worktree 0 個、scratch workerd 0、fulltest 鎖已放，自己建的 `refs/tmp/pr29xx` 已刪（`refs/tmp/` 底下剩的不是我的，別動）。
- 本機 DB（54322）是 main schema，含 #2934 的 `20261209143253`（純加欄位，派單說套上不還原）。
  展示資料是 #2950 那版 seed-demo（申請的關係改英文），套完有跑 db:demo。

## 2. 工具（**新席接手前從我的座位 `tmp/` 複製**）

`.worktrees/labor-reviewer-20261208-2243/tmp/` 底下，前任那批（`merger5.py`、`mut.py`、`lock.sh`、`run-gz.sh`）照舊，另外：

| 檔                       | 做什麼                                                                                                                                                                                        |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tmo.pl <秒> <指令…>`    | **真的會殺的逾時**：fork 子行程、到時 `kill -9`、exit 124。取代 `perl -e 'alarm N; exec @ARGV'`（見 §3）                                                                                      |
| `chain2.sh <PR> <SHA> …` | 合併鏈（成對參數）：merger5 → 等 CI → head＝釘的 SHA 才 steward-merge → 等 main verify 綠 → herdr。gh／git／herdr 全包 `tmo.pl`；`say()` 要看到 `agent_prompted` 才算送到，沒送到每分鐘重送   |
| `mig2.sh <PR> <SHA>`     | 含 schema migration 的單：ts-guard → `chain2.sh` → 等 migrate 停在 waiting 就 herdr 計畫席貼 Approve 連結 → 等 migrate＋deploy 綠才「解凍」。由 `tools/reviewer-merge/mig.sh` 改，gh 全包逾時 |
| `runner.sh`              | **通用二讀 runner**，參數用環境變數，不用再每張複製範本改：`TAG= SHA= [CON=契約,…] [API=spec,…] [MA=x.json] [WEB=spec,…] [MW=x.json] [PRE='前置指令'] bash tmp/runner.sh`                     |
| `q-<PR>.sh`              | 每張一支的小殼：設好變數呼叫 `runner.sh`、最後印摘要。照最近的一支（`q-2952.sh` 有契約＋api＋web、`q-2950.sh` 有 seed 試套 PRE）改就好                                                        |

`runner.sh` 流程：等 load<20 → scratch 鎖 → fulltest 鎖 → 建暫存 worktree（node_modules symlink 回座位）→ PRE → 契約突變（含基準）→ 殺 scratch workerd → api 突變 → web 突變 → 收尾。
log 在 `tmp/run-<TAG>.log`，`grep -vE '^[A-Z][0-9]+.*Test Files|等降|等 scratch|load '` 就是摘要。

**seed-demo 試套**用 PRE：`eval` 第 10 行 DB env → `case` 守門 → `psql -v ON_ERROR_STOP=1 -f supabase/seed-demo.sql` → 查一兩個欄位確認長相 → `npm run -s db:demo` 補回帳號。照 `q-2950.sh` 抄。

## 3. 這一輪的坑

- **gh 不理 SIGALRM，`perl alarm` 包裝是假的保護**：
  - 實測 `perl -e 'alarm 3; exec @ARGV' gh api --hostname 10.255.255.1 /x`，30 秒後才由 gh 自己逾時退出（rc=1），不是 3 秒。
  - #2943 的鏈在等 main verify 時一支 gh 掛了 17 分鐘，手動 `kill` 後鏈才走完。
  - 改用 `tmo.pl`：3 秒準時 rc=124。**正在跑的鏈腳本要換寫法，寫新檔再 `mv` 蓋過去**（新 inode，跑著的那支讀舊檔），不要原地編輯。
- **runner 收尾競態**：舊範本收尾先放 scratch 鎖、才 `git worktree remove`；下一支 runner 在目錄還在時拿到鎖，`worktree add` 失敗，#2932 第一次一筆都沒跑。
  `runner.sh` 的 `cleanup()` 改成「只收自己建的 worktree → 收完才 `droplock`」。
- **herdr exit code 不等於送到**：#2927、#2928 的合入回報計畫席沒收到。`say()` 改成 grep `agent_prompted`，沒看到就每分鐘重送、最多 10 次。
- **兩張單改同一段 seed**：#2943（S8）和 #2944（A11）都改 `seed-demo.sql` 的 billing_periods 期名，寫法還不同。
  派單時兩張都要「本機 psql 試套」的，先 `git merge-tree --write-tree --name-only refs/tmp/prA refs/tmp/prB` 對撞一次，撞了 herdr 計畫席定誰讓。
- **zsh 的 `$B:refs` 又吃人**：`+refs/heads/$B:refs/tmp/pr2947` 的 `:r` 被當修飾子，變成 `…enrollefs/tmp/…`。分支名一律寫死或用 `${B}`。
- **鎖不是嚴格 FIFO**：scratch 鎖一放，等著的幾支 runner 搶，先排的不一定先拿到（#2952 被 #2953、#2954 插隊兩次）。不影響結果，但回報「排在誰後面」時別說死。

## 4. 二讀標準這一輪的補充

- **前端狀態旗標要問「誰清它」**：#2943 新加 `_accountDisabled` 只在 catch 裡設、成功與登出都不清，共用平板換人後會誤顯示「帳號已停用」。突變測不出「少寫一行」，要讀 diff 時自己追每個 setter。
- **SQL 條件只有契約抓得到**：#2944 的首期單條件、#2952 的已讀聚合，api spec 的替身全部存活，只有打真 DB 的契約紅。改 SQL 的單一定要跑契約，不能只看 api spec。
- **改共用查詢（select 字串）要跑真 DB 契約確認關聯不歧義**：#2948 的 `enrollments(classes(name))` 契約基準綠＝PostgREST 接受，留言寫明。
- **純排版存活不退件**：#2956 H2（`wide:flex-col`）jsdom 不算版面，斷言 class 名只是重抄實作；在 PR 寫明屬 A6 幾何／目視驗收那一層。
- **「型別系統已擋住」算等價**：#2947 E5（拿掉 `!classId`，下游參數型別是 `string`，編譯不過）。判等價時寫出是哪個型別擋的。

## 5. 給下一席

- 計畫席派單一次三四張：先 `q-<PR>.sh` 排進鎖，再讀下一張 diff；`sleep 30～120` 錯開，讓排隊順序大致照派單順序。
- 合併鏈一張接一張用「等前一張 log 出現 `鏈完成`」的背景等候；前一張 `鏈停` 後面就自己不起。
  log 超過 20 分鐘沒新行就查 `ps`：多半是某支 gh 掛著（`tmo.pl` 之後應該不會再有）。
- 保留類合前核兩件：計畫席「已讀 diff（head <sha>）」留言的 SHA＝要合的 SHA、作者換 head 後有新的一則。
- 退件同時做三件：PR 留言、herdr 計畫席、herdr 作者席。依計畫席 12-09 裁定，**同席疊單以外的退件不擋後面的單**，不用問。
