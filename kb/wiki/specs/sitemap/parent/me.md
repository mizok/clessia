---
title: 個人設定（/parent/me）
summary: /parent/me 個人設定 —— 跟 /admin/me 同一個元件，只差哪幾段出現；完整規格看 admin/me。
category: spec
status: developing
tags: [sitemap, parent]
created: 2026-12-12
updated: 2026-12-12
---

# 個人設定

<!-- generated:route-facts start —— 這一段由 tools/sitemap 生成，不要手改 -->

**路由**：`/parent/me`
**角色**：家長（`parent`）
**選單位置**：**選單不露出**（只能從別頁導過來或直接打網址）
**額外權限**：無

<!-- generated:route-facts end -->

**進入方式**：頭像選單「個人設定」／直接網址。

**同一個元件**，完整規格見 [[specs/sitemap/admin/me]]。家長看到：帳號、登入方式、外觀、預設孩子（兩個孩子以上）、通知。學生走同一條路徑：帳號唯讀、沒有預設孩子、有通知。家長通知頁的「通知設定」鈕連到這裡的 `#notify`。

## 驗證紀錄

- **狀態**：已驗證（2026-12-12，labor-20261212-1129-u1；1280／390 截圖、`me-settings.page.spec.ts`）
