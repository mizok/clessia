---
title: 外框（ShellLayout，admin / teacher / parent 共用）
summary: 三個角色共用的外框：桌機是頂欄直達頁＋「更多」；手機（<861px）是底部分頁列（☰＋最多四格）＋☰ 左側抽屜。選單項目依角色與 permissions 由 NavigationService 產生。
category: spec
status: developing
tags: [sitemap, _shared, admin, teacher, parent, rwd]
created: 2026-09-12
updated: 2026-12-27
---

# 外框（ShellLayout）

> **側欄與底欄的項目數依 `permissions` 而異**（14 / 15 / 17 / 18 四種，只有四項會被權限藏起來）—— 逐權限的量測見 [[specs/sitemap/_shared/permission-matrix]]。

**元件**：`@shared/components/layout/shell-layout/shell-layout.component`

`/admin/**`、`/teacher/**`、`/parent/**` **全部走這一個外框**（`AGENTS.md` 的角色與授權架構）。
所以它**只寫這一頁**，53 個頁面各自的地圖只寫 `<main>` 裡面的東西。

> **Phase 1 的人請注意**：畫地圖時**不要把左側選單列進頁面的互動元素表** ——
> 那會在 53 份檔案裡複製同一份清單，而它一改就全錯（c11：手抄的清單必然腐化）。
> 頁面地圖只寫 `<main>` 內。

## 現況：手機導覽（底部列：擁有者 12-12 定案 D；抽屜：擁有者 12-21 定案）

> 下面 `## 畫面區塊` 以後是 2026-09 的量測（左側選單＋底欄），**版面已換過**，留作量測方法的紀錄；
> 現在的導覽以這一段為準。**手機上每一頁哪個動作留、折、砍**見 [[specs/sitemap/_shared/mobile-subtraction]]
> （擁有者 12-19 策略「行政端手機只做離開櫃台時要做的事」、12-21 照表定案），這一段只管外框。各角色有哪幾格、權限過濾的真相在 `core/navigation.service.ts`
> （`bottomItems`／`drawerGroups`），這裡只寫規則，不抄完整清單（c11）。

- **斷點**：寬 < 861px（`wide` 斷點）用這套；≥ 861 回桌機頂欄（直達頁＋「更多」六群，不動）。
- **頂欄**（手機）：高 48；只剩字標、搜尋（管理員）、分校、鈴鐺、頭像。沒有分頁列、沒有漢堡。圖示觸控區 **44**、上下各留 2（提案寫 40／4，但 R3 觸控下限由 harness gate 守，基底不得 < 44；桌機 40 照舊）。
- **底部分頁列**：在殼的 flex 欄裡（不是 fixed），main 停在它上緣；高 56＋safe-area。**☰「選單」固定最左**，後面最多四格，每角色一套、不照使用頻率換：
  - 管理員：儀表板、學生、課表、帳單（沒帳單權限時由「報名」補）
  - 老師：課表、學生、通知（老師沒有點名／聯絡簿獨立頁，都在課表裡；計畫席 12-12 選 A）
  - 家長：首頁、到班、成績、繳費
  - 學生帳號：首頁、課表、作業、到班（成績進抽屜）
  - 候補都沒權限時從「更多」依序補；目前頁那格字與圖示橘色（`aria-current=page`）；通知格有未讀才出數字（>99 寫 99+）。
  - 軟鍵盤升起時收起來，收了就回來；對話框遮罩疊在它上面。判斷靠**量**：`WindowSizeDirective` 用 visualViewport 算 `--keyboard-inset`，超過 100px 就在 `<html>` 標 `data-keyboard-open`，底部列 `in-data-[keyboard-open]:hidden`。**門檻 100px 不是 0**：捨入、瀏覽器工具列收放會讓 inset 抖出幾 px，用 `> 0` 會被 1px 誤差把底部列藏死（跟本條同一類 bug）；最矮的軟鍵盤也遠高於 100px。屬性寫在 `<html>` 而不是殼層根元素，因為 directive 的變數本來就全寫在 `<html>`（body-append 的 overlay 也讀得到）。**不看輸入欄 `:focus`**（#3168）：程式 focus 不開鍵盤——到班打卡頁一進來就 focus 卡號欄（掃碼器直接打進去），用 `:focus` 當代理時底部列永遠藏著；外接掃碼器、硬體鍵盤同理。
  - 貼底的 fixed 元件（停靠列 page-actions、課表／課程批次列、新版本藥丸）讀 `--bottom-chrome`（預設＝safe-area；手機殼裡＝列高＋safe-area），疊在列上不被蓋。**safe-area 要有值，`index.html` 的 viewport 必須帶 `viewport-fit=cover`**（#3036：沒有它 iOS 的 env() 一律 0，底部列貼到 Home 指示條）；main 停在底部列上緣，自己不再墊 safe-area。
  - **iOS 26 狀態列採色規則**（#3144，取代 #3133 的 black-translucent；依據 [rexdotsh/ios-pwa-top-blur](https://github.com/rexdotsh/ios-pwa-top-blur)）：
    - iOS 26 主畫面 app 的狀態列底下有一片毛玻璃（Liquid Glass 的 scroll edge effect），頁面關不掉。WebKit 只在頂端中央往下 4px 命中**fixed／sticky、寬 ≥ 90% 視窗、高 > 10px、不透明、沒有 backdrop-filter** 的元素時，用它的 `background-color` 畫實色蓋掉。**`theme-color`、manifest `theme_color` 完全不讀。**
    - **不放** `apple-mobile-web-app-status-bar-style`（`index-splash.spec` 守沒有 black-translucent）：black-translucent 讓頁面鑽到狀態列底下，毛玻璃照留，版面還少一個狀態列高（底部列下面露白）。這個 meta 在**加入主畫面時**讀，改了要刪掉圖示重加。
    - 採色元素是 `index.html` `<body>` 第一個子元素 `.status-bar-sample`：fixed、貼頂、左右到邊、高 12、**z-index 0、真的畫出來**、`pointer-events: none`。顏色只讀 `--status-bar-color`：預設 zinc-900＝黑頂欄；PublicShell 手機品牌面設橘。要在 HTML 裡，首次繪製就採得到。fixed＋z 0 墊在所有定位元素下面：殼層 sticky 頂欄、PublicShell 軌道、開站畫面都蓋得過它，命中的是它們，條只在頂端什麼都沒有的瞬間當保底。**頁面頂端露出 12px 色條＝那頁頂端元素沒定位，補 `position: relative`，不要改條。**
    - **invisible strip 在 iOS 27.2.1 實機不成立**（#3147）：#3144 照 README 用 `background-clip: text`＋最高 z（宣告顏色但什麼都不畫），實機上被當成沒背景、跳過，落回 **fallback＝`html` 的背景色**——當時 html 沒底色、取到 body 的 zinc-100，狀態列是淺灰毛玻璃。所以 `styles.css` 的 `html` 底色是 **zinc-900**（body 仍是 zinc-100；body `height: 100%`＋`overflow: hidden`，別處看不到 html 底色）：採不到時也是黑。主畫面 app 直向底部那條系統補的帶子（等於狀態列高，WebKit 301994／317153，DOM 碰不到）也取 html 根背景，同樣變黑。`index-splash.spec` 守：沒有 `background-clip`、z-index 0、html 底色 zinc-900。
    - **主畫面 app 的 letterbox（#3149，擁有者 12-21 iOS 27.2.1 實機驗過：帶子消失）**：iOS 27.2.1 擁有者實機量到 web view 812、螢幕 874、inset-top 62——view 貼頂、少一個狀態列高，底部 62 由系統用 html 底色補（量尺沒量錯，`inner`＝`client`＝`visualViewport`＝812）。`index.html` `<head>` 的 `#standalone-fill` 在 `navigator.standalone`、直向、`screen.height − innerHeight` 在 1–120 時把 `html` 的 `min-height` 設成 `screen.height` px（LivingSparks 的 100vh 撐高，c6 改用 JS），想讓 WebKit 把 view 長到全高。**不常駐**：撐了 3 秒內（LivingSparks 量到 0.4–0.9 秒）沒長到全高就拿掉，長到全高、轉橫也拿掉；之後只在 `pageshow`、轉回直向時再試一輪（撐著時 html 比視窗高，iOS 聚焦輸入框可能捲根元素，風險只留在那 3 秒）。放 inline script 不放 WindowSizeDirective：要在第一次排版前生效。app 外框吃 `--window-height`，不受 html 高度影響。`index-splash.spec` 餵假 window 守條件。擁有者 12-21 實機回報成功：底部帶子消失、上緣狀態列正常；長不成功的話只能等 Apple。
    - **根元素被捲走就歸零**（#3433，擁有者 12-25 實機：旋轉後整個畫面往上跑、頂欄被切、底部列下面多一塊）：捲的是 main，`html`／`body` 是 `overflow: hidden`，但那只擋手勢、擋不住系統自己捲；轉回直向時上一條把 html 撐得比視窗高，根就有 62px 可捲。`WindowSizeDirective` 在量視窗（resize、量尺、回前景、visual viewport）與根的 `scroll` 事件時把根捲回頂端；鍵盤開著或輸入欄剛拿到焦點時不動（iOS 靠捲根讓出輸入欄）。
    - 頂欄 `sticky top-0`：flex 欄裡捲的是 main，跟 relative 看起來一樣，但它本身也是合格元素。
    - `--top-chrome`（tailwind.css）出口保留：頂欄、抽屜頂端、貼底抽屜高上限都還讀它，現在各處為 0；頁面再鑽到狀態列底下時只改那一處。
    - Playwright 驗不了狀態列，只能擁有者實機（刪掉重加主畫面）。
- **☰ 側邊抽屜**：原生 **manual** popover（#3038：auto popover 在 pointerdown 就關、`::backdrop` 不吃點擊，點遮罩那一下會穿透點到下面的頁面），從左滑入 500ms、關的時候向左滑出 200ms、遮罩同時長（擁有者 12-25；滑出 12-27 由 350ms 改快，`--motion-drawer-*`；滑出途中點到的是下面的頁面，不是選單項目）（`overlay-motion--from-left`；減少動態只淡出，遮罩同步淡出；**WebKit 無 `overlay`，退場走 `leaveOverlay`**——所有關閉路徑走 `closeDrawer()`，☰／✕ 不用 `popovertarget`，滑出中再按 ☰＝倒回，#3173），寬 84%、最多 300、不加圓角（#3039 稿原為 18、#3087 改 8；擁有者 12-21：貼邊的側邊欄不需要圓角）。**標頭放人**：頭像 36＋名字＋「身分 · 分校」小字、右上 ✕ 圓鈕；**最近去過**是灰膠囊（最多三顆、時鐘小圖示、群條灰）；**各群**是橘色短條＋小字群標題，項目**單欄純文字列**（B1，擁有者 12-21 採預覽版；原本兩欄、列高 44）：一列一項全寬、**列高 48**、icon 左（寬 20 置中）字右，無框無底、灰線條圖示＋全名、列間距 0，目前頁淡橘底橘字（小圓角）；
  **字級**（#3087，R5「擁有者 12-17」：「編排還可以，但是字太小了」）：項目 16、圖示 18、群標題 12（tracking 0.1em、短條 13 高）、標頭名字 18／「身分 · 分校」13、最近去過膠囊 14（高 36）、底部「登出」14；一律 type scale token，不寫死 px。項目、最近去過、桌機「更多」一律寫 `routes-catalog.ts` 的 **全名**（課程管理、家長管理…；#3048 擁有者 12-12 退掉 #3039 的兩字短名——「人員」「家長」單看不知道是什麼），放不下就換行、不縮字。遮罩是真的元素（`data-part="drawer-scrim"`，開著才 `pointer-events-auto`，淡入淡出、減少動態不過渡），點了關；Esc、換頁、點底部列任一格、**視窗寬度變了**（跨斷點、旋轉；只有高度變＝鍵盤不關）都關。遮罩與抽屜都停在底部列上緣，**底部列開著時照樣點得到**。內容：「最近去過」→ `drawerGroups`；權限不夠的項目不出、整群沒有就不出群。
  **抽屜列全部**（擁有者 12-21，推翻 12-12 定案 D「扣掉底部列已有的」；#3153）：管理員、家長的底部列那幾頁也在抽屜，照原本的群分（管理員六群），沒有群的（儀表板）排最前面；鈴鐺那頁不列。**沒有收起群**：#3153 一度做了「其他功能」收起群（盤點表的整頁候選），擁有者 12-21 看過實作後裁定拿掉，導覽不收、頁內動作照表逐項處置（[[specs/sitemap/_shared/mobile-subtraction]]）。
  三端（管理員、家長、老師）都是單欄。老師照 #3115 整份列出；學生帳號照舊扣掉底部列（12-21 只裁管理員、家長）；底部一行**只有登出**（B1：名字與身分在標頭已有，不重複）。抽屜沒有任何分組時（老師）寫「所有的頁都在下方那一列。」。點遮罩、Esc、再按 ☰、✕ 都關，焦點回 ☰，☰ 的 `aria-expanded` 跟著變。
- **左右滑切頁**（#3189，擁有者 12-23「像 iPod 那樣」）：`TabSwipeDirective`（`shared/directives/tab-swipe.directive.ts`）掛在殼的 `<main>`、吃 `nav.bottomItems()`。站在底部列那幾頁**本身**（網址路徑等於其中一格，query／hash 不算）時，內容區左滑到下一格、右滑到上一格，**兩端不循環**；深層頁（學生詳情等）不接。老師、家長同一份殼，自動有。
  - **門檻**：放手時 |dx| ≥ 40 且 |dx| > |dy|（同課表週列）；拖的時候內容區跟手（手指 2px 走 1px，上限 48），沒換頁就 150ms 滑回。（#3192 起改成 1:1 跟手、#3200 起位移改 transform，見下一段。）
  - **不接**：滑鼠；寬 ≥ 861（沒有底部列）；起手在課表週列 `[data-part=dtabs]`（它自己換週）、input／textarea／select／contenteditable；起手點到 main 之間有**真的能橫捲**的容器（`scrollWidth > clientWidth` 且 overflow-x 是 auto／scroll——只看 scrollWidth 的話被 `truncate` 截斷的名字也會擋掉）；起手在左緣 24px 內（iOS 返回手勢）。滑完放手那一下的 click 吞掉，不會順便點進起手的那一列。
  - **換頁動畫**：方向帶在**這一次導航**的 `extras.info`（`SWIPE_DIR_INFO`），`core/route-transition.ts` 讀到就寫 `data-route-dir="next"／"prev"`，沒有就照段數。不用全域旗標：被取消、被搶的導航不殘留方向。styles.css 裡 next 併在 forward（新內容從右進、舊往左出）、prev 併在 back。減少動態：照換頁、不跟手、不播動畫。
  - `<main>` 宣告 `touch-action: pan-y pinch-zoom`：不宣告的話瀏覽器把水平拖曳當自己的手勢、送 pointercancel；橫捲表格是自己的捲動容器，觸控行為只算到它為止，不受影響。無障礙純加法：底部列照樣點，directive 不加 aria。
  - **守門**：`tab-swipe.directive.spec.ts`（門檻、方向、兩端、每一種不接、跟手上限與歸位、減少動態、吞 click）、`route-transition.spec.ts`（info 帶方向、缺席照段數、被搶不殘留）。iOS 真機由擁有者驗。
- **換頁從最上面開始**（#3551，擁有者 12-27「切換路由或是手機版首頁滑動的時候可不可以讓頁面捲軸歸零」，取代 #3192「回到分頁：捲動位置保留」；篩選與已載入的資料照舊保留）：
  - **規則**：網址的**路徑**變了，`main` 就回到最上面，頂欄陰影一起收掉。選單、底部列、左右滑、系統設定與成績裡互換、從學生 A 跳到學生 B 都算；四個身分、桌機手機一樣。**公開頁**的白面（`PublicShellComponent` 的 `main`）同一條。
  - **不動**：只改 query 或 #（篩選、換日期、換孩子、`#form` 左右兩面）、滑一半放回來、導航被擋下。連結指定的位置（帳單 `#billing` 等）由頁面畫好後自己捲，晚於歸零，不會被蓋掉。
  - **按「返回」接回原位**（擁有者 12-27 選甲）：只有學生、家長、課程三個名單。算返回的只有兩種：瀏覽器的上一頁／下一頁；詳情頁自己的返回（學生頁「學生名冊」「返回列表」、班級頁「課程管理」），而且要是從那個名單點進來、沒離開過它底下的頁。**在學生頁點頂欄或底部列的「學生」不算**，從最上面。直接開網址進詳情頁再按返回，也從最上面。`core/list-return.service.ts` 照名單路徑各記一個位置；返回連結帶 `[info]="LIST_RETURN"` 才跟選單的同一個網址分得開（新的詳情頁要自己帶）。名單頁在 constructor 用 `restoreListScroll` 說什麼時候畫好，畫好才捲一次；等的時候使用者自己捲了、點了、按了鍵就不再捲。
  - **做法**：兩個殼都用 `shared/utils/on-path-change.util.ts`，在 `NavigationEnd` 訂閱裡同步歸零。不用 outlet 的 `(activate)`（內層 outlet、同一頁換人都不發），不放 `effect`（晚一拍會蓋掉錨點）。新頁要捲到某一處，放 `afterNextRender` 或資料回來之後，不要在建構時同步捲。
- **還能往下捲的箭頭**（#3552，擁有者 12-27 選「一直輕輕漂，捲到底才消失」）：
  - **哪裡**：頁面（`main`，四個身分）與手機 ☰ 側邊選單。下緣正中一顆 24px 淡底箭頭，上下 4px、一個來回 1.6 秒。只是提示、點不到、報讀軟體不念。☰ 選單的箭頭騎在清單與「登出」之間的分隔線上（放在清單裡會被當成某一項的展開鈕）。桌機「更多」照舊用底部淡出；公開頁沒有。
  - **到底**：離底不到 24px 就消失，內容不夠長不出現；資料晚到變長、篩選變短會自己更新。`shared/components/scroll-hint` 在捲動區最後放一個不佔高度的記號，用 `IntersectionObserver` 看它露出來沒。
  - **讓開或不顯示**：手機貼底按鈕列 → 箭頭在它上面，最後一列露出來才算到底。手機整頁表單（`.form-page`）→ 箭頭騎在「取消／建立」那列的上緣（整顆放在欄位裡會被當成那一格的下拉），列變高（班級表單的「還差什麼」折成兩行）會跟著往上。頁面有批次列、儲存列（`data-toast-dock`）、對話框或選單開著、鍵盤開著、左右滑中 → 不顯示。**新的貼底列要標 `data-toast-dock`**，提示訊息與箭頭才都會讓開。
  - **換頁**：導航開始就藏，換完停 300ms 才判斷；返回名單等資料捲回原位時也先藏。減少動態：照樣出現、不動。
- **分頁常駐與跟手預覽**（#3192，擁有者 12-23「滑動的過程看不到即將抵達的那頁面？」）：
  - **常駐**：`core/tab-reuse.strategy.ts`（`RouteReuseStrategy`）只留**目前角色底部列那幾頁**、只在手機寬度（< 861）。離開時 detach 收進快取、回來 attach 同一個 instance；深層頁、其他頁、桌機照舊銷毀。key＝角色＋路徑（不含 query）。**進來的網址帶 query**（儀表板的 `?due=overdue`、課表 `?day=`／focus 深連結）就銷毀快取重建——這幾頁都在建構時讀 `snapshot.queryParams`。登出、換角色（使用者＋角色變了）時全部銷毀。
  - **怎麼讓一頁加入（opt-in）**：頁面類別實作 `TabLifecycle`。`onTabResume()` 必備——用那頁既有的**安靜重抓**（liveRefresh 的 run、`quiet` 參數；**不要**呼叫 `live.refresh()`，那會轉圈出「已是最新」），**回來的資料直接換上、不包 view transition**——那是系統自己重抓，過場期間點擊會被吞（#3408）；`onTabPause()` 停掉看不到時不該跑的：liveRefresh 的 `paused` 閉包讀 `tabActive`、`document` 監聽（回前景重讀、按 `/` 找搜尋框）也擋；有 `CampusContextService.use()` 的頁留著回傳值，pause／resume 放與拿回分校計數（不放的話頂欄分校下拉常駐、學生頁選不到「全部分校」）；**分校訂閱讀回傳值的 `id`、不讀全域 `campusCtx.id`**——頂欄「全部分校」時全域 id 會隨在用的是日常頁還是報表頁在 `null` 與第一間之間跳，讀全域的話離開期間會在背後重查、清畫面，回來又被當成換了分校（#3196 二讀）。回傳的 `id` 在 pause 期間停在離開前的值；`resume()` 回傳分校是否真的換了：沒換，`onTabResume` 自己安靜重抓；換了，交給分校訂閱走換分校那條。**沒實作 `onTabResume` 的頁不保留**（每次重建），跟手預覽顯示骨架卡。目前加入的是管理端四頁（儀表板、學生、課表、帳單）、老師四頁（課表、學生、成績登錄、通知）、家長四頁（首頁、到班、成績、繳費，#3195）。**暫不加入**：報名（沒有安靜路徑，重讀整塊換骨架）、學生帳號的課表與作業（作業頁的「今天」是建構時固定的，常駐跨日會舊）。**跟著孩子走的頁**（家長四頁）：換孩子的 effect 記下「上次載入的孩子（｜日期／期間）」、同一組不重來——detach 期間 view effect 不跑，接回那一拍才補跑，孩子被別頁換走又換回時不該整頁重讀閃骨架；`onTabResume` 只在孩子沒換時安靜重讀，換了交給 effect。老師通知頁是薄殼，靠 `viewChild` 轉呼叫共用收件匣的 `reload()`（安靜重抓、成功才清掉該來源的「暫時讀不到」）。
  - **鉤子由殼呼叫**：`<router-outlet (detach)>` 呼叫 `onTabPause`；`(attach)` 收掉預覽層、呼叫 `onTabResume`（不還原捲動，見下面「換頁從最上面開始」）；`(activate)`（沒快取、新建）也收掉預覽層。一次導航恰一次——不放在 strategy 的 `retrieve`，那支一次導航會被叫不只一次。
  - **跟手預覽**：沿用左右滑的 directive，拖動改成 **1:1 跟手**（不再上限 48）：目前頁跟手指走、鄰居從滑動方向的邊緣一起進來。鄰居有快取就把**那個 instance 的 host element** 放進預覽層（同一個 DOM，不複製）；沒去過放骨架卡（色面＋頁名＋三條骨架列）。兩端橡皮筋（手指 3px 走 1px、最多 48）。拖到一半改方向，預覽層換成另一邊的鄰居。
  - **預覽層** `[data-part=tab-pager]`：main 的兄弟、`position: fixed` 疊在 main 的框上、**自己 `overflow: hidden`、從那頁最上面露出來**（換過去也是最上面，兩邊一致才不會跳，#3551）。預覽層抄 main 的 class（`has-[app-page-open]` 的留白與底色、`@container` 查詢照那頁自己算），拿掉帶 `view-transition-name` 的 `shell-content`（兩個同名 VT 會失敗）。
  - **位移與順暢度**（#3200，擁有者 12-24 iPhone「希望動態更 smooth」）：main 與預覽層的位移用 `transform: translate3d`，手勢期間掛 `will-change: transform`、收場拿掉；pointermove 合併到 rAF（一幀只寫一次、用最後的座標）。拖動中零 layout（只在起手那一刻量一次）。transform 會讓 main／預覽層變成頁內 `position: fixed` 後代的定位框——停靠列會改相對 main 定位、還跟著 main 的捲動走——所以**停靠列標 `data-fixed-dock`**（page-actions 的手機停靠列、課表批次列），起手時量一次、暫時釘成 absolute 在當下的畫面位置、跟著頁面一起滑，取消（彈回）與完成（settle）兩條路徑都還原原本的 style 屬性；預覽層裡快取頁的停靠列同樣釘在層裡（#3192 時它黏在畫面上不跟著滑）。**新增 fixed 停靠列的頁要加 `data-fixed-dock`**，否則翻頁時它會跳位。預覽層裡一律不跑 transition／animation（`styles.css` 的 `[data-part='tab-pager'] *`）：快取頁放進層裡那一刻容器尺寸變了，頁內 transition（段落切換指示條動 width）會被觸發、每幀 layout。
  - **放手**：≥ 40px 或甩（≥ 0.5px/ms 且 ≥ 12px）→ main 與預覽層一起滑到底（時長依速度，見下）再導航，`extras.info` 帶 `TAB_PAGER_INFO`，這次換頁 VT skip（pager 已經動完）。**導航前不把 host 從預覽層拿出來**——那會閃一幀舊頁；router attach 時 `ViewContainerRef.insert` 自己把節點搬回 outlet，殼在 `(attach)` 收掉預覽層。導航沒成（guard 擋、取消）自己收。**滑完之前手指又碰了螢幕就立刻收尾換頁**，那一碰照樣算數：點新頁的內容、點底部列、接著再滑一次都不會被吞（#3201；滑動期間預覽層接得到手指）。不到門檻：彈回。滑完／彈回的時長依放手速度算（`settleMotion`）：曲線是 `--arrive` 的變形，起始速度接手指的速度——`--arrive` 起始速度是平均的 1/0.23 倍，所以時長＝距離／速度÷0.23，夾在 300–540ms（`--motion-settle-min`／`-max`；整段乘全站倍率 `--motion-scale`，見 [[architecture/motion]]）；夾到邊改調 x1（最多 0.5）讓起始速度仍接得上。
  - **減少動態**：不跟手、沒有預覽，放手直接切（VT 本來就 skip）。其餘不接的情況與 touch-action 照上一段。
  - **守門**：`tab-reuse.strategy.spec.ts`（保留誰、opt-in、桌機不留、query 深連結銷毀並讀到新 query、換角色／登出清空、`retrieveStoredRouteHandles`）、`tab-swipe.directive.spec.ts`（1:1、左右邊、快取 host／骨架卡、抄 class、換方向、橡皮筋、彈回、commit 先滑後導航且 host 留在預覽層、導航失敗收場、減少動態；#3200 的 rAF 合併、will-change 收掉、依速度的時長、停靠列釘住後畫面位置不變且兩條路徑還原）、`shell-layout.component.spec.ts`（attach／detach／activate 接線）、`route-transition.spec.ts`（pager 記號 skip VT）、`live-refresh.spec.ts`（tabActive=false 不打、resume 後下一拍照打）、`campus-context.service.spec.ts`（pause／resume）、四頁各一條（pause 不重讀、resume 安靜重讀不出骨架／不變淡）。iOS 真機由擁有者驗。
- **沒做**：向左滑關抽屜、繳費格徽章（沒有計數來源；計畫席 12-12 先不做）。
- **守門**：`navigation.service.spec.ts`（各角色的格、權限補位、抽屜內容、底部列＋抽屜＋鈴鐺涵蓋全部選單項）、`shell-layout.component.spec.ts`（☰ 最左、目前頁、徽章、抽屜內容與開關接線、底部列只看 `data-keyboard-open` 收起）、`window-size.directive.spec.ts`（`data-keyboard-open` 鍵盤升起才標、收起清掉）、`tools/a11y-scan`（390 掃抽屜開著的畫面；keyboard 走 ☰ Enter 開／Esc 關／焦點回 ☰）。

## 畫面區塊

### 1. 頂列

- 左側：`Clessia` 字標
- 右側：角色徽章（`管理員` / `老師` / `家長`）+ 頭像 + 使用者顯示名稱

### 帳戶選單（擁有者 12-12 提案）

頭像（`#shell-account`，原生 popover；≤860 從底部滑上來，同一份內容）由上而下：

- **人**：頭像、名字；第二行「現在是 〔身分〕 · 〔分校〕」（多重身分才寫「現在是」）。家長寫「家長 · N 個孩子」，學生不寫在哪。不放 email（多半是系統佔位）
- **身分膠囊**（`role="group"` aria-label「切換身分」）：每個身分一顆，固定順序管理員、任課老師、家長；目前的黑底 `aria-pressed="true"`，點別的就切（toast「已切換到 〈身分〉」）；有管理員／老師、還不是家長的人多一顆虛線「＋ 家長」走開啟家長身分。只有一個身分且不能開家長時整排不出
- **項目**：個人設定（右側小字：家長／學生「通知」，其他「帳號」；觸控裝置前面多「慣用手」，#3033）→ `/<身分>/me`；登入方式（右側「LINE 已綁定」／「還沒綁 LINE」，打開選單才讀）→ `/<身分>/me#login`；關閉家長身分（管理員／老師兼家長才有；有掛孩子的看得到、按不動，右側寫「有掛孩子，請找櫃台處理」，每次打開重讀，#3278）；登出
- **底部一行**：左邊機構名（`/api/me` 的 `orgName`），右邊小字「登出所有裝置」（確認框照舊）

原本的「帳號設定」對話框已併進個人設定頁（[[specs/sitemap/admin/me]]）。

### 2. 左側選單

第一層是不分組的項目，接著是可展開的群組。**群組數依角色而異**：

| 角色    | 不分組項目       | 群組                                                              |
| ------- | ---------------- | ----------------------------------------------------------------- |
| admin   | 儀表板、通知中心 | 課務管理、學務管理、考務與成績、行政財務、人事管理、系統設定（6） |
| parent  | 儀表板、通知中心 | 學習狀況、行政服務、生活與繳費（3）                               |
| teacher | **未驗**         | 教學課務（1，依 `NavigationGroup`）                               |

選單項目由 `RoutesCatalog` 的 `showInMenu` / `group` / `permission` 決定
（`NavigationService` 會把沒有權限的項目藏起來）。**各路由的值見每一頁地圖的生成區塊。**

## 互動元素

| 元素              | 類型           | 出現條件                                                      | 按了之後         |
| ----------------- | -------------- | ------------------------------------------------------------- | ---------------- |
| 選單項目          | 連結           | `showInMenu === true` 且（若有 `permission`）使用者具備該權限 | 導向該路由       |
| 群組標題          | 按鈕（可展開） | 該群組底下至少有一個可見項目                                  | 展開／收合該群組 |
| 角色徽章          | **未驗**       | —                                                             | —                |
| 頭像 / 使用者名稱 | **未驗**       | —                                                             | —                |

## ⚠️ 收合的群組，它的連結仍然在 DOM 裡

admin 的六個群組在畫面上是收合的（只看得到群組標題），
**但 `read_page` 與 DOM 查詢都會列出底下全部 18 條連結**。

也就是說：**「樹裡有這個連結」不等於「使用者現在看得到它」。**
這是「畫面 ⊆ 地圖」那個方向最容易被灌水的地方 —— 所以頁面地圖不收選單，
而外框這一頁明講這件事。

## 驗證紀錄

- **日期**：2026-09-12 ／ 前端 `9f08061a`（port 4201）
- **admin**（`admin@demo.clessia.app`）：頂列徽章「管理員」、顯示名稱 `Demo Admin`；
  側欄 2 個不分組項目 + 6 個群組；`read_page` 在群組收合狀態下仍列出 18 條 admin 連結 ✓
- **parent**（`parent01@demo.clessia.app`）：頂列徽章「家長」、顯示名稱 `林志明`；
  側欄 2 個不分組項目 + 3 個群組 ✓

### 未驗到的

| 項目                                   | 原因                                                            |
| -------------------------------------- | --------------------------------------------------------------- |
| teacher 角色的外框                     | 本輪只登了 admin 與 parent（cookie 是 host 層級，換角色要重登） |
| 角色徽章、頭像、使用者名稱按下去的行為 | 漏按，下一輪補                                                  |
| 群組展開／收合的實際操作               | 只觀察到收合狀態，未實按                                        |
| 有多重角色的使用者（角色切換入口）     | 測試帳號都是單一角色                                            |
| ~~手機寬度下的外框（抽屜式選單？）~~   | **已於 Phase 2 量測，見下面 `## 390px`**（不是抽屜，是底欄）    |

## 390px

- **量測**：390 × 844 ／ 前端 `3f2197f8`（主 checkout 的 dev server，port 4200）／
  身分 `admin@demo.clessia.app`（量測前後各打一次 `GET /api/me`，兩次都是 `roles:["admin"]`）
- **手段**：同源 iframe 當 viewport（`resize_window` 在這台機器上是空操作，見方法頁 Phase 2 一節）
- 另有 `teacher0003@demo.clessia.app` 的對照量測，見下。

### 版面怎麼變：不是抽屜，是底欄

**唯一的切換點是 `respond-from('mobile')`（`min-width: 640.02px`）**，
而且**側欄與底欄是同一個切換點的兩半**：

| 元件             | ≤ 640px                           | ≥ 640.02px             |
| ---------------- | --------------------------------- | ---------------------- |
| `app-sidebar`    | `display: none`（量到 `0 × 724`） | `240 × 視窗高`         |
| `app-bottom-bar` | `390 × 64` 固定底欄               | `display: none`        |
| `.shell-header`  | `390 × 56`，內距 `--space-3`      | 同高，內距 `--space-6` |

（`sidebar.component.scss` 與 `bottom-bar.component.scss` 各有一個 `respond-from('mobile')`，
註解互相指名對方是同一個切換點。**沒有漢堡鍵，沒有抽屜。**）

**沒有任何一個尺寸在這裡對半切** —— 這是「同一個導覽的兩種實作」，不是「桌機版壓扁」。

### 差集（1504 ↔ 390）

| 只在 390 可見                                         | 只在 1504 可見                             |
| ----------------------------------------------------- | ------------------------------------------ |
| `app-bottom-bar` 的 5 顆 tab（各 `78 × 63`）          | `app-sidebar`：2 條可見連結 + 6 個群組標題 |
| 底欄的**「更多」面板**（`.bottom-bar__sheet`，14 條） | —                                          |

**兩邊都有但形狀不同：導覽本身。**

| 路由                                | 1504                   | 390                |
| ----------------------------------- | ---------------------- | ------------------ |
| `/admin/dashboard`、通知中心        | 側欄第一層             | 底欄前兩顆         |
| `/admin/courses`、`/admin/sessions` | 側欄「課務管理」群組內 | 底欄第三、四顆     |
| 其餘 14 條                          | 側欄五個群組內         | **「更多」面板內** |

底欄的切法在 `bottom-bar.component.ts`：
`navItems.length > 4 ? items.slice(0, 4) : items`，多出來的收進「更多」。
**所以前四顆是 `RoutesCatalog` 的順序決定的，不是挑出來的**。
實測 teacher（3 項）就是 3 顆、**沒有「更多」**。

「更多」面板的 14 條（各 `84 × 73`）：課務異動、學生管理、家長管理、報名進出、
學生請假管理、聯絡簿、考試管理、成績總覽、費用方案管理、餐費管理、繳費紀錄、
營收報表、人員管理、系統設定。

### 水平溢出

**無。** `documentElement.scrollWidth === innerWidth === 390`，撐出界的元素 0 個。
768 / 1024 / 1504 亦同。

### 觸控目標 < 44px

| 元素                                 | 量到                    | `(pointer: coarse)` 有沒有接住                                    |
| ------------------------------------ | ----------------------- | ----------------------------------------------------------------- |
| `.bottom-bar__tab` × 5               | `78 × 63`               | —（本來就夠）                                                     |
| `.shell-header__user`                | `136 × 42`              | **有** —— `shell-layout.component.scss` 的 coarse 區塊把它抬到 44 |
| `.sidebar__item` × 18（≥640 才出現） | `223 × 34` / `211 × 34` | **沒有** —— 平板用手指點時仍然是 34px                             |
| `.sidebar__group-header` × 6（≥640） | `223 × 33`              | **有** —— `sidebar.component.scss` 抬到 44                        |

> `.sidebar__item` 是**唯一一個在可觸控寬度下看得到、而沒有任何 coarse 規則接住**的外框元素。
> 側欄只在 ≥ 640px 出現，所以它實際影響的是**平板**，不是手機。
> **記現況，不在這裡判定是不是缺陷。**

### 鍵盤可達性

- **全頁沒有正數 `tabindex`**（390 / 768 / 1024 / 1504 都查過）→ Tab 序列 = DOM 序。
- **焦點看得見**：`outline: auto 1px rgb(0, 95, 204)`（瀏覽器預設環，專案沒有自訂），
  `:focus-visible` 命中。
- **Tab 序列（外框部分）**：

  | 寬度              | 可 Tab 到的外框元素                                        |
  | ----------------- | ---------------------------------------------------------- |
  | 390               | 儀表板 → 通知中心 → 課程管理 → 課堂管理 → **更多**（5 個） |
  | 768 / 1024 / 1504 | 儀表板 → 通知中心（**2 個**）                              |

- ⚠️ **`<div>` 帶 `(click)` 而沒有 `tabindex`，鍵盤到不了**：

  | 元素                         | 後果                                                      |
  | ---------------------------- | --------------------------------------------------------- |
  | `.sidebar__group-header` × 6 | 六個群組只能用滑鼠展開 → 側欄 18 條裡 **16 條鍵盤到不了** |
  | `.shell-header__user`        | 帳號設定與登出只能用滑鼠（各寬度皆然）                    |

  **所以桌機的外框鍵盤可達 2 條路由，手機的外框鍵盤可達 5 條** —— 方向跟直覺相反。

### 768 / 1024 的差集

**與 1504 零差異**（元素集合、可見性、尺寸全部相同）。變的只有兩處內距：
`.shell-header` 的 `--space-3 → --space-6`、`.shell-header__user-name` 的
`max-width: 100px → none`，兩者都在 `respond-from('mobile')`，所以**在 768 已經是桌機的樣子**。

### teacher 角色的對照（同一天，`teacher0003@demo.clessia.app`）

| 寬度  | 外框                                                               |
| ----- | ------------------------------------------------------------------ |
| 390   | 底欄 3 顆（通知中心 / 課表 / 學生，各 `130 × 63`），**無「更多」** |
| ≥ 768 | 側欄 `240px`，3 條連結，**無群組標題**                             |

**順便補掉 Phase 1「teacher 角色的外框」那一項未驗。**

### 未驗與原因

| 項目                                    | 原因                                                                                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| parent 角色的 390 外框                  | 本輪只登 admin 與 teacher（cookie 是 host 層級，換角色要重登）                                                                                   |
| 「更多」面板**展開後的樣子**            | 內容量得到（14 條、尺寸正確），但 `animation: sheet-up` 停在第 0 幀 —— **分頁在背景，動畫不跑**（坑 12）。展開/收合的 DOM 變化驗過，視覺進場未驗 |
| 底欄的**視覺**確認                      | 宿主視窗內高 752 < iframe 844，底欄那 64px 在截圖外。DOM 量得到，眼睛沒看到                                                                      |
| `Escape` / 真的 Tab 鍵                  | 需要前景分頁，實測按 Tab `activeElement` 不動（方法頁 Phase 2 有證據）                                                                           |
| 多重角色的角色切換鈕（`--interactive`） | 測試帳號都是單一角色，該處渲染成靜態 `<span>`                                                                                                    |
| `(1024, 1280]` 這一段                   | 四個量測寬度跳過了它                                                                                                                             |

## 載入中 / 錯誤

**不適用 —— 這個外框自己不取任何資料。**

這一則是**結構事實**（`grep`），不是某一次執行期取樣：

| 元件                   | 注入的東西                                                                    | 有沒有 HTTP |
| ---------------------- | ----------------------------------------------------------------------------- | ----------- |
| `ShellLayoutComponent` | `OverlayContainerService` / `AuthService` / `DeviceService` / `DialogService` | **無**      |
| `SidebarComponent`     | `NavigationService`                                                           | **無**      |
| `BottomBarComponent`   | `Router` / `NavigationService`                                                | **無**      |

選單內容來自 `AuthService` 的角色與 permissions（**session 裡就有**，在 app bootstrap 時取得），
`NavigationService` 只是把它算成選單項。所以外框沒有「載入中」也沒有「錯誤」——
它要嘛跟著整個 app 一起在，要嘛整個 app 都沒起來。

> ⚠️ **這一節刻意不用執行期量測下結論。** 攔截器是在**頁面載入完成之後**才裝的
> （`window` 在導頁時會被換掉，見[方法頁](../README.md)），所以量到的永遠是
> 「載入之後不再取數」——**證不到「載入時不取數」**。後者靠上面那張表。

頂列右上角頭像選單的「個人設定」導到 `/<身分>/me`（12-12 起，原本的帳號設定對話框併進去），
那一頁的取數狀態見 [[specs/sitemap/admin/me]]。

**家長端外框多一個孩子切換器**，它**有**取數 —— 見 [[specs/sitemap/_shared/parent-child-switcher]]。
