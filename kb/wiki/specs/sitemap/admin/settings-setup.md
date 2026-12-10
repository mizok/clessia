---
title: 建置進度（/admin/settings/setup）
summary: 系統設定「建置進度」分頁：八步從分校到第一筆報名，完成由全機構資料判斷；建置未完成時有 manage_org_settings 的人進管理端首頁會被導來這裡。
category: spec
status: developing
tags: [sitemap, admin]
created: 2026-12-10
updated: 2026-12-10
---

# 建置進度

<!-- generated:route-facts start —— 這一段由 tools/sitemap 生成，不要手改 -->

**路由**：`/admin/settings/setup`
**角色**：管理員（`admin`）
**選單位置**：**選單不露出**（只能從別頁導過來或直接打網址）
**額外權限**：無

<!-- generated:route-facts end -->

**進入方式**：[[specs/sitemap/admin/settings]] 的「建置進度」tab（排最後）/ 直接網址 /
**建置未完成時進 `/admin/dashboard` 被導來**（`setupGuard`，只對有 `manage_org_settings` 的人；受限主任不導，計畫席 12-10）。
完成過一次後本分頁不再被導（模組層記住），但分頁一直在。

**外框**見 [[specs/sitemap/_shared/shell-layout]]；**tab 列與色面標題屬於** [[specs/sitemap/admin/settings]]。

## 畫面區塊

### 1. 說明句

- 未完成：「照這個順序建，第一天就能開始收學生。已完成 N / 8 步。」（略過的步也算進 N）
- 完成：「建置完成，可以開始上課、點名、收費了。這頁之後還是可以從設定進來。」＋〔回首頁〕

### 2. 八步清單（`ol[aria-label=建置步驟]`）

資料：`GET /api/setup-progress`（數**全機構**，不受頂欄分校與受限範圍影響——各頁 list API 是分校範圍，拿來數會把建好的機構判成未完成）。

| # | 步驟 | 完成＝本機構有 | 動作鈕（前往） | 可略過 |
| - | --- | --- | --- | --- |
| 1 | 分校 | `campuses` 任一列 | 新增分校 → 分校分頁 | |
| 2 | 課程 | `courses` | 新增課程 → `/admin/courses` | |
| 3 | 班與上課時間 | `schedules`（班要排了時段才算；只建班不算） | 去開班 → `/admin/courses` | |
| 4 | 費用方案 | `fee_templates` | 新增費用方案 → `/admin/fee-templates` | |
| 5 | 學校 | `schools` | 新增學校 → 學校分頁 | ✓ |
| 6 | 人員 | `staff` 中**自己以外**的一列 | 新增人員 → `/admin/staff` | ✓ |
| 7 | 學生與家長 | `students` | 匯入學生與家長 → `/admin/students` | |
| 8 | 第一筆報名 | `enrollments` | 去報名 → `/admin/enrollments` | |

每列：號碼圈（完成變黑底勾）、名稱＋狀態字（已完成／已略過／下一步／還沒建）、一句說明、動作。
第一個「沒完成也沒略過」的步驟是「下一步」：主色實心鈕、`aria-current=step`；其餘未完成是外框鈕。完成的列沒有按鈕。

## 互動元素

| 元素 | 出現條件 | 按了之後 |
| --- | --- | --- |
| 〔動作鈕〕（見上表） | 該步未完成、未略過 | 前往該頁 |
| 〔略過〕 | 學校／人員未完成、未略過，且有 `manage_org_settings` | `PUT /api/setup-progress/skipped`，該步變「已略過」 |
| 〔取消略過〕 | 已略過，且有 `manage_org_settings` | 同上，`skipped:false` |
| 〔回首頁〕 | 全部完成 | `/admin/dashboard` |

略過存 `organizations.setup_skipped`（text[]，CHECK 只收 `schools`／`staff`）；已建好的步驟即使在清單上也只算完成。寫入稽核記 `organization` update。

## 狀態

- 載入失敗：「沒有讀到建置進度，可能是連線問題」＋重試，不畫步驟。
- 略過存失敗：清單上方紅字「沒有存到「略過」，請再按一次」。
- 首頁導向讀進度失敗：放行，不擋首頁。

## 驗證紀錄

- **狀態**：2026-12-10 實機（本機 demo 機構＝完成、首頁不導；替身新機構＝首頁導來、1280／390 截圖）。
