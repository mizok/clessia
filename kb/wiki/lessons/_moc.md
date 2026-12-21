# Lessons — Map of Content

> Auto-maintained by `kb:map`. Last updated: 2026-11-04

---

## [[lessons/a-field-is-a-snapshot-not-a-path|欄位是狀態的快照，不是路徑的證明]]

看到 published_at 有值就推論「發布流程走過」——實際上那筆是 seed 用 SQL 直接塞的，而發布端點連通知邏輯都還沒寫。同一個形狀在三個席上各出現過一次。

Tags: `lessons`, `verification`, `inference`

Links to: [[lessons/new-field-branches-are-born-untested]], [[lessons/bottom-sheet-meets-mobile-viewport]]

## [[lessons/agent-workflow-guide|Agent 開發流程指南]]

本文件定義 Claude 與 Codex 協作開發時應遵循的工作流程。 目標：減少 token 消耗、提升成品品質、確保可追蹤性。

Tags: `lessons`, `agent-workflow-guide`

## [[lessons/auto-merge-duplicates-a-block|疊單 merge main，git 把同一段複製成兩份]]

疊單的下一張 merge main 時，git 自動合併可能把上一張已經 squash 進 main 的那段程式再貼一次——沒有衝突、merge-tree 不報、spec 照綠；對策是看 diff --stat 的檔案與行數，再 grep 關鍵宣告的次數。

Tags: `lessons`, `git`, `merge`, `stacked-pr`, `silent-failure`

Links to: [[lessons/silent-tool-failures]], [[lessons/local-green-is-not-repo-green]], [[lessons/merged-does-not-mean-main]]

## [[lessons/awakened-tests-bite|修寫法時被喚醒的舊測試，比新測試更會咬人]]

把 @Input/@ViewChild 換成 functional API 這種「機械」重構，讓一段從來沒真正執行過的程式碼第一次跑起來，連帶暴露六支靠「那行沒跑到」才綠的 spec 與一顆 node 解析條件的地雷。

Tags: `lessons`, `awakened-tests-bite`, `angular`, `testing`

Links to: [[lessons/local-green-is-not-repo-green]], [[lessons/generated-tables-need-verifying]]

## [[lessons/backlog-legacy|Clessia 功能開發清單]]

2026-02～03 的功能開發清單與技術債紀錄。歷史文件 —— 其中「忘記密碼」整節已於 2026-08 作廢（系統改用 LINE OAuth）。

Tags: `lessons`, `backlog-legacy`

Links to: [[architecture/line-oauth-login]]

## [[lessons/bashpid-empty-on-macos-bash|$BASHPID 在 macOS 的 bash 3.2 是空的：鎖裡寫進空 pid，死掉的持有者沒人能接手]]

全套測試鎖裡要寫持有者的 pid，有一支流傳的 verify.sh 在 `( … )` 子殼裡用 `echo $BASHPID`。macOS 內建 /bin/bash 是 3.2，沒有 $BASHPID —— 不報錯、展開成空字串，鎖照拿、測試照跑，只有 pid 檔是空的；持有者一旦死掉，等的人的接手條件 `[ -n "$p" ]` 永遠不成立。要拿子殼的 pid 用 `$(exec sh -c 'echo $PPID')`，或在外層行程活得比鎖久時直接用 `$$`；寫完先 `cat` 一次 pid 檔。

Tags: `lessons`, `concurrency`, `lock`, `bash`, `macos`, `silent-failure`

Links to: [[lessons/stale-fulltest-lock]], [[lessons/stale-fulltest-lock]], [[lessons/stale-fulltest-lock]], [[lessons/silent-tool-failures]]

## [[lessons/better-auth-session-delegation|Better Auth 的 session 一律委派官方 API，不要手刻]]

adminCreateSession 不存在；手寫 ba_session + HMAC cookie 會耦合 BA 內部格式。教訓是 session 一律委派官方 API —— 當時委派給 signInEmail / signInUsername，2026-08 密碼登入移除後改為委派 magic-link 與 social provider，原則不變。

Tags: `lessons`, `better-auth-session-delegation`

Links to: [[architecture/line-oauth-login]], [[architecture/constitution|`kb/wiki/architecture/constitution`]]

## [[lessons/bottom-sheet-meets-mobile-viewport|釘底的面板撞上行動瀏覽器的視窗]]

兩個獨立的缺口都打在同一個位置——釘底面板最下面那排按鈕。一個是 --window-height 用 innerHeight 且只聽 window:resize（iOS 工具列收合發的是 visualViewport.resize），一個是全 repo 沒有任何 env(safe-area-inset-*)。兩者都未經真機確認。

Tags: `lessons`, `mobile`, `viewport`, `ios`, `known-gap`

Links to: [[lessons/a-field-is-a-snapshot-not-a-path]]

## [[lessons/broken-looks-identical-to-normal|壞掉的樣子跟正常的樣子一模一樣]]

2026-09-05～06 挖出同一族缺陷的 16 個實例（M8 稽核 13 個 + teacher-pages 補 1 個 + 兩個時區/驗證同族案例，另附兩則查證方法本身的盲點）——程式碼的語意或邏輯是對的，但渲染結果、觸發條件或視覺回饋錯了，而且錯的方式讓它看起來像對的。判準：「它壞了我們會知道嗎？」

Tags: `lessons`, `silent-failure`, `visual-parity`, `m8-audit`

Links to: [[lessons/silent-tool-failures]], [[lessons/empty-array-hides-loading]], [[lessons/status-table-blind-spot]], [[lessons/new-field-branches-are-born-untested]], [[lessons/rls-backstop-drift]], [[lessons/menu-entry-without-a-route]]

## [[lessons/conformance-against-an-empty-draft|conformance 拿空稿比對，照樣出一張像樣的表]]

新席位 worktree 只複製了 A6 稿的 a6-editorial/、漏了它引用的 ../shared/，稿的 script 全掛、A6 側抽到 0 個 part，compare 卻照樣 exit 0、出表，數字作廢（#2195、#2196）；對策是量完先看 a6-d.json 的 part 數。

Tags: `lessons`, `a6`, `conformance`, `silent-failure`, `verification`

Links to: [[lessons/silent-tool-failures]], [[lessons/broken-looks-identical-to-normal]]

## [[lessons/doc-code-drift-2026-08|2026-08 文件與程式碼漂移稽核]]

建立 agent harness 時逐項驗證文件宣稱，找出五處與程式碼不符之處。含一個活的 bug（查詢不存在的資料表）與兩個沉默失效的設定。

Tags: `lessons`, `doc-code-drift-2026-08`

## [[lessons/docker-disk-exhaustion|磁碟爆了怎麼查 —— Docker 佔滿主機的處置流程]]

主機從 2.9 GB 掉到 206 MB 的一次救援，最終回收 126 GB（Docker.raw 163 G → 37 G）。含磁碟量測工具的選用（mole 已棄用，改用 PureMac；含它被 Homebrew CLT 檢查誤擋時的取用方式）。記錄 docker system df 卡死時的替代量法、「兩個世界各看到假數字」為什麼讓自動 GC 永遠不觸發、以及 buildctl 是 shim、prune 兩參數、exit 0 不等於做了事這三個會讓人以為清完了的坑。

Tags: `lessons`, `docker`, `disk`, `dagger`, `ci`, `runbook`

Links to: [[lessons/local-green-is-not-repo-green]]

## [[lessons/empty-array-hides-loading|空陣列把「還沒載入」講成「真的沒有」]]

signal 初始 [] 或 computed 把 null 壓成 [] 之後，畫面就無法區分「還不知道」與「確定沒有」—— 而失敗態通常有人想到，載入態沒有。含一個已知但暫不修的實例（ReferenceDataService → 批次面板的老師名單）。

Tags: `lessons`, `loading-state`, `signals`, `known-issue`

Links to: [[lessons/status-table-blind-spot]]

## [[lessons/generated-tables-need-verifying|生成的表不會因為它是生成的就正確]]

功能區現況表的判定邏輯改了四版。第三版看起來完全合理，卻差點導致刪掉一個會動的功能——只有人工逐一驗證才發現。

Tags: `lessons`, `generated-tables-need-verifying`

## [[lessons/herdr-seat-worktree-workspace|開一個新席位 —— 為什麼 workspace create 不夠，要用 worktree create]]

席位要出現在 herdr 側邊欄的專案樹底下（clessia-plan → review-steward / ops-warden），靠的是「cwd 是同名的 git worktree」，不是 workspace 的 label。用 workspace create 起的席位 label 對但位置錯；用 tab create 起的則整個掛在計畫席底下。正確做法是 herdr worktree create 一次把 worktree 與 workspace 建起來。含 2026-09-12 連錯三次的實際過程與每一次錯在哪。

Tags: `lessons`, `herdr`, `worktree`, `runbook`, `agent-ops`

## [[lessons/herdr-team-orchestration|Herdr 多席調度]]

計畫席用 herdr+SendMessage 調度 domain 席:開席序列、送達驗證、席名對位、廣度掃描分派形狀、帳面漂移的校正。

Tags: `lessons`, `herdr`, `orchestration`, `agent-team`

Links to: [[lessons/stale-fulltest-lock]], [[lessons/shared-git-config-push-default]]

## [[lessons/lazy-chunk-is-not-lazy-if-statically-required|拆成 lazy chunk 不等於延後下載]]

xlsx 早就是獨立的 lazy chunk，但被兩個頁面靜態 import，所以打開那兩頁一定會抓它的 96 kB。真正的分界不是「有沒有拆成 chunk」，是「有沒有人靜態指到它」。

Tags: `lessons`, `bundle-size`, `angular`, `code-splitting`

Links to: [[lessons/root-component-pins-the-bundle]]

## [[lessons/line-number-citations-rot|行號引用會腐爛，符號不會]]

第一次 drift 稽核發現 KB 裡 13 條 file:line 引用有 5 條指錯位置——不是內容錯，是每支 PR 都在推移行號。

Tags: `lessons`, `kb`, `drift`, `citation`

Links to: [[lessons/menu-entry-without-a-route]], [[lessons/rls-backstop-drift]]

## [[lessons/local-green-is-not-repo-green|本機綠不等於 repo 綠]]

導入 CI 的過程連紅六次，每一次的根因都是「本機狀態 ≠ 版控狀態」。附上推送前該怎麼自我驗證。

Tags: `lessons`, `local-green-is-not-repo-green`

Links to: [[lessons/awakened-tests-bite]], [[lessons/merged-does-not-mean-main]], [[lessons/unpinned-ci-tool-version]]

## [[lessons/local-manual-verification|本機實機驗證怎麼進得去]]

這個系統沒有密碼登入，要用 login-link 腳本產生一次性 magic link；連同它需要的環境變數、瀏覽器 session 的搶佔行為、以及 seed 裡「沒有任何 parent 角色」這個會讓家長端完全打不開的事實。

Tags: `lessons`, `local-dev`, `verification`, `auth`

Links to: [[lessons/broken-looks-identical-to-normal]], [[lessons/silent-tool-failures]], [[lessons/silent-tool-failures]], [[lessons/broken-looks-identical-to-normal]], [[lessons/local-green-is-not-repo-green]]

## [[lessons/menu-entry-without-a-route|選單開了、頁面寫了，路由還在 redirect]]

M1 的課務異動畫面上線後完全打不開 —— 元件測試全綠，因為漏掉的東西不在元件裡，而在選單與路由表之間的縫。

Tags: `lessons`, `menu-entry-without-a-route`

## [[lessons/merged-does-not-mean-main|「MERGED」只說明它合進了某個東西，沒說是 main]]

疊 PR 的下層先合併之後，上層的 base 不會自動轉回 main —— 它會靜靜地合進一條已經死掉的分支，GitHub 標成 MERGED、CI 照樣綠，而那份工作從此不在 main 上。

Tags: `lessons`, `merged-does-not-mean-main`, `git`, `ci`

Links to: [[lessons/local-green-is-not-repo-green]], [[lessons/awakened-tests-bite]]

## [[lessons/messageservice-instance-per-component|MessageService 是每個元件一個實例，toast 的出口跟著注入層走]]

元件宣告 `providers: [MessageService]` 就拿到自己的實例，而 `<p-toast>` 訂閱的是注入它的那一層 —— 兩者不同層時，`messageService.add()` 的每一則都沒有訂閱者，畫面上零訊號而原始碼看起來完全正確（#809，四支元件）。附從原始碼查到的兩條注入鏈事實，供將來要把出口收斂成一處時當依據。

Tags: `lessons`, `angular`, `primeng`, `dependency-injection`, `silent-failure`

Links to: [[lessons/broken-looks-identical-to-normal]]

## [[lessons/new-field-branches-are-born-untested|加了新欄位的分支，天生就沒被測到]]

接上 API 新回的欄位、加一個判斷分支之後，989 支測試裡有 986 支照樣全綠 —— 因為舊 fixture 沒有那個欄位，全部走 null 落進舊路徑。全綠在這種改動裡是警訊，不是好消息。

Tags: `lessons`, `testing`, `fixtures`, `mutation-testing`

Links to: [[lessons/awakened-tests-bite]], [[lessons/local-green-is-not-repo-green]]

## [[lessons/rls-backstop-drift|後盾在沒人看的時候悄悄少了一半]]

業務表該一律啟用 RLS 當 fail-closed 後盾，但 30 張裡有 16 張沒開——早期的都有、後期新增的都沒有，而沒有任何東西會提醒。

Tags: `lessons`, `rls-backstop-drift`

## [[lessons/root-component-pins-the-bundle|Root component 掛什麼，所有人就下載什麼]]

一個只有多重角色使用者看得到的角色選擇 dialog，把 PrimeNG 整棵 dialog 依賴樹釘在初始 bundle 上，佔 756 kB 中的 140 kB。順帶記錄 angular.json 其實不生效這個會再踩一次的坑。

Tags: `lessons`, `bundle-size`, `angular`, `primeng`, `nx`

Links to: [[lessons/menu-entry-without-a-route]]

## [[lessons/shared-git-config-push-default|改共用的 git config，別席的 git push 直接推上 main]]

所有席位 worktree 共用同一份 .git/config；有席位為了推到不同名的上游下了 push.default=upstream，另一席從 origin/main 開的分支追蹤 main，裸 git push 就把 charter 直接推上 main（0c0652ed）。對策是不准改共用 git config、開分支加 --no-track、推送寫全。

Tags: `lessons`, `git`, `herdr`, `worktree`, `config`

Links to: [[lessons/herdr-seat-worktree-workspace]], [[lessons/herdr-team-orchestration]], [[lessons/merged-does-not-mean-main]]

## [[lessons/silent-tool-failures|工具靜默地不做你以為它在做的事]]

一連串「零輸出／綠燈」其實代表「這個檢查根本沒發生」的實例——工具沒壞、用法也對，它只是回答了另一個問題，而正確答案與錯誤答案在畫面上逐字相同。

Tags: `lessons`, `silent-failure`, `tooling`, `verification`

Links to: [[lessons/broken-looks-identical-to-normal]], [[lessons/local-manual-verification]], [[lessons/silent-tool-failures]], [[lessons/local-manual-verification]], [[lessons/broken-looks-identical-to-normal]], [[lessons/merged-does-not-mean-main]], [[lessons/new-field-branches-are-born-untested]], [[lessons/local-green-is-not-repo-green]], [[lessons/line-number-citations-rot]], [[lessons/auto-merge-duplicates-a-block]], [[lessons/conformance-against-an-empty-draft]]

## [[lessons/stale-fulltest-lock|全套測試鎖：沒有人持有的鎖會一直擋著]]

全套測試、整組契約、conformance compare 共用一把 mkdir 目錄鎖；持有者在 mkdir 之後、掛上 trap 之前死掉，或機器重開，鎖就永遠留著。對策是鎖裡寫 pid、等的人看到 pid 已死就接手，trap 要包含 INT、TERM、HUP。

Tags: `lessons`, `concurrency`, `lock`, `herdr`, `testing`

Links to: [[lessons/bashpid-empty-on-macos-bash]], [[lessons/bashpid-empty-on-macos-bash]], [[lessons/herdr-team-orchestration]], [[lessons/silent-tool-failures]]

## [[lessons/status-table-blind-spot|現況表只掃了三分之一的系統]]

自動生成的功能區現況表只掃 features/admin/pages，於是家長端 11 個空殼從未出現在任何報告裡 —— 而所有優先順序決策都以那張表為依據。

Tags: `lessons`, `status-table-blind-spot`

## [[lessons/submit-busy-flag-finalize|「送出中」要在 finalize 裡解除，spec 要守「失敗後可以再按」]]

送出鈕的 busy 旗標（sending／saving）在 next 跟 error 各寫一次 set(false)，漏一邊就永遠卡在「送出中」，而 submit() 開頭的守門又擋住重送。2026-10 審核席在 #1673、#1738、#1740、#1741、#1748 連抓五次突變全綠。寫法用 finalize；spec 斷言「失敗 → 按鈕可以再按、再按真的有送」。

Tags: `lessons`, `forms`, `rxjs`, `testing`, `mutation`

## [[lessons/template-handler-false-prevents-default|模板事件運算式回 false，Angular 會替你 preventDefault]]

(click)="$event.target === dialog && close()" 點在 dialog 裡面時整句是 false，Angular 把 false 當成 preventDefault —— 對話框裡的 radio 點不下去。DOM 事件的 handler 要嘛呼叫方法、要嘛確保不回 false。

Tags: `lessons`, `angular`, `template`, `events`, `dialog`

## [[lessons/unpinned-ci-tool-version|CI 工具用 version latest，上游一升版 main 就紅]]

verify.yml 的 supabase/setup-cli 用 version latest，Supabase CLI 3.0.0 拒收 config.toml 的 [inbucket]，main 的 verify 紅、deploy 被 skip，而 migrate.yml 早就釘在 2.119.0（#2158）；對策是三處 setup-cli 釘同一個版本變數，加 harness 檢查。

Tags: `lessons`, `ci`, `supabase`, `version-pinning`, `deploy`

Links to: [[lessons/local-green-is-not-repo-green]], [[architecture/deploying]]

## [[lessons/workers-fanout-costs-before-the-db|並行 fan-out 在碰到資料庫之前就已經變慢了]]

儀表板一次打 8 支 API，量測發現「完全不碰 DB」的請求在並行 8 條時 TTFB 從 0.46s 惡化到 1.1s（2.4 倍）。Workers 的 per-request 建池模型下，fan-out 的成本在 DB 工作之前就發生了；先量再猜，別一開始就假設是查詢慢。

Tags: `lessons`, `performance`, `workers`, `database`

Links to: [[architecture/auth-pool-lifecycle]], [[architecture/auth-pool-lifecycle]], [[lessons/local-green-is-not-repo-green]]

## [[lessons/storage-leaks-across-spec-files|web 的 spec 檔共用一個 jsdom，localStorage 會跨檔外洩]]

Angular 的 unit-test builder 跑 vitest 用 isolate:false，同一個 worker 的 spec 檔共用 localStorage。#3163 一支 spec 選了分校沒清，CI 上排在它後面的公開申請 spec 14 項紅、本機全綠。現在由全域 setup 每條測試後清 storage；CI 紅本機綠時先懷疑順序外洩。

Tags: `lessons`, `testing`, `vitest`, `local-green-is-not-repo-green`

Links to: [[architecture/campus-context]], [[lessons/local-green-is-not-repo-green]]
