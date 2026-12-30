---
title: 課堂行事曆（Admin Calendar）
summary: 統一行事曆介面，管理員可瀏覽課堂並直接處理停課、代課、調課。
category: spec
status: active
updated: 2026-12-30
tags: [specs, admin, academic, calendar]
---

# 課堂行事曆（Admin Calendar）

> 取代原本的排課管理（schedule）、課堂搜尋（sessions）、課務異動（changes）三個分頁。

## 概述

統一行事曆介面，管理員可瀏覽課堂並直接處理停課、代課、調課。

## 路由

`/admin/calendar`

## 視圖模式

- **週視圖**（桌機 ≥ 768px）：CSS Grid，Mon–Sun 7 欄 + 時間軸
- **日視圖**（手機 < 768px）：單日，左右箭頭換日

## 課堂狀態與色彩

| 狀態   | Class modifier | 顏色                                   |
| ------ | -------------- | -------------------------------------- |
| 正常   | `--scheduled`  | accent-100 背景，accent-500 左邊框     |
| 停課   | `--cancelled`  | zinc-100 背景，zinc-400 左邊框，刪除線 |
| 有異動 | `--changed`    | warning-100 背景，warning-600 左邊框   |

## API

- `GET /api/sessions` — 查詢課堂列表（每堂帶 `latestChange`：最新一筆異動摘要，#1194）
- `POST /api/sessions` — 加開單堂（#1109）：`schedule_id` 為 null，寫一筆 `creation` 異動。
  分校依班級驗（403）；同班或同老師時段重疊回 409。流水寫入失敗會刪掉剛建的課堂（不是交易，補償）
- `GET /api/sessions/:id/changes` — 查詢單一課堂異動紀錄
- `POST /api/sessions/:id/cancel` — 停課
- `POST /api/sessions/:id/substitute` — 代課
  - 視窗的老師名單用 `GET /api/sessions/teacher-availability`（跟安排補課同一支，單堂、排在原本那天，#3556）：符合分校與科目的在職老師。
    那個時段有課的鎖住、排在後面，寫「17:00–18:30 有課」，別校的加校名；**看不到的分校**只寫「這個時段在別的分校有課」。
    固定課表還沒產生成課堂的也算有課。這堂的老師已經停用：列出來、鎖住，寫「已停用」
- `POST /api/sessions/:id/reschedule` — 調課
- 批次端點的預覽（`dryRun: true`）不寫入，`updated` 回「會影響幾堂」，跟實際執行同一個數字（#3214）
- `PATCH /api/sessions/batch-substitute` — 批次代課（#1110）：逐堂寫 `substitute` 異動（原老師、`operation_source=batch`），
  `dryRun` 預設 true。代課老師不合格整批 409；逐堂不符（非 scheduled、未指派、同一人、科目／分校不符、時段衝突）列在 `conflicts`。
  有任一堂不在呼叫者分校範圍 → 整批 403（`batch-assign-teacher` 同）
- `PATCH /api/sessions/batch-reschedule` — 批次改到別天（#1111）：`dayOffset`（±1–28）或 `targetWeekday`
  （1=週一…7=週日，**同一週週一到週日**：週三改週一是往前兩天，不是下週）二擇一；可選新時段（不帶就沿用每堂原時段）。
  `dryRun` 預設 true，回 `planned`（每堂落點）。逐堂寫 `reschedule` 異動（`operation_source=batch`）。
  逐堂不符（非 scheduled、落點跟原本一樣 `no_change`、同班／同老師重疊）列在 `conflicts`；
  同一批要搬走的堂不擋彼此的落點（整期往後挪）。分校同上整批 403。
  寫入照落點分組（一組一次 update），中途失敗或流水失敗會把已搬的搬回原處；撞唯一鍵回 409

## 資料庫

新增 `schedule_changes` 表（`20260224000001_create_schedule_changes.sql`）記錄所有課務異動。
