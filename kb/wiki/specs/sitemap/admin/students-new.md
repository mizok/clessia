---
title: 新增學生（/admin/students/new）
summary: /admin/students/new 的實際 UI 地圖：畫面區塊、互動元素、狀態與子頁面（對話框）。
category: spec
status: seedling
tags: [sitemap, admin]
created: 2026-11-10
updated: 2026-11-10
---

# 新增學生

<!-- generated:route-facts start —— 這一段由 tools/sitemap 生成，不要手改 -->

**路由**：`/admin/students/new`
**角色**：管理員（`admin`）
**選單位置**：**選單不露出**（只能從別頁導過來或直接打網址）
**額外權限**：`manage_students`（`permissionGuard` + 選單隱藏）

<!-- generated:route-facts end -->

**進入方式**：手機（≤860）從學生列表「新增學生」、家長列「⋯」→「新增學生」（帶 `?parentId=`）導過來；桌機同一個入口開的是對話框，不到這頁（#2396 L4）。直接打網址也能用。

## 畫面區塊

表單本體就是 `StudentFormDialogComponent`（同對話框，欄位見 [[specs/sitemap/admin/students]] 的新增／編輯學生），
由 `student-form.page.ts` 當宿主，底部列黏在捲動容器底。

## 互動元素

| 元素（畫面上的字） | 類型 | 出現條件 | 按了之後                                                                                             |
| ------------------ | ---- | -------- | ---------------------------------------------------------------------------------------------------- |
| ✕、取消            | 按鈕 | 一直     | 回上一頁（直接打網址進來的回學生列表（帶 parentId 的回家長列表））；有改過先問「放棄未儲存的變更？」 |
| 建立學生           | 按鈕 | 一直     | 存檔、toast 「X」已建立（家長頁來的：「X」已建立並關聯至「家長」）、回上一頁，不再問                 |
| 系統返回鍵         | —    | 一直     | 同 ✕                                                                                                 |

## 狀態

- 載入中：空白（新增不用等）
- 載入失敗：「打不開這位學生的資料，請回上一頁再試一次。」

## 驗證紀錄

- **狀態**：未驗證
