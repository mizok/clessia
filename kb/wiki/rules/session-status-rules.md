---
title: 課堂狀態（sessions.status）規則
summary: sessions.status 在點名制（隨堂）分校由點名提交寫成 completed（#2546），日到班分校不寫；這一頁記錄誰負責寫、哪些程式碼依賴它、「曾發生課堂」怎麼判，以及 #2546 之前零寫入時期的歷史。
category: rule
status: active
updated: 2026-12-30
tags: [rules, sessions, attendance, classes]
---

# 課堂狀態（`sessions.status`）規則

## 這一頁在守什麼

`sessions.status` 有三個值：`scheduled` / `completed` / `cancelled`（DB 是 `text` +
`CHECK`，不是 enum；欄位 default `'scheduled'`）。

**誰寫 `completed`**（#2546）：點名提交過的堂，由 `lib/session-completion.ts` 的 `completeTakenSessions` 寫，
它是應用程式碼裡唯一的寫入點，呼叫端是點名提交，以及復課（停課前已點過名的堂回到 `completed`）。

- **只限點名制（隨堂）分校**。日到班分校沒有「點名提交」這個動作，刻意不寫，「上過了沒」看日期。
- **只動 `scheduled`**：`cancelled` 不會被改回。
- **停課的堂不收出勤寫入**（R3 A，擁有者 2026-12-24 裁定，#3229）：批次點名、單筆新增、單筆修改、「他到了」
  一律 409 `SESSION_CANCELLED`，管理端課表的「管理出勤狀況」也停用；要點名先恢復上課。停課前已有的出勤紀錄留著。
  停課期間學生刷卡只記到班（`daily_checkins`），不寫這堂的出席。
- **復課回補**（#3229）：兩支批次復課都會替**當天已有卡、在籍、日到班分校**的學生補這堂的出勤
  （`lib/uncancel-attendance.ts`，寫法同打卡：被假單蓋到的寫請假、已有紀錄的不覆蓋、別校的卡不算、
  刷卡時已經下課的不算；事後補登的卡沒有到班時刻，當天的堂都算）。過去日期的堂也補；沒卡的不動。
  回補失敗不擋復課：回應帶 `attendanceBackfillFailed`（幾位；不知道幾位是 null），課表頁提示「N 位出席回補失敗，請重刷或補點。」
- **復課清收班紀錄**（#3469）：兩支批次復課都走 `writeSessionBatch`，同一筆交易清掉收班留下的 0 元不收紀錄與停課選的「不退」；
  規則見 [`billing-rules.md`](billing-rules.md) 的「那幾堂後來又恢復上課」。
- **課前點名也算**：點名只擋明天以後的課堂，今天還沒開始的堂提交點名，當下就是 `completed`。這是設計：
  `completed` 的意思是「點過名」，不是「時間過了」。

2026-11-18 以前 `completed` 沒有任何寫入路徑；當時的盤點留在下面，標了「歷史」。

## 驗證狀態

| 項目                              | 驗法                                                                             | 2026-12-24 的結果                                                                         |
| --------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 應用程式碼寫入 `completed` 的地方 | `grep -rn "status: 'completed'" apps/api/src apps/web/src \| grep -v '\.spec\.'` | 對 `sessions` 只有 `lib/session-completion.ts` 一處                                       |
| 誰會觸發                          | `grep -rn "completeTakenSessions(" apps/api/src`                                 | 點名提交（`routes/attendance.ts`）與批次復課（`routes/classes.ts`、`routes/sessions.ts`） |
| 舊資料                            | `supabase/migrations/20261118115000_sessions_completed_backfill.sql`             | 把部署前就點過名的堂補成 `completed`，同樣只限點名制分校                                  |
| 本機 demo 資料                    | `grep -n "THEN 'completed'" supabase/seed-demo.sql`                              | 過去的堂**依日期**直接寫 `completed`，不分點名方式                                        |

> ⚠️ **本機的日到班分校也查得到 `completed`**，那是 `seed-demo.sql` 造的，正式程式不會這樣寫。
> 在本機測日到班的守衛時要記得這個差別。

## 歷史：#2546 之前，依賴「status 永遠是 scheduled」的程式碼

> 這一節是 2026-09-13（#488、#762）的盤點，**行號與「今天」都指當時**。現況用 `grep` 查，不要照這裡的行號找。

### (i) `.eq('status', 'scheduled')` —— 今天等於「全部未停課」，那天起會變成「排除已完成」

**全 repo 16 處**（#488 的報告只列了 `classes.ts` 的那 6 處，`sessions.ts` 與
`staff.ts` 的 10 處不在那份清單裡）：

| 檔案                 | 行                                                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `routes/classes.ts`  | `:522`（班級列表「即將到來」統計）、`:1961`（批次改派老師的衝堂偵測）、`:2211` `:2225`（批次調整時間：目標選取＋衝堂）、`:2649` `:2663`（批次恢復課堂：同上） |
| `routes/sessions.ts` | `:933` `:1899` `:2078` `:2088` `:2429` `:2662` `:2677` `:3077` `:3092`                                                                                        |
| `routes/staff.ts`    | `:1464`                                                                                                                                                       |

每一處今天篩掉的只有 `cancelled`。開始寫 `completed` 之後，**已完成的課會從這 16 條
查詢裡消失** —— 對「未來時段的衝堂偵測」而言合理，對統計與批次選取而言是靜默的語意
改變（數字變小，沒有任何東西會紅）。

`classes.ts:2251` 與 `:2471` 另有 `if (target.status !== 'scheduled') skip` 的同形判斷。

### (ii) `.neq('status', 'completed')` —— 今天是空條件，那天起才第一次作用

- `routes/classes.ts`（班級層批次停課；沒有畫面在用，#3479 已刪）
- `routes/courses.ts:459`（課程層批次停課）

兩處的本意是「取消未來課堂時排除已完成的」。當時的資料一筆都篩不掉；**#2546 之後這個條件才真的作用**：
批次停課不會動到已點過名的堂。課程層那一處現在在 `lib/course-cancel-sessions.ts`。

### (iii) `domain/session-assignment/session-operation-guard.ts:39`

```ts
if (session.status === 'completed') {
  throw new SessionCompletedError();
}
```

當時永遠不會觸發。**現況**：這個守衛（`assertSessionOperable`）目前只有代課在用，而代課帶 `allowCompleted: true`
放行已點名的堂 —— 點完名才發現代課沒登，是資料更正。其他動作在各自的路由檢查；改日期或時間見下面
「調課與改時間」。

### (iv) 前端：已完成狀態的顯示分支（當時是死碼，現在會顯示）

`grep` 只查 `apps/api` 會漏掉這一層（#488 的報告就漏了）：

| 位置                                                                 | 內容                                                                       |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `sessions/components/session-list/session-list.component.ts:122/129` | 「已完成」標籤與 `done` 圖示 —— 檔案裡 `:164` 的註解自己寫明這是死碼       |
| `sessions/dialogs/session-detail-dialog/…:44/53`                     | 同上                                                                       |
| `parent/pages/attendance/attendance.util.ts:30`                      | `SESSION_STATUS_CHIP` 的 `completed` 欄                                    |
| `admin/pages/dashboard/dashboard.util.ts:45`、`sessions.page.ts:663` | `statuses: ['scheduled','completed']` —— 已經把 `completed` 當正常值送出去 |
| `core/classes.service.ts:40`                                         | 還留著「待老師點名功能完成後，改為依據 `status='completed'` 判斷」的 TODO  |

API 側對應的預設值在 `routes/attendance.ts:1002` 與 `routes/sessions.ts:849`
（`?? ['scheduled','completed']`）。**這些預設今天就把 `completed` 算進來了**，
所以寫入開始的那天它們不會變 —— 會變的是 (i) 那 16 處。

## 誰負責寫入 `completed`：點名提交時寫（#2546 已定）

計畫席 2026-09-13 比過三個時機、當時決定先不做；**2026-11-18 定案採第一個**，只限點名制分校。

| 寫入時機         | 失敗模式                       | 結果                                                         |
| ---------------- | ------------------------------ | ------------------------------------------------------------ |
| 點名提交時寫     | 沒點名的課永遠不會 `completed` | **採用**。沒點名的堂留在 `scheduled`，那正是「未點名」的訊號 |
| 結束時間過了就寫 | 需要一個會跑的排程             | 不採用                                                       |
| 查詢時懶算       | 每個呼叫端各算一次             | 不採用                                                       |

「時間過了沒」是另一個問題，用 `lib/session-end-time.ts` 的 `hasSessionEndedByNow()`
（前端是 `session-time.util.ts` 的 `hasSessionEnded()`），不要拿 `completed` 代替。

## 調課與改時間：對出勤的處理（#3238）

擁有者 2026-12-24 R7。單堂調課、批次改到別天、批次改時間、班級頁批次改時間**同一套**，程式在
`lib/session-move-attendance.ts`：

| 這堂的狀況                                              | 改到別天                                                                               | 同一天換時間                     |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------- |
| 已上完，而且點過名                                      | **不能改**（單堂 409、批次略過列衝突），補課另外加開一堂                               | 同左                             |
| 還沒上完，已點名（含隨堂分校一點名就變 `completed` 的） | 可以。先確認「這堂已點名 N 人…」；出勤全清、點名時間清空、`completed` 退回 `scheduled` | 可以。出勤、點名時間、狀態都留著 |
| 沒點名                                                  | 可以                                                                                   | 可以                             |
| 停課                                                    | 不能改                                                                                 | 不能改                           |

- **點過名**＝老師點過（`attendance_taken_at` 有值），或有任何出席／缺席紀錄。日到班分校沒有點名動作，
  刷卡寫的出席也算；**只有請假紀錄不算**
- **原點名紀錄寫進稽核**（`details.clearedAttendance`），到班卡留在原日不動
- **請假照新日期、新時段重算**，跟改課堂同一筆交易：整天或時段型的假看新的日期時間蓋不蓋得到；
  勾選這一堂的假**跟著課走**，假單的起訖日一起改成綁定堂次的最早／最晚日
- 同一天換時間只動「蓋不蓋得到」有變的人：新蓋到的寫請假並記原值，不再蓋到的照撤假還原
  （[[rules/attendance-rules]] §7）；老師按過的「有來」不會被蓋回去
- 改到**今天**時，今天已刷卡的人補寫出席（#3210 的同一支）

清出勤、退狀態、改綁定假的起訖日寫在觸發器 `sync_session_event_datetime`：四條路都會經過，漏一條就會把出席搬到還沒上的日子。

## 「曾發生課堂」的判準（#2544 起）

**現行**（計畫席 11-18 裁，#2544）：判準只有一份 `lib/class-past-sessions.ts` 的 `pastSessionSql`，
刪除守門（`lib/class-delete.ts`）與列表的 `hasPastSessions`（`lib/class-list-stats.ts`）共用：

- **點名制分校**：只有點過名（`completed`）才算發生。過期但沒點名、停課的都不算 —— 這種班**可以刪**
- **日到班分校**：沒有點名這個動作（#2546 的 `completeTakenSessions` 刻意不動日到班，`completed` 不會出現），
  維持日期判斷：台北今天以前、**且沒停課**
- 停課的堂無論哪種模式都沒發生；是哪一種看這堂課的下課時刻落在哪段（`campuses.card_periods`，#3493）
- 查詢失敗照舊 fail-closed（刪除在交易裡丟出 → 500、什麼都沒刪；列表 → 500 不回 0）

前提是 #2546：點名提交（`PATCH /api/attendance/batch`、停課／復課／代課的遷移）就把那堂寫成 `completed`，
#2559 回填了正式站的舊資料。**不設 `completed` 的出勤寫入**：請假同步的 `on_leave`（請假單本身還在）、撤假的還原（#3228，還原的是請假前的紀錄；含照卡補的出席，#3256）、
單筆修改 `PATCH /api/attendance/:id`（改既有的一筆），以及前端沒在用的 `POST /api/attendance` 單筆新增。
日到班的刷卡、「他到了」也不設，但日到班本來就不看 `completed`。契約：`class-delete.contract.ts` 的 #2544 六條。

下面是 #762 當時（還沒有 `completed` 寫入路徑）為什麼用 `OR` 的紀錄，留著當歷史。

### 歷史：刪除守門為什麼曾經是 `OR`，不是替換（#762）

「這個班有沒有歷史課堂」現在有兩處 SQL，**條件逐字相同**：`lib/class-delete.ts`
（刪除守門，單筆與批次）與 `lib/class-list-stats.ts`（列表顯示，#2226）。原本的
`lib/class-past-sessions.ts`（PostgREST 版、三處共用）在刪除守門搬進交易、列表改成一支
SQL 之後沒有呼叫端，已刪。**改其中一處時，另一處要一起改。**

| 條件                        | 漏掉什麼                                                                                                                                                                   |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 只有 `session_date < 今天`  | **今天稍早已上完並點過名的課** —— 那個班今天一整天被視為沒有歷史課堂，可以被刪掉，報名與出勤紀錄跟著級聯                                                                   |
| 只有 `status = 'completed'` | **過去日期但從沒點名的課** —— 因為沒有寫入路徑，這等於把「所有歷史課堂」全部放行。那是「本來擋著的變成不擋」，比上一格危險，而且那正是最可能有排課錯誤、最需要保留證據的班 |

所以是 `session_date < <台北今天> OR status = 'completed'`（原本 PostgREST 版是
`session_date.lt.<台北今天>,status.eq.completed` 包在同一個 `.or()` 裡）。

**兩半的效力各自實測過**（2026-09-13，本機 PostgREST，唯讀）：把日期門檻挪到
`2026-07-01` 模擬「日期不夠舊但已點名」的課，全庫 `date < 門檻` 是 **2** 筆、
加上 `OR completed` 是 **60** 筆；門檻設 `1900-01-01`＋不存在的 status 回 **0**
（證明 `or=` 不會退化成「回全部」），班級條件改成不存在的 uuid 回 **0**
（證明 `class_id` 與 `or=` 是 AND 不是 OR）。

上面那組實測是 PostgREST 版當時做的；兩支 SQL 版由真 DB 的契約守
（`class-delete.contract.ts`、`class-list-stats-2226.contract.ts`）。

## 相關

- `lib/class-past-sessions.ts` —— 「曾發生課堂」的判準（#2544）；`lib/class-delete.ts`、`lib/class-list-stats.ts` 共用
- `lib/session-end-time.ts` / `session-time.util.ts` —— 「時間過了」的現成判定
- `domain/session-assignment/session-operation-guard.ts` —— `completed` 的守衛，目前只有代課在用
- `lib/session-completion.ts` —— `completed` 的唯一寫入點
- issue #488（影響半徑報告）、#762（`OR` 修法）、#2546（開始寫 `completed`）
