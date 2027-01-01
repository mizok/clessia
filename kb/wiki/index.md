# Clessia Wiki — Index

> Auto-maintained by `kb:map`. Last updated: 2026-11-04

---

## Overview (2)

- [[overview]] — 本文件整理 PRD 第 1-5 章，說明專案背景、系統目標、核心名詞與角色邊界，作為各流程與功能規格的共同語意基準。
- [[roadmap]] — 功能區現況（自動生成、由 gate 盯著）與接下來的優先順序。取代先前手畫的 BACKLOG 依賴圖。

## Architecture (64)

- [[architecture/a6-adoption-rules]] — A6 設計稿全採；現況有、稿沒畫的功能收進「⋯」或篩選而不刪；可點元素基底 44px；對齊以 conformance 工具報告為準，偏離逐條要有出處。
- [[architecture/admin-contact-book-page]] — 管理端的聯絡簿是監看不是撰寫：日期區間列表＋未簽收篩選（API 無分頁且 count 是 exact，所以前端篩是誠實的），編輯已存在的一則走同一支 upsert，但不做「挑學生開新的一則」——那是老師端 P3 的工作流。「今天哪些該寫還沒寫」這輪不做，現有 API 做出來會漏班且是 N+1。
- [[architecture/admin-dashboard-v1]] — 把四張死卡片接上真資料並補行政待辦卡：零後端改動（六種資料既有 API 全有）、未點名卡回溯 7 天且只在逐堂點名模式顯示、報名卡只取 meta.total 以免分頁截斷、經營區用 permission 蓋住、卡片是索引不是工作場。
- [[architecture/admin-payments-page]] — 把 /admin/payments 空殼接上 /api/invoices：狀態由後端推導直接呈現、篩選只做 API 真的支援的兩項（欠繳與單一學生）而不在前端偽造狀態篩選、meta.total 在非 overdue 路徑不可信所以分頁改用「當頁滿即有下一頁」、詳情走 dialog、收款/退費/催繳/手動開帳共用同一個 dialog、列印用 @media print 切區塊。
- [[architecture/admin-schedule-change-notice]] — 課務異動除了任課老師，也寫一則站內通知給範圍涵蓋該班分校的管理員；不需要 migration，收件人推導沿用 adminsForCampuses，同一個入口函式涵蓋所有寫入路徑。
- [[architecture/admin-todo-alerts]] — 把管理端六頁的告警拉齊成「一句話+必定帶篩選的入口+落地篩選對得上告警數字」。核心決定：同頁情境延用既有的「單一資料源 computed」模式（多數頁已經是），跨頁情境（儀表板→課堂管理）改用「共用 query 組裝函式」+ 契約測試釘住；新增共用元件 app-todo-banner 統一視覺（順帶解掉 courses 徽章的 affordance 問題——藥丸+hover-only 可點暗示讓它讀成狀態標籤）；GET /api/sessions 補 attendanceTaken 參數。
- [[architecture/amending-the-constitution]] — 憲法只能由人修改，agent 被兩條 deny 規則擋住（含 worktree 路徑）。曾經有過的 `tools/amend-constitution.mjs` 因為過度建造已移除——護欄留在 harness 層（A9 斷言 deny 目標存在）。
- [[architecture/announcements]] — 管理員發布、老師收件匣、已讀狀態。取代 LINE 群組通知的第一步，不接外部服務。
- [[architecture/attendance-mode-periods]] — 分校的點名方式改記成刷卡的時間段，課的下課時刻落在哪段就照哪種；切換不改以前的堂數，兩個方向都能預約。已定案，還沒做。
- [[architecture/auth-pool-lifecycle]] — createAuth() 每請求開 1–2 個 pg Pool 且從不關閉（批次匯入的迴圈裡一次開 50 個）；Workers 凍結 timer 使 pg 的 idle 自救失效。修法：getAuth(c) 讓同請求共用單一池，收尾交給掛在最前面的 cleanup middleware 在 await next() 之後做。singleton 在 Workers 是錯的，而在 getAuth 裡 waitUntil(pool.end()) 也是錯的。
- [[architecture/authorization-scope]] — 三個軸的範圍限制在建立帳號時都有收，執行時多數沒有用。這一頁記下五個可驗證的洞、補完的設計、以及 fail-closed 上線最真實的風險（既有管理員會看到空白而不是報錯）。
- [[architecture/better-auth-self-vs-admin]] — 使用者更新 API 只服務「本人改自己」；「管理員代改」屬 admin plugin，而它要求角色真相住在 ba_user.role——跟本專案「角色住 user_roles、一人多角色、權限存 jsonb」不相容。想接 admin plugin 之前先讀這頁。
- [[architecture/bootstrapping-a-deployment]] — 建立組織與第一個管理員的唯一路徑。零 demo 資料，走 Better Auth 建帳號，冪等。
- [[architecture/campus-context]] — 管理端頂欄的分校下拉（CampusContextService）是偏好不是權限；日常頁沒有「全部分校」、預設自己被指派的分校，營收報表／人員管理保留全部（儀表板 #2259 起是日常頁）。
- [[architecture/change-log-view]] — M1 第二個畫面。填掉 admin/changes 空殼，把一直在寫卻沒人看得到的 schedule_changes 呈現出來。唯讀。
- [[architecture/chunk-load-recovery]] — 舊 index 要不到新 chunk 時，導覽失敗自動重載一次、預載失敗顯示提示條；以及為什麼偵測不能靠 ChunkLoadError 或 404。
- [[architecture/ci]] — verify 每次 push 跑哪些檢查；只改字、顏色、間距、動畫秒數的 PR 走 quick/ 分支跳過 a11y，main 上怎麼判斷、哪些情況照跑；a11y 照寬度拆兩份平行，每天排程補掃、紅了開 issue。
- [[architecture/constitution]] — 具約束力的架構不變量。只陳述「什麼構成違反」，不含強制機制。
- [[architecture/constitution-enforcement]] — 每條 clause 用什麼機制守、在哪一層擋、目前接上了沒有。改機制不算修法。
- [[architecture/dashboard-stat-skeleton]] — 修 #426——CardValue 的 null/'error' 原本渲染成跟真數字同量級的粗體文字，改用既有的 .p-skeleton 動畫取代純文字，錯誤態改用小圖示+短字降級處理，兩者都不能被誤讀成資料本身。
- [[architecture/date-display-conventions]] — M4 詞彙統一（#425）查證結論——日期不統一成一種格式，而是「完整日期 / 短日期 / 帶星期 / 稽核時間戳」四種各有情境；分隔符一律連字號，斜線是 outlier。
- [[architecture/day-timeline]] — 內部頁橘帶裡那條「今天」的資訊圖 —— 為什麼把排課畫成時間軸而不是再列一張表、佈局數學為什麼放在 pure util、以及 startTime/endTime 可為 null 這件事怎麼處理。
- [[architecture/demo-data]] — seed-demo.sql 與 db:demo 造出來的那間補習班長什麼樣、相對今天怎麼排，以及每一頁打開時應該看到哪些狀態與筆數；這張表同時是 #2673 的驗收清單。
- [[architecture/deactivate-vs-archive]] — M4 詞彙統一（#425）查證結論——停用（可逆）與封存（不可逆）是兩個不同的動作，用字差異忠實反映各自的狀態模型，不該合併成一個字。計畫席裁定：兩個字都留著。
- [[architecture/deploying]] — 三個元件（Supabase / Workers / Pages）、哪些步驟只有人能做、以及為什麼 API 必須能在 Node 底下跑。
- [[architecture/design-language]] — 白底為基、大面積暖橘作為入口色面、會動的線條場只住在 hero；橘面上一律近黑字，因為亮橘配白字撐不到 4.5:1。token 用值替換而不是改名，既有頁面自動跟上。
- [[architecture/enrollment-admin-view]] — M2。兩個互不依賴的切片：班級頁的 Excel 名單匯入精靈、獨立的報名進出總覽頁。既有的班級／學生兩個報名入口不動。
- [[architecture/gate-map]] — 這個 repo 有哪些自動檢查、各自守什麼、各自看不到什麼，以及要新增一道之前該先問的四個問題。按 gate 組織，與按 clause 組織的 constitution-enforcement 互補。
- [[architecture/google-oauth-login]] — Google 跟 LINE 走同一套：合成 `<sub>@google.internal` 並標成已驗證、不能建帳號、不能用真 email 對上既有帳號，只能經一次性綁定連結綁上；provider 清單由 API 從環境變數推出，沒設憑證的部署完全看不到 Google 按鈕（c12）。better-auth 1.5.5 的 idToken 入口不看 disableSignUp，所以 Google 必須 disableIdTokenSignIn。
- [[architecture/launch-status]] — 使用者 12-01 裁：產品還沒上線、沒有真實使用者，agent 卻一直替「既有資料」寫過渡期與相容路徑（#2053 的舊 QR 30 天過渡就是）。唯一的機械式旗標是 tools/agent-harness/launch-status.json，doc-router 在未上線時對過渡／相容／legacy 類 prompt 提醒，harness 驗格式並印狀態；翻旗標只有擁有者本人。
- [[architecture/kiosk-checkin]] — 使用者裁 #1127：掃碼頁搬到登入後、不做免登入端點。機台身分用新角色 kiosk（user_roles 列舉加值），不用「零權限 admin」—— ADMIN_ONLY 的掛載多半只擋寫，零權限 admin 讀得到學生／家長名冊，機台放在門口等於公開名冊。kiosk 綁單一分校（staff_campuses），只掛得進 POST /api/daily-checkins 與掃碼頁要的那幾支窄讀；分校強制取帳號的、不吃 body。帳號由有 manage_staff 的管理員在人員頁建立，用既有的一次性登入連結 QR 在平板上登入。行政人員也可從管理端開同一頁。公開入口拿掉、/qr-checkin 轉登入。
- [[architecture/leave-session-binding]] — 請假單可以綁定「勾選的課堂」（規格 specs/admin/student-affairs/leave.md 多選課堂）。新增關聯表 leave_request_sessions（帶 org_id、PK (leave_request_id, session_id)、cascade）；沒有綁定列的假沿用舊語意（整天／單日時間窗），所以既有資料與 seed 不用遷移。判斷核心仍是 leaveCoversSession，加一條「有綁定就只比 id」。寫入面 create／update 收 sessionIds、server 驗在籍與非停課；update 以堂次 diff 做 revert／apply。cancel-leave、日到班 onLeave、報名回補、重疊 409 的新語意已由計畫席裁定（2026-10-03）。
- [[architecture/line-oauth-login]] — 密碼雜湊超過 Cloudflare Workers 免費方案的 10ms CPU 上限，登入間歇性 503。密碼登入完全移除、改用 OAuth（首發 LINE，Google 延後但架構預留）；破窗改成持有 DATABASE_URL 的人用 CLI 產生一次性登入連結，客戶換掉 DB 密碼就能切斷供應商存取。OAuth 身分靠一次性綁定連結／QR 對應到既有的人員或家長記錄。
- [[architecture/lint]] — 只開會抓真 bug 的規則、存量用 ESLint 原生 suppressions 當只減不增的帳；c5 與分層方向由 harness A18 守，不在 ESLint。
- [[architecture/list-loading-skeleton-batch]] — #508——#426 掃到但根因不同的 10 個檔案，逐檔分類後發現「整塊被文字取代」與「沒有骨架尺寸／會跳版」在這批檔案裡是同一件事，分三類統一做法，全部重用既有 .p-skeleton／.skeleton-list，不新增第三種配方。
- [[architecture/load-failed-state]] — 「失敗」與「成功但沒有資料」在 catchError 回 EMPTY 之後狀態完全相同，於是頁面渲染成「尚未有資料」還附上新增按鈕；修法是一支共用的失敗狀態元件 + 每頁一個 failed 訊號，而不是動 #689 的管線修法。
- [[architecture/login-experience]] — 登入頁重設計（品牌卡片 + LINE 官方規範按鈕）與角色選擇回歸彈窗體感 —— /select-role 路由保留為唯一入口，薄殼自動開動態載入的彈窗，bundle 不回胖、無限重導向不回歸。
- [[architecture/dialog-frame]] — 全站對話框收斂成共用殼 app-dialog-frame（h2＋副標＋關閉、內距、sticky 底部、手機貼底抽屜的底部留白）；寬三種 --dlg-w-sm/md/lg、左右內距 --dlg-pad-x、貼底底部留白 --sheet-foot-gap＋safe-area 只墊一次；進退場時長走 --motion-* token，減少動態時只淡入淡出。手機操作量分級（L1～L4：選填收合、抽屜內分步 app-dialog-steps、整頁），送出鈕一律在 sticky 底部列。#2290 分批遷移中。
- [[architecture/motion]] — 設計稿（#1635，未批准）。2026-10-16 在本機實跑盤點：頁內的狀態變化（換週、換日、日／週、篩選切換、tab）全部是瞬間替換；換頁只有內容區淡入淡出，而且沒有處理「減少動態」。提案：換頁依網址深度給方向（往深從右進、返回從左、同層只淡入淡出）；低頻的模式切換用同文件 view transition；連點型控制項（換週箭頭）不能用 VT —— 實測 VT 動畫期間的第二下點擊會被吞掉（規格：期間點擊一律打到 document element），改成內容層的 animate.enter；新增／刪除列照 A6 的 row-new，補位只在刪除時用 VT。曲線沿用 #1634 的 --arrive／--leave，不另訂。
- [[architecture/no-division-scoping]] — 補習班有國小部／國中部（未來高中部），但系統不建立「部」的概念，也不依部隔離可見範圍。原因是實際的人力本來就跨部。
- [[architecture/no-value-display-conventions]] — M4 詞彙統一（#425）查證結論——「—」/「未填寫」/「無關聯 X」對應三種不同語意（唯讀顯示欄位空值/可編輯欄位未填/關聯不存在），不該合併成一種寫法。
- [[architecture/parent-attendance-grades-billing-pages]] — 家長端 03 片。三頁共用 #344 的 child-switcher，資料走 #351 三支 childId 必填端點。逐項核對 kb specs 與 design-web 構圖跟 #351 實際契約的落差（4 態出勤/日到班時間/每筆 NEW 標籤/課程篩選/已取消分組都對不上），提出降級方案待批准。
- [[architecture/parent-catalog-read]] — GET /api/me/catalog?childId= —— 走 childDb.orgRef('classes') 讀機構參考資料（課程、分校、每週時段、任課老師以 embed 帶出），名額用批次版 activeEnrollmentCounts 只回數字，排除孩子已在籍的班。「推薦」與費用都沒有資料來源，推薦等裁、費用附三個選項待裁；分校範圍附兩個選項待裁。疊在 #1141（orgRef）上。裁定（#1152）：分校 A 全機構、年級只標記；推薦改人工標記 `classes.is_recommended`、排最前（#1118）；費用後來改 B（#1175）：班級掛預設範本，回 `fee`（參考價，停用範本回 null）。
- [[architecture/parent-class-logs-read]] — 家長端第二實例，照 parent-read-endpoints.md 的樣板抄：childDb 兩層防線、複用 admin 的 select/mapper、allowlist 欄位過濾。這支的特殊之處是 class_logs 是班級層級不是學生層級，childDb 現有 API 假設表上有 student_id 欄位，需要擴充一個新方法。等 STOP 批准，teacher-pages 的 v1b 讀取頁與發布按鈕卡在這支上。
- [[architecture/parent-contact-book-sign]] — GET /api/me/contact-book 與 POST /api/me/contact-book/{id}/sign 的範圍與「簽收後有修改」判準為什麼要走 pg 一句 SQL、為什麼管理端 PUT 原文照存不寫。
- [[architecture/parent-data-scope]] — 家長端引入第三個授權維度（org → 分校 → 學生）。範圍在 middleware 注入、家長端 route 拿不到原始 supabase、只拿得到已綁 scope 的 childDb（預審時修正，原本的「必填參數」推論守不住「根本沒呼叫」）；越權指名回 403 不回空；多重角色的身分判定改看 activeRole。拒絕每支 route 自己 join、RLS、前端過濾三種替代。
- [[architecture/parent-grades-period-filter]] — GET /api/me/grades 的 meta 多回機構的期清單（billing_periods，經 childDb.orgRef 白名單讀），前端用考試日期落在期的 start_date～end_date 判歸屬，取代「近1月／3月／半年」按鈕。預設＝含今天的期（重疊取起始日最晚的），沒有期涵蓋今天就預設全部；沒有任何期涵蓋的考試歸「未分期」。段考的 academic_year／semester 只顯示不當篩選鍵。不加欄位、不動 schema。
- [[architecture/parent-read-endpoints]] — 家長端 P4 主體的 API 側設計。三支 GET-only 端點複用既有 admin 查詢邏輯（attendance.ts / scores.ts / invoices.ts 的 select 常數與 mapper），走 childDb + 顯式 childId 查詢參數（403 不回空），欄位過濾表逐支列出，錨點聚合數字放進各自 meta 不另開 dashboard 端點。等 STOP 批准。
- [[architecture/parent-schedule-change-notice]] — 課務異動存檔時，接在 notifyScheduleChange 後面多寫一批 role=parent 的個人通知；一批一班一位家長一則，v1 不推播；用班級 id 查在籍（背景工作裡 pg pool 已關）。
- [[architecture/parent-sessions-read]] — GET /api/me/sessions —— 給 p-schedule／p-dashboard 今日課／p-attendance 用。範圍走 childDb：pluck 孩子的 enrollments 得班級 ScopedIds，fromScopedIds 查 sessions，再用 countEnrolledOn 把在籍區間外的堂濾掉（同 class-logs 的轉班防線）。回老師（代課露實際老師＋原任課老師）、分校、小考數、課務異動（不帶原因）、停課照回、這個孩子那堂的出勤。日期窗必填、上限 42 天。pluck 改成必填 studentId（scope 含兄弟姊妹）。admin 的 summariseSessions 吃原始 supabase，不能複用，只複用純函式。
- [[architecture/payment-info]] — organizations.payment_info（機構預設）＋ campuses.payment_info（分校覆寫，null＝沿用），形狀照 attendance_mode（#1112）。管理端系統設定與分校表單各一個多行欄位，改它要 manage_finance（改帳號＝改錢流向）。家長帳單列表 meta.paymentInfo 回這個孩子在籍分校的生效值（去重，多分校就多筆），沒有在籍分校退機構預設，全空時前端顯示原本的「請洽行政人員」。不做每張帳單各自判分校（帳單沒有分校欄，餐費／調整列沒有報名）。
- [[architecture/permission-vocabulary-single-source]] — manage_org_settings 授不出來的根因是詞彙表有四份、三份在前端手抄；比較三種收斂做法，選出「前端自己有編譯期保證 + gate 守跨 app 一致」這條。
- [[architecture/pg-pool-writes]] — PostgREST 一次請求一個交易，要「全有或全無」的多步寫入只能走 auth.pool 的交易（repo 不引入 RPC）。規則：只在多步寫入必須原子時用；用 withTx 包；只用參數化 SQL 且每句帶 org_id；範圍判斷在交易裡用 FOR UPDATE 重做；23503 → 409、其他 → 500；池不在就 500，不退回沒有交易的舊寫法。第一個用的是刪班級（#1652）。
- [[architecture/pwa-oauth-handoff]] — iOS 主畫面 App 的 LINE 登入整段留在 App 裡（disable_auto_login，同一個視窗發起與回呼，#2063）；原本的交接碼（#2027）因對家長不直覺被取代，前端已拿掉，後端暫留。
- [[architecture/role-authorization]] — 掛載的 route 曾經只驗身分不看角色。改成掛載時強制宣告可用角色、沒宣告就拒絕，並用 harness gate 守住。分兩層：route 層准入、資料層範圍。
- [[architecture/score-deletion]] — 登錄過成績的考試刪不掉、成績沒有任何刪除路徑，是三道關卡疊出來的功能缺口。修法是讓「清空分數後儲存」在後端走 delete 而不是把欄位設成 null，三道關卡一次解開；status 為 absent/makeup 的 null 是有意義的狀態，不在此列。
- [[architecture/session-makeup]] — 停課的課堂可以被另一堂課補回來。連結存在 sessions.makeup_for_session_id 這個自我參照 FK 上，只為可解釋性——計費完全不需要它，因為補課那堂本來就會扣、停掉的那堂本來就不扣。
- [[architecture/tailwind-adoption]] — 使用者 2026-10-02 裁定新 UI 改用 Tailwind、入口頁日後重排、不再延續 BEM＋SCSS。本頁回答導入前要先定的五件事：c6 的 regex 抓不到 h-screen 這類沒有數字的 class（三層補法）、PrimeNG 改用 cssLayer 會讓既有覆寫的勝負翻轉、tokens 有一個語意衝突（--font-medium 是字重不是字體）、Tailwind 4 不搭 Sass 所以入口要獨立成 .css、以及五支解析 SCSS 的 gate 會在 Tailwind 頁面上失明。
- [[architecture/teacher-class-log]] — 一班一天一篇的教學紀錄與作業，從課堂卡的 bottom sheet 寫入。v1a 只寫草稿、刻意不放發布按鈕——因為發布不可逆而下游（家長端可見、LINE 推播）都還不存在。
- [[architecture/teacher-schedule-mobile-day]] — （2026-10-08 起已被 A6 單日清單取代）原設計：手機一日一屏、水平 scroll-snap 換日。現行：週條（所有寬度、可橫捲）＋單日清單＋首屏「接下來那堂」卡；下文 scroll-snap／手勢／日期標題的取捨是歷史紀錄。
- [[architecture/teacher-students-view]] — 老師看自己任課班級的學生。同時處理 teacher/attendance 空殼——點名的家是課表，不是另一個選單項目。
- [[architecture/teacher-today-flow]] — 老師端四個介面收成三個，儀表板刪除而非搬移。核心判準是「站在教室門口的老師此刻要做什麼」——凡是不回答這件事的東西都不進來，包含月曆。
- [[architecture/teaching-history-not-payroll]] — 老師多為鐘點計酬，但系統刻意不計算薪資。職責是把「誰在什麼時候上了哪一堂」記到可信，計算方式留給人。
- [[architecture/teaching-log-view]] — M1 第一個畫面。選老師 + 期間，列出課堂並加總時數。不計算薪資，設計原則是可追溯——代課、停課、缺點名證據都看得見。
- [[architecture/timeline-density]] — lane 式時間軸的高度隨並行數長，密集日會把主入口推到摺線下。換成固定高度的密度圖；但「濃度」不能用透明度做——橘帶上整個可用透明度區間只有 1.40:1，編碼必須是柱高。
- [[architecture/toast]] — 所有 MessageService.add() 都送到 App 掛的 <app-toast>（A6 版型）；元件不得自己 provide MessageService 或掛 p-toast，底部動作列要標 data-toast-dock。
- [[architecture/vendor-relationship]] — 賣一套系統、客戶自付基礎設施、收維護費。客戶必須隨時能帶著資料離開 —— 這條原則否決了多租戶，也否決了任何 vendor lock-in。
- [[architecture/web-push]] — 設計稿（#1626，8 題 10-16 全部裁定，仍是 draft —— 實作第一步量 CPU）。手寫最小 service worker（只處理 push／notificationclick，不攔 fetch、不快取）＋ manifest，不用 @angular/service-worker，不碰 #1611 的 immutable 快取。加密與 VAPID 自寫在 WebCrypto 上（RFC 8291／8292，用 RFC 測試向量驗），Workers 與 Node 共用。提醒時間點是機構設定 organizations.invoice_reminder_offsets（預設到期前 3 天、當天、逾期 1、7 天，最多 6 個，manage_finance），去重鍵含時間點。第一版只開家長，但偏好與發送紀錄帶 role，之後開給老師／行政不改 schema。Cron 台北 09:00–11:00 每 10 分鐘送一小批 —— 免費方案每次 Cron 只有 10ms CPU、50 個 subrequest，K 先量再定。實作拆成 #1657–#1663。

## Flows (4)

- [[flows/attendance]] — 本文件整理 PRD 6.4-6.5，並補充 4.16 的模式定義，說明「日到班（Check-in）」如何轉成課堂出勤（Attendance），以及管理員如何補登與補請假。
- [[flows/enrollment]] — 本文件整理 PRD 6.3（並對齊 4.17 的來源/狀態定義），描述報名申請到繳費完成的完整作業流，涵蓋公開報名、家長端報名、加選、續課加選與管理員快速流程。
- [[flows/renewal]] — 本文件整理 PRD 6.10，定義預告制自動續課（Pre-Notification Auto-Renewal）的時間軸、角色動作與例外處理。
- [[flows/trial]] — 本文件整理 PRD 6.2，定義試聽申請從提交、安排、試聽到跟進的完整流程。此流程與報名申請流程獨立，但可在資料層建立來源關聯。

## Lessons (37)

- [[lessons/a-field-is-a-snapshot-not-a-path]] — 看到 published_at 有值就推論「發布流程走過」——實際上那筆是 seed 用 SQL 直接塞的，而發布端點連通知邏輯都還沒寫。同一個形狀在三個席上各出現過一次。
- [[lessons/agent-workflow-guide]] — 本文件定義 Claude 與 Codex 協作開發時應遵循的工作流程。 目標：減少 token 消耗、提升成品品質、確保可追蹤性。
- [[lessons/auto-merge-duplicates-a-block]] — 疊單的下一張 merge main 時，git 自動合併可能把上一張已經 squash 進 main 的那段程式再貼一次——沒有衝突、merge-tree 不報、spec 照綠；對策是看 diff --stat 的檔案與行數，再 grep 關鍵宣告的次數。
- [[lessons/awakened-tests-bite]] — 把 @Input/@ViewChild 換成 functional API 這種「機械」重構，讓一段從來沒真正執行過的程式碼第一次跑起來，連帶暴露六支靠「那行沒跑到」才綠的 spec 與一顆 node 解析條件的地雷。
- [[lessons/backlog-legacy]] — 2026-02～03 的功能開發清單與技術債紀錄。歷史文件 —— 其中「忘記密碼」整節已於 2026-08 作廢（系統改用 LINE OAuth）。
- [[lessons/bashpid-empty-on-macos-bash]] — 全套測試鎖裡要寫持有者的 pid，有一支流傳的 verify.sh 在 `( … )` 子殼裡用 `echo $BASHPID`。macOS 內建 /bin/bash 是 3.2，沒有 $BASHPID —— 不報錯、展開成空字串，鎖照拿、測試照跑，只有 pid 檔是空的；持有者一旦死掉，等的人的接手條件 `[ -n "$p" ]`永遠不成立。要拿子殼的 pid 用`$(exec sh -c 'echo $PPID')`，或在外層行程活得比鎖久時直接用 `$$`；寫完先 `cat` 一次 pid 檔。
- [[lessons/better-auth-session-delegation]] — adminCreateSession 不存在；手寫 ba_session + HMAC cookie 會耦合 BA 內部格式。教訓是 session 一律委派官方 API —— 當時委派給 signInEmail / signInUsername，2026-08 密碼登入移除後改為委派 magic-link 與 social provider，原則不變。
- [[lessons/bottom-sheet-meets-mobile-viewport]] — 兩個獨立的缺口都打在同一個位置——釘底面板最下面那排按鈕。一個是 --window-height 用 innerHeight 且只聽 window:resize（iOS 工具列收合發的是 visualViewport.resize），一個是全 repo 沒有任何 env(safe-area-inset-*)。兩者都未經真機確認。
- [[lessons/broken-looks-identical-to-normal]] — 2026-09-05～06 挖出同一族缺陷的 16 個實例（M8 稽核 13 個 + teacher-pages 補 1 個 + 兩個時區/驗證同族案例，另附兩則查證方法本身的盲點）——程式碼的語意或邏輯是對的，但渲染結果、觸發條件或視覺回饋錯了，而且錯的方式讓它看起來像對的。判準：「它壞了我們會知道嗎？」
- [[lessons/conformance-against-an-empty-draft]] — 新席位 worktree 只複製了 A6 稿的 a6-editorial/、漏了它引用的 ../shared/，稿的 script 全掛、A6 側抽到 0 個 part，compare 卻照樣 exit 0、出表，數字作廢（#2195、#2196）；對策是量完先看 a6-d.json 的 part 數。
- [[lessons/doc-code-drift-2026-08]] — 建立 agent harness 時逐項驗證文件宣稱，找出五處與程式碼不符之處。含一個活的 bug（查詢不存在的資料表）與兩個沉默失效的設定。
- [[lessons/docker-disk-exhaustion]] — 主機從 2.9 GB 掉到 206 MB 的一次救援，最終回收 126 GB（Docker.raw 163 G → 37 G）。含磁碟量測工具的選用（mole 已棄用，改用 PureMac；含它被 Homebrew CLT 檢查誤擋時的取用方式）。記錄 docker system df 卡死時的替代量法、「兩個世界各看到假數字」為什麼讓自動 GC 永遠不觸發、以及 buildctl 是 shim、prune 兩參數、exit 0 不等於做了事這三個會讓人以為清完了的坑。
- [[lessons/empty-array-hides-loading]] — signal 初始 [] 或 computed 把 null 壓成 [] 之後，畫面就無法區分「還不知道」與「確定沒有」—— 而失敗態通常有人想到，載入態沒有。含一個已知但暫不修的實例（ReferenceDataService → 批次面板的老師名單）。
- [[lessons/failed-save-leaves-control-checked]] — 改了就存的 radio／select 只綁「已存好的設定」，存失敗時綁定值沒變，Angular 不回寫 DOM，使用者點的那個一直亮著、看起來像存好了。要先顯示暫存值、失敗再清掉，讓綁定有一次「新 → 舊」。
- [[lessons/generated-tables-need-verifying]] — 功能區現況表的判定邏輯改了四版。第三版看起來完全合理，卻差點導致刪掉一個會動的功能——只有人工逐一驗證才發現。
- [[lessons/herdr-seat-worktree-workspace]] — 席位要出現在 herdr 側邊欄的專案樹底下（clessia-plan → review-steward / ops-warden），靠的是「cwd 是同名的 git worktree」，不是 workspace 的 label。用 workspace create 起的席位 label 對但位置錯；用 tab create 起的則整個掛在計畫席底下。正確做法是 herdr worktree create 一次把 worktree 與 workspace 建起來。含 2026-09-12 連錯三次的實際過程與每一次錯在哪。
- [[lessons/herdr-team-orchestration]] — 計畫席用 herdr+SendMessage 調度 domain 席:開席序列、送達驗證、席名對位、廣度掃描分派形狀、帳面漂移的校正。
- [[lessons/lazy-chunk-is-not-lazy-if-statically-required]] — xlsx 早就是獨立的 lazy chunk，但被兩個頁面靜態 import，所以打開那兩頁一定會抓它的 96 kB。真正的分界不是「有沒有拆成 chunk」，是「有沒有人靜態指到它」。
- [[lessons/line-number-citations-rot]] — 第一次 drift 稽核發現 KB 裡 13 條 file:line 引用有 5 條指錯位置——不是內容錯，是每支 PR 都在推移行號。
- [[lessons/local-green-is-not-repo-green]] — 導入 CI 的過程連紅六次，每一次的根因都是「本機狀態 ≠ 版控狀態」。附上推送前該怎麼自我驗證。
- [[lessons/local-manual-verification]] — 這個系統沒有密碼登入，要用 login-link 腳本產生一次性 magic link；連同它需要的環境變數、瀏覽器 session 的搶佔行為、以及 seed 裡「沒有任何 parent 角色」這個會讓家長端完全打不開的事實。
- [[lessons/menu-entry-without-a-route]] — M1 的課務異動畫面上線後完全打不開 —— 元件測試全綠，因為漏掉的東西不在元件裡，而在選單與路由表之間的縫。
- [[lessons/merged-does-not-mean-main]] — 疊 PR 的下層先合併之後，上層的 base 不會自動轉回 main —— 它會靜靜地合進一條已經死掉的分支，GitHub 標成 MERGED、CI 照樣綠，而那份工作從此不在 main 上。
- [[lessons/messageservice-instance-per-component]] — 元件宣告 `providers: [MessageService]` 就拿到自己的實例，而 `<p-toast>` 訂閱的是注入它的那一層 —— 兩者不同層時，`messageService.add()` 的每一則都沒有訂閱者，畫面上零訊號而原始碼看起來完全正確（#809，四支元件）。附從原始碼查到的兩條注入鏈事實，供將來要把出口收斂成一處時當依據。
- [[lessons/new-field-branches-are-born-untested]] — 接上 API 新回的欄位、加一個判斷分支之後，989 支測試裡有 986 支照樣全綠 —— 因為舊 fixture 沒有那個欄位，全部走 null 落進舊路徑。全綠在這種改動裡是警訊，不是好消息。
- [[lessons/render-once-principle]] — 課表切日（#2804）與儀表板核心閘（#2807）立下「只重畫一次」，之後換週骨架（#2836）與開帳提醒列（#2858／#2888）各自加了一拍又把它抵消；12-08 以 300ms 骨架門檻與 bare 列佔位修回。
- [[lessons/rls-backstop-drift]] — 業務表該一律啟用 RLS 當 fail-closed 後盾，但 30 張裡有 16 張沒開——早期的都有、後期新增的都沒有，而沒有任何東西會提醒。
- [[lessons/root-component-pins-the-bundle]] — 一個只有多重角色使用者看得到的角色選擇 dialog，把 PrimeNG 整棵 dialog 依賴樹釘在初始 bundle 上，佔 756 kB 中的 140 kB。順帶記錄 angular.json 其實不生效這個會再踩一次的坑。
- [[lessons/shared-git-config-push-default]] — 所有席位 worktree 共用同一份 .git/config；有席位為了推到不同名的上游下了 push.default=upstream，另一席從 origin/main 開的分支追蹤 main，裸 git push 就把 charter 直接推上 main（0c0652ed）。對策是不准改共用 git config、開分支加 --no-track、推送寫全。
- [[lessons/silent-tool-failures]] — 一連串「零輸出／綠燈」其實代表「這個檢查根本沒發生」的實例——工具沒壞、用法也對，它只是回答了另一個問題，而正確答案與錯誤答案在畫面上逐字相同。
- [[lessons/stale-fulltest-lock]] — 全套測試、整組契約、conformance compare 共用一把 mkdir 目錄鎖；持有者在 mkdir 之後、掛上 trap 之前死掉，或機器重開，鎖就永遠留著。對策是鎖裡寫 pid、等的人看到 pid 已死就接手，trap 要包含 INT、TERM、HUP。
- [[lessons/status-table-blind-spot]] — 自動生成的功能區現況表只掃 features/admin/pages，於是家長端 11 個空殼從未出現在任何報告裡 —— 而所有優先順序決策都以那張表為依據。
- [[lessons/storage-leaks-across-spec-files]] — Angular 的 unit-test builder 跑 vitest 用 isolate:false，同一個 worker 的 spec 檔共用 localStorage。#3163 一支 spec 選了分校沒清，CI 上排在它後面的公開申請 spec 14 項紅、本機全綠。現在由全域 setup 每條測試後清 storage；CI 紅本機綠時先懷疑順序外洩。
- [[lessons/submit-busy-flag-finalize]] — 送出鈕的 busy 旗標（sending／saving）在 next 跟 error 各寫一次 set(false)，漏一邊就永遠卡在「送出中」，而 submit() 開頭的守門又擋住重送。2026-10 審核席在 #1673、#1738、#1740、#1741、#1748 連抓五次突變全綠。寫法用 finalize；spec 斷言「失敗 → 按鈕可以再按、再按真的有送」。
- [[lessons/template-handler-false-prevents-default]] — (click)="$event.target === dialog && close()" 點在 dialog 裡面時整句是 false，Angular 把 false 當成 preventDefault —— 對話框裡的 radio 點不下去。DOM 事件的 handler 要嘛呼叫方法、要嘛確保不回 false。
- [[lessons/unpinned-ci-tool-version]] — verify.yml 的 supabase/setup-cli 用 version latest，Supabase CLI 3.0.0 拒收 config.toml 的 [inbucket]，main 的 verify 紅、deploy 被 skip，而 migrate.yml 早就釘在 2.119.0（#2158）；對策是三處 setup-cli 釘同一個版本變數，加 harness 檢查。
- [[lessons/workers-fanout-costs-before-the-db]] — 儀表板一次打 8 支 API，量測發現「完全不碰 DB」的請求在並行 8 條時 TTFB 從 0.46s 惡化到 1.1s（2.4 倍）。Workers 的 per-request 建池模型下，fan-out 的成本在 DB 工作之前就發生了；先量再猜，別一開始就假設是查詢慢。

## Patterns (2)

- [[patterns/dev-setup-two-lockfiles]] — 乾淨 clone 要跑兩次 npm ci（根、apps/api）；缺 apps/api 的依賴（例如 pg）會讓 harness 紅得像程式碼問題，npm run harness 第一步的 deps:check 會直接印出該跑的指令。
- [[patterns/tables-use-responsive-table]] — 表格破版的正解是 responsive-table(欄位收合),不是 overflow 捲動;列印版面與臨時止血除外。

## Rules (8)

- [[rules/attendance-rules]] — 本文件整理 PRD 8.3-8.4，定義出勤模式、系統推算邏輯、人工修改權限與請假處理規則，作為到班/點名模組的核心行為準則。
- [[rules/billing-rules]] — 內部人訪談定案的金流業務規則：三種計費模式（月繳/期繳/堂數制）、金額永遠可人工覆寫（不做折扣引擎）、插班退班共用比例試算、帳單與收款一對多、欠繳只做可見性不做強制。
- [[rules/boolean-controls]] — checkbox（表格列的布林事實／集合選取）、toggle switch（表單裡單一實體的設定欄位）、filter chip（頁面層級的檢視篩選）——依「值活在哪個結構裡」挑控制項，不是憑手感。三處既有落差已修：餐費「收費」toggle 改 checkbox 對齊同列的「訂餐」；費用方案「顯示停用方案」、聯絡簿「只看未簽收」從只換文字的按鈕改成視覺會跟著狀態走的 app-filter-chip。
- [[rules/contact-book-rules]] — 內部人訪談定案：每生每日唯一一則自由文字（不分科目）、班級層級開關（低年級用、國中以上不用）、帶班老師撰寫可共編、家長按鈕簽收（記人與時間）且老師看得到已讀狀態。
- [[rules/enrollment-rules]] — 報名審核、繳費關聯與直接報名規範。2026-08-29 依訪談定案的 billing-rules 對齊：繳費狀態由收款推導（三態）、單一 due_date 無寬限期機制、金額調整是議價不是折扣類型。2026-09-06 新增第 8 節：學生的分校歸屬不隨退班消失。
- [[rules/meal-rules]] — 內部人訪談定案：訂餐與出席解耦（有上課不一定訂餐）、每生每日一筆餐記錄（單價在筆上、收不收費是人工開關）、月底加總開帳單；請假只提示不自動改餐記錄。
- [[rules/session-status-rules]] — sessions.status 在點名制（隨堂）分校由點名提交寫成 completed（#2546），日到班分校不寫；這一頁記錄誰負責寫、哪些程式碼依賴它、「曾發生課堂」怎麼判，以及 #2546 之前零寫入時期的歷史。
- [[rules/student-account-rules]] — 學生帳號 v1（擁有者 2026-12-07 裁）：學生只讀自己的課表、出缺席、成績、聯絡簿與教務日誌；請假、繳費、餐費、報名／試聽／續課申請、聯絡簿簽收都是家長的事。家長端每支 route 必須選 canReadAsFamily 或 isParentRole。通知只收課務異動（含停課），帳單類與公告不發。
- [[rules/teaching-log-rules]] — 訪談最大發現：各科老師的教務日誌（教學紀錄+作業安排）現靠紙本拍照進 LINE 相簿、行政再轉貼到年級群組，粒度錯誤導致沒修課的學生也收到作業；系統應以班級名冊為粒度，日誌發布即自動送達該班家長端＋推播。
- [[rules/single-source-numbers]] — 頁面 hero／標題的數字必須跟下方清單出自同一次 API 回應；API 同時回 summary 與 items 時契約釘 summary＝items 聚合；禁止另打一支 summary 各算各的。
- [[rules/interaction-conventions]] — 對話框主鈕右下、取消在左、Esc 一律能關、危險動作二次確認並講後果；表格列一個主要動作可見、次要收進 ⋯；chip 顏色只代表嚴重度；空狀態三要素；4xx 照實顯示並帶下一步。
- [[rules/ui-wording]] — 全站介面用語的單一真相：同一件事只用一個說法（現況→定案），每列帶設計審查出處（#2621 C-xx）、已在哪張 PR 套用、還沒套的留給哪一席。新增文案前先查這張，不要自己發明第二種叫法。

## Specs (121)

- [[specs/admin/academic/calendar]] — 統一行事曆介面，管理員可瀏覽課堂並直接處理停課、代課、調課。
- [[specs/admin/academic/classes]] — 管理開課班，設定上課時間，產生課堂。
- [[specs/admin/academic/courses]] — /admin/courses 的課程列表 —— 管理員瀏覽與維護課程，是開課班（classes）的上層分類。
- [[specs/admin/calendar]] — 以日曆視圖查看全校課堂，快速進入課堂詳情。
- [[specs/admin/dashboard]] — 管理員首頁，六張卡各回答一個問題並跳到功能的家；經營區用 view_reports 蓋住。
- [[specs/admin/enrollment/application-reminders]] — 申請超過 N 天沒處理、試聽後 N 天還沒報名，提醒分校範圍內有 manage_students 的管理員；天數是機構設定。
- [[specs/admin/enrollment/approve-request]] — 設計稿（#1726，保留類、金額路徑，待裁）。管理員在 /admin/applications 核准家長 App 送的報名申請：一個對話框選計費模式與價目表、看首期試算（可改，改了要寫原因）、繳費期限；送出後在**一個 pg 交易**（withTx，repo 不引入 RPC）裡鎖班、重數名額、建 pending_payment 的報名、開一張帳單一列學費明細（填好月份／期別，月結不會重開）、申請轉 awaiting_payment 並寫 enrollment_id。候補可核准但名額照數、額滿 409 不給硬塞。帳單不加欄位，靠 enrollment_requests.enrollment_id → invoice_items → invoices 連回；家長端申請詳情走 childDb 讀這張帳單與班級分校的帳戶。家長通知沿用既有 invoice_due 提醒、核准當下另發一則要加 enum（待裁）。A6 沒畫管理端核准；家長端待付款詳情照 A6 p-enrollment 全採。
- [[specs/admin/enrollment/enrollment]] — 管理員直接將學生加入開課班（跳過申請流程），適用現場報名、老生加報、特殊例外。
- [[specs/admin/enrollment/enrollment-requests]] — 審核家長提交的報名申請。
- [[specs/admin/enrollment/payment-activation]] — 設計稿（#1778，已裁 2026-10-21；保留類、改既有記收款路徑 → 合併由使用者決定）。核准後報名是 pending_payment、申請是 awaiting_payment，原本沒有任何路徑把它們往前推，而月結只對 active 開單。已裁：記收款同一個交易裡，第一筆收款（含定金）就把這張帳單上的 pending_payment 報名轉 active；帳單繳清時把連到它們的 awaiting_payment 申請轉 completed，並發站內＋推播通知家長（新 notification_kind enrollment_completed，migration 獨立 PR）。退費、作廢不倒轉；行政手動轉 active 也一併完成申請；多報名的帳單照帳單算。記收款路由改走 withTx（順便關掉退費先查淨額再寫的競態）。
- [[specs/admin/enrollment/renewals]] — 查看續課狀態、處理異動申請。
- [[specs/admin/enrollment/trials]] — 管理試聽申請、安排試聽、跟進結果。
- [[specs/admin/finance/cancelled-unmade]] — 停了課、沒排補課的堂，月繳與期繳的學生要決定退錢或不退；誰進得來、列哪些人、買堂數的學生為什麼不在這裡。
- [[specs/admin/finance/class-end]] — 班結束後，財務逐位決定少收或照收、取消一直沒繳的報名、退還訂著的餐
- [[specs/admin/finance/fee-templates]] — 價目表是 org 層的定價（三種計費模式、只給定價不給折扣、停用不刪除），與機構自訂的收費期間同頁兩個分頁管理（三種繳費制說明在對話框、收費期間時間軸）。折扣引擎與班級層級生效期間已於 2026-08-29 訪談否定。
- [[specs/admin/finance/leave-streak-waiver]] — 設計稿（#1732，10-17 已批准）：連續請假滿 N 個上課日（機構設定，預設 3）可不收費，系統只偵測與提醒有財務權限的管理員、不碰計費；以學生為單位、某天每一堂都請假才算、相鄰假單合併；標記讀取時現算，可標「已處理」（延長會重新出現）；一支 migration，拆三單。
- [[specs/admin/finance/meals]] — 每日名單勾選：每生每日一筆餐記錄（單價在筆上、訂了沒、收不收費是人工開關），月底加總未結算的筆數開帳單。餐別維度與逐筆手動輸入金額已於 2026-08-29 訪談否定。
- [[specs/admin/finance/payments]] — 帳單與收款一對多，狀態由累計實收推導（未繳/部分繳/繳清）＋逾期是衍生標記；收現金或轉帳（附憑證圖）、開收據、印收費袋、催繳只做可見性。折扣引擎、強制啟用、六種狀態、分期計畫已於 2026-08-29 訪談否定。
- [[specs/admin/finance/reports]] — 依日期/分校/課程看實收、應收未收、退款；數字一律來自後端聚合端點，不在前端加總分頁明細。
- [[specs/admin/notifications]] — 查看系統通知與課務異動通知。
- [[specs/admin/roles-and-auth]] — 三個角色（admin / teacher / parent）存在 user_roles，細部權限存在 user_roles.permissions。密碼登入已於 2026-08 移除，改為 LINE OAuth + 一次性登入連結。
- [[specs/admin/student-affairs/attendance]] — /admin/attendance 轉址到課堂管理，沒有自己的畫面；出勤在點名面板、學生頁到班格、儀表板查看與修正。這頁留狀態集合與修改權限。
- [[specs/admin/student-affairs/grades]] — 查詢所有學生成績。
- [[specs/admin/student-affairs/leave]] — 建立和查詢請假紀錄。請假由管理員或家長建立，支援事後補請。
- [[specs/admin/student-affairs/parents]] — 管理家長帳號，關聯學生，處理帳號相關操作。
- [[specs/admin/student-affairs/students]] — 查詢、新增與編輯學生基本資料。學生資料有兩種來源： - 公開報名：家長透過報名頁填寫，繳費完成後自動建立 - 管理員手動新增：管理員直接在後台建立，適用於內部人員子女入學、現場報名等情境
- [[specs/admin/system/campus-classrooms]] — 設計稿（#1314 SE3，保留類、要 migration；10-21 已裁）。照 A6 settings.html#campuses：分校 ⋮ 的「教室」對話框（列出教室、新增：名稱、容納人數、設備選填）、列上「N 間教室／還沒有教室」、分校表單加狀態與出勤模式。schema 只缺教室：新表 classrooms（分校底下，名稱分校內唯一、容量選填、設備選填）。帳戶**已存在**（campuses.payment_info，#1073 使用者裁一個多行欄位）—— A6 畫成「收款銀行＋帳號」兩欄，使用者裁不拆、維持一欄，登記 A6 偏離（舊有新無：多帳戶、LINE Pay、現金時段會寫不進去）。狀態、出勤模式 API 早已收，只差表單。A6 在班級時段也用教室（class.html、courses.html），同一支 migration 先加 schedules.classroom_id（可空、SET NULL）、UI 另開單（計畫席裁）。
- [[specs/admin/system/campuses]] — 管理分校資訊與教室。
- [[specs/admin/system/grade-promotion]] — 新學年把在讀學生的年級一次往上升（含預覽、高三畢業停用、30 天內可復原），設定在「一般」分頁的學年升級段。
- [[specs/admin/system/school-calendar]] — 各校的開學、休業式、寒暑假、補課、停課，手填，只給排課看。資料表 school_calendar_events 只存日期區間、不存學年學期（疊在機構的「期」裡，不是第二條學期軸）。學校設定頁每校一個「整學期視圖」（期選範圍、一張表、可同時加到多校），產生課堂的預覽清單逐天標出這班學生的學校行事曆，只標示不自動排除。A6 沒有畫這個功能。
- [[specs/admin/system/settings]] — 全域系統參數設定。
- [[specs/admin/system/staff]] — 管理管理員、老師帳號。
- [[specs/BRAINSTORM_PROMPT]] — 你是一位資深的教育科技架構師與產品經理，專精於補習班（課後輔導）ERP 系統的設計。 你的目標是分析「Clessia」(學程管家) 目前的系統設計，並提出一套完整的 functional specification (功能規格) 結構。
- [[specs/parent/add-course]] — 瀏覽並加選新課程（以課程探索為中心）。
- [[specs/parent/applications]] — 家長端「報名」「試聽」「加選」三頁目前是空殼（#1727）。照 A6 p-enrollment／p-trial／p-add-course 全採：報名、試聽兩頁各有「新增申請／申請紀錄」分頁，加選頁是課程卡片探索、送出走報名申請。後端 API 大多已在（enrollment-requests、trial-requests、catalog），缺的是目錄的「已在班上／撞時間」、繳費週期與試聽日期欄、待付款的帳單，以及家長送出後通知分校管理員（#1731）。計畫席 10-19 依「A6 全採、操作體驗優先」裁定 Q1–Q8（Q4 待使用者，暫照建議）。
- [[specs/parent/attendance]] — 查看孩子的到班歷史。
- [[specs/parent/dashboard]] — 家長首頁，快速掌握孩子今日狀況。
- [[specs/parent/enrollment]] — 已有帳號的家長為孩子加報課程、查看申請狀態。
- [[specs/parent/grades]] — 查看孩子的考試成績。
- [[specs/parent/leave]] — 設計稿（#1695，10-17 已批准）：家長在到班紀錄頁幫孩子請假（照 A6，時間區間、只能請還沒開始的課、沒有課就擋），/api/me/leaves 與管理端共用建立核心，通知管理員（leave_received）與任課老師。
- [[specs/parent/meals]] — 查看孩子的餐費紀錄。
- [[specs/parent/notifications]] — 查看課務異動通知。
- [[specs/parent/payments]] — 查看繳費單和繳費紀錄。
- [[specs/parent/renewal]] — 預覽即將自動續課的內容，申請異動。
- [[specs/parent/schedule]] — 查看孩子的課表和課堂詳情。
- [[specs/parent/trial]] — 已有帳號的家長為孩子申請試聽其他課程。
- [[specs/public/application-forms-a6]] — 已實作上線（#1637；#1665 10-22 結案）：公開試聽／報名表單照 A6；補關係欄、機器人驗證預設 ALTCHA（可切換 Turnstile）、班級公開旗標、所有人員可設暱稱（對外只露任課老師）、申請保存 6 個月；保留裁定與不做的項目。
- [[specs/public/enrollment]] — 新家長為孩子提交報名申請。
- [[specs/public/login]] — 一顆「使用 LINE 登入」按鈕。這個系統沒有密碼——首次進入靠管理員發出的一次性連結，綁定 LINE 之後才走這一頁。
- [[specs/public/qr-checkin]] — 學生掃碼完成當日到班登記。
- [[specs/public/trial]] — 新家長為孩子申請課程試聽。
- [[specs/README]] — 本目錄包含 Clessia（學程管家）系統所有頁面的功能規格摘要。
- [[specs/sitemap/_shared/announcement-inbox]] — 通知中心的本體：未讀計數、全部標為已讀、逐則展開；展開會順帶把該則標成已讀（寫入）。
- [[specs/sitemap/_shared/attendance-roster-panel]] — AttendanceRosterPanelComponent 的 UI 地圖：三個頁面開得到，逐生出席／缺席與整批出席；副標的時段依呼叫端而異。
- [[specs/sitemap/_shared/audit-log-dialog]] — AuditLogDialogComponent 的 UI 地圖：唯讀操作紀錄表，由呼叫端指定要看哪些資源類型。
- [[specs/sitemap/_shared/confirm-dialog]] — ConfirmDialogComponent 的 UI 地圖：訊息 + 取消/確認兩顆鈕，另有一種「必填原因」型態。
- [[specs/sitemap/_shared/contact-book-entry-dialog]] — ContactBookEntryDialogComponent 的 UI 地圖：管理端與老師端各開一次，而兩邊傳的 data 形狀不同。
- [[specs/sitemap/_shared/mobile-subtraction]] — 管理端手機功能減法：24 頁 121 項逐一判留／折／砍＋信心＋依據；高信心才砍、低信心一律折；整頁候選的導覽不收、頁內動作照表折。手機上哪個動作出現在哪裡以這頁為準。
- [[specs/sitemap/_shared/parent-child-switcher]] — 家長端橘色頁首上的孩子徽章與切換下拉；三種形態（可切換／靜態／讀取失敗）由 ChildScopeService 決定。
- [[specs/sitemap/_shared/permission-matrix]] — 九個細部權限各自改變什麼 —— 側欄、進得去哪些頁、頁內按鈕、資料範圍；以及前端只擋四條路由這件事。
- [[specs/sitemap/_shared/public-shell]] — 六個公開頁共用的外框：橘色品牌面（字標、標語、流場動畫、四條輕量連結、版權）+ 白色主面。
- [[specs/sitemap/_shared/shell-layout]] — 三個角色共用的外框：左側選單與右上角色徽章；選單項目依角色與 permissions 動態產生。640px 以下換成底欄 + 「更多」面板。
- [[specs/sitemap/_shared/student-form-dialog]] — StudentFormDialogComponent 的 UI 地圖：新增與編輯共用一支，而三個開啟點傳的 data 不同、欄位也不同。
- [[specs/sitemap/_shared/subject-manager]] — SubjectManagerComponent 的 UI 地圖：科目清單、行內改名、被引用時刪不掉。同一支元件在設定頁是內嵌區塊、在兩支表單裡是對話框。
- [[specs/sitemap/admin/attendance]] — /admin/attendance 沒有畫面 —— 它是轉址到 /admin/sessions；那支接不到的同名元件已於 #698 刪除。
- [[specs/sitemap/admin/cancelled-unmade]] — /admin/cancelled-unmade 的 UI 地圖：要決定的停課清單、選處理方式、退錢、不退四步，與改選、名單、批次填金額三種對話框。
- [[specs/sitemap/admin/changes]] — /admin/changes 的實際 UI 地圖：調課／代課／停課的唯讀紀錄表，三個篩選器、零寫入動作。
- [[specs/sitemap/admin/contact-book]] — /admin/contact-book 的實際 UI 地圖：缺漏名單、三個篩選、聯絡簿列表與編輯對話框；預設區間下整頁是空的。
- [[specs/sitemap/admin/courses]] — /admin/courses 的實際 UI 地圖：課程分組清單、分校頁籤、每個課程與班級各自的動作與五支對話框。
- [[specs/sitemap/admin/courses-courseId-classes-classId]] — 班級詳情的實際 UI 地圖：學生名單與課表兩個分頁、每位學生的三項動作、必填原因的確認對話框。
- [[specs/sitemap/admin/dashboard]] — /admin/dashboard 的實際 UI 地圖：作業台式儀表板，待處理卡片、今日課表（可直接開點名）、現況數字。
- [[specs/sitemap/admin/enrollments]] — /admin/enrollments 的實際 UI 地圖：三個篩選、一張唯讀表格，而整頁最主要的互動是取樣器漏掉的那 12 列。
- [[specs/sitemap/admin/fee-templates]] — /admin/fee-templates 的實際 UI 地圖：一頁兩個實體（價目表、收費期間），各自一張表與一支表單對話框。
- [[specs/sitemap/admin/grades]] — /admin/grades 沒有自己的畫面 —— 它是有子路由的外殼，預設轉到考試管理。
- [[specs/sitemap/admin/grades-exams]] — /admin/grades/exams 的實際 UI 地圖：補習班考試與學校考試合併清單、兩條待辦橫幅、每場考試四項動作。
- [[specs/sitemap/admin/grades-exams-type-id-scores]] — 成績登錄的實際 UI 地圖：逐生輸入的表格，考試已結束時整頁唯讀，離開前有未存變更攔截。
- [[specs/sitemap/admin/grades-overview]] — /admin/grades/overview 是一張兩選一的入口頁：學生視角與班級視角，整頁只有兩個互動元素。
- [[specs/sitemap/admin/grades-overview-class]] — 成績總覽的班級視角：依課程分組的班級清單，點一班開考試統計對話框。
- [[specs/sitemap/admin/grades-overview-student]] — 成績總覽的學生視角：可篩選的學生清單，點一位開成績明細對話框。
- [[specs/sitemap/admin/index]] — /admin 沒有自己的畫面 —— 它是一條明式 redirect 到儀表板，而那條 redirect 是 children 的最後一筆。
- [[specs/sitemap/admin/leave]] — /admin/leave 的實際 UI 地圖：兩個篩選、請假表格、每列一顆取消鈕，三支對話框（含兩套不同的對話框系統）。
- [[specs/sitemap/admin/meals]] — /admin/meals 的實際 UI 地圖：當日名單（可編輯）與區間查詢（唯讀）兩種模式，一支月結對話框。
- [[specs/sitemap/admin/me]] — 個人設定（頭像選單進來，三個身分共用）：帳號、登入方式、慣用手、預設分校（管理員）、預設孩子與通知（家長／學生）；這頁是三條路徑的主規格。
- [[specs/sitemap/admin/notifications]] — /admin/notifications 的實際 UI 地圖：發布表單（4 個欄位）與已發布清單；副標還停在「只能發給老師」的舊世界。
- [[specs/sitemap/admin/parents]] — /admin/parents 的實際 UI 地圖：家長表格、七項列動作選單（依帳號狀態而異）與五支對話框，含一支開了關不掉的。
- [[specs/sitemap/admin/payments]] — /admin/payments 的實際 UI 地圖：帳單清單、催繳三選一篩選、待開帳提示，以及四支對話框（含一支會再疊一層）。
- [[specs/sitemap/admin/reports]] — /admin/reports 的實際 UI 地圖：一條開帳流向帶、一句現金註腳、一張三選一的分組統計表。沒有任何對話框。
- [[specs/sitemap/admin/sessions]] — /admin/sessions 的實際 UI 地圖：課堂清單、批次操作、每列的六項動作選單，以及七支對話框。
- [[specs/sitemap/admin/sessions-week]] — /admin/sessions/week 週總覽（12-05 從課表的日／週切換獨立成頁，桌機限定）：七欄每天一欄、‹ 本週 › 換週、欄頭「看這天 →」進課表；篩選、批次處理、⋯ 與課表共用，篩選靠網址 query 兩頁帶著走。
- [[specs/sitemap/admin/settings]] — /admin/settings 是一個 tab 殼 —— 它自己不畫內容，只提供四個 tab 與 router-outlet，並把裸網址 redirect 到「分校」。
- [[specs/sitemap/admin/settings-campuses]] — 系統設定的「分校」tab：分校清單、三個統計數字、每列三項動作，兩支對話框。
- [[specs/sitemap/admin/settings-general]] — 系統設定的「一般」tab 的盤點紀錄（09-12）。⚠️ 出勤紀錄模式 12-05 已拿掉（點名方式只在分校），下文是當時的觀察。
- [[specs/sitemap/admin/settings-schools]] — 系統設定的「學校」tab：學生就讀學校的清單、每列改名與刪除，刪除被學生數擋住時只出 toast 不開對話框。
- [[specs/sitemap/admin/settings-subjects]] — 系統設定的「科目」tab：整頁只有一個標題和一個共用的科目管理元件。
- [[specs/sitemap/admin/staff]] — /admin/staff 的實際 UI 地圖：管理員與老師帳號清單、四個篩選、每列五項動作，四支對話框（其中一支關不掉）。
- [[specs/sitemap/admin/students]] — /admin/students 的實際 UI 地圖：橘帶錨點、三個篩選、學生表格與列動作選單，兩支對話框。
- [[specs/sitemap/admin/students-id]] — /admin/students/:id 的實際 UI 地圖：五個區塊（兩個標「開發中」）、在籍班級的條件式計費鈕與三支對話框。
- [[specs/sitemap/parent/add-course]] — /parent/add-course 的實際 UI 地圖：目前是 EmptyState 佔位頁，<main> 內零互動元素。
- [[specs/sitemap/parent/attendance]] — /parent/attendance 的實際 UI 地圖：家長端到班紀錄，孩子切換器、三種期間、逐日清單、可展開的出勤列。
- [[specs/sitemap/parent/dashboard]] — /parent/dashboard 的實際 UI 地圖：橘色頁首 + 孩子切換器，本文目前是「更多內容還在準備中」的佔位空狀態。
- [[specs/sitemap/parent/enrollment]] — /parent/enrollment 的實際 UI 地圖：目前是 EmptyState 佔位頁，<main> 內零互動元素。
- [[specs/sitemap/parent/grades]] — /parent/grades 的實際 UI 地圖：科目下拉 + 四段期間切換 + 依科目分組的成績清單；含一支切換孩子後篩選器殘留的缺陷。
- [[specs/sitemap/parent/index]] — /parent 本身沒有畫面，它是一條轉址：直接打開會落在 /parent/dashboard。
- [[specs/sitemap/parent/meals]] — /parent/meals 的實際 UI 地圖：目前是 EmptyState 佔位頁，<main> 內零互動元素。
- [[specs/sitemap/parent/me]] — /parent/me 個人設定 —— 跟 /admin/me 同一個元件，只差哪幾段出現；完整規格看 admin/me。
- [[specs/sitemap/parent/notifications]] — /parent/notifications 的實際 UI 地圖：一行薄殼，內容全部是共用的公告收件匣元件。
- [[specs/sitemap/parent/payments]] — /parent/payments 的實際 UI 地圖：待付款／已付款兩段清單、頁首待繳金額錨點、帳單明細抽屜。
- [[specs/sitemap/parent/renewal]] — /parent/renewal 的實際 UI 地圖：目前是 EmptyState 佔位頁，<main> 內零互動元素。
- [[specs/sitemap/parent/schedule]] — /parent/schedule 的實際 UI 地圖：目前是 EmptyState 佔位頁，<main> 內零互動元素。
- [[specs/sitemap/parent/trial]] — /parent/trial 的實際 UI 地圖：目前是 EmptyState 佔位頁，<main> 內零互動元素。
- [[specs/sitemap/public/enrollment]] — /enrollment 的實際 UI 地圖：公開我要報名表單（application-form 元件，kind=enrollment），欄位與文案照 A6，細節不在這裡抄，見 specs/public/application-forms-a6。
- [[specs/sitemap/public/join]] — /join 是一次性登入連結的落點（QR 指這裡）：一般瀏覽器立刻導去兌換；LINE 內建瀏覽器蓋一張「即將轉至系統瀏覽器」＋「繼續」的卡，不進分頁列。
- [[specs/sitemap/public/link-line]] — /link-line 的實際 UI 地圖：一次性連結兌換後的落地頁，兩顆按鈕（綁定 LINE / 稍後再說）。需要登入。
- [[specs/sitemap/public/login]] — /login 的實際 UI 地圖：只有一顆 LINE 登入鍵，加上三種由網址參數驅動的條件式元素（錯誤提示、報名連結、重試）。
- [[specs/sitemap/public/qr-checkin]] — /qr-checkin 的實際 UI 地圖：目前是純佔位殼，<main> 內零互動元素，沒有相機也沒有掃碼器。
- [[specs/sitemap/public/select-role]] — /select-role 的實際 UI 地圖：一個薄殼路由，長相在彈窗裡；單一角色會直接轉走、零角色只留一句說明。
- [[specs/sitemap/public/trial]] — /trial 的實際 UI 地圖：公開試聽申請表單（application-form 元件，kind=trial），欄位與文案照 A6，細節不在這裡抄，見 specs/public/application-forms-a6。
- [[specs/sitemap/README]] — 怎麼畫一頁 UI 地圖、怎麼用瀏覽器兩向比對驗證它，以及十二個會讓驗證靜靜失效的坑。
- [[specs/sitemap/teacher/dashboard]] — 這一頁已經被刪掉了；路由留著把舊書籤導到課表。元件檔案不存在，不是孤兒程式碼。
- [[specs/sitemap/teacher/index]] — /teacher 沒有畫面 —— 它是 roleGuard 底下的一個容器，pathMatch full 直接 redirect 到課表。
- [[specs/sitemap/teacher/me]] — /teacher/me 個人設定 —— 跟 /admin/me 同一個元件，只差哪幾段出現；完整規格看 admin/me。
- [[specs/sitemap/teacher/notifications]] — 老師端通知中心：整頁就是共用的公告收件匣，只換一個標題。
- [[specs/sitemap/teacher/schedule]] — 老師端的主畫面：橘帶錨點、週條、一日一屏的水平軌道，每堂課依狀態長出點名／日誌／聯絡簿三種入口。
- [[specs/sitemap/teacher/students]] — 老師任課班級的在籍學生，依班級分組。整頁只有兩個互動元素，學生列不可按。
- [[specs/teacher/assessments]] — 建立考試事件、輸入成績。
- [[specs/teacher/attendance]] — 查看和修改當天課堂的出勤狀態。
- [[specs/teacher/dashboard]] — 老師首頁，快速掌握今日課程與待處理事項。
- [[specs/teacher/notifications]] — 查看課務異動通知。
- [[specs/teacher/schedule]] — 查看自己任課的課堂，進入課堂詳情。
- [[specs/teacher/students]] — 查看自己任課班級的學生名單。

## Sources (1)

- [[summaries/interview-insider-2026-08-29]] — 目標補習班內部員工的一手訪談（20 題，透過使用者當傳聲筒），P1 資料模型的主要輸入。

---

**Total: 233 pages**
