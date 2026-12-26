---
title: QR 到班打卡
summary: 學生掃碼完成當日到班登記。#1127 起搬到登入後：門口機台用 kiosk 帳號開 /kiosk/checkin，行政開 /admin/checkin；/qr-checkin 轉登入。
category: spec
status: active
updated: 2026-12-24
tags: [specs, public, qr-checkin]
---

# QR 到班打卡

**路徑**: `/kiosk/checkin`（門口機台，`kiosk` 角色，不走 ShellLayout）、`/admin/checkin`（行政，`basic_operations`）
**角色**: 需要登入（#1127 使用者裁定：不做免登入端點）。舊的 `/qr-checkin` 轉 `/login`，公開外框不再有連結。

> 兩頁共用 `shared/components/checkin-station`。機台帳號怎麼建、能做什麼見
> [[architecture/kiosk-checkin]]。

## 核心目的

學生掃碼完成當日到班登記。

## MVP 功能

- QR Code 掃描器（✅ #1127：相機、掃碼槍、手打卡號三種輸入走同一條）
- 到班卡（✅ #1100 #42）：卡上是可作廢的代碼 `CK1-XXXX-XXXX-XXXX-XXXX`（QR＋可手打的分組文字）。
  掃到的一律送 `cardCode`；舊卡（QR＝學生 id）已停用（#2053），回 `LEGACY_CARD` 請學生找櫃台發新卡。
  作廢的卡 `CARD_REVOKED`。兩種都提示學生找櫃台，不給「再掃一次」。補發／作廢在學生詳情頁的「⋯」
  （`manage_students`），細節見 [[architecture/kiosk-checkin]]
- 停用學生掃碼回 409 `STUDENT_INACTIVE`、不記到班（✅ #2706，細節見 [[architecture/kiosk-checkin]]）
- 退班、停權、沒有任何在讀的班的人掃碼回 403 `CARD_BLOCKED`、不記到班，顯示「這張卡目前不能刷／請洽櫃檯」（#3277、#3280，細節見 [[architecture/kiosk-checkin]]）
- 待繳費的人照刷、寫到班卡，顯示「小華，已到班／上課前請到櫃檯辦理手續」（R38，#3376，細節見 [[architecture/kiosk-checkin]]）
- 顯示打卡成功/失敗訊息（✅；結果卡視覺置頂 `order-first`，鏡頭被拒的卡收成「標題＋一句怎麼開＋重試」，#2709）
- 顯示學生姓名確認（✅，POST 回應的 `student.name`）
- 顯示今日課堂列表（打卡成功後）（✅，`todaySessions`）

## 資料依賴

| 操作 | 資料表                                                 |
| ---- | ------------------------------------------------------ |
| 讀取 | `students`, `sessions`, `enrollments`, `checkin_cards` |
| 寫入 | `daily_checkins`, `attendance_records`                 |

## PRD 參考

- 4.7 日到班
- 6.4 日常到班流程

## 實作註記

- 需處理相機權限請求
- 需處理離線情境（顯示錯誤訊息）
- **一人一校一天一筆**（12-06）：同一分校一天最多一筆，同校重掃回第一次的時間（`alreadyCheckedIn`）；
  在 A 校刷完再到 B 校刷是 B 校的新一筆，機台照常說歡迎。行政掃碼站（`/admin/checkin`）帶頂欄目前分校
  （這頁只能選單一分校，#3212）；`campus_id` NULL 一天也只一筆（DB：`UNIQUE NULLS NOT DISTINCT (student_id, checkin_date, campus_id)`）
- **取消到班**＝拿掉該生當天全部的卡（受限管理員只拿掉自己分校的與沒記分校的），打卡推算出的出席一起收回
- 機台送的日期不是台北今天：畫面寫「這台裝置的日期不對」，跟「別分校的學生」分開
- 打卡後系統自動推算當天各課堂的出席狀態
