---
title: 授權範圍 —— 分校、職務、細部權限
summary: 三個軸的範圍限制在建立帳號時都有收，執行時多數沒有用。這一頁記下五個可驗證的洞、補完的設計、以及 fail-closed 上線最真實的風險（既有管理員會看到空白而不是報錯）。
category: architecture
status: active
updated: 2026-12-24
tags: [architecture, authorization, campus, teacher-scope, permissions, security]
---

# 授權範圍 —— 分校、職務、細部權限

> 使用者 2026-09-02：「假如某用戶的服務範圍只有 a 分校，那他理論上就不該有權限
> 可以看到跟 b 分校有關的資料，老師的帳號也應該要有職務隔離措施，不能看到跟自己
> 有開課的課堂無關的資訊」、「目前的管理者帳號建立的時候其實有權限隔離的限制，
> 但這部分其實仍然是雛形，我希望你趁這個機會做完這部分」。
>
> **狀態（2026-09-03）**：洞 1、2、3、4 已修，洞 5 的地基已完成、預設過濾還有
> 14 支路由待接（harness 每次會列出來）。下面標「已實作」的段落是現況，
> 其餘是尚未落地的設計。

## 現況一句話：**建立帳號時全都收了，執行時多數沒有用**

| 軸                                               | 建立時                                | 執行時                                                           |
| ------------------------------------------------ | ------------------------------------- | ---------------------------------------------------------------- |
| **分校**（`staff_campuses`）                     | ✅ 建員工時寫入（`staff.ts:963-968`） | ❌ **完全沒有** —— `authMiddleware` 不讀它，沒有任何路由用它過濾 |
| **細部權限**（`user_roles.permissions`，7 個值） | ✅ 建員工時寫入（`staff.ts:445-451`） | ⚠️ **7 個只有 2 個有效力**                                       |
| **老師職務**（只碰自己任課的班）                 | —                                     | ⚠️ **讀有、寫沒有**                                              |

`staff_campuses` 目前只被三個地方讀，而且都是**業務規則不是資料隔離**：
公告對象（`announcements.ts:159`）、員工的分校指派 CRUD（`staff.ts`）、
代課老師是不是這個分校的（`sessions.ts:1253,1740`）。
**沒有任何一支查詢會因為「你不屬於這個分校」而少回一列。**

## 五個洞（每一個都查證過，不是推測）

### 洞 1 — 老師可以改組織設定，包括他自己的點名時窗

`mount('/api/org', orgSettingsRoute, ['admin', 'teacher'])`（`index.ts:267`），
而 `PATCH /api/org/settings` 的 handler **沒有任何角色檢查**
（`org-settings.ts:88-125`）。

老師改得動：`attendance_mode`、`attendance_responsible`、
**`attendance_retroactive_days`（他自己的補登時窗）**、`invoice_due_days`、
`meal_default_price`、`proration_basis`。

> 最後三個是金流參數。`/api/invoices` 之類的路由要 `manage_finance` 才進得去，
> 但**餐費單價與比例分攤基準可以從一支不需要任何權限的端點改掉**。

**這是五個洞裡最該先補的。**

#### 修法有兩層，第二層是使用者指出來的

1. `writeRequiresAdmin('manage_org_settings')` —— 寫入只有管理員、且要有這個權限
2. **財務欄位另外要 `manage_finance`，讀寫都收** —— 「餐費只能給有權限的管理者去
   存取」（使用者，2026-09-03）。只擋寫不夠：`invoiceDueDays` /
   `mealDefaultPrice` / `prorationBasis` 原本會**回給每一個老師**

第二層還有一個查證出來的理由：那三個欄位在這支端點是**零消費者**。沒有任何畫面
讀或編輯它們，而真正需要的 `meals.ts` / `invoices.ts` / `billing-runs.ts` /
`lib/proration.ts` 是**直接讀 `organizations` 那張表**。發給老師換不到任何東西。

**沒有權限時，回應裡是 key 不存在，不是 0** —— 「餐費單價是 0」跟「你不該知道餐費
單價」是兩件不同的事，回 0 會讓讀到的人以為機構真的沒設定。前端型別跟著改成
optional。

> 這一層也修正了我原本的分類：**餐費不是「組織設定」，是財務。**
> 同一份 `manage_finance` 守著 `/api/invoices`，卻在組織設定這支被繞過去。
> 判斷用 `!== undefined` 而不是 falsy —— 把單價設成 0 也算動到財務。

### 洞 2 — 五個權限只存在於前端

| 權限               | 前端用到 | API 強制         |
| ------------------ | -------- | ---------------- |
| `manage_finance`   | ✅       | ✅（6 個 mount） |
| `view_reports`     | ✅       | ✅（1 個 mount） |
| `basic_operations` | ✅       | ❌               |
| `manage_courses`   | ✅       | ❌               |
| `manage_students`  | ✅       | ❌               |
| `manage_staff`     | ✅       | ❌               |
| `manage_roles`     | ✅       | ❌               |

`middleware/auth.ts` 的 `requirePermission` 註解自己寫著：「在金流之前 API 完全
沒有這一層 …… 那是畫面控制不是授權：直接打 API 就繞過去了」。**金流補了，其餘沒有。**

> ✅ **已修（2026-10-02 核對，上面是修前觀察，保留）**：#464 之後 `apps/api/src/index.ts` 的 `mount()` 對
> `basic_operations`（`:339-341`）、`manage_courses`（`:325,327,329,330,334`）、`manage_students`（`:335-337`）、
> `manage_staff`（`:328`）都掛了 `{ write: … }`（`requireAdminPermissionOnWrite`，`:293-299`，只擋寫、讀放行）。
> `manage_roles` 不在 `mount()` 上，在 `lib/role-assignment.ts` 與 `routes/staff.ts:850-858,1177-1186`。
> 上表的「API 強制」欄因此全為 ✅（寫入層級）。

### 洞 3 — 任何管理員都能建帳號、改角色、改權限

`staff.ts` 的建立／更新／封存三支都用 `checkUserIsAdmin(supabase, requesterUserId)`
（`:843`、`:1092`、`:1336`），**不看 `manage_staff` 也不看 `manage_roles`**。

含意：一個只該做日常操作的管理員，直接打 `POST /api/staff` 就能給自己開一個
權限全開的帳號。**沒有自我提權的防線** —— `requesterUserId` 只用來判斷 isAdmin，
沒有比對「被改的人是不是自己」。

> ✅ **已修（2026-10-02 核對，上面是修前觀察，保留）**：建立與更新都呼叫 `checkRoleAssignment`
> （`lib/role-assignment.ts`；`staff.ts:850-858` 建立、`:1177-1186` 更新）—— 改角色／權限需 `manage_roles`，
> 且**不能改自己**（連 `*` 也擋）。`mount('/api/staff', …, { write: 'manage_staff' })`（`index.ts:328`）另擋人事資料寫入。

> **2026-10-01 補第三條（使用者裁定，#966 A2'）：權限只能給自己有的。**
> `manage_roles` 加上「不能改自己」仍然漏一條路：自己沒有 `manage_finance` 的人建一個有它的
> 帳號，再替它鑄登入連結，就拿到自己原本沒有的權限。現在 `checkRoleAssignment` 也比
> **新增的**權限（`addedPermissions`：新清單減對方原本的）必須都是呼叫者有的；只有 `*` 能開任何權限。
> 拿掉權限不受限（降權不是提權）。**這條也約束不受分校限制的管理員。**

### 洞 4 — 老師的範圍限制只擋讀，不擋寫

`lib/teacher-scope.ts` 的 `loadTeachingScope` 與 `routes/attendance/teacher-scope.ts`
的 `resolveTeacherScope` 已經在六支路由生效：students、scores、academy-exams、
school-exams、contact-book、class-logs，以及 `/api/attendance/sessions` 的**清單**
（`attendance.ts:906`）。

但 attendance 的**寫入端點**（記錄單筆 `:518`、批次 `:642`、更新 `:766`）
只呼叫 `assertAttendanceWindow` 檢查**時窗**，**沒有檢查這個 event 是不是他的班**。
`attendance.ts` 裡 `resolveTeacherScope` 只出現在清單那一處。

含意：老師點名清單上看不到別班，但**知道 `eventId` 就改得動別班的出勤**。
清單已經回傳 `eventId`，換一個值即可。

**學生資料的寫入（#3206，2026-12-24 已修）**：`/api/students` 掛載放行老師、權限用 `write`——`write` 碰到老師直接放行
（範圍交給路由），而學生路由的寫入沒有任何老師範圍，於是純任課老師改得動任何學生、建帳號拿得到登入連結。
改成 `mount()` 的 `adminWrite`（寫入只有管理員＋權限）。**「老師讀得到、但寫入本來就不是老師的事」的資源用 `adminWrite`，
不要用 `write` 再期待路由補範圍。** 寫入權限矩陣見 [enrollment-rules 第 9 節](../rules/enrollment-rules.md)。

**寫入的另一半：學生在不在名單上（#3225，2026-12-24 已修）**：單筆點名 `POST /api/attendance` 驗了「這堂是不是他的課」，
但 `studentId` 照收——老師在自己的課上能替別班、甚至別機構的學生建出勤紀錄（出勤是扣堂上游）。現在跟到班打卡共用
`onRoster`（`routes/attendance.ts`：在籍 `isEnrolledOn`，否則試聽生），名單外回 404 `NOT_ENROLLED`，管理員同一條。
**「這堂是他的」與「這個學生在這堂」是兩道檢查，缺一道就是洞。** 同單另收：校內考登分的學生要在「任課班 ∩ 這場的參加班」
（原本只看任課班）；公告單則已讀先驗公告屬於本機構（原本不存在撞 FK 回 500、存在回 204，能探測別機構的 id）。

**讀的那一側（#1081，2026-10-03 已修）**：`GET /api/attendance/roster/{eventId}` 原本也只有 `.eq('org_id')`，
同 org 的老師知道 `eventId` 就讀得到任一堂的名單（姓名、年級、學校、請假）。現在走 `lib/attendance-read-scope.ts`
的 `teacherCanReadEvent`：歸屬規則跟寫入同一份（任課或代課），**但不看點名責任歸屬** —— 行政負責點名的機構，
老師端仍要唯讀看自己課的名單（#920）。別 org 的 id 先在課堂查詢就 404，不洩漏存在與否。

### 洞 5 — 分校完全沒有隔離

見上表。分校主任看得到、也改得動別校的收入、名單、出勤。

**同形狀的另外兩支（#1098，2026-10-03 已修）**：`GET /api/students/{id}` 單筆只有 `.eq('org_id')`（列表有走
`resolveStudentScope`），老師讀得到全機構任一學生 → 改成跟列表同一個範圍（固定任課班的學生，`lib/teacher-scope.ts`
的 `taughtStudentIds`；別 org 404、同 org 非他的學生 403）。`GET /api/attendance` 列表完全沒有老師範圍 →
前端只有管理端儀表板在用，比照同檔 `/student-day` 改成只開給管理員。

## 現況（2026-09-03）

| 洞                   | 狀態         | 落地的東西                                                                                                                                                                |
| -------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 老師改得動組織設定 | **已修**     | `writeRequiresAdmin('manage_org_settings')`；財務欄位另外要 `manage_finance`，讀寫都收                                                                                    |
| 2 五個權限只擋前端   | **已修**     | `mount()` 的 `{ all } / { write }`，harness A7b 防退化                                                                                                                    |
| 3 提權與自我提權     | **已修**     | `lib/role-assignment.ts`，接在 staff 的建立與更新                                                                                                                         |
| 4 老師只擋讀不擋寫   | **已修**     | `lib/attendance-write-scope.ts`，接在三支寫入端點                                                                                                                         |
| 5 分校零隔離         | **地基完成** | `campusScope` 掛 middleware、`all_campuses` 權限、migration、全域 `campusRequestGuard`（指名別的分校 403）。⚠️ 2026-09-13 發現「接上了 ≠ 生效了」的一種，見下方 #815 那節 |

**點名責任歸屬（#920，2026-10-03）**：`attendance_responsible = 'admin'` 的機構，老師寫出勤原本**沒有任何 API 檢查擋**
（補登窗在 admin 負責時直接放行，只靠老師端不渲染點名鈕）。現在 `lib/attendance-write-scope.ts` 的
`teacherAttendanceWriteAccess` 回三態（`ok`／`not-yours`／`not-responsible`），四支老師寫入
（記錄、批次、更新、銷假）都經過它。從 boolean 改三態時**一併改名**，讓 typecheck 逼出每個呼叫點。

⚠️ **同時發現、未修**：`GET /api/attendance/roster/{eventId}` **沒有老師範圍檢查**，同 org 的老師知道
`eventId` 就讀得到任何一堂的名單（學生姓名、年級、學校、請假）。跟洞 4 同一個形狀，只是在讀的那一側。
#920 讓老師端多了「看名單」入口，但入口只開在自己的課上；端點本身另開單處理。

**洞 5 已完成**：14 支路由全部接上「不指定分校時只回自己的分校」，
harness 的 A7c **從提醒升級成擋** —— 覆蓋率一旦完整，下一個洞就不會是「還沒做完」
而是「新路由忘了接」，而那種洞是靜默的（查詢正常回應，只是回了不該看的資料）。

接線時順帶修掉／發現的三件：

1. **`leaves.ts` 收 `campusId` 但從來沒用它過濾** —— 連解構都沒有。前端傳了沒有效果，
   也沒有任何錯誤，是靜默無效的參數
2. **`daily-checkins.ts` 的分校在 body 裡**，全域的 `campusRequestGuard` 讀不到
   （它只看 query string）。少了那一段，只管 A 校的人可以替 B 校的學生打卡
3. **`ensureAttendanceSessionEvents` 會寫入**（補建出勤事件），所以範圍不能只靠讀取端
   過濾 —— 少了它，A 校的管理員查詢時會替 B 校的課堂建立 event

### 2026-11-02 補：A7c 看不到「經由學生才連到分校」的路由（#2138）

`meals.ts` 一路沒接分校範圍：只被指派 A 分校的管理員（有 `manage_finance`）讀得到、也改得到全機構的餐費。
**A7c 沒擋，因為它只檢查原始碼裡出現 `campus_id`／`campusId` 的路由** —— 餐費屬於學生，分校要經過
`students → enrollments → classes.campus_id` 才推得出來，`meals.ts` 字面上一個 `campus_id` 都沒有，於是
不在 gate 的掃描範圍裡。「碰得到分校資料」跟「字面上提到分校」是兩件事。

判準照學生列表與帳單（`studentInScope`）：學生任一報名的班在範圍內＝範圍內。讀（區間、單日、金額摘要）只回範圍內
學生；單日候選名單的班限範圍內分校（兩校都上的學生才不會帶出別校班名）；批次寫入有任何範圍外學生 → 整批 404。
守在 `contract/meals-scope.contract.ts`。

**做法要用 embed 依分校篩（`scope_student:students!inner(enrollments!inner(classes!inner(campus_id)))`，同
`contact-book.ts`），不要「先撈範圍內學生 id 再 `.in('student_id', …)` 回去」**：一個分校幾百位學生，id 進 GET URL
約 200 個就 414（受限的管理員整頁打不開）；撈報名名單又會被 max_rows 1000 靜默截斷（#1928 型，計畫席 11-02 二讀）。
URL 裡只該有分校 id。body 帶一批學生 id 的寫入，只查那一批、分段（`lib/org-scope.ts` 的 `ID_CHUNK`）——
`missingInOrg` 原本一次帶全部，餐費一次存 300 位學生就 414，同一張一併改成分段。

**下一支同形狀的路由**（以學生、家長為主體、自己不存 `campus_id` 的表）A7c 一樣看不到 —— 新增這種路由時
要自己接 `getCampusScope`，並寫一支契約測試。

**堂數帳（`session-packs.ts`）是第二支**（#2147，#2139 的試跑名單抓到）：GET／POST／DELETE 原本都只濾 `org_id`。
堂數帳掛在單筆報名上，判準用「這筆報名的班在範圍內」（同報名列表的 `classes!inner`，不是學生任一報名）；
範圍外跟不存在同一個 404。守在 `contract/session-packs-scope.contract.ts`。

### 2026-11-13 補：稽核紀錄沒有分校欄 —— 由 DB trigger 寫入時反查（#2496，#2493 R12）

`audit_logs` 原本沒有任何分校資訊，`GET /api/audit-logs` 只篩 org。修法（migration `20261113132234`）：

- **新欄 `campus_ids uuid[]`**，不是單一 `campus_id`：學生、家長、職員、帳單本來就跨分校。讀取用 overlap，
  跟學生列表「任一報名的班在範圍內就算」同一條。`NULL`＝推不出（受限者看不到，fail-closed）；
  `'{}'`＝機構層級（科目、學校、帳期、繳費範本、公告、學年升級、公開申請…），受限者也看得到（計畫席 11-13 Q1）。
- **由 BEFORE INSERT trigger 反查（`audit_campus_ids()`），不在 `logAudit` 反查**：在 API 反查每筆稽核多一個
  subrequest，請假（≤45）、學生、開帳單都有預算測試。trigger 不花 subrequest，126 處呼叫點不動，
  backfill 跟寫入共用同一個函式。函式是防禦式的：任何出錯回 NULL，**稽核寫入永遠不因補分校失敗**。
- **`resource_id` 在同一種 type 裡不統一**（`attendance` 有 event／daily_checkin／leave 三種，`enrollment`
  有兩處放 classId），所以函式依 type 逐表試；uuid 不會跨表撞號。**新增 resource_type 要記得加進函式**，
  沒加的落到 NULL（受限者看不到，不會誤放）。
- **刪除**：寫稽核時那一列已經不在，trigger 反查不到。呼叫端帶 `campusIds`：班、課程用刪前讀的那一列；
  分校就是自己；報名用它的班；堂數包、請假在刪前呼叫同一個函式（`auditCampusIdsBeforeDelete`）。
  學生能刪的前提是沒有報名，本來就推不出分校。
- 舊列的 backfill 另開 after-deploy PR（同一個函式）。

### 2026-10-01 補：範圍可以從「發給別人」那一側逃出去（#966 A 批）

上面守的都是「呼叫者自己碰得到什麼」。**另一側是呼叫者能發出什麼**：

- **登入連結就是帳號**：鑄連結的人拿到的是對象看得到的全部。判準在
  `routes/login-links/scope.ts` —— 對象的觸及分校（管理員用同一支 `resolveCampusScope`、
  老師是指派 ∪ 任課班級、家長是孩子報名的分校）必須是呼叫者範圍的**子集**；
  對象不受限而呼叫者受限 → 403。對象還沒有任何分校（剛註冊）放行，臨櫃 QR 要用。
- **發出 `all_campuses` 等於發出不受限的帳號**：`grantsWiderThanScope`（`lib/campus-scope.ts`），
  接在 `POST /api/staff` 與 `PUT /api/staff/:id`。`campusIdsWithinScope` 守的是 `campusIds`
  這個載體，這支守 permission 這個載體。

寫入面其餘缺口（body／path 帶 id 卻不驗分校）的盤點在 #966。

### 2026-10-01 補：寫入面 —— body／path 只帶 id 的端點（#966 C 批）

`campusRequestGuard` 只讀 query string，**body 或 path 只帶學生／課堂／班級 id 的寫入它看不到**。
出勤、請假、打卡、教務日誌、聯絡簿這一批改走 `lib/campus-write-guard.ts`，判準刻意跟讀取面同一份
（寫得到的 = 看得到的）：

| 資源 | 分校從哪來                             | 判準                                                         |
| ---- | -------------------------------------- | ------------------------------------------------------------ |
| 學生 | 報名 → `classes.campus_id`（任何狀態） | 任一筆在範圍內就算（同 `GET /api/leaves`、家長範圍，#816）   |
| 課堂 | `events.campus_id`                     | 在範圍內；**null 視為範圍外**（讀取面的 `.in()` 也看不到它） |
| 班級 | `classes.campus_id`                    | 在範圍內                                                     |

`scope === null`（不受限的管理員、老師、家長）不查分校，**但仍驗 org**（#966 B6）：原本 null 直接放行，
而 daily-checkins／contact-book／class-logs 的 upsert 衝突鍵不含 `org_id`，不受限的管理員拿別 org 的 id
會把對方那一列整列覆寫。現在 helper 是三態 `studentWriteScope`／`classWriteScope`（`ok`／`not-found`→404／
`out-of-scope`→403），**名字刻意改掉**：回字串的函式若還叫 `is…`，舊的 `if (!(await is…()))` 會靜靜全放行。**測試替身沒宣告 `campusScope` 會丟
`CampusScopeMissingError`** —— 那是 fail-closed 在作用，替身要宣告成 `null`。

其餘寫入面的缺口（報名、學生、家長、班級、課堂、考試、金流，以及缺 `org_id` 的那批）見 #966 B／D 批。

**課表（`sessions`）的寫入**（#1109／#1110／#1221，2026-10-03）：分校取 `classes.campus_id`
（跟列表過濾同一欄，不是 `events.campus_id` —— 未來的堂還沒有 event）。單堂（cancel／substitute／
reschedule、加開）不在範圍 → 403；**批次（batch-\*）任一堂不在範圍 → 整批 403，dryRun 也擋**
（計畫席裁：受限管理員畫面上看不到別校的課，送進來就是 bug 或試探，當成「不符資格」跳過會混進 skipped 裡）。
批次共用 `routes/sessions.ts` 的 `batchOutOfCampusScope`。

### 2026-10-02 補：寫入要以 `org_id` 定位（#966 B 批）

上面都是 org **之內**的範圍。更底層的一道是 org 本身：API 走 service role，**少寫一個
`.eq('org_id', orgId)` 不會報任何錯**，別 org 的 id 照樣改得動、刪得掉（c12 單租戶自架下可利用性低，
但仍違反 c1）。收斂在 `lib/org-scope.ts`：

- `findInOrg(supabase, table, orgId, id, columns)` —— 寫入前的存在檢查；**別 org 的 id 跟不存在一樣回 404**
  （回 403 等於告訴對方「這個 id 存在」）。查詢失敗丟例外，不折成 null。
- **共用的讀取函式是根因所在**（B3）：`routes/staff.ts` 的 `getStaffById` 沒有 org 條件，GET／PUT／封存／停用／
  啟用／刪除 6 支全繼承。改成 `getStaffById(supabase, orgId, id)`（內部走 `findInOrg`）一處修完，**簽名多一個參數，
  編譯器逼每個呼叫端補上** —— 下一個新呼叫端不可能忘記。
- `inOrg(query, orgId)` —— **寫入本身也帶**，不只前面讀一次。兩層各有偵測器：讀取那層由路由 spec
  釘（`routes/org-scope-writes.spec.ts`，替身 `test-utils/multi-org-db.ts` 真的照條件過濾、沒實作的方法一律丟），
  寫入那層由 harness **A23** 釘（ratchet，帳面 `tools/agent-harness/org-scope-baseline.json` 只能往下）。
- `OrgTable` 型別即清單：子表（`schedules`、`invoice_items`…）傳不進去 —— 它們要驗的是父列。
- **批次端點**（`ids: [...]`）用 `missingInOrg`：任何一個不屬於本 org 就**整批 404**，不略過（B2 的 classes
  batch-set-active／DELETE /batch）。**存在檢查排在所有守門查詢之前** —— 否則別 org 的 id 會先拿到 409，
  等於告訴對方「這個班有歷史課堂／堂數包」。

- **body 指名的外部 id**（B4）用 `missingInOrg(supabase, table, orgId, ids)`，**在寫入之前**驗、整批拒絕。
  最嚴重的一處是 `POST /api/meals/batch`：`upsert(onConflict: student_id,meal_date)` 的衝突鍵不含 `org_id`，
  別 org 的學生 id 會把對方那天的列**整列覆寫、連 `org_id` 一起換掉**，而「已結算不動」的鎖只查自己 org 的列。
  **衝突鍵不含 `org_id` 的 upsert 都是這個形狀**，A23 看不到 upsert，那一半靠 review。

分批與盤點在 #966 的「B 批設計提案」留言。

### 2026-09-13 補：接上了 ≠ 生效了 —— PostgREST 的 left join 會把 scope 吃掉（#815）

**`/api/enrollments` 的 `campusScope` 條件一直有下，而它一直沒有作用。**

只被指派一間分校（且該分校 0 筆報名）的管理員打開 `/admin/enrollments`，
**不帶 `campusId`** 就看得到全機構的 12 筆報名與學生姓名，而班級欄位整排空白。
帶自己的 `campusId` 回 0 筆、帶別校回 403 —— **後兩條證明擋的機制本身是活的**，
漏的只有「不帶參數」那條路，而那是畫面的**預設路徑**。

成因不在授權層，在查詢組裝層：

| 那一行問的是                                             | 實際決定條件的是                                                          |
| -------------------------------------------------------- | ------------------------------------------------------------------------- |
| `buildSelect(campusId)` —— **使用者有沒有傳 `campusId`** | `applyCampusFilter(..., scope, campusId)` —— **scope 與 campusId 的交集** |

PostgREST 的巢狀過濾預設走 **left join**：少了 `!inner`，`classes.campus_id` 條件
不成立的報名**不會被排除**，只會把 `classes` 關聯變成 null 留在結果裡。
兩邊在「受限管理員不帶參數」時分岔，於是條件下去了、join 是 left、資料全留著。

> **這個洞的形狀值得單獨記住**：`campusScope` 在 middleware 算對了、條件也真的下到查詢上了，
> **而它被更下游的一個 join 語意吃掉**。#464 問的是「實際擋的層跟裁定要掛的層對不對得上」——
> 這是一個反例：**層對了，層裡面的語意沒對。**

修法是讓兩邊問同一支函式 `filtersCampus(scope, requested)`（`lib/campus-scope.ts`），
而不是在 select 那邊多寫一個條件 —— **多寫一個條件的話，下一個加巢狀過濾的人還是會各自推論一次。**

**過濾巢狀欄位的呼叫端共四個**（2026-09-13 自己數過一遍，工單記的是「9 個呼叫端、2 個巢狀」，
實際是 10 個呼叫端、4 個巢狀）：

| 呼叫端                                 | 欄位                | select                                                 | 狀態        |
| -------------------------------------- | ------------------- | ------------------------------------------------------ | ----------- |
| `routes/enrollments.ts`                | `classes.campus_id` | 原本 `campusId ? 'classes!inner' : 'classes'`          | 🔴 **已修** |
| `routes/attendance.ts:387`             | `events.campus_id`  | `ATTENDANCE_SELECT` 的 `events!inner` **無條件**       | ✅          |
| `routes/attendance.ts:1052`            | `classes.campus_id` | `SESSION_SUMMARY_SELECT` 的 `classes!inner` **無條件** | ✅          |
| `lib/attendance-session-events.ts:199` | `classes.campus_id` | `classes!inner` **無條件**                             | ✅          |

**三個安全的都是「無條件 `!inner`」** —— 那是另一種對的做法，而且更難寫錯：
它不需要跟任何判準保持一致。**只有 enrollments 想要「有時 inner、有時 left」，
而那個「有時」的條件寫錯了。**

**同一族的第二處**：`routes/students.ts` 的 `activeCount` 是一支獨立的 count 查詢，
只濾了 `org_id` —— 主清單有套 scope，但儀表板的「在籍學生」卡片讀的是它，
所以受限管理員**儀表板說 69、自己的學生頁說 0**。註解裡的「全量」本來只指
「不受 `isActive` filter 影響」，而它連分校也一起不受影響了：**一個字面成立、範圍過寬的實作。**
修法是重用主清單已經算好的學生 id 集合 —— **算兩次就會分岔一次。**

**`students.ts` 的單筆讀改刪跟列表同一條判準**（#1394，`studentInScope`）：範圍外回 404。
**沒有任何報名的學生推不出分校，對受限者是範圍外** —— 列表本來就看不到他們；而 `DELETE` 只允許
無報名的學生，所以**受限管理員實質上不能刪學生**，孤兒清理留給全校區管理員（計畫席 10-10 過）。

**`reports.ts` 的判準與其他不同**：篩選是「沾到就算」（跨班帳單沾到這個分校就進來），
**範圍是「沾到就不能看」** —— 一張帳單只要有任何一筆明細在範圍外，受限的管理員就
看不到它。否則跨校帳單會變成看見別校金額的側管道。

**`invoices.ts` 沿用「沾到就不能看」，但刻意差一處**（#1381，`lib/invoice-campus-scope.ts`）：
**沒有班的明細（餐費、調整）不讓整張失格**，改由「學生在範圍內」（同 `students.ts` 學生列表的判準）
補上推不出分校的那一半。餐費的 `enrollment_id` 一律是 null，照抄 reports 的話受限者看不到
自己學生所有帶餐費的帳單，連剛開的空帳單也看不到。範圍外的單筆與寫入一律 404（同不存在）。
受限者的列表在記憶體判範圍，所以走推導路徑撈到底 —— 上限是帳單總數，升級路徑是 DB 側 view／RPC。

**選分校是顯示篩選，不是授權**（#2691，`invoiceInSelectedCampus`）：下拉選一校只能在授權範圍內再縮小，
判準是「有班的明細任一落在該校，或沒有班的明細時學生有報名在該校」。所以**跨校帳單在它沾到的每一校都列、
總額各算一次 —— 各校加總可能大於全部分校**（取代 10-10「選任一校都不出現」；那樣全站最逾期的一張在任何分校帳單頁都找不到）。
授權判準不動：受限者整張都不沾別校才給，跨校單對他仍是範圍外。儀表板「另有 N 張跨校帳單」因此刪除。

**`billing-runs.ts`（批次帳務）用同一份判準反推「開什麼」**（#1393）：受限者的 run 只挑班在範圍內的
報名開學費、只對「任一報名在範圍內」的學生開餐費（`meal_records` 沒有分校），於是開出的每張單必然
在他自己的範圍內。**代價是跨校學生被兩校各自 run 會拿到兩張單**（全校區管理員 run 仍是一張；
計畫席 10-10 過、已記給使用者）。異常掃描與 repair 也只看、只修範圍內的帳單。

### 實作時修正的設計：權限只擋寫，不擋讀

原本的對照表把權限掛在整支路由前綴上（讀寫都擋）。實作時查到
`ClassesService` 被出勤頁與成績頁讀、`CoursesService` 被報表與課表讀、
`CampusesService` 被報名、異動、通知、人員頁讀 —— **整包擋掉的話，一個只有
`basic_operations` 的管理員連出勤頁都打不開**，於是實務上大家只好把權限全開，
權限系統就失去意義。

所以 `mount()` 有兩種形狀：`{ all }`（讀也要擋，金流與報表維持原狀，不放鬆）
與 `{ write }`（只擋寫，新加的四個權限都是這一種）。

## 設計

### D1 — `requirePermission` 要變成「只約束管理員」

現在 `requirePermission` 對 `permissions` 為空的人一律拒絕（fail-closed，正確）。
但老師的 `permissions` **一律是空陣列**（`normalizeAdminPermissions` 只對 admin 回
非空），所以直接把 `manage_students` 掛到 `/api/students`（mount 是
`['admin','teacher']`）會**把所有老師鎖在門外**。

**採用**：新增 `requireAdminPermission(p)` —— 呼叫者是 admin 才檢查 `p`，
非 admin 交給角色層與範圍限制。名字自帶語意，讀 `mount()` 那一行就知道
「這個權限只約束管理員」。

**拒絕的替代方案**：給老師角色也發權限。那要為每一個既有老師補資料，
而且會讓「權限」同時承載兩種不同的意思（管理員的職責分工 vs 老師的職務範圍），
之後每個判斷都要先問「這是哪一種」。

### D2 — 權限對照表要有單一真相，而且由 gate 守

前端 `routes-catalog.ts` 已經有一份「哪一頁要哪個權限」的對照，API 端則散在
`index.ts` 的 `mount()` 參數。**兩邊不同步的後果就是「畫面看得到、API 打不進去」
或反過來**，而反過來那一種是授權漏洞。

**採用**：把對照表放進 `packages/shared-types`，前後端各自 import，
**再加一條 harness gate**：每一支 `mount()` 的權限必須在對照表裡、
且對照表裡每一條都要有對應的 mount。手抄的對照表必然腐化（c11）。

**初版對照（需要使用者確認 —— 這是職責分工，不是技術問題）**：

| 權限                           | 路由                                                                                            |
| ------------------------------ | ----------------------------------------------------------------------------------------------- |
| `manage_courses`               | `/api/courses`、`/api/subjects`、`/api/classes`、`/api/sessions`、`/api/schools`                |
| `manage_students`              | `/api/students`、`/api/parents`、`/api/enrollments`                                             |
| `manage_staff`                 | `/api/staff`（建立／更新／封存）                                                                |
| `manage_roles`                 | `/api/staff` 裡**設定 roles / permissions 的部分**（比 mount 細，見 D3）                        |
| `basic_operations`             | `/api/attendance`、`/api/leaves`、`/api/daily-checkins`、`/api/contact-book`、`/api/class-logs` |
| `manage_finance`               | 現況不動                                                                                        |
| `view_reports`                 | 現況不動                                                                                        |
| **新增** `manage_org_settings` | `PATCH /api/org/settings`（洞 1）                                                               |

### D3 — `manage_roles` 比 mount 細，而且要擋自我提權

建立一個員工需要 `manage_staff`；**決定他有哪些角色與權限**需要 `manage_roles`。
兩者在同一支端點上，所以檢查在 handler 裡，不在 mount 層：

- body 帶了 `roles` 或 `permissions` → 額外要求 `manage_roles`
- **被改的人是自己 → 一律拒絕改自己的 `roles` / `permissions`**，不論有什麼權限。
  提權的路一定要經過另一個人。

> `*` 通吃仍然存在（bootstrap 建的第一個管理員），它不受 D3 的自我提權限制影響
> —— 它本來就有全部權限，沒有可提的。但**改自己**這條線對它一樣封死，
> 否則「唯一的超級管理員把自己降權」會做出一個沒有人救得回來的機構。

### D4 — 分校範圍掛在 middleware，跟 `org_id` 同層

`org_id` 之所以可信是因為它**沒有例外**（c1）。分校要同一種待遇：

1. `authMiddleware` 多查一次 `staff_campuses`，把 `campusIds: string[] | null` 掛進
   context（與 roles / permissions 同一批平行查詢，不多一次往返）
2. 一支 `scopeToCampuses(query, c)`，各路由接在既有的 `.eq('org_id', orgId)` 之後
3. 請求帶 `campusId` 時驗證它在允許清單裡，**不在就 403，不是默默回空** ——
   默默回空會讓越權嘗試看起來像「那天沒人」

**誰算跨分校**：新增權限 `all_campuses`。**拒絕**「沒有 `staff_campuses` 列 =
看得到全部」—— 那是 fail-open，而 `bootstrap-org.util.ts:58` 明說沒有列的意思是
「還沒指派」。把「還沒指派」讀成「全部看得到」正是授權的洞最常長出來的地方。

### D5 — 老師的寫入要跟讀用同一把尺

attendance 的三支寫入端點加上「這個 `eventId` 的班是不是我教的」。
`event → sessions.class_id → schedules.teacher_id` 這條路徑
`lib/teacher-scope.ts` 已經有，直接用。

**用固定任課（`schedules.teacher_id`）還是含代課（`sessions.teacher_id`）？**
讀的那六支用固定任課（見 `teacher-students-view.md`）。**點名要含代課** ——
代課老師當天就是要點那堂課的名。這是讀與寫**刻意不同**的一處，要寫在程式碼註解裡，
否則下一個人會以為是漏掉。

### D6 — `assertAttendanceWindow` 不動

時窗與範圍是兩件事：時窗管「什麼時候還能改」，範圍管「能改誰的」。
兩個都要過，不互相取代。

## 公開端點：沒有 session 時 org 從哪來（#1125）

`/api/public/*`（課程目錄，之後的報名送出、試聽申請）免登入，沒有 `ba_user.orgId` 可讀。
**org 由部署設定 `PUBLIC_ORG_SLUG` 決定**（`lib/public-org.ts` 的 `publicOrgMiddleware` 以 `organizations.slug` 查 id），
不從網址或請求內容來 —— c12 下一個部署＝一個客戶；從網址帶 slug 會讓同一個 DB 裡的其他 org 列（demo、測試）可以被外面點名。

- **沒設、或對不到 → 404 `PUBLIC_DISABLED`**（fail-closed：沒準備好招生的客戶不會不小心開著）。
- 掛在 `authMiddleware` **之前**；harness A7 對 `/api/public/*` 放行角色宣告，但要求它在那一行之前，掛錯位置會紅。
- 讀取一律 `.eq('org_id', orgId)`（c1 照舊），公開回應不含老師名等內部資料。
- **寫入（#1123 公開報名）只寫 `public_applications`**：不建帳號、不寫 `students`；送來的班 id 一律以部署 org 重查，別 org／不開放的班整筆 400。
- **公開試聽（#1124）同一張表 `kind='trial'`**：課程要有至少一個公開開放中的班（同目錄判準），否則 400 `INVALID_COURSE`；試聽沒有候補。申請人欄位與寫入在 `routes/public/application-common.ts`，報名與試聽共用。

## 上線順序 —— 真正的風險在這裡，不在寫法

fail-closed 的授權一旦打開，**沒有資料的人看到的是空白不是報錯**，那是最難診斷的
一種故障。

1. **先補資料**：既有管理員補 `staff_campuses` 列或 `all_campuses` 權限；
   既有的管理員權限清單補齊（多數機構目前可能只有 bootstrap 的 `*`）
2. **再開開關**：D1/D2/D4 的強制
3. **洞 1、洞 3、洞 4 可以先走** —— 它們是**加檢查**不是加範圍，不會讓任何
   本來就該有權限的人失去存取

> 建議把 1 做成一支冪等的 migration 或腳本，而不是手動 UPDATE ——
> 手動的那一種在第二個機構上線時一定會被忘記。

## 撤銷多久生效（#1595 P1b；2026-12-18 改為立即）

**改任一列都是改政策，不是調效能參數。** 擁有者 12-18：權限撤銷不得有任何緩衝分鐘數。

| 撤銷什麼                                     | 最長延遲               | 誰造成的                                                                             | 守在哪                                                                                      |
| -------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| 登出、踢 session、ban（session 本身失效）    | **5 分鐘**             | Better Auth session cookie cache（`apps/api/src/auth.ts` 的 `cookieCache.maxAge`）   | Better Auth 行為，無 spec                                                                   |
| 角色、細部權限、帳號停用、分校指派、家長關聯 | **立即**（下一個請求） | 不快取：`authMiddleware` 每個請求查一次身分（`lib/identity-sql.ts`，一條 statement） | `middleware/auth.spec.ts`「撤銷下一個請求就生效」四條；`routes/me-read-after-write.spec.ts` |

- **要立刻擋一個人，用「停用」**（staff／家長／學生帳號）：停用走 `isAccountUsable`，每個請求查表，下一個請求就 403。
  踢 session／ban 只讓 session 本身失效，受第一列的 cookieCache 影響最遲 5 分鐘；**角色、權限、停用都不經過 cookieCache**。
  cookieCache 留著（計畫席 12-18 裁）：拿掉＝每個受保護請求多一次 `ba_session` 往返，換的只是踢 session 那 5 分鐘，而急的情況有停用可用。
- **2026-10-15～12-18 曾有 30 秒的 per-isolate 身分快取**（#1597 `lib/identity-cache.ts`），12-18 拿掉：isolate 之間各一份 Map，
  寫入端沒辦法跨 isolate 作廢，「寫入時清除」只清得到當下那個 isolate。**不要再加回任何帶 TTL 的身分快取**（含 KV）。
- 省往返靠的是身分 SQL 一次查完（Hyperdrive，繞過 PostgREST，#1616），不是快取。拿掉快取的成本（本機量測）記在拿掉它的那張 PR。
- **不依角色只查相關表**（12-18 評估後不做）：SQL 路徑已是一條 statement，四個子查詢都是 `user_id` 索引查找，篩掉省的是微秒；
  REST 退路要先知道角色才能篩，反而多一波往返；而且 `isAccountUsable` 看的是**所有**身分列的 status、不分角色，
  依角色篩會改掉它的輸入（例：被撤 admin 但 staff 列還在的家長，403 的原因會從「沒有角色」變成「帳號已停用」）。

## 角色跟著身分資料的狀態走（#1846，2026-10-22）

登入判定（`middleware/account-status.ts`）是「任一身分 active 就放行」，但登入後的角色原本**直接取自 `user_roles`、
不看對應身分的狀態** —— 10-22 本機重現：老師兼家長的 staff 停用、parents 仍 active，`/api/me` 回
`roles=["teacher","parent"]`，老師端 API 200。

現在 `middleware/usable-roles.ts` 在每個請求過濾：`admin`／`teacher`／`kiosk` 跟著 staff 列，`parent` 跟著 parents 列；
**列存在而且沒有一列是 active** 才拿掉那一類角色，**沒有列不算停用**（bootstrap 的第一個管理員兩張表都沒有列）。
權限跟著角色列走，拿掉 admin 也就拿掉它的權限；`X-Active-Role` 指名被拿掉的角色時不採信。
輸入是這個請求剛查回的原始列（REST 與 SQL 兩條路都帶 `status`），所以停用下一個請求就生效，跟撤銷角色一樣。
前端：記住的 activeRole 不在新清單裡時不採用（只剩一個角色就直接用、多個就回 `/select-role`）；已經開著的頁面要等下次讀 `/api/me`，
在那之前老師端 API 回 403 —— 跟管理員撤銷角色時一樣。

## 選定身分縮限授權（#2694，2026-12-03）

12-02 本機展示資料 v2 驗收：teacher0001（數學老師兼景美分校主任）選「任課老師」身分，老師端卻列出全校 40 位學生、
今天 4 堂別人的課。前端早就帶 `X-Active-Role`、`authMiddleware` 也驗過放進 `activeRole`，但只有公告／通知在用；
其餘範圍判斷（`lib/teacher-scope`、`routes/students|attendance/teacher-scope`、`attendance-read/write-scope`、
`exam-scope`、`campus-scope` 等）都看 `roles.includes('admin')`，有 admin 角色就給全校。

現在 `authMiddleware` 在 **`activeRole` 是 `teacher` 或 `parent`** 時，這個請求的 `roles` 只剩那一個角色、
`permissions` 只留那一列的；`studentScope`／`campusScope` 也從縮過的值算。**在老師端就跟純老師同一套授權，
在家長端就跟純家長同一套**——下游所有判斷不用改，也不會漏改。選 `admin` 或沒帶 header 不縮。
縮成的一定是這個人自己的角色之一（`resolveActiveRole` 先驗過），所以只會少、不會多。

「我是誰」要全部身分：`/api/me`（前端靠它決定能切到哪些身分）與推播偏好的角色檢查讀 `allRoles`／`allPermissions`。
**授權一律讀 `roles`／`permissions`**，不要為了「看起來比較完整」改讀 all 版。

量測（本機 8709，teacher0001）：學生 40 → 22、今天 4 堂 → 0（自己那 1 堂被代）、本週 2 堂＋1 堂被代，與逐頁狀態表一致。

## 不做什麼

- **不動 RLS。** 業務表刻意 fail-closed 沒有 policy、API 走 service role（c1）。
  分校與職務隔離跟 org 隔離一樣是 middleware 的事。
- **不做家長端的範圍限制。** 家長目前只碰得到 `/api/me` 與 `/api/announcements`
  兩支，面積很小；等家長端頁面真的長出來再一起做。
- **不裁決權限對照表的內容。** D2 那張表是初版提案，職責分工是業務決定。
- **不改 `*` 的語意。**

## 驗證

授權的測試要**證明拒絕**，不只證明放行：

1. 老師的 token 打 `PATCH /api/org/settings` → 403（洞 1）
2. 老師 `GET /api/org/settings` → 回應裡**沒有** `mealDefaultPrice` 這個 key；
   有 `manage_org_settings` 但沒有 `manage_finance` 的管理員改餐費單價 → 403
3. 只有 `basic_operations` 的管理員打 `POST /api/staff` → 403（洞 2、3）
4. 有 `manage_staff` 但沒有 `manage_roles` 的管理員：建人員可以，**帶 `permissions`
   就 403**（D3）
5. 任何人改自己的 `roles` / `permissions` → 403（D3）
6. 老師拿別班的 `eventId` 打點名 → 403（洞 4）；拿**自己代課**那堂的 → 200（D5）
7. 只屬於 A 校的管理員查 B 校的 `campusId` → 403；不帶 `campusId` 的清單**只回 A 校**
   （D4）
8. `all_campuses` 的管理員兩校都看得到
9. **前後端對照表不同步 → harness 紅燈**（D2 的 gate，寫完要塞一個錯進去看它會不會紅）
