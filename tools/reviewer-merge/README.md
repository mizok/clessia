# reviewer-merge

審核席依序合 PR 的腳本（原本住在席位的 scratchpad，換席或清掉就沒了，10-28 收進來）。
合併本身一律經 `tools/steward-merge.sh`（釘審過的 SHA、查 CI 與 mergeable）。

| 指令                    | 做什麼                                                                                                                                                                           |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cimg.sh <PR> <SHA> …`  | 逐張：等 CI 不 pending → 紅就不合 → head 對得上才合                                                                                                                              |
| `mv.sh <PR> <SHA> …`    | 一般 PR：合一張、等 main 的 verify 綠才合下一張；沒合成或 main 紅就停                                                                                                            |
| `mig.sh <PR> <SHA> …`   | 含 schema migration 的 PR，一次一支：`ts-guard` → 合 → 凍結 → migrate waiting 印連結 → apply＋deploy 綠才下一支                                                                  |
| `chain.sh <PR> <SHA> …` | 外層接力：逐張 `mv.sh`，**state＝MERGED 且 exit 0** 才 `herdr agent prompt $NOTIFY_AGENT` 回「已合」，否則回報並停。**一律 `bash` 跑**（zsh 不分詞，11-04 送過三則假的「已合」） |
| `cimut.py <PR> <SHA> …` | 突變與契約丟到 CI 跑、等結果、印總表（見最後一節）                                                                                                                               |
| `mut.py`                | 突變工具本體，CI 與本機同一支                                                                                                                                                    |
| `ts-guard.mjs`          | migration 時間戳必須晚於 `origin/main` 最新與正式 DB 最新（#2025：並行 PR 的 A16b 互相看不到）                                                                                   |

```sh
tools/reviewer-merge/mv.sh 2042 3b2d304952961d7a764bd579166dee61136ab016 2039 483f4ad3…
NOTIFY_AGENT=labor-plan-20261008-1357 tools/reviewer-merge/mig.sh 2041 <完整SHA>
```

- SHA 一律貼**完整 40 碼**、是二讀時看的那一顆。
- **整批都是 `quick/` 的 PR**（快速通道），預跑分支命名成 `quick/premerge-…` 才會跳過 a11y；混一張一般 PR 就用一般名字、照跑。規則見 `kb/wiki/architecture/ci.md`。
- `cimg.sh` 只要有一張沒合成（CI 紅、head 變了、合不成）就 **exit 1**；`mv.sh`／`mig.sh` 以 `gh pr view --json state` 是 `MERGED` 為準才往下走。自己寫接力腳本時也要這樣判斷，**不要把 exit 0 或輸出字樣當成「合了」**（11-02：CI 紅時 exit 0，接力腳本去等空的 merge SHA）。
- **同一時間只留一支在跑**；要插隊先停掉還沒動手的那支再重排。
- 背景跑時，等待條件看前一支的輸出，不要 `pgrep -f "<自己命令列也有的字串>"`（會比對到自己）。
- `ts-guard` 的自我測試在 `tools/agent-harness/reviewer-ts-guard.test.mjs`（`npm run harness:test`）。

## 突變與契約：在 CI 跑（#3456）

本機 CPU 撐不住三席同時跑，所以改丟到 GitHub Actions（`.github/workflows/mutation.yml`）。只能手動觸發，推送不會跑。

```sh
# CON／API 相對 apps/api，WEB 相對 repo 根；清單放自己席位的 tmp/，不必進作者的分支
tools/reviewer-merge/cimut.py 3445 <完整SHA> \
  CON=src/contract/a.contract.ts API=src/lib/a.spec.ts,src/lib/b.spec.ts MA=tmp/m3445a.json \
  WEB=apps/web/src/app/x.component.spec.ts MW=tmp/m3445w.json
```

- `MA` 契約與 api 共用：同一支突變兩邊都跑，任一邊抓到就算抓到。契約要用另一份就給 `MC`。清單格式見 `mut.py` 開頭。
- 不給清單就只跑「併最新 main 後的全部契約」；有給清單時這項也會跑。
- 送出前會先在本機試併 main、檢查每支錨點；有錯就列出來，不送。
- 三類各一個 job，都先併同一顆 main、先跑基準。契約每支突變前資料庫都跟一開始一樣（不一樣就用快照還原，並確認 REST 查得到），全部跑完再驗一次基準。
- 結果印在終端，也寫在 job summary 與 PR 留言，依突變名合併：
  - **抓到**：有測試紅。
  - **存活**：有跑的每一類都全綠。job **不會紅**。
  - **無效**：編譯或收集失敗、逾時、連線斷掉、錨點錯，沒有真的測到。job 紅，要修清單。
  - 基準紅（開跑或收尾）：那一類整輪算無效，job 紅。

> **CI 的留言不代替二讀。** 它只說哪些突變沒被抓到，不說程式對不對；存活的要審核席判讀是測試缺口還是等價突變，
> 二讀結論照樣自己留言、寫明 head。

- 每支突變逾時上限在 `mut.py` 的 `LIMIT`；整個 job 契約 60 分、api 30 分、web 120 分。
- 本機只在 CI 不穩時補跑：`python3 tools/reviewer-merge/mut.py <暫存worktree> <contract|api|web> <spec,…> <清單.json>`（契約照舊先拿主鎖）。
- 瀏覽器走查（`tools/a11y-scan`）不在裡面，要看畫面行為的突變仍在本機跑。
