---
title: 到班與出勤流程
summary: 日到班（Check-in）如何轉成課堂出勤，以及補登與補請假。狀態只有 present/absent/on_leave，補登範圍由伺服器強制的補登窗決定。
category: flow
status: active
updated: 2026-12-24
tags: [flows, attendance]
---

# 到班與出勤流程

本文件整理 PRD 6.4-6.5，並補充 4.16 的模式定義，說明「日到班（Check-in）」如何轉成課堂出勤（Attendance），以及管理員如何補登與補請假。

## 1. 流程範圍與角色

- 主要角色：學生、系統、管理員、老師。
- 關聯功能：`/check-in`、課堂詳情（管理員/老師）、`/admin/attendance`、`/admin/leave`。

## 2. 兩種出勤模式（分校層級）

> 只有分校一層（擁有者 2026-12-05）：沒有機構預設，分校值直接生效。見 [[rules/attendance-rules]] 第 1 節。

### 2.1 日到班模式（預設）

- 觸發：學生當日掃碼到班。
- 系統動作（`routes/daily-checkins.ts`）：
  1. 建立 Check-in 紀錄。
  2. 補齊他當天在籍班還沒生成的 event，再找出要寫出勤的課堂（`lib/checkin-attendance.ts`），三個條件都要成立：
     這位學生當天**在籍**的班、**沒停課**、課堂所屬分校是**日到班**。
  3. 對每一堂寫一則 `attendance_records`，`recorded_by_role = 'system'`：被假單蓋到的堂寫 `on_leave`，
     其餘寫 `present`。**已經有紀錄的堂不覆蓋**（見 [[rules/attendance-rules]] 第 5 節）。
  4. 打完卡才加開到今天的課：event 補建時替已打卡的在籍學生補同樣的紀錄（#3210）。

> **沒有寬限期，也沒有遲到判定。** 原版寫「在寬限期內到班 `present`、超過寬限期 `late`」——
> `late` 這個狀態**從來不存在**（`attendance_status` 只有
> `present` / `absent` / `on_leave`），而程式碼裡也沒有任何時間比較：掃到碼不會算遲到。

### 2.2 課堂模式

- 觸發：學生掃碼到班。
- 系統只記錄 Check-in 時間，不直接決定每堂課最終出勤。
- 後續由管理員或任課老師逐堂確認出勤狀態。

## 3. 日常到班主流程（PRD 6.4）

1. 學生掃碼到班。
2. 系統建立日到班紀錄。
3. 系統依分校出勤模式執行自動推算或僅保留到班事件。
4. 產生可追溯的課堂出勤結果。

## 4. 出勤管理流程（PRD 6.5）

### 情境 A：補登或修正出勤

- 執行者：管理員、老師（限自己任課的課堂）。
- **可補登的範圍是「補登窗」，不是「僅限當天」** —— 由
  `organizations.attendance_retroactive_days` 決定，`0` 代表**無限制**。
  由伺服器強制（`lib/attendance-window.ts`），不是前端規則。
- 流程：
  1. 進入課堂詳情。
  2. 選擇學生。
  3. 修改狀態：**`present` / `absent` 兩種**；請假中的學生只有「有來」（見下方）。

### 情境 B：補請假

- 執行者：管理員。
- 流程：
  1. 進入請假管理建立請假紀錄。
  2. 系統把該日期區間內、該學生有報名的 `attendance_records` 改成 `on_leave`
     （`routes/leaves.ts`）。
  3. 刪除請假紀錄時，區間內的 `on_leave` 會被改回 `absent`。**待定（走查六 R2）**：[[rules/attendance-rules]] 第 6 節寫刪掉紀錄，兩頁不一致。

> **請假的學生臨時出現，按「有來」**（#2752）。點名面板的請假列只有「有來」一顆：只把這一堂記成 `present`，
> **假單不動**（它可能還蓋別堂）；再按一次回到請假。點名面板不能建假單或撤銷整張假，
> 那要到管理端請假頁。規則見 [[rules/attendance-rules]] 第 7 節。

## 5. 狀態集合

`attendance_status` enum 只有三個值：**`present` / `absent` / `on_leave`**。

~~`late`~~（遲到）與 ~~`leave`~~ 從來不存在。原版這份文件寫著四段式狀態機，
而 [[specs/teacher/attendance]] 記載那個錯誤**已經擴散過一次**（P1 A2 的工單照抄成
「扣堂 = attendance present/late」，實作時才被查出來）。這份就是還沒改到的源頭，
2026-09-02 除鏽。

## 6. 原版那三條保護規則的下場（2026-09-02 裁決）

除鏽時對照程式碼，發現原版第 5 節與 2.1 寫的三條規則都跟實作對不上。
計畫席當天分流完畢，結論不一樣，所以分開記：

### 6.1 「系統推算不得覆蓋人工修改」—— 已修

原本 `daily-checkins.ts` 的 upsert 是 `ignoreDuplicates: false`，後來的掃碼會把老師改的缺席寫回 `present`。
現在是 `ignoreDuplicates: true`（`lib/daily-checkin-write.ts`）：已經有紀錄的堂一律跳過，不分是誰寫的。
現行規則與理由見 [[rules/attendance-rules]] 第 5 節。

### 6.2 「課堂結束後自動標記 `absent`」—— 文件錯，碼是對的

repo 裡沒有任何排程或批次在做這件事，而**這是對的**：現行語意是
「沒有紀錄 + 課已結束 = 漏點名」，不是「沒有紀錄 = 缺席」。

把沒點名自動寫成一整排 `absent`，會讓「老師忘了點」跟「學生真的沒來」
在資料上變成同一件事，之後再也分不開。原版那句話是虛構的規劃，不是遺漏的實作。

### 6.3 「掃碼只算有報名的課堂」—— 已定

使用者 2026-09-03 裁定：掃碼只替學生**當天在籍**的課堂寫出勤（`lib/enrolled-events.ts`），停課的堂不寫。
到班紀錄另外一層，照記 —— 人到了就是到了，即使他今天一堂課都沒有。

「在籍」跟點名名單同一份判準（[[rules/attendance-rules]] 第 8 節，#3217）：已辦退班、退班日還沒過的學生照寫。
