---
title: 開始使用（/admin/getting-started）
summary: 獨立頁「開始使用」（12-11 從設定中心分頁移出）：八步從分校到第一筆報名，色面講進度；只在建置未完成時存在——未完成時「更多」設定段列它、有 manage_org_settings 的人進首頁被導來，完成後網址導回儀表板。
category: spec
status: developing
tags: [sitemap, admin]
created: 2026-12-10
updated: 2026-12-11
---

# 開始使用

<!-- generated:route-facts start —— 這一段由 tools/sitemap 生成，不要手改 -->

**路由**：`/admin/getting-started`
**角色**：管理員（`admin`）
**選單位置**：**選單不露出**（只能從別頁導過來或直接打網址）
**額外權限**：`manage_org_settings`（`permissionGuard` + 選單隱藏）

<!-- generated:route-facts end -->

**這一頁只在建置未完成時存在**（擁有者 12-11 裁，原本是設定中心第五個分頁 `/admin/settings/setup`）：

- **選單**：「更多」設定段最後一項「開始使用」，**只在讀到「未完成」時列**（還沒讀到、讀失敗、已完成都不列）。
  殼切到管理員時讀一次 `GET /api/setup-progress`（`SetupProgressService.complete`）。上面 route-facts 的「選單不露出」是
  `showInMenu: false` 的字面——列不列由 `NavigationService` 看建置狀態決定。
- **首頁導向照舊**：建置未完成時進 `/admin/dashboard` 被導來（`setupGuard`，只對有 `manage_org_settings` 的人；受限主任不導，計畫席 12-10）。
- **完成後**：打這個網址導回 `/admin/dashboard`（`gettingStartedGuard`）。完成過一次就不再問（完成不會倒退）。讀失敗時放行，頁面顯示讀取失敗。
- 分校／費用方案／學校／人員頁的空狀態有「看建置順序」連到這裡；學校、人員那兩個（可略過的步驟）在已知完成時不給。

**外框**見 [[specs/sitemap/_shared/shell-layout]]。

## 畫面區塊

### 1. 色面（`app-page-open`）

- 未完成：標題「已完成 N／8 步。」（略過的步也算進 N）；副行「下一步：〈下一步的動作鈕字〉。」例：「下一步：去開班。」
- 完成（例如在這頁按了最後一個略過）：標題「建置完成。」，沒有副行。
- 還沒讀到／讀失敗：標題退回頁名「開始使用」。
- 不再顯示「N 個分校在營運」（那是設定中心的色面）。

### 1b. 說明句

- 未完成：「照這個順序建，第一天就能開始收學生。」
- 完成：「建置完成，可以開始上課、點名、收費了。」＋〔回首頁〕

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
- 2026-12-11 移成獨立頁：替身 3／8 完成截 1280／390；demo 機構打網址導回儀表板、「更多」不列。
