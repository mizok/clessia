---
title: 角色授權的設計
summary: 掛載的 route 曾經只驗身分不看角色。改成掛載時強制宣告可用角色、沒宣告就拒絕，並用 harness gate 守住。分兩層：route 層准入、資料層範圍。
category: architecture
status: active
updated: 2026-12-31
tags: [architecture, role-authorization]
---

# 角色授權的設計

## 現況快照（2026-08-16，設計當下）

> ⚠️ **這一節是設計當下的起點，不是今天的狀態。** 下面列的每一條都已經被本頁的處方修掉了
> —— 保留它是為了讓人看得懂當初在解什麼問題。要看今天的樣子，讀「權限表」那節，
> 或直接看 `apps/api/src/index.ts` 的 `mount()` 呼叫。

```js
app.use('/api/*', authMiddleware); // 只驗 session + 過濾 org_id
```

`authMiddleware` 設定 `userId` / `orgId` / `supabase`，**不看角色**。當時掛載的 route 裡，
只有 `enrollments.ts` 與 `parents.ts` 用了 `requireAdminMiddleware`。

其餘對任何登入者開放：`students`、`scores`、`academy-exams`、`school-exams`、
`attendance`、`audit-logs`、`classes`、`courses`、`campuses`、`schools`、`subjects`、
`daily-checkins`。

具體症狀已經在唯一接通的老師頁上：

```ts
// apps/web/.../teacher/pages/schedule/schedule.page.ts
// TODO: 待 API 支援 teacherId 篩選後加入
```

`GET /api/attendance/sessions` 至今沒有 `teacherId` 參數 —— **老師打開課表看到的是全補習班的課。**

這不是違憲：c1 已經寫明「必要時再加分校、角色、permissions」。這是 c1 的**實作缺口**。

## 為什麼是現在

今天只有 admin 在用，所以沒有實害。但下一步正是要做老師端與家長端 —— 那等於發帳號給
老師和家長，而每個帳號都讀得到全組織的學生名冊與成績。

**在一個角色在用的時候修，比在三個角色都上線後修便宜一個數量級。** 現在改，破壞面只有
admin 的既有頁面（而 admin 保留全部權限，實際破壞面接近零）。

## 兩層，不要混為一談

| 層       | 問的問題                           | 這次做                 |
| -------- | ---------------------------------- | ---------------------- |
| **准入** | 這個角色**能不能呼叫**這支 route？ | ✅ 全部                |
| **範圍** | 能呼叫的話，**看得到哪幾列**？     | 只做老師端現在會踩到的 |

准入是布林判斷、可以一次做完、可以被 gate 守住。範圍是每支 route 各自的業務邏輯
（老師看自己班的學生、家長看自己小孩的成績），只能隨著頁面一支一支做。

**混在一起做會卡死**：範圍那層要等每個角色的頁面規格確定，而准入這層現在就能關上門。

## 准入：掛載時宣告，沒宣告就拒絕

宣告放在 `index.ts` 的掛載點，不放在各 route 檔內：

```ts
mount('/api/students', studentsRoute, ['admin', 'teacher']);
mount('/api/scores', scoresRoute, ['admin']);
mount('/api/me', meRoute, ANY_ROLE);
```

**為什麼放掛載點**：一個檔案就看得完整張權限表，review 時不必開 18 個檔案拼湊；
而 gate 只要解析這一個檔案就能斷言「每一支掛載都有宣告」。放在各 route 檔內的話，
漏掉一支的成本是 gate 要掃全目錄、而且 review 者看不到全貌。

**fail-closed**：`mount()` 的 roles 參數不是 optional。想全開要明寫 `ANY_ROLE`，
是一個看得見的決定，不是忘記的後果。這跟業務表「RLS 開著但沒有 policy」是同一個立場 ——
**忘記宣告時該拒絕，不是該放行。**

**粒度**：掛載層宣告的是**上限**。單一 endpoint 要更嚴（例如 attendance 的 GET 開給老師、
DELETE 只給 admin）就在該 route 檔內再加一道，收斂但不放寬。

### 這次的權限表

**只開現在真的有頁面在用的**，不照規格預先開：

| Route           | admin | teacher | parent | 依據                                                                                               |
| --------------- | ----- | ------- | ------ | -------------------------------------------------------------------------------------------------- |
| `me`            | ✅    | ✅      | ✅     | 每個人都要知道自己是誰                                                                             |
| `attendance`    | ✅    | ✅      | —      | `teacher/schedule` 的課表與點名面板                                                                |
| `org`           | ✅    | ✅      | —      | 同上，判斷該不該讓老師點名、能不能補點                                                             |
| `students`      | ✅    | ✅      | —      | `teacher/students` 老師看自己任課班級的學生                                                        |
| `announcements` | ✅    | ✅      | ✅     | 站內公告；發布與管理端列表在 route 內另擋 admin                                                    |
| `login-links`   | ✅    | —       | —      | **產生一次性登入連結**。這個系統沒有密碼，連結就是憑證 —— 跨組織的檢查在 `decideLoginLinkTarget()` |
| 其餘            | ✅    | —       | —      | 目前沒有任何 teacher/parent 頁面用得到                                                             |

> 這張表是「哪個角色能呼叫哪支 API」的唯一速查，**漏一列等於少記一個對外開口**。
> 真相在 `apps/api/src/index.ts` 的 `mount()` 呼叫，harness gate A7 會擋沒宣告 roles 的掛載，
> 但**它不會擋這張表寫錯** —— 表要靠人維護。

老師端規格提到要看自己班的學生與成績。**做到那一頁時再開那一支**，並在同一個切片裡把
範圍限制一起做完 —— 先開路、之後才補範圍的話，中間那段時間就是個洞。

`teacher/students` 已照這個順序交付（見 [[architecture/teacher-students-view]]）；
`academy-exams` 也已帶老師範圍對老師開放，頁面是 `/teacher/grades`（#3122，見 [[specs/teacher/assessments]]）。

家長端 11 個頁面仍是空殼，除了 `announcements`（家長端收件匣尚未實作，但 route 已對
`parent` 開放）之外只有 `me`。

## 範圍：這次只做老師的課

老師能呼叫 `attendance` 不代表能看全部課堂。這次只補老師端**現在就會踩到**的那一處：

- `GET /api/attendance/sessions` 增加 `teacherId` 篩選
- **角色是 teacher 時強制套用自己的 id**，不接受請求指定別人 —— 否則等於沒擋

其餘的範圍限制（老師只看自己班的學生、成績）留到對應頁面實作時再做，
並在那時寫進這份文件。**不預先寫沒有頁面驗證的規則**，那種規則沒有人會發現它是錯的。

## 角色從哪來

`authMiddleware` 增加一次 `user_roles` 查詢，把角色放進 context。

現在 `requireAdminMiddleware` 每次使用都自己查一次，改成集中查詢後**總查詢數不變或更少**
（同一請求只查一次）。

**不從 session 讀角色**：Better Auth 的 session 是登入當下的快照，管理員撤銷某人的
teacher 角色後，那個人的 session 還在，就還是 teacher。權限要即時，只能查表。

### 自己開啟家長身分（擁有者 12-05）

`POST /api/me/parent-identity`：教職員把家長身分加到**自己**的帳號。不收 body —— 對象永遠是登入者，
姓名、手機都取**人員資料**（姓名 `staff.display_name`，手機是帳號上的 `ba_user.phone`，人員表沒有手機欄）。
建 `parents` 列＋ `user_roles` 加 `parent`（`[]`），同一個交易，重用 #1844 的 `linkStaffAsParent`
（`lib/staff-as-parent.ts`）；孩子之後由櫃檯在家長管理掛。

- **誰能開**：這個機構有人員列的人（管理員或老師）。沒有人員列或人員資料沒手機 → 400 `STAFF_PHONE_REQUIRED`
  （家長端靠手機聯絡；手機在帳號設定補，同一個人只有一支）。
- **冪等**：已有家長列 → 200 回既有那筆；兩個請求同時進來，後到的撞 `parents (user_id, org_id)` 唯一鍵，也回 200。
- 跟家長頁那條的差別：家長頁替**別人**設，改自己要 `*`（`SELF_LINK_FORBIDDEN`）；這支是本人自己開，
  不提權 —— parent 角色只看得到櫃檯替他掛上的孩子。
- **開了要立刻切得到**：身分每個請求查表、不快取，前端重讀 `/api/me` 就拿到新角色；
  家長頁把**自己**設為家長時前端也重讀。角色從來不在 Better Auth 的 session／cookieCache 裡
  （每個請求由 middleware 查表），所以不用動 session。
- **被管理員停用的本人開不回來**：家長列還在、狀態不是 `active` → 409 `PARENT_DISABLED`「家長身分已被停用，請找櫃台」。

### 自己關閉家長身分（擁有者 12-24，#3278）

`DELETE /api/me/parent-identity`：對象永遠是登入者。**關閉＝刪掉家長列與 `parent` 角色**（同一個交易，
`closeOwnParentIdentity`），再開就是重建一筆。用刪的不用停用，是為了分得出「自己關的」（沒有列，可自己再開）跟
「管理員停用的」（列還在，要找櫃台）。聯絡紀錄留著，只是不再指向這個家長。

- 還掛著孩子 → 403 `HAS_CHILDREN`；沒有在職人員身分（關了就沒有身分可登入）→ 403 `ONLY_IDENTITY`；
  被停用 → 409；不是家長 → 404。
- 在別的機構還是家長的，只刪這個機構的家長列，角色留著（`user_roles` 不分機構）。
- `GET` 同一路徑回 `hasChildren`，給選單決定能不能按；真正擋的是 `DELETE`。

## 守它的東西

`tools/agent-harness/` 加一支檢查：解析 `index.ts` 的所有 `app.route(` / `mount(`，
任何一支沒有角色宣告就紅燈。這樣新增 route 時忘記宣告會被擋下來，而不是靜默全開 ——
**這正是這個洞當初長出來的方式。**

機制寫進 `kb/wiki/architecture/constitution-enforcement.md` 的 c1 那一列，不新增法條：
c1 本來就涵蓋角色過濾，缺的是實作與強制。

## 機構擁有者

擁有者 2026-12-05 裁定：**每個機構只有一位全部權限的管理者，他的權限不能被修改。**

- **定義**：`user_roles` 裡 role = `admin` 且 permissions 含 `*` 的那一位。判準只有一份：
  `apps/api/src/lib/permissions.ts` 的 `isOwner`，API 在人員 GET（列表與單筆）回 `isOwner`，
  前端一律讀這個欄位，不自己比 `*`。
- **誰寫得出 `*`**：只有開站腳本（`apps/api/src/scripts/bootstrap-org.util.ts`）。API 的人員
  POST／PUT 收到含 `*` 的 permissions 一律 400 —— 「只能發自己有的」那條原本允許持 `*` 的人發 `*`，
  現在這條路整個關掉。
- **DB 保證唯一**：trigger `user_roles_single_org_owner`（migration `20261205194253_single_org_owner`）。
  `user_roles` 沒有機構欄（機構在 `ba_user."orgId"`），所以不是 partial unique index：那要加欄、回填、
  讓每條寫 `user_roles` 的路徑都多帶一欄並跟 `ba_user` 同步；trigger 只「讀」`ba_user`（c2 只禁寫），
  一處守全部寫入路徑。同機構並發寫入用 advisory lock 排隊。migration 套上前會先列出已有兩位的機構並失敗。
- **不能改什麼**（`routes/staff.ts`，403 `OWNER_IMMUTABLE`「機構擁有者的角色與權限不能修改」）：
  權限、admin 角色、狀態（停用／封存）對任何人都鎖，**包括他本人**；DELETE 也擋。
  **老師角色只有他本人能加減**（小補習班老闆常帶課，計畫席 12-05）—— 別人動不了他的任何角色。
  原樣送回（表單存檔永遠帶 roles）照常放行，所以改他的姓名、電話、分校不受影響。
- **畫面**：人員列表那列標 chip「機構擁有者」（取代原本的「全部權限」字樣與權限鈕）；
  編輯表單的管理員勾選框停用並寫一句原因，沒有普通／高級可選；這一列只有本人能動（#3705）；列尾選單沒有停用、封存，
  改成一行停用的「機構擁有者不能停用或封存」。人員頁沒有批次操作，所以沒有要排除的地方。

### 沒做：轉移擁有者

> ponytail：還沒有「把擁有者交給另一個人」的路。要做時加一支**只有擁有者本人**能呼叫的端點，
> 在同一個 transaction 裡先把 `*` 從舊的拿掉、再給新的 —— trigger 看的是交易當下的狀態，
> 順序反過來會撞 `unique_violation`。在那之前，要換人只能由供應商用破窗管道處理。

### 已知上限

- trigger 只守 `user_roles` 這一側：把某人的 `ba_user."orgId"` 改到一個已有擁有者的機構不會被擋。
  現在沒有任何路徑會改 orgId（Better Auth 只讀，開站腳本建帳號當下寫一次）；哪天有「搬機構」再補檢查。
- `orgId` 為 null 的帳號不受限（不屬於任何機構，就沒有「同機構第二位」）。

## 刻意不做

- **permissions（`user_roles.permissions`）的細部檢查** —— 那是 admin 內部的職責劃分
  （誰能看營收、誰能改人事），跟「哪個角色能呼叫哪支 API」是不同的問題。現在全部 admin
  seed 建的 admin 是 `["*"]`（`staff.ts` 另外定義了細部 permission，透過 app 建立的
  admin 可以只拿到子集），沒有實際需求
- **家長的範圍限制** —— 家長現在一支 route 都碰不到，沒有可驗證的規則可寫
- **前端選單依角色再過濾** —— 已經有了（`RoutesCatalog` 的 `role`），而且前端隱藏不構成授權（c1）
