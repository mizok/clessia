# Rules — Map of Content

> Auto-maintained by `kb:map`. Last updated: 2026-11-04

---

## [[rules/attendance-rules|出勤與請假規則]]

本文件整理 PRD 8.3-8.4，定義出勤模式、系統推算邏輯、人工修改權限與請假處理規則，作為到班/點名模組的核心行為準則。

Tags: `rules`, `attendance-rules`

Links to: [[architecture/leave-session-binding]], [[rules/billing-rules]]

## [[rules/billing-rules|計費與收款規則]]

內部人訪談定案的金流業務規則：三種計費模式（月繳/期繳/堂數制）、金額永遠可人工覆寫（不做折扣引擎）、插班退班共用比例試算、帳單與收款一對多、欠繳只做可見性不做強制。

Tags: `rules`, `billing`, `payments`, `invoices`

Links to: [[summaries/interview-insider-2026-08-29]], [[rules/attendance-rules]], [[specs/admin/finance/leave-streak-waiver]], [[rules/meal-rules]], [[rules/enrollment-rules]]

## [[rules/boolean-controls|布林控制項三分法]]

checkbox（表格列的布林事實／集合選取）、toggle switch（表單裡單一實體的設定欄位）、filter chip（頁面層級的檢視篩選）——依「值活在哪個結構裡」挑控制項，不是憑手感。三處既有落差已修：餐費「收費」toggle 改 checkbox 對齊同列的「訂餐」；費用方案「顯示停用方案」、聯絡簿「只看未簽收」從只換文字的按鈕改成視覺會跟著狀態走的 app-filter-chip。

Tags: `rules`, `design-system`, `forms`, `admin`

Links to: [[architecture/admin-todo-alerts]]

## [[rules/contact-book-rules|聯絡簿規則]]

內部人訪談定案：每生每日唯一一則自由文字（不分科目）、班級層級開關（低年級用、國中以上不用）、帶班老師撰寫可共編、家長按鈕簽收（記人與時間）且老師看得到已讀狀態。

Tags: `rules`, `contact-book`, `parent`

Links to: [[summaries/interview-insider-2026-08-29]], [[roadmap]], [[rules/teaching-log-rules]], [[rules/teaching-log-rules]]

## [[rules/enrollment-rules|報名與繳費規則]]

報名審核、繳費關聯與直接報名規範。2026-08-29 依訪談定案的 billing-rules 對齊：繳費狀態由收款推導（三態）、單一 due_date 無寬限期機制、金額調整是議價不是折扣類型。2026-09-06 新增第 8 節：學生的分校歸屬不隨退班消失。

Tags: `rules`, `enrollment-rules`

Links to: [[rules/billing-rules]], [[specs/admin/enrollment/approve-request]], [[specs/admin/enrollment/payment-activation]], [[rules/billing-rules]]

## [[rules/meal-rules|餐費規則]]

內部人訪談定案：訂餐與出席解耦（有上課不一定訂餐）、每生每日一筆餐記錄（單價在筆上、收不收費是人工開關）、月底加總開帳單；請假只提示不自動改餐記錄。

Tags: `rules`, `meals`, `billing`

Links to: [[summaries/interview-insider-2026-08-29]], [[rules/billing-rules]], [[rules/billing-rules]], [[rules/attendance-rules]]

## [[rules/session-status-rules|課堂狀態（sessions.status）規則]]

sessions.status 目前只有 scheduled 與 cancelled 會被寫入，completed 沒有任何寫入路徑；這一頁記錄哪些程式碼依賴這個現況、誰會在 completed 第一次被寫入的那天改變行為，以及刪除守門為什麼用 OR 而不是替換條件。

Tags: `rules`, `sessions`, `attendance`, `classes`

## [[rules/student-account-rules|學生帳號規則]]

學生帳號 v1（擁有者 2026-12-07 裁）：學生只讀自己的課表、出缺席、成績、聯絡簿與教務日誌；請假、繳費、餐費、報名／試聽／續課申請、聯絡簿簽收都是家長的事。家長端每支 route 必須選 canReadAsFamily 或 isParentRole。通知只收課務異動（含停課），帳單類與公告不發。

Tags: `rules`, `student-account`, `parent`, `authorization`

Links to: [[architecture/parent-data-scope]]

## [[rules/teaching-log-rules|教務日誌與作業廣播規則]]

訪談最大發現：各科老師的教務日誌（教學紀錄+作業安排）現靠紙本拍照進 LINE 相簿、行政再轉貼到年級群組，粒度錯誤導致沒修課的學生也收到作業；系統應以班級名冊為粒度，日誌發布即自動送達該班家長端＋推播。

Tags: `rules`, `teaching-log`, `homework`, `notifications`

Links to: [[summaries/interview-insider-2026-08-29]], [[rules/contact-book-rules]], [[rules/contact-book-rules]]

## [[rules/ui-wording|介面用語對照]]

全站介面用語的單一真相：同一件事只用一個說法（現況→定案），每列帶設計審查出處（#2621 C-xx）、已在哪張 PR 套用、還沒套的留給哪一席。新增文案前先查這張，不要自己發明第二種叫法。

Tags: `rules`, `ui-wording`, `copy`, `i18n`

Links to: [[architecture/a6-adoption-rules]]

## [[rules/single-source-numbers|頁面數字單一來源]]

頁面 hero／標題的數字必須跟下方清單出自同一次 API 回應；API 同時回 summary 與 items 時契約釘 summary＝items 聚合；禁止另打一支 summary 各算各的。

Tags: `rules`, `ux`, `api-contract`

Links to: [[rules/interaction-conventions]], [[rules/ui-wording]]

## [[rules/interaction-conventions|互動規範]]

對話框主鈕右下、取消在左、Esc 一律能關、危險動作二次確認並講後果；表格列一個主要動作可見、次要收進 ⋯；chip 顏色只代表嚴重度且文字永遠在；空狀態三要素；4xx 照實顯示並帶下一步。

Tags: `rules`, `ux`, `dialog`, `empty-state`

Links to: [[architecture/dialog-frame]], [[rules/ui-wording]], [[rules/single-source-numbers]], [[rules/boolean-controls]]
