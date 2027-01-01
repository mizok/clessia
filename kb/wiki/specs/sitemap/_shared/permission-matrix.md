---
title: 權限變體矩陣（管理端）
summary: 管理員普通與高級各進得去哪些頁（由路由目錄產生），以及分級之前逐項權限的量測紀錄。
category: spec
status: developing
tags: [sitemap, _shared, admin, authorization]
created: 2026-09-13
updated: 2027-01-01
---

# 權限變體矩陣（管理端）

角色只有三種，但 admin 靠 `user_roles.permissions` 分職責。這一頁記的是
**每個權限在畫面上實際改變了什麼**（#759）。

> **這一頁是現況不是規格。** 「應該擋什麼」在
> [`kb/wiki/architecture/authorization-scope.md`](../../architecture/authorization-scope.md)；
> 兩者不同時**記下差異，不要調和**。

## 普通與高級：API（#3705）

管理員只分兩級，兩組權限定義在 `apps/api/src/lib/permissions.ts`（`PERMISSION_LEVEL`）。這一段由
`apps/api/src/mount-authz.spec.ts` 產生並比對：它拿執行期的每一支管理端路由，用普通、高級各打一次。
高級沒有一支被擋（看全部分校另外給，所以升年級仍要它）；`/api/me` 是每個人自己的資料，不列。

<!-- api-levels:start -->

管理端共 276 支（讀 109、寫 167），高級每一支都進得去。

### 普通寫得進去的（其餘寫入一律 403）

- `POST /api/attendance`
- `PATCH /api/attendance/batch`
- `PATCH /api/attendance/:id`
- `POST /api/attendance/roster/:eventId/check-in`
- `DELETE /api/attendance/roster/:eventId/check-in/:studentId`
- `POST /api/leaves`
- `PATCH /api/leaves/:id`
- `DELETE /api/leaves/:id`
- `POST /api/daily-checkins`
- `DELETE /api/daily-checkins/:id`
- `POST /api/checkin-cards/print`
- `POST /api/contact-logs`
- `POST /api/academy-exams`
- `PUT /api/academy-exams/:id`
- `DELETE /api/academy-exams/:id`
- `POST /api/academy-exams/:id/scores`
- `PATCH /api/academy-exams/:id/close`
- `PATCH /api/academy-exams/:id/reopen`
- `POST /api/school-exams`
- `PUT /api/school-exams/:id`
- `DELETE /api/school-exams/:id`
- `POST /api/school-exams/:id/scores`
- `PATCH /api/school-exams/:id/close`
- `PATCH /api/school-exams/:id/reopen`
- `POST /api/scores/export`
- `PUT /api/contact-book`
- `POST /api/contact-book/remind`
- `PUT /api/class-logs`
- `POST /api/class-logs/:id/publish`
- `POST /api/announcements/:id/read`
- `POST /api/notifications/read-all`
- `POST /api/notifications/:id/read`

### 普通讀得到的

- `GET /api/courses`
- `GET /api/courses/:id`
- `GET /api/campuses`
- `GET /api/campuses/:id`
- `GET /api/campuses/:id/classrooms`
- `GET /api/schools`
- `GET /api/schools/:id/calendar-events`
- `GET /api/staff`
- `GET /api/subjects`
- `GET /api/classes`
- `GET /api/classes/:id`
- `GET /api/classes/:id/sessions/preview`
- `GET /api/classes/:id/school-calendar`
- `GET /api/classes/:id/ending-notice`
- `GET /api/sessions`
- `GET /api/sessions/teacher-availability`
- `GET /api/sessions/substituted-away`
- `GET /api/sessions/changes`
- `GET /api/sessions/:id/changes`
- `GET /api/sessions/:id/makeup-candidates`
- `GET /api/students`
- `GET /api/students/:id`
- `GET /api/students/:id/attendance-days`
- `GET /api/enrollments`
- `GET /api/enrollments/event-counts`
- `GET /api/org/settings`
- `GET /api/setup-progress`
- `GET /api/attendance`
- `GET /api/attendance/sessions`
- `GET /api/attendance/student-day`
- `GET /api/attendance/roster/:eventId`
- `GET /api/leaves`
- `GET /api/leaves/preview`
- `GET /api/leaves/:id/impact`
- `GET /api/checkin-cards/students/:studentId`
- `GET /api/workbench/today`
- `GET /api/contact-logs`
- `GET /api/academy-exams`
- `GET /api/academy-exams/todo-count`
- `GET /api/academy-exams/todo-by-class`
- `GET /api/academy-exams/:id`
- `GET /api/academy-exams/:id/scores`
- `GET /api/school-exams`
- `GET /api/school-exams/todo-count`
- `GET /api/school-exams/:id`
- `GET /api/school-exams/:id/scores`
- `GET /api/school-exams/:id/recent-students`
- `GET /api/school-exams/:id/students`
- `GET /api/school-exams/by-student/:studentId`
- `GET /api/scores`
- `GET /api/scores/students`
- `GET /api/scores/student/:studentId/summary`
- `GET /api/scores/class/:classId/exam/:examId`
- `GET /api/scores/exams`
- `GET /api/scores/overview`
- `GET /api/announcements`
- `GET /api/notifications/inbox`
- `GET /api/notifications/:id/schedule-change`
- `GET /api/contact-book`
- `GET /api/contact-book/missing`
- `GET /api/contact-book/missing/summary`
- `GET /api/class-logs`
- `GET /api/billing-periods`
- `GET /api/billing-calendars`
- `GET /api/meals-today`

### 普通讀不到的

- `GET /api/campuses/:id/attendance-mode`
- `GET /api/staff/:id`
- `GET /api/audit-logs`
- `GET /api/parents`
- `GET /api/parents/:id`
- `GET /api/parents/:id/deactivate-check`
- `GET /api/classes/:id/end-preview`
- `GET /api/classes/:id/reopen-preview`
- `GET /api/sessions/:id/makeup-attendees`
- `GET /api/sessions/:id/attendees`
- `GET /api/enrollments/:id/withdrawal`
- `GET /api/enrollments/:id/suspension`
- `GET /api/enrollments/:id/removal`
- `GET /api/billing-periods/upcoming-unbilled`
- `GET /api/grade-promotions/preview`
- `GET /api/grade-promotions`
- `GET /api/fee-templates`
- `GET /api/public-applications`
- `GET /api/parent-requests`
- `GET /api/invoices`
- `GET /api/invoices/by-student`
- `GET /api/invoices/student/:studentId`
- `GET /api/invoices/summary`
- `GET /api/invoices/overpaid-queue`
- `GET /api/invoices/:id/meal-records`
- `GET /api/invoices/:id/receipt`
- `GET /api/invoices/:id`
- `GET /api/invoices/:id/void-preview`
- `GET /api/invoices/:id/refund-options`
- `GET /api/invoices/:id/refund-proofs/:paymentId`
- `GET /api/session-packs`
- `GET /api/cancelled-unmade`
- `GET /api/cancelled-unmade/decided`
- `GET /api/class-settlements`
- `GET /api/class-settlements/settled`
- `GET /api/class-settlements/:enrollmentId`
- `GET /api/meals`
- `GET /api/billing-runs/anomalies`
- `GET /api/period-moves`
- `GET /api/leave-streaks`
- `GET /api/leave-streaks/students/:id`
- `GET /api/reports/revenue`
- `GET /api/reports/revenue.csv`

### 普通讀得到、但內容有分的

- `GET /api/staff`：只有老師；只給姓名、狀態、分校、科目；搜尋只比姓名
- `GET /api/students`：學生的 Email、地址是空的
- `GET /api/students/:id`：學生的 Email、地址、登入帳號，家長的 Email 是空的
- `GET /api/enrollments`：談定金額、調整原因、停權與退班的原因是空的（預定退班的日期照給）
- `GET /api/campuses`：收款帳戶是空的
- `GET /api/campuses/:id`：收款帳戶是空的
- `GET /api/org/settings`：沒有帳單、餐費、收款帳戶那幾欄
- `GET /api/notifications/inbox`：只有發給自己的。收費類通知（內文可能有金額）發送時只挑有 manage_finance 的人，由收件人條件守（`notify.contract.ts`、`staff-digests.contract.ts`、`payment-report-notify-3352.contract.ts`）

### 在路由裡才判權限的

- `POST /api/login-links`：看對象要什麼權限（`login-links/permission.spec.ts`）
- `POST /api/cancelled-unmade/decisions`：要財務（`cancelled-unmade-3472.contract.ts`）
- `DELETE /api/cancelled-unmade/keeps`：要財務（`cancelled-unmade-3472.contract.ts`）
- `GET /api/cancelled-unmade/member`：要課務或財務（`cancelled-unmade-3472.contract.ts`）

<!-- api-levels:end -->

## 量測

- **前端** `7e9da649` ／ dev server（port 4200，主 checkout）／ **1024 × 768**
  （側欄在 390 是收起來的，量選單要用桌機寬度）
- **導航**用 `ng.ɵgetRouterInstance(...)` 拿 Router 本人 `navigateByUrl()`，
  記 `router().url` 是不是還在原地（見[方法頁](../README.md)）
- **身分**每個帳號量測前後各打一次 `GET /api/me`，**十一次全部一致**
- **零寫入**：只有 `GET`，沒有按任何送出

### fixture 怎麼來的

`supabase/seed.sql` 的「權限矩陣的固定帳號」段（零 `ba_*` 寫入，只改 `user_roles`）。
**本機當時還沒套用過** —— `admin01`～`admin11` 全都是 `["*"]`，八個權限欄一欄都量不到。
本輪經計畫席核可後單獨執行了那一段 `DO $$ … $$`（`db:reset` 的真子集、冪等、不停服務），
執行前先把現況存成 15 列 `UPDATE` 的還原 SQL。

套用後（`select u.email, ur.permissions from user_roles ur join ba_user u on u.id=ur.user_id where ur.role='admin'`）：

| 帳號                       | permissions                                                                                                                                                                                                      |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `admin@demo`               | `["*"]`                                                                                                                                                                                                          |
| `admin01`                  | `["basic_operations"]`                                                                                                                                                                                           |
| `admin02`                  | `["manage_courses"]`                                                                                                                                                                                             |
| `admin03`                  | `["manage_students"]`                                                                                                                                                                                            |
| `admin04`                  | `["manage_finance"]`                                                                                                                                                                                             |
| `admin05`                  | `["manage_staff"]`                                                                                                                                                                                               |
| `admin06`                  | `["manage_roles"]`                                                                                                                                                                                               |
| `admin07`                  | `["manage_org_settings"]`                                                                                                                                                                                        |
| `admin08`                  | `["view_reports"]`                                                                                                                                                                                               |
| `admin09`                  | `["all_campuses"]`                                                                                                                                                                                               |
| `admin10`                  | `[]`                                                                                                                                                                                                             |
| `admin11`                  | `["*"]` —— **12-05 起改成明列全部 10 項**（`*` 每機構只能一位＝`admin@demo`，見 [[architecture/role-authorization]]「機構擁有者」）；下面矩陣的 `*` 欄是當時量的，現在 `*` 只剩 `admin@demo`                     |
| `admin.lin` / `admin.wang` | `["basic_operations", "manage_students"]`                                                                                                                                                                        |
| `teacher0001`              | `["view_reports", "send_announcements"]`（多重角色；`send_announcements` 是 #1686 加的，adminNN 已用完所以掛在這裡。值寫在 `seed.sql` 權限矩陣段**和** `seed-demo.sql` 第 4 段，後者後跑會蓋掉前者，兩邊要一致） |

⚠️ **`all_campuses` 會污染其他每一欄的讀法。** 沒有它的管理員只看得到
`staff_campuses` 指派給他的分校，而 `admin01`～`admin08` **一個都沒有 `all_campuses`** ——
它們看到的清單都是**分校窄化過**的，那是 `all_campuses` 缺席造成的，
不是它們各自那個權限造成的。分辨用 `admin09`（只有 `all_campuses`）當對照。

## 普通與高級：頁面（#3705）

管理員只分普通、高級兩級。普通做不了的一律不出現：選單沒有那一項、打網址會回到儀表板、別頁連過去的地方只留文字。
下表由路由目錄（`routes-catalog.ts`）產生，`app.routes.spec.ts` 逐頁對守衛，`admin-levels.spec.ts` 手寫普通進得去的那幾頁、並用兩級各把每一頁走一次。

<!-- generated:admin-levels start —— 這一段由 tools/sitemap 生成，不要手改 -->

| 頁             | 路由                                             | 要的權限                             | 普通 | 高級 |
| -------------- | ------------------------------------------------ | ------------------------------------ | ---- | ---- |
| 管理員         | `/admin`                                         | 不用                                 | ✓    | ✓    |
| 儀表板         | `/admin/dashboard`                               | 不用                                 | ✓    | ✓    |
| 通知中心       | `/admin/notifications`                           | 不用                                 | ✓    | ✓    |
| 個人設定       | `/admin/me`                                      | 不用                                 | ✓    | ✓    |
| 課程管理       | `/admin/courses`                                 | `manage_courses`                     |      | ✓    |
| 新增班級       | `/admin/courses/:courseId/classes/new`           | `manage_courses`                     |      | ✓    |
| 編輯班級       | `/admin/courses/:courseId/classes/:classId/edit` | `manage_courses`                     |      | ✓    |
| 開課班詳情     | `/admin/courses/:courseId/classes/:classId`      | `manage_courses`                     |      | ✓    |
| 課堂管理       | `/admin/sessions`                                | `basic_operations`                   | ✓    | ✓    |
| 停課沒補課     | `/admin/cancelled-unmade`                        | `manage_courses` 或 `manage_finance` |      | ✓    |
| 週總覽         | `/admin/sessions/week`                           | `basic_operations`                   | ✓    | ✓    |
| 課務異動       | `/admin/changes`                                 | `basic_operations`                   | ✓    | ✓    |
| 課堂出勤紀錄   | `/admin/attendance`                              | 不用                                 | ✓    | ✓    |
| 學生管理       | `/admin/students`                                | `basic_operations`                   | ✓    | ✓    |
| 新增學生       | `/admin/students/new`                            | `manage_students`                    |      | ✓    |
| 編輯學生資料   | `/admin/students/:id/edit`                       | `manage_students`                    |      | ✓    |
| 學生詳情       | `/admin/students/:id`                            | `basic_operations`                   | ✓    | ✓    |
| 家長管理       | `/admin/parents`                                 | `manage_students`                    |      | ✓    |
| 公開申請       | `/admin/applications`                            | `manage_students`                    |      | ✓    |
| 報名進出       | `/admin/enrollments`                             | `manage_students`                    |      | ✓    |
| 學生請假管理   | `/admin/leave`                                   | `basic_operations`                   | ✓    | ✓    |
| 聯絡簿         | `/admin/contact-book`                            | `basic_operations`                   | ✓    | ✓    |
| 到班打卡       | `/admin/checkin`                                 | `basic_operations`                   | ✓    | ✓    |
| 考務與成績     | `/admin/grades`                                  | `basic_operations`                   | ✓    | ✓    |
| 考試管理       | `/admin/grades/exams`                            | `basic_operations`                   | ✓    | ✓    |
| 成績登錄       | `/admin/grades/exams/:type/:id/scores`           | `basic_operations`                   | ✓    | ✓    |
| 成績總覽       | `/admin/grades/overview`                         | `basic_operations`                   | ✓    | ✓    |
| 學生視角       | `/admin/grades/overview/student`                 | `basic_operations`                   | ✓    | ✓    |
| 班級視角       | `/admin/grades/overview/class`                   | `basic_operations`                   | ✓    | ✓    |
| 考試視角       | `/admin/grades/overview/exam`                    | `basic_operations`                   | ✓    | ✓    |
| 費用方案管理   | `/admin/fee-templates`                           | `manage_finance`                     |      | ✓    |
| 餐費管理       | `/admin/meals`                                   | `manage_finance`                     |      | ✓    |
| 繳費紀錄       | `/admin/payments`                                | `manage_finance`                     |      | ✓    |
| 班結束後要處理 | `/admin/payments/class-end`                      | `manage_finance`                     |      | ✓    |
| 營收報表       | `/admin/reports`                                 | `view_reports`                       |      | ✓    |
| 人員管理       | `/admin/staff`                                   | `manage_staff`                       |      | ✓    |
| 系統設定       | `/admin/settings`                                | `manage_org_settings`                |      | ✓    |
| 分校設定       | `/admin/settings/campuses`                       | `manage_org_settings`                |      | ✓    |
| 學校管理       | `/admin/settings/schools`                        | `manage_org_settings`                |      | ✓    |
| 學校行事曆     | `/admin/settings/schools/:id/calendar`           | `manage_org_settings`                |      | ✓    |
| 科目管理       | `/admin/settings/subjects`                       | `manage_org_settings`                |      | ✓    |
| 一般設定       | `/admin/settings/general`                        | `manage_org_settings`                |      | ✓    |
| 開始使用       | `/admin/getting-started`                         | `manage_org_settings`                |      | ✓    |

<!-- generated:admin-levels end -->

## 矩陣

> 以下是 #3705 之前逐項給權限時的量測，只留作紀錄；現在哪一級看得到什麼以上面那張表為準。

**每一格都是量到的**（`驗`）。推導出來的東西集中在下一節，**不混進這張表**。

|                       | 側欄項目數 | 側欄多出來的                     | `/admin/meals` | `/admin/payments` | `/admin/fee-templates` | `/admin/reports` | `/admin/staff` | 分校清單 | 儀表板多出的卡片           |
| --------------------- | ---------- | -------------------------------- | -------------- | ----------------- | ---------------------- | ---------------- | -------------- | -------- | -------------------------- |
| `[]`（admin10）       | **13**     | —                                | 導回 dashboard | 導回              | 導回                   | 導回             | 導回           | 1        | —                          |
| `basic_operations`    | 13         | —                                | 導回           | 導回              | 導回                   | 導回             | 導回           | 1        | —                          |
| `manage_courses`      | 13         | —                                | 導回           | 導回              | 導回                   | 導回             | 導回           | 1        | —                          |
| `manage_students`     | 13         | —                                | 導回           | 導回              | 導回                   | 導回             | 導回           | 1        | —                          |
| `manage_finance`      | **16**     | 費用方案管理／餐費管理／繳費紀錄 | **可進**       | **可進**          | **可進**               | 導回             | 導回           | 1        | —                          |
| `manage_staff`        | **14**     | 人員管理                         | 導回           | 導回              | 導回                   | 導回             | **可進**       | 1        | —                          |
| `manage_roles`        | 13         | —                                | 導回           | 導回              | 導回                   | 導回             | 導回           | 1        | —                          |
| `manage_org_settings` | 13         | —                                | 導回           | 導回              | 導回                   | 導回             | 導回           | 1        | —                          |
| `view_reports`        | **14**     | 營收報表                         | 導回           | 導回              | 導回                   | **可進**         | 導回           | 1        | **在籍學生／本月報名異動** |
| `all_campuses`        | 13         | —                                | 導回           | 導回              | 導回                   | 導回             | 導回           | **13**   | —                          |
| `*`（admin11）        | **18**     | 全部五項                         | 可進           | 可進              | 可進                   | 可進             | 可進           | **13**   | 在籍學生／本月報名異動     |

> **2026-10-03 重量（#1059）**：「側欄項目數」「側欄多出來的」「`/admin/staff`」三欄，11 個帳號全部重走一次
> （人員管理改成要 `manage_staff` 才進得了、選單也藏起來）。其餘欄位是 2026-09-13 的量測，#1059 不影響它們，沒有重走。

「導回」一律是 `→ /admin/dashboard`（`permissionGuard` 的落點）。

### 其餘 14 條 admin 路由：每一種權限都進得去

`dashboard` `notifications` `courses` `sessions` `changes` `enrollments` `students`
`parents` `leave` `contact-book` `grades/exams` `grades/overview`
`grades/overview/class` `grades/overview/student` `settings`（→ `settings/campuses`）

**四個帳號走過完整的 20 條路由**（`[]` / `manage_finance` / `view_reports` / `*`），
四次都只有上面那四條會被導回（2026-09-13；#1059 之後 `staff` 是第五條，見矩陣）。其餘七個帳號只走了那四條 —— **這是抽樣，不是全走**，
理由見下一節（前端只有四處讀 permission，第五處是儀表板卡片）。

### 頁內按鈕：**沒有任何寫入鈕會因為缺權限而消失**

`[]`（零權限）的 admin10 實測看到的按鈕：

| 頁                         | 看得到的                                                            |
| -------------------------- | ------------------------------------------------------------------- |
| `/admin/students`          | 「新增學生」（空狀態那顆也在）                                      |
| `/admin/staff`             | ~~「操作紀錄」「新增人員」~~ —— #1059 起 admin10 進不去這頁（導回） |
| `/admin/courses`           | 「操作紀錄」「新增課程」＋每個課程的「新增班」                      |
| `/admin/settings/campuses` | 「操作紀錄」「新增分校」                                            |

**一顆都沒有 disabled。** 按下去會被 API 擋（`mount()` 的 `write:` 權限），
所以**這是「必然 403 的按鈕」，不是漏擋** —— 但畫面沒有事先說。

> 2026-12-25（#3394）：「操作紀錄」已改成沒有 `view_reports` 就不出現，上表那幾格是當時的實測。

> `NavigationService:27-28` 的註解自己寫著它藏選單的理由是「不要讓人點到必然 403 的按鈕」。
> **同一條理由沒有被套用到頁內的按鈕上。** 記成現況，不判斷。

## 前端到底在哪裡讀 permission —— 只有六處

這一節是**讀原始碼**得到的（`推`），而上面那張表是量到的；兩者互相對得上。

| 位置                                                                                   | 讀什麼                                     | 效果                             |
| -------------------------------------------------------------------------------------- | ------------------------------------------ | -------------------------------- |
| `app.routes.ts:146 / 263 / 344`                                                        | `permissionGuard('manage_finance')`        | meals / payments / fee-templates |
| `app.routes.ts:270`                                                                    | `permissionGuard('view_reports')`          | reports                          |
| `app.routes.ts`（`ADMIN_STAFF`）                                                       | `permissionGuard('manage_staff')`          | staff（#1059）                   |
| `core/smart-enums/routes-catalog.ts`（meals／payments／fee-templates／reports／staff） | `RouteObj.permission`                      | 上面五條的**選單項**             |
| `core/navigation.service.ts:28`                                                        | `!path.permission \|\| hasPermission(...)` | 依上一列過濾側欄與底欄           |
| `features/admin/pages/dashboard/dashboard.component.ts:506`                            | `hasPermission('view_reports')`            | 兩張卡片                         |

**`grep -rn "hasPermission(" apps/web/src/app`（排除 `auth.service` / `permission.guard` /
`navigation.service`）全庫只有一筆**，就是儀表板那一筆。

> **所以九個權限裡有五個（`basic_operations` `manage_courses` `manage_students`
> `manage_roles` `manage_org_settings`）在前端完全不改變任何東西。**
> `manage_staff` 原本也在這一列，#1059（2026-10-03）起它決定進不進得了人員管理頁。
> 它們是**API 的寫入閘**，只在你按下去之後才生效。

## 後端擋在哪（`apps/api/src/index.ts` 的 `mount()`）

| 權限                  | 擋住的東西                                                                                                                                                                          |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manage_courses`      | `courses` `schools` `subjects` `classes` `sessions` 的**寫入**                                                                                                                      |
| `manage_students`     | `students` `enrollments` 的**寫入**；`parents` 的**全部**（讀也擋，#3705）；`contact-logs` 的寫入（與 `basic_operations` **任一**即可）                                             |
| `manage_staff`        | `staff` 的**寫入**（讀取：沒有這個權限只拿得到老師的精簡欄位，給課表的老師下拉，單筆 403，#3705；**進頁**由前端 `permissionGuard` 擋，#1059）                                       |
| `basic_operations`    | `attendance` `leaves` `daily-checkins` `contact-book` `class-logs` 的**寫入**；`contact-logs` 的寫入（與 `manage_students` **任一**即可，#1314 D2 —— 第一個「陣列＝任一」的 mount） |
| `manage_finance`      | `invoices` `session-packs` `meals` `billing-runs` 的**全部**（讀也擋）；`fee-templates` 的**全部**（讀也擋，#3705）；`billing-periods` 的**寫入**（讀放給所有管理員，沒有金額）     |
| `view_reports`        | `reports` 的**全部**                                                                                                                                                                |
| `manage_roles`        | 不在 `mount()` 上 —— 在 `lib/role-assignment.ts` 與 `routes/staff.ts`：開或改**管理員**才要，老師與機台不用（#3705）                                                                |
| `manage_org_settings` | 不在 `mount()` 上 —— 在 `routes/org-settings.ts:84` 的 `writeRequiresAdmin`                                                                                                         |
| `all_campuses`        | 不是閘，是**範圍**（`lib/campus-scope.ts:44`）                                                                                                                                      |

**「全部」與「寫入」的差別解釋了矩陣**：只有 `manage_finance` 與 `view_reports` 連讀都擋，
所以只有它們兩個需要 `permissionGuard`（否則進得去也是一片 403）。
其餘六個只擋寫入，**頁面讀得到，所以前端不擋** —— 那是一致的設計，不是遺漏。

## 🔴 量到的兩個範圍缺口（不是權限缺口）

**已開 issue [#815](https://github.com/mizok/clessia/issues/815)，沒有順手修。**

1. **`/api/enrollments` 的 campusScope 靜默失效。** `admin08`（只被指派示範分校08，
   該分校 `classes` 0 筆）在 `/admin/enrollments` 看到 **12 筆別校的報名與學生姓名**，
   **班級欄位整排空白**。三個對照：不帶 `campusId` → `200 / total 12` 🔴；
   帶自己的 → `200 / total 0` ✅；帶別校的 → `403` ✅。
   成因是 `enrollments/list-query.ts:58` 的 `!inner` **只看使用者有沒有傳 `campusId`**，
   不看有沒有在套 scope；少了 `!inner`，PostgREST 對巢狀欄位走 left join。
   **同一個檔案 `:38-43` 的註解逐字預測了「班級欄位會整排空白」這個症狀。**
2. **儀表板「在籍學生」是全機構數字。** `students.ts:373-377` 的 `activeCount`
   獨立查詢只有 `org_id`，沒有 scope → **admin08 的儀表板說 69，它自己的學生頁說
   「尚未有學生資料」**。

> **這兩個都不是「權限沒擋住」** —— 擋的機制是活的（帶別校 id 會 403）。
> 漏的是**範圍**在查詢層被吃掉。這正是 #464「實際擋的層跟裁定要掛的層對不對得上」
> 要問的那件事的一個反例：**層對了，而那一層的實作被 PostgREST 的 left join 繞過。**

**順帶記錄、不判斷**：`/admin/parents` 對 `admin08` 顯示全部 18 位家長（含 email），
`routes/parents.ts` 完全沒有 import campus-scope。家長要不要被分校窄化是產品決策。

## 未驗與原因

| 項目                     | 原因                                                                                                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 七個帳號的完整 20 條路由 | 只走了四條受守衛的。四個帳號走過完整清單，四次一致；前端只有六處讀 permission（上面那張表）                                                                 |
| **多重權限的組合**       | fixture 是「一個帳號一個權限」。`view_reports + all_campuses` 這種組合**沒有帳號**，所以「在籍學生那張卡片會不會被分校窄化」只能用 `admin08` 與 DB 對照推得 |
| teacher / parent         | 那兩個角色不讀 `permissions`（`grep` 全庫零命中）                                                                                                           |
| 按下寫入鈕真的會 403 嗎  | **沒有按**（零寫入）。從 `mount()` 的宣告推得，留給寫入實按的窗口                                                                                           |
| 390 / 768 的側欄         | 側欄在窄寬度是底欄 +「更多」面板，**項目集合相同**（見 [[specs/sitemap/_shared/shell-layout]]），本輪只量 1024                                              |
