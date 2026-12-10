---
title: 學生請假管理（/admin/leave）
summary: /admin/leave 的實際 UI 地圖：兩個篩選、請假表格、每列一顆取消鈕，三支對話框（含兩套不同的對話框系統）。
category: spec
status: developing
tags: [sitemap, admin]
created: 2026-09-12
updated: 2026-12-10
---

# 學生請假管理

<!-- generated:route-facts start —— 這一段由 tools/sitemap 生成，不要手改 -->

**路由**：`/admin/leave`
**角色**：管理員（`admin`）
**選單位置**：學務管理 › 學生請假管理
**額外權限**：無

<!-- generated:route-facts end -->

**權限變體**：任何 admin 角色都進得去（不論 `permissions`），頁內的寫入鈕也不會因為缺權限而消失 —— 按下去由 API 擋。逐權限的量測見 [[specs/sitemap/_shared/permission-matrix]]。

**進入方式**：選單「學務管理 › 學生請假管理」／直接網址。

**外框**見 [[specs/sitemap/_shared/shell-layout]]。

## 畫面區塊

### 1. 頁首

`學生請假管理`（h2，取自 `page().label`）。右側 `操作紀錄` 與 `新增請假`。

**這一頁用 h2 不是 h1，也沒有橘帶／錨點** —— 跟同群組的 students／parents 版面不同。

> **12-10 補（#2962 第 8 列）**：A6 版後頁首下面是「待處理 N／全部 N」兩個分頁。「全部 N」跟清單「共 N 筆」
> 同一組篩選（學生、課程、開課班、日期）：在「全部」分頁時直接取清單同一次回應的 `meta.total`；在「待處理」時另取的
> 張數也帶同一組篩選。篩選一換，新回應回來前只寫「全部」不寫數字（未知不是舊數字，[[rules/single-source-numbers]]）。

### 2. 篩選列

| 控制項     | 預設                                                 |
| ---------- | ---------------------------------------------------- |
| 分校下拉   | `全部分校`                                           |
| 日期範圍   | 空（`日期範圍` 佔位字，附一顆 `Choose Date` 日曆鈕） |
| `重置篩選` | —                                                    |

### 3. 請假表格

表頭：`學生姓名`｜`開始日期`｜`結束日期`｜`天數`｜`原因`｜`申請方`｜`操作`

- 開始／結束日期底下**條件式**附時間（`record.startTime` / `record.endTime`）
- `操作`格：每列一顆圖示鈕 → 取消請假確認
- **列本身不可點**

### 4. 分頁 / 空狀態

實測 12 筆單頁。載入中是骨架列。

## 互動元素

| 元素         | 類型   | 出現條件 | 按了之後                                                                    |
| ------------ | ------ | -------- | --------------------------------------------------------------------------- |
| `操作紀錄`   | 按鈕   | 永遠     | 開 [[specs/sitemap/_shared/audit-log-dialog]]（`resourceTypes: ['leave']`） |
| `新增請假`   | 按鈕   | 永遠     | 開「新增請假」對話框                                                        |
| 分校下拉     | 下拉   | 永遠     | 重查                                                                        |
| 日期範圍     | 日期   | 永遠     | 重查                                                                        |
| `重置篩選`   | 按鈕   | 永遠     | `onFilterChange()`                                                          |
| 每列的圖示鈕 | 圖示鈕 | 每一列   | 開取消請假確認（**三種文案，依請假狀態而異**）                              |

## 子頁面

### 新增請假（`LeaveFormDialogComponent`）

| 欄位             | 佔位字                  |
| ---------------- | ----------------------- |
| `分校`           | `全部分校`              |
| `年級`           | `全部年級`              |
| `學生 *`         | `輸入姓名模糊搜尋`      |
| `開始日期時間 *` | `開始日期` / `開始時間` |
| `結束日期時間 *` | `結束日期` / `結束時間` |
| `原因（選填）`   | `請假原因`              |

底部 `取消` ／ `送出請假`。**`送出請假` 剛開啟時是 `disabled`。**

> 這一頁跟 [[specs/sitemap/admin/students]] 的表單是同一種寫法（有驗證閘），
> 跟 [[specs/sitemap/admin/parents]] 的家長表單相反 —— 見那一頁的對照表與 PR #664。

### 取消請假確認（**不是 DynamicDialog**）

走 `confirmationService.confirm({...})`，**依 `leaveState(record)` 分三種**：

| 狀態     | 方法                  | 實測到的                                                                                       |
| -------- | --------------------- | ---------------------------------------------------------------------------------------------- |
| `future` | `confirmFutureDelete` | ✅「取消請假申請 / 確定要取消 X 的請假申請（YYYY-MM-DD ~ YYYY-MM-DD）？」+ `返回` / `確認取消` |
| `active` | `confirmActiveDelete` | **未驗**                                                                                       |
| `past`   | `confirmPastDelete`   | **未驗**                                                                                       |

### 操作紀錄

[[specs/sitemap/_shared/audit-log-dialog]]。欄位：`操作者`｜`時間`｜`對象`｜`動作`。
關閉是 header 右上的 icon-only `×`（`.dialog-header-inline__close`）。

## 這一頁同時出現兩套對話框系統

| 系統              | 怎麼開                                          | header 的 `×`                                                                              |
| ----------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **DynamicDialog** | `dialogService.open(...)`（操作紀錄、新增請假） | **只在開啟設定帶 `closable: true` 時才有**；這兩支都沒帶，所以靠元件自己畫的 icon-only `×` |
| **ConfirmDialog** | `confirmationService.confirm(...)`（取消請假）  | **一律有**（`p-dialog-close-button`）                                                      |

> **`closable` 沒帶不等於用預設值。** `DynamicDialogComponent` 一律把
> `[closable]="ddconfig.closable"` 綁給內層 `p-dialog`，**沒帶就是 `undefined`，
> 蓋掉 `p-dialog` 自己的預設 `true`** —— 那正是 issue #714／#717 的根因。
>
> ⚠️ 我原本在這裡寫的是「DynamicDialog **從不**渲染 `×`」，**那是錯的**：
> 我拿來當正控的那支也沒帶 `closable`，兩個同類互相比較當然一樣。
> 帶了 `closable: true` 的（`SessionAdvancedFiltersDialog`）**× 就有渲染**。

## 驗證紀錄

- **狀態**：已驗
- **前端版本**：`650d257a`，自架 `:4210`
- **取樣器**：方法頁版本 + `[tabindex]:not([tabindex="-1"])`
- **兩向比對**：可見 **19** = 2（操作紀錄／新增請假）+ 2（分校下拉的兩種表示）
  - 2（日期輸入 + 日曆鈕）+ 1（重置篩選）+ 12（每列一顆取消鈕）。**0 差異。**
- **未驗，附原因**：
  - `active` / `past` 兩種請假狀態的確認文案 —— 展示資料取樣到的是 `future`
  - 空狀態、分頁 —— 12 筆單頁
  - 送出／確認取消 —— **會寫入**
- **一個被自己的濾網製造出來的假缺陷**：列「操作紀錄」的按鈕時我用 `.filter(Boolean)`
  濾掉空字串，**而它的關閉鈕是 icon-only、`innerText` 是空的** ——
  於是那支對話框看起來也關不掉。**列按鈕時不要用文字過濾。**

## 390px

- **量測**：390 × 844 / 768 × 1024 / 1024 × 768 / 1504 × 752 ／ 前端 `3f2197f8`（4200，主 checkout ＝ `origin/main`）／ 身分 `admin@demo.clessia.app`（量測前後各打一次 `GET /api/me`）
- **手段**：同源 iframe 當 viewport；`< 44px` 的「真機」欄是**把 `(pointer: coarse)` 區塊注進去重量一次**得到的，不是推測（方法頁 Phase 2）
- **外框**（頂列、側欄 ↔ 底欄）不屬於這一頁，見 [[specs/sitemap/_shared/shell-layout]]

> **這一頁走的是 admin 清單頁的共同形狀**（見 [[specs/sitemap/admin/sessions]] 的同一節）：
> `responsive-table` 在容器塞不下時把欄位收起來、每列長出一顆展開鍵；
> 主要行動在 390 從頁首移到畫面底部的固定行動列。
> **門檻不是共用的** —— 各頁欄位數與 min-width 合計不同，所以攤開的寬度各不相同。

- **資料前置**：本機 13 筆請假，**進行中 2 筆 + 已過期 11 筆**（查過 DB），兩種列型態都渲染得出來

### 版面怎麼變

| 東西                      | 390                    | 768      | 1024   | 1504       |
| ------------------------- | ---------------------- | -------- | ------ | ---------- |
| 表格欄位                  | **收合**（展開鍵 ×13） | 收合     | 收合   | **不收合** |
| 「新增請假」              | **底部固定行動列**     | 頁首按鈕 | 同     | 同         |
| `data-chip`（列上的晶片） | 不顯示                 | 不顯示   | 不顯示 | **顯示**   |
| `leave-page__date-cell`   | **不顯示**             | 顯示     | 顯示   | 顯示       |

### 差集

| 簽名                              | 390    | 768    | 1024   | 1504   |
| --------------------------------- | ------ | ------ | ------ | ------ |
| `responsive-table__expand-button` | **13** | **13** | **13** | 0      |
| `p-button`（頁首「新增請假」）    | 0      | **1**  | 1      | 1      |
| `page-actions__cta`（底部）       | **1**  | 0      | 0      | 0      |
| 合計                              | 33     | 33     | 33     | **20** |

四個寬度都有的：日期輸入 + 日曆鍵、狀態篩選下拉、`p-button-secondary`、
`p-button-outlined`、**列的取消鍵 `p-button-danger` ×13**。

### 水平溢出

**無**（四個寬度皆然）。

### 觸控目標 < 44px（390）

**全部被 coarse 抬起來了**：展開鍵 ×13 `26×26 → 44×44` ✓、
取消鍵 ×13 `32×31 → 44×41`、日期輸入 `220×38 → 220×44` ✓、
日曆鍵 `32×38 → 32×44`（寬度仍不足）、篩選下拉 `36 → 42`、
新增請假 `114×41 → 114×45` ✓。

**沒被抬起來的：0 個。**

### 鍵盤可達性

- 全頁**沒有正數 `tabindex`**；390 下 Tab 站 26 / 可見互動元素 33
- **`cursor: pointer` 但 Tab 不到的元素：0 個**

### 未驗與原因

| 項目                                            | 原因                                                       |
| ----------------------------------------------- | ---------------------------------------------------------- |
| 展開區內容在 390 的版面                         | 展開靠動畫，**分頁在背景不跑**（坑 12）                    |
| 取消鍵按下去的兩種確認文案（`active` / `past`） | **會寫入**，零寫入邊界；資料兩種都有（2 + 11），只是不能按 |
| 各種對話框在 390 的版面                         | 對話框內容不在 `<main>` 裡                                 |
| `Escape` / 真的 Tab 鍵                          | 需要前景分頁                                               |

### 2026-09-13 #848 之後（版面健全度重掃）

> 上面那幾段**沒有錯，只是量不到版面壞掉** —— 兩向比對量的是「元素在不在、可不可見」，
> 而使用者在 390 實機看到的是字被拆開、按鈕被擠、首欄不是名稱。
> 方法頁補了第 4 條手機專屬檢查，這一節是它跑出來的結果（修在 #860）。
>
> **重掃環境**：390 × 844 ／ 前端 `fix/848-mobile-layout-390`（4201，自己的 worktree）
> ／ 身分 `admin@demo.clessia.app`。展開鍵那一欄一樣是**把 `(pointer: coarse)` 注進去量的**。

| 症狀 | 修前 | 修後 |
| --- | --- | --- |
| 展開鍵（觸控） | 44×44／列 56 ＝ 0.79 | 視覺 24px chevron、無邊框 |
| 水平內距 | 72–74px ＝ 18.5–19% | 15% 以下 |

## 載入中 / 錯誤

- **量測**：390 × 844 ／ 主 checkout 的 dev server（port 4200）`543e5eda` ／ `admin@demo.clessia.app`
- **手段**：把 XHR 的 URL 從 `:8787` 改指到沒人監聽的 `:8799`（等同 server 掛掉，
  **只影響那一個 iframe**，不動共享資源）。方法全文見[方法頁 Phase 2-D](../README.md)
- **證據**：每一輪都確認攔截清單不是空的（`請求數`），**請求數 0 的那幾輪一律作廢**
- **載入中的量測**：390 × 844 ／ 主 checkout 的 dev server（port 4200）`7e9da649` ／
  `admin@demo.clessia.app`（permissions `["*"]`，量測前後各打一次 `/api/me`）
- **手段（載入中）**：同一個 XHR 包裝，把 `send` 用 `setTimeout` 延後 3 秒。
  ⚠️ **背景分頁的 `setTimeout` 被節流**，實際延遲 ≥ 3 秒（見[方法頁](../README.md)）
- **導航**：`ng.ɵgetRouterInstance(...)` 拿 Router 本人再 `navigateByUrl()`（見[方法頁](../README.md)）

### 載入中（3 秒延遲）

| skeleton | spinner | `<main>` 互動元素 | 判定 |
| --- | --- | --- | --- |
| **5**（`div.leave-page__skeleton-bar 292×20`） | 0 | 8 → 34 | ✅ 誠實 |

⚠️ 這一頁的骨架**不是全站共用的 `skeleton-bar`**，是自己的 `.leave-page__skeleton-bar`，
動畫名稱也不同（`…_pulse` 而不是 `skeleton-wave`）。**兩套骨架並存是現況，不是缺陷**，
但改版統一樣式時要知道它在。

⚠️ 動畫在背景分頁不會跑（坑 12）。

### 錯誤（所有 API 都失敗）

| 判定 | 重試鈕 | toast | 攔到的請求數 |
| --- | --- | --- | --- |
| ✅ 誠實 | 否 | 1 | 1 |

主體有失敗字樣（另有一則 toast）。

### 未驗與原因

| 項目 | 原因 |
| --- | --- |
| **`Escape` / 真滑鼠重試** | 需要前景分頁（方法頁坑 12）。**「重試鈕按了會不會真的重打」沒有驗** |
| 其他寬度 | 錯誤態與寬度無關（是狀態不是版面），只量 390 |

## 寫入實按（Phase 2-B 第 5 輪，2026-09-13）

環境與基線見 [[specs/sitemap/admin/students]] 同名一節。開按前 `leave_requests=7`、
`attendance_records=635`。

| 鈕 | 端點 | 結果 |
| --- | --- | --- |
| `新增請假` → `送出請假` | `POST /api/leaves` | ✅ `leave_requests` +1，**並連帶產生 1 筆 `attendance_records`（`status=on_leave`）** |
| 列尾 `取消` → `確認取消` | `DELETE /api/leaves/{id}` | ✅ 兩張表都回到基線 —— **連帶的 `attendance_records` 一併清掉** |

`audit_logs` 兩顆各留**兩筆**：`leave/create` + `attendance/sync_leave_to_attendance`，
`leave/delete` + `attendance/revert_leave_attendance`。

> ⚠️ 我第一次只查 `where resource_type='leave'`，就只看到一半。
> **`group by resource_type, action` 才看得到全貌** —— 白名單式的 `in (...)` 只會回你列出的那些。

- **連帶寫入的條件是「請假日當天有課堂」**：同一輪在報名時（`POST /api/enrollments`）
  `attendance_records` 是 **0 筆**，請假才長出那一筆。待按清單把兩者都標成「落到 `attendance_records`」，
  **但它們不是同一回事**
- 確認文案本輪取到的是 `future` 分支（`確定要取消 X 的請假申請（日期）？` / `返回`＋`確認取消`）；
  `active` / `past` 兩支仍未驗

### 表單的四個 `p-datepicker`：第一個點得動，之後全塌

開始日期的日曆點 `td > span` 有效（方法頁記的退路 1）。**但第二個之後的 overlay 全部是 0×0**
（`getBoundingClientRect()` 量到的，父層是 `p-motion`），對它們的合成 `click` 靜靜無效 ——
時間選擇器按 5 次 `Next Hour`，面板與輸入框都不動。

> ⚠️ **判斷 overlay 可見性不要用 `offsetParent !== null`** —— overlay 是 `position: fixed`，
> `offsetParent` 對它**必然**是 `null`，於是「看起來全部不可見」而其實只有尺寸是 0。
> 用 `getBoundingClientRect()` 的寬高。

**本輪的退路**：`ng.getComponent(<APP-LEAVE-FORM-DIALOG>)` 直接設 `startDate` / `endDate` / `reason`
再 `ng.applyChanges()`。⚠️ **那是「設模型」不是「按 UI」** —— 送出鈕是真的按的，但輸入值繞過了
日曆的互動。時間欄位**選填**（`startTime ? format(...) : null`），所以只設兩個日期就能送出。
