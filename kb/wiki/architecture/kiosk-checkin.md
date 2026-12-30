---
title: 到班掃碼機台：登入後的掃碼頁＋機台身分（kiosk 角色）
summary: 使用者裁 #1127：掃碼頁搬到登入後、不做免登入端點。機台身分用新角色 kiosk（user_roles 列舉加值），不用「零權限 admin」—— ADMIN_ONLY 的掛載多半只擋寫，零權限 admin 讀得到學生／家長名冊，機台放在門口等於公開名冊。kiosk 綁單一分校（staff_campuses），只掛得進 POST /api/daily-checkins 與掃碼頁要的那幾支窄讀；分校強制取帳號的、不吃 body。帳號由有 manage_staff 的管理員在人員頁建立，用既有的一次性登入連結 QR 在平板上登入。行政人員也可從管理端開同一頁。公開入口拿掉、/qr-checkin 轉登入。
category: architecture
status: draft
updated: 2026-12-29
tags: [architecture, attendance, authorization, kiosk, migration]
---

# 到班掃碼機台（#1127）

> 使用者裁（10-03 15:4x）：掃碼機不該放在任何人都進得來的公開入口頁；掃碼端點與頁面改成需要登入
> （分校的機台帳號，或行政人員登入後開啟的到班打卡頁），**不做免登入端點**。公開頁的入口拿掉或導向登入。

## 現況（查過的）

- `/qr-checkin` 是 11 行的空殼（`features/public/pages/qr-checkin`，畫面只有「開發中」）。**掃描器本身從來沒有做過。**
- `POST /api/daily-checkins` 掛在 `ADMIN_ONLY`＋`write: 'basic_operations'`（`index.ts`），body 吃 `studentId`／`campusId?`／`checkinDate`。
- 學生**沒有任何 QR 卡**：全 repo 的 QR 只有登入連結（`login-link-dialog`）。規格沒說 QR 裡裝什麼。
  （10-03 當時的現況；後來 #1127 B 做了到班卡，#1100 #42 再換成可作廢的代碼，見文末兩節。）
- 登入只有 LINE OAuth＋一次性登入連結（`login-links/mint.ts`，管理端畫 QR）；沒有密碼。
- 角色列舉 `user_role` = admin / teacher / parent（`20260208165500_refactor_roles.sql`）。

## 決策（待批准）

### 1. 機台身分＝新角色 `kiosk`，不是「沒有權限的 admin」 ⚖️ 要裁

`index.ts` 的掛載大多是 `ADMIN_ONLY, { write: '…' }` —— **只擋寫、不擋讀**（`/api/students`、`/api/parents`、
`/api/enrollments`、`/api/staff` 都是）。一個零權限的 admin 帳號讀得到全機構的學生與家長名冊；
機台是放在門口、誰都摸得到的平板，等於把名冊公開。

新角色是 **fail-closed**：現有每一支掛載的角色清單都不含 `kiosk`，所以它什麼都讀不到，
要開的才一支一支加。

- migration：`ALTER TYPE public.user_role ADD VALUE 'kiosk'`（保留類）。
- 機台帳號**綁一個分校**：沿用 `staff_campuses`（`campusScope` 已經從它來）。建帳號時必選一個分校。

### 2. 授權範圍

| 端點                                 | kiosk   | 說明                                                                                         |
| ------------------------------------ | ------- | -------------------------------------------------------------------------------------------- |
| `POST /api/daily-checkins`           | ✅      | `campusId` **強制取帳號的分校**，body 給別的回 403；`checkinDate` 強制台北今天（機台不補登） |
| 掃碼後的確認畫面（學生名、今日課堂） | ✅ 窄讀 | **只回剛打卡的那一位**的名字與當天課堂，放在 POST 的回應裡，不另開讀端點                     |
| 其他一切                             | ❌      | 角色清單不含 kiosk                                                                           |

行政人員走同一支 POST（現行 `basic_operations` 不變）。

### 3. 帳號怎麼開

人員管理頁（要 `manage_staff`）加「新增掃碼機台」：名稱＋分校 →
`admin.createUser`（佔位 email，同家長的 `@phone.internal` 作法）＋ `user_roles(kiosk)` ＋ `staff_campuses` →
直接畫一次性登入連結的 QR（複用 `login-link-dialog`）。平板掃 QR 就登入。
停用＝把帳號 status 改掉（既有的停用路徑），session 跟著失效。

### 4. 前端

- 新 feature `features/kiosk/`：`/kiosk/checkin`，`roleGuard(['kiosk'])`，全螢幕、無選單（kiosk 走 ShellLayout 的極簡模式或不掛殼 ⚖️ 實作時看殼的條件）。
- 管理端 `/admin/checkin` 開同一個頁面元件 → 元件要放 `shared/`（c5：feature 不互相 import）。
- `/qr-checkin` 公開路由刪掉，改成導向 `/login`；公開入口頁的連結拿掉。

### 5. 掃描器與學生 QR 卡 ⚖️ 要裁（範圍）

這兩件**從來沒有**，而且比上面的授權工作大：

- 學生 QR 裝什麼：我的傾向是**學生 id 本身**（UUID v4，不可猜；被拍照冒打卡的代價是出勤錯一天，人工可改）。
  要更嚴就要加可撤銷的卡片 token（多一張表、補發流程）。**#1100 #42 已改走這條**（見「可作廢的到班卡代碼」）。
- 卡誰發：管理端學生頁「列印到班卡」。
- 掃描器：相機權限、解碼（要選套件，先查已安裝依賴）、離線錯誤。

**建議切法**：本單（保留類）只做 1–4 ＋ 手動輸入學號的退路（機台上先能用）；
「學生 QR 卡＋相機掃描器」另開一單（非保留類）。

## API 契約（已實作）

- **建機台帳號**：`POST /api/staff`，body `{ displayName, campusIds: [一個], roles: ['kiosk'] }`。
  不收 email（系統給 `kiosk-<uuid>@<PLACEHOLDER_EMAIL_DOMAIN>`）、不收 permissions／subjectIds，
  違反回 400 `INVALID_KIOSK`。門檻是 `manage_staff`（mount）：kiosk 發不出任何權限，**不走 `manage_roles`**。
  回應照舊帶 `loginUrl`（一次性登入連結）。
- **改機台**：`PUT /api/staff/:id` 只能改名稱、狀態、換成另一個分校；改角色／權限／科目、綁兩校回 400 `INVALID_KIOSK`。
  停用走既有的 deactivate。
- **重鑄登入 QR**：`POST /api/login-links` 對 kiosk 要 `manage_staff`，分校範圍＝它綁的分校（`login-links/permission.ts`、`scope.ts`）。
- **`/api/me`（#2705）**：機台要讀自己的身分才進得了掃碼頁，所以掛載放行 kiosk（`ME_ROLES`，不動 `ANY_ROLE`）；route 內純 kiosk 只放行 `GET /`，
  PATCH 與家長那串子路徑一律 403，回應只有身分與分校（email／phone／birthday／nickname 一律 null）。
- **人員列表**：kiosk 列的 `roles` 是 `['kiosk']`，可用 `?role=kiosk` 篩。
- **打卡確認資訊**：`POST /api/daily-checkins` 回應多 `student: { name }` 與
  `todaySessions: [{ sessionId, className, startTime, endTime }]` —— 當天有在籍、沒停課的課堂，依開始時間排序，
  分校條件與寫出勤同一組。讀 `sessions` 不讀 `events`（events 是讀取時才補建的）。兩種出勤模式都回。
  另帶 `alreadyCheckedIn`（**同校**重掃，`checkedInAt` 是第一次那筆；在別校刷過再來這一校是新的一筆，
  不算重掃 —— 一人一校一天一筆，12-06）、`attendanceMode`；每堂帶 `onLeave`
  （`leaveCoversSession`，跟點名名單同一個判準）與 `attendance`（**寫完之後讀回的實際紀錄**，沒有就是 null）。
  畫面照實際紀錄講「已記出席／請假／等老師點名／已下課，不記出席」，不猜這次寫了什麼。

## 相機掃描（已實作，#1127 A）

使用者裁：**門口平板不限類型**。`shared/components/checkin-station/qr-camera.ts`：

- **解碼器**：`BarcodeDetector` 存在**且** `getSupportedFormats()` 含 `qr_code` → 原生（Android／ChromeOS）；
  否則 `await import('jsqr')`（iPad Safari）—— 獨立 lazy chunk（約 27 kB 傳輸），只有後備裝置下載。
  只看類別在不在會選錯：有些 Chromium 有類別、格式清單是空的。
- **為什麼是 `jsqr`**：既有的 `angularx-qrcode`／`qrcode` 只產生不解碼；`jsqr` 零依賴、純 JS、不碰網路（離線可解）。
  `barcode-detector` polyfill 要 3.8 MB 的 zxing-wasm，且 wasm 預設從 CDN 抓（離線與自架 c12 都有問題）。比較表在 #1127 留言。
- **迴圈**：每 250ms 解一格（不是每個 frame —— 平板整天開著）；掃到走既有的 `submit`（跟掃碼槍、手打同一條路）；
  大視窗在、前一筆還在送都照樣解（#3591）；同一張卡**每張各記最後看到的時間**，離開鏡頭 3 秒內再看到不算新的一次（拿著不動、兩張同時在鏡頭前都不會一直跳）；`visibilitychange` 隱藏時關鏡頭、回來再開。
- **前後鏡頭**（#3591）：門口立架用前鏡頭（螢幕朝學生）、拿在手上用後鏡頭；切換存在這台的 localStorage。前鏡頭只翻 `<video>` 畫面（像鏡子），解碼讀的影像不翻。
- **狀態**：掃描中／鏡頭被拒（`NotAllowedError`，步驟說明＋重新要求權限）／沒有相機（`NotFoundError`、非 HTTPS 沒有 `mediaDevices`）。
  離線沿用打卡失敗的 `offline` 結果。卡號欄一直都在（掃碼槍、沒相機的退路）。
- **開不開**：機台 `<app-checkin-station camera="auto">` 一進頁就開；管理端預設 `manual`，給「開啟相機」鈕（計畫席裁：桌機一進頁就跳權限詢問很擾人）。
- **測試的坑**：Angular 的 unit-test builder 會把本地模組打包進 spec，`vi.mock('./qr-camera')` **換不到**（實測拿到的是真的解碼器）；
  解碼器因此走 DI token `QR_DECODER_FACTORY`。外部套件（`jsqr`）的 `vi.mock` 換得到。
- **iPad Safari 真機**要人工驗（jsdom 沒有鏡頭）；`qr-roundtrip.spec.ts` 守的是「`qrcode` 產生 → `jsqr` 讀回」格式對得上。

## 連續刷：一大群人排隊（#3591，擁有者 2026-12-29 定案）

- **送出不鎖**：每刷一張立刻列進「剛剛到的」（`卡號 …末四碼`、記錄中），不等前一筆回來；卡號欄一直能打（掃碼槍連刷不漏字）。
  卡上只有卡號，名字要 API 回來才知道，所以**送到了才跳大視窗**——先跳名字的話，沒記到時就說錯話。
- **回來的順序可能顛倒**：只有比畫面上那位**晚刷**的結果才換掉視窗；早刷的晚回來只更新清單那一列。
- **大視窗蓋在清單區、不蓋鏡頭**：每秒一個人時視窗幾乎一直在，蓋住鏡頭就沒人對得準框。到了 2 秒、要學生去做事的（請假、辦手續、今天沒課、卡有問題、沒網路）5 秒、日期不對與已登出不消失（後面每個人都會失敗）。
- **沒記到的不會靜靜消失**：只有沒網路、伺服器錯（`retry`）進紅條，不佔五位；同一張後來刷成功自動拿掉，櫃台按「知道了」收掉。卡讀不到、作廢這類再刷也沒用，照一般一列。
- **聲音**：WebAudio 合成（成功一聲、失敗兩聲），不另載音檔。iPhone／iPad 要有人碰過畫面才出聲：`AudioContext` 沒在跑時上面出一條「沒有聲音？點一下畫面」，不擋刷卡。
- **游標**：自動放進卡號欄時 `inputmode="none"`（iPad 螢幕鍵盤不會跳出來蓋掉半個畫面），學生自己點欄位才叫出鍵盤。

## 到班卡（已實作，#1127 B）

`features/admin/pages/students/checkin-cards.ts`：

- **卡上只有**補習班名、學生名、QR（內容＝學生 id）—— 卡會被帶來帶去，不放電話、生日。沒有「短碼」：卡號欄只吃學生 id，
  短碼沒有消費端（沒帶卡走「找櫃台登記」）。
- 信用卡尺寸 85.6×54mm、A4 直式 2×5＝一頁 10 張、虛線裁切；QR 用 `qrcode.toDataURL`（M 級容錯）產生 `<img>` ——
  canvas 的內容不會跟著 `importNode` 搬過去。
- 入口：學生列表的列選單「列印到班卡」（一位）＋工具列「到班卡」鈕（**符合篩選的全部**，#2621 C-10：原本是「本頁」，
  每頁固定 20 位，一個年級幾十人時只印前 20 位而畫面不說）。**不做勾選**：開學一次發一個年級的做法是篩年級再印。門檻 `manage_students`。
- 印法照收費單：**開乾淨的新視窗印**、名字只進 `textContent`；**視窗在點擊同一個 tick 開**（QR 非同步產生，等完再開會被擋彈出視窗），
  所以補習班名在頁面 `ngOnInit` 預載。
- `qrcode` 沒附型別：`apps/web/src/qrcode.d.ts` 只宣告用到的 `create`／`toDataURL`。

## 可作廢的到班卡代碼（#1100 #42）

上一節的 QR＝學生 id **作廢不了**：拍照、遺失的卡永遠有效。改成一張卡一個隨機代碼
（schema `20261023034347_checkin_cards.sql`；設計與計畫席 10-23／10-28 裁定在 #1100）。

- **代碼**：`CK1-`＋16 位 Crockford base32（80 bit，`crypto.getRandomValues`）。DB 存不分組的正規形式，
  卡面印 `CK1-XXXX-XXXX-XXXX-XXXX` 可手打；`normalizeCardCode` 收小寫、連字號、I/L→1、O→0。
- **API**（`routes/checkin-cards.ts`，SQL 在 `lib/checkin-cards.ts`，走 pg 池）：
  - `POST /print { studentIds }`：有有效卡就**重印同一張**（不換碼），沒有就開卡。批次的分校範圍一句 SQL 判完 ——
    逐位 `studentWriteScope` 每位兩個 subrequest，一頁 20 位就撞 Workers 的 50 上限。
  - `POST /{studentId}/reissue { reason }`：作廢舊卡＋開新卡同一交易；`/revoke { reason }` 只作廢。
  - `GET /students/{studentId}`：目前的有效卡（**只回後 4 碼**，完整碼只在印卡時出現）、印過新卡沒。
  - 三支寫入都寫稽核（掛 `resourceType: 'student'`，不為卡片另開 CHECK 值）。稽核**不記代碼**（代碼就是憑證）。
- **權限**（計畫席 10-28）：重印 `basic_operations`；**新開、補發、作廢 `manage_students`**（等於發放／收回身分憑證）。
  只有 `basic_operations` 的人印到沒卡的學生 → 整批 403 `NEEDS_MANAGE_STUDENTS`。上線後第一次全校發卡由有
  `manage_students` 的管理員做；批次發卡另開單。
- **一人一張有效卡**：部分唯一索引＋交易裡 `FOR UPDATE` 鎖學生列（同一位的印卡／補發／作廢排隊）。
  **卡片 org＝學生 org 沒有 DB 約束**，由 `lockStudents` 的 `org_id = $1` 守（契約測試 `checkin-cards.contract.ts`）。
- **打卡**：`POST /api/daily-checkins` 的 `cardCode` 與 `studentId` 二擇一。代碼查不到 404 `CARD_NOT_FOUND`、
  作廢 409 `CARD_REVOKED`，查到後接回原本的流程（分校、日期、寫入同一條）。**`studentId` 只給行政在名單上選人（`manual`）**
  —— 儀表板「勾到班」走這條，所以 schema 不能拿掉它。
- **舊卡（QR＝學生 id）已停用**（#2053，12-01；10-28 上線起 30 天過渡期已過）：掃碼（機台或 `source=scan`）帶 `studentId`、
  或 `cardCode` 給的是 UUID（舊 QR 被當代碼送進來），一律 409 `LEGACY_CARD`「舊版卡片已停用，請找櫃台發新卡」。
  後者不回 404，是因為過渡期剛結束時拿舊卡的學生最多，他們要看到「去換卡」而不是「認不得」。**舊卡判斷只在 API 一處**，
  web 不做本地分流。
- **web**：`checkin-station` 掃到什麼都送 `cardCode`，`CARD_REVOKED`／`LEGACY_CARD` 各有文案。
  印卡（`students/checkin-cards.ts`）收「之後才會有的卡」：**先在點擊的 tick 開視窗，再等 API 發碼**，失敗就關掉空視窗。
  卡面多印分組代碼。學生列表的印卡入口 `basic_operations` 或 `manage_students` 任一可見（新開由後端擋）；
  學生詳情頁「⋯」有補發（填理由 → 補發 → 直接印新卡；視窗被擋就不呼叫 API，卡不會換掉）與作廢。
  「基本資料」顯示現況（`basic_operations` 或 `manage_students`）：末四碼＋發卡日／還沒有卡（舊卡已作廢）／還沒有卡／不用到班卡的原因（見下）。
- **批次發卡（#2053）**：學生列表篩選「卡片：還沒有卡」（`withoutCard=true`，沒有有效卡＝舊卡、從沒發過、作廢沒補發），
  按「顯示 N 位」那行的「為這 N 位還沒有卡的學生發卡並列印」（或工具列「到班卡」）。確認框先開、邊抓名單（同一組篩選、每頁 100 抓齊）邊寫
  「正在整理名單…」，抓齊前就能取消；抓齊後寫幾位新開、幾位重印，超過 200 張建議先縮小篩選（#2621 C-10／C-11）。只有 `basic_operations`
  的人略過沒卡的、只重印有卡的。篩選是 embed 反連接，條件全在 DB；PostgREST 聚合不吃 embed 過濾，所以這個篩選開著時
  年級章節改成每級一支 HEAD count（+12 subrequest，最壞情況 26，`students-subrequest-budget.spec.ts` 守 ≤45）。
- **發了沒印成**（#2267）：發卡交易 COMMIT 後才開列印視窗；被關掉或印失敗時，篩「卡片：今天發的卡」
  （`cardIssuedToday=true`：`active_card` 限台北今天發、且非空，跟「還沒有卡」同一個 embed、同一份章節計數條件），
  再按「到班卡」重印（重印不換碼，`basic_operations` 也可以）。範圍是符合篩選的全部（#2621 C-10 取代原本「逐頁按可接受」）。

## 不用到班卡的學生（#3241，擁有者 2026-12-24 R42）

在籍班級（`active`、`pending_payment`）的分校**全是隨堂點名** → 不發卡；**任一間是日到班**就照常；沒有在籍班級的也照常。
**一筆報名都沒有、有已排定或已完成試聽**的學生也不發（擁有者 12-24，#3230）：報名後恢復可發；已有報名又來試聽別科的照報名判。

看學生的全部在籍班級，不依操作者的分校範圍濾。判準只有一支：`lib/checkin-cards.ts` 的 `cardBlockedReason`，回原因碼
（`PER_SESSION_ONLY`、`TRIAL_ONLY`）。原因碼的文案只在 web `core/checkin-cards.service.ts` 的 `CARD_BLOCKED_TEXT`。

- `POST /print`：單人或整批都不用發 → 409，`code` 就是原因碼；批次裡只有部分 → 略過，列在 `skipped`（每人帶 `reason`）。補發同樣 409。**作廢不受限**
- `GET /students/{studentId}` 與學生列表（只給管理員）帶 `cardBlockedReason`
- 列選單「列印到班卡」、學生詳情「補發到班卡」反灰，項目旁寫「這間分校採隨堂點名，不用到班卡」或「試聽生不發卡，報名後再發」；詳情「到班卡」欄同一句，
  手上還有有效卡時接在末四碼後面。「發到班卡」對話框寫略過幾位與原因，張數不含他們

## 停用學生（#2706）

`students.is_active=false` 的學生：**不打卡、不發卡**。

- `POST /api/daily-checkins`：查到學生後、任何寫入之前讀 `is_active`，停用 → 409 `STUDENT_INACTIVE`（掃卡與行政在名單上選人兩條路一樣）。機台文案「這位學生已停用 / 請找櫃台確認」，不給「再掃一次」。
- `POST /api/checkin-cards/print`：批次**略過**停用學生、其他人照印，回應多 `skipped`（誰被略過、`reason`，web 用一則 toast 說出名字）；要印的人**全是**停用 → 409 `STUDENT_INACTIVE`（單人印卡就是這一種）。補發同樣 409。
- **作廢不受限**：停用學生的卡要收得回來。
- 今日應到名冊（`lib/today-attendance.ts`，儀表板、學生名冊共用）不列停用學生。

## 退班、停權、沒有在讀的班（#3277、#3280）

掃碼（機台與行政掃碼站）在寫入之前查他在**這個分校**的報名：只剩退班或停權的，或**整個機構**都沒有在讀的班（報名被移除、讀到期滿、從來沒報名，#3280）→ 403 `CARD_BLOCKED`，
不寫到班卡、不通知家長。機台顯示「這張卡目前不能刷 / 請洽櫃檯」，都是同一句，不講原因（擁有者 R15、R18、R38）。

- 退班：生效日的**隔天**起擋；退班當天選「不上了」的，當下就擋。停權：當下就擋，恢復後照刷。
- 照收：還有別班（在讀、待繳費、還沒開課都算），或當天在這個分校有試聽。停權那班的課不算出席。
- 報名被移除不作廢卡，報了班同一張就能用；在別的分校還有班就照收。
- 行政在名單上選人標到班（`source` 不是 `scan`）不擋。

## 待繳費（#3376）

待繳費**不擋**（擁有者 R38）：照寫到班卡、照通知家長。機台顯示「小華，已到班 / 上課前請到櫃檯辦理手續」，不提繳費，免得旁邊的人看到；重掃也是同一句。
回應的 `seeCounter`：掃碼、而且在這個分校有**已經開始**的待繳費報名。下一期先報名、還沒開始的不提醒；行政在名單上選人標到班的一律 `false`。
同時還有別班在讀的，下面照列那幾堂。繳費後補出席見 [[rules/attendance-rules]] 第 5 節。

## 老師先標、學生後掃（#2708）

老師在到班名單按「他到了」（`source='manual'`）之後學生才掃碼：掃碼**把那筆升級成 `source='scan'`**（`checked_in_by` 清空，`checked_in_at` 不動＝保留較早的那一刻），
回應 `alreadyCheckedIn:false`、`upgradedFromManual:true`，機台 note 寫「老師先幫你記了到班，已改為刷卡紀錄。」。
條件式 `UPDATE … WHERE source='manual'`，並行掃碼只有一個升級得到；課堂出勤不重寫（人工標時已寫）。
之後老師「復原」走既有規則（只撤自己標的 manual）→ 403 `NOT_YOURS`，不會把學生掃過的紀錄抹掉。反向（先掃後標）、重掃、重按都不動。
升級只看**同校**那筆（別校的卡是另一筆，12-06）。

## 拒絕的替代方案

- **零權限 admin 當機台**：見 1，讀端點 fail-open。
- **permission 而非 role**（`kiosk_checkin` 掛在 admin 上）：同上，admin 角色本身就打開了所有讀。
- **免登入端點＋裝置憑證**：使用者已撤回。
- **機台用某位行政的帳號長期登入**：離職、權限變動都會牽動機台；稽核也分不出是人還是機台。

## 影響

- `supabase/migrations/<新>_kiosk_role.sql`
- `apps/api/src/index.ts`（daily-checkins 掛載加 kiosk）、`routes/daily-checkins.ts`（kiosk 強制分校與日期、回應帶確認資料）、
  `routes/staff.ts`（建機台帳號）、`middleware/auth.ts`（角色型別）
- `apps/web`：`features/kiosk/`、`shared/` 的掃碼頁元件、`app.routes.ts`、`routes-catalog.ts`、`AuthService` 角色、
  人員頁、公開入口頁
- `kb/wiki/specs/public/qr-checkin.md`（搬家、改角色）、`AGENTS.md` 角色表（加 kiosk）
