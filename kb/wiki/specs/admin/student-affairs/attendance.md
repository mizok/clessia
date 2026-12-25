---
title: 出勤紀錄
summary: /admin/attendance 轉址到課堂管理，沒有自己的畫面；出勤在點名面板、學生頁到班格、儀表板查看與修正。這頁留狀態集合與修改權限。
category: spec
status: active
updated: 2026-12-25
tags: [specs, admin, student-affairs, attendance]
---

# 出勤紀錄

**路徑**: `/admin/attendance`
**角色**: Admin
**分組**: 學務管理

## 這一頁沒有自己的畫面

`/admin/attendance` 是轉址到 `/admin/sessions`（2026-04 起；同名元件 #698 已刪），UI 見
[[specs/sitemap/admin/attendance]] 與 [[specs/sitemap/admin/sessions]]。管理員查看和修正出勤的地方：

- **課堂管理**：一堂一列看已點名／未點名，點進去開[[specs/sitemap/_shared/attendance-roster-panel|點名面板]]逐生改。
- **學生頁的到班格**：一個學生跨日、跨分校的出勤（[[specs/admin/student-affairs/students]]）。
- **儀表板**：今天的到班名冊、該到沒到、櫃台代刷到班（[[specs/admin/dashboard]]）。

原本這裡寫的篩選列、課堂展開列表、「來源：系統推算／人工修改」標記、在這頁直接改成 `on_leave`，都沒有做；
點名面板不能把人改成請假，請假要在請假頁建假單。

## 出勤模式（分校層級設定）

詳見 [[rules/attendance-rules|出勤與請假規則]] 第 1 節：

- **日到班（預設）**：刷卡替當天在籍、還沒下課的課寫出席（`recorded_by_role = 'system'`）
- **隨堂點名**：刷卡只記到班，每堂由負責點名的人點

## 出勤狀態

| 狀態       | 說明                                       |
| ---------- | ------------------------------------------ |
| `present`  | 出席；沒有遲到狀態                         |
| `on_leave` | 請假（需有對應請假紀錄）                   |
| `absent`   | 缺席；只有人點名或補登才會寫，系統不自動標 |

沒有紀錄的堂：隨堂分校寫「未點名」、不算缺席；日到班分校下課後寫「沒到」、計入缺席，但同樣不寫 `absent`
（[[rules/attendance-rules]] 第 6 節）。

## 修改權限規則（重要）

| 角色   | 可修改範圍                                                            |
| ------ | --------------------------------------------------------------------- |
| 管理員 | 所有課堂、不限日期；只管部分分校的，跨校學生別校的紀錄只能看（#3279） |
| 老師   | 僅自己任課課堂，且在機構的補登窗內；行政負責點名的機構不能修改        |

補登窗是機構設定（`organizations.attendance_retroactive_days`，`0`＝不限天數），
規則見 [[rules/attendance-rules]] 第 3 節。

**系統推算不蓋人**：已經有紀錄的堂，後來的刷卡一律跳過（第 5 節）；撤掉打卡只收回系統寫的出席。

## 資料依賴

| 操作 | 資料表                                                                 |
| ---- | ---------------------------------------------------------------------- |
| 讀取 | `sessions`, `attendance_records`, `students`, `classes`, `enrollments` |
| 寫入 | `attendance_records`                                                   |

## 相關規則與流程

- [[rules/attendance-rules|出勤與請假規則]] — 修改權限、系統推算優先權、沒有紀錄≠缺席
- [[flows/attendance|到班與出勤流程]] — 兩種出勤模式的完整說明

## PRD 參考

- 4.8 課堂出席
- 6.5 出勤管理流程
- 7.4 管理員常用頁面
