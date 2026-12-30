---
title: 登入體驗與角色選擇的設計
summary: 登入頁重設計（品牌卡片 + LINE 官方規範按鈕）與角色選擇回歸彈窗體感 —— /select-role 路由保留為唯一入口，薄殼自動開動態載入的彈窗，bundle 不回胖、無限重導向不回歸。
category: architecture
status: active
updated: 2026-12-30
tags: [architecture, login, select-role, ux]
---

# 登入體驗與角色選擇的設計

> 2026-08-29 設計。回應使用者對 #34 之後體驗的三點回饋：路由跳轉延遲
> （已由 route preloading 解，另一支 PR）、登入頁太陽春、偏好彈窗式角色選擇。

## 一個先想清楚的事實：OAuth 之後沒有「原地彈窗」這回事

密碼時代的角色彈窗是 SPA 內互動：送出表單 → 回應 → 原頁開彈窗，零導航。
LINE OAuth 是**整頁離開再整頁回來**（導去 LINE → 授權 → 導回 callbackURL）——
登入後的第一眼**必然**是一次全新的頁面載入。所以「彈窗 vs 路由」不是二選一：

**`/select-role` 路由是唯一入口，它的長相是彈窗。**

## 角色選擇：彈窗體感 + 路由骨架

| 層     | 設計                                                                                                                      |
| ------ | ------------------------------------------------------------------------------------------------------------------------- |
| 路由   | `/select-role` 保留（LINE callbackURL、guards、shell 的「切換角色」全部指向它 —— #34 修好的無限重導向不回歸）             |
| 元件   | 薄殼：品牌底（同登入頁的背景語言）+ 進場即開角色彈窗。彈窗**不可關閉略過**（沒選角色就沒有下一步），Esc/backdrop 點擊不關 |
| 載入   | DynamicDialog 與彈窗元件**動態 import**（`await import(...)`）—— 初始 bundle 維持 575 kB，一克不回胖                      |
| 單角色 | 根本不進這條路：既有邏輯直接導向對應 shell，不變                                                                          |
| 收斂   | 開彈窗的邏輯只有一份（薄殼裡），不再有 root component / route 兩套各做一半                                                |

**拒絕的替代方案**：

- 回到 root component 掛 DialogService —— 140 kB 回到初始 bundle，且 OAuth 流程下根本沒有它服務的「原地」場景
- 純整頁（#34 現狀）—— 使用者明確偏好彈窗體感

## 手機選完身分：logo 依序長回來、換成「你好！名字」，再進首頁（#3562、#3586，擁有者 12-27）

約 1.96 秒（1.8 秒＋淡入）：彈窗淡出，logo 連字標同時滑到畫面中間 → 三片一起縮小變淡，再左、右、底依序長回來；
同時 Clessia 由左往右擦掉，換成「你好！王小明」→ 首頁淡入（160ms）。先後寫在 `role-launch.ts`，整段一個 token `--motion-launch`（1.8 秒；12-30 擁有者看過 1.2／1.8／2.4 秒選 1.8，#3612）。
選完那一刻就開始載首頁；「動畫播完」和「換頁完成」都到了才淡出，**不等首頁的資料**。

- **只有手機（≤ 1024）、有兩個以上身分、剛在這一頁選完才播。** 單一身分、平常重開、從選單切換身分都不播。桌機與減少動態效果：不建蓋板、不等，直接進首頁。
- **蓋板掛在 `body`**（`features/select-role/role-launch.ts`）：首頁載好時這一頁會被拆掉，logo 要活得比它久。蓋板放在彈窗遮罩**下面一層**，遮罩淡掉時 logo 跟著變亮；直接蓋在最上面會先跳亮一下。
- **彈窗自己淡完才拆**：首頁可能比彈窗淡出還早到，跟著這一頁一起拆會被切掉。
- 三片是畫面上那顆 logo 複製出來的，形狀與顏色只有 `BrandMarkComponent` 一份。
- 蓋著時整個 app `inert`（點不到、念不到）；淡出後焦點交給殼的 `main`。
- **蓋著時不播任何 view transition**（#3664，擁有者 12-30 手機看到「那個畫面又跑出來」）：內容區 `route-content` 是單獨一層，會畫在蓋板上面。
  儀表板資料到了套畫面時若播，首頁會先露出來約 0.3 秒，播完蓋板又跑回來再淡出一次。`launchCoverUp()` 看 `app-root` 的 `inert`，換頁與頁內兩種都直接換。
- **招呼的名字用 `display_name`**，沒有就只寫「你好！」，不用 email。太長只截名字、後面加「…」，「你好！」一定完整。
- **擦字跟淡出是兩個動畫**：擦字的 mask 要靠主執行緒畫，首頁忙時可能停住，淡出另外走才不會留下半截 Clessia。
- 首頁還沒到：招呼留著，三片全亮停 900ms 再做一輪，一直到首頁來；超過 2.3 秒（整段播完、淡出之後）下面寫「載入中…」。
  首頁到了，停著就直接淡出，做到一半就等三片都亮回來。

**沒有進去**（載入失敗、被擋、又被導回這一頁）：蓋板拿掉（露出原本的 logo 與 Clessia）、重開彈窗寫「沒有載入成功，請再選一次」。
這段**桌機與減少動態也有** —— 之前失敗會停在只剩 logo 的空白頁，沒東西可按。判斷看「這一頁還在不在」，不只看導航的回傳值：
被導回這一頁時 router 也回成功。兩個例外：新版本造成的載入失敗照[自動重載](chunk-load-recovery.md)走，蓋板留著等重載；途中按了上一頁，只收蓋板。

## 帳戶選單「開啟家長身分」（擁有者 12-05）

帳戶選單身分膠囊排最後一顆虛線「＋ 家長」（12-12 起，原本是「切換身分」那一格的「＋ 開啟家長身分」一列；
桌機浮層與手機抽屜同一份）：有管理員或老師身分、還不是家長的人才看得到；只有一個身分的人，膠囊排也會因為
這一顆而出現（計畫席 12-12 (a)）。按下開對話框，
姓名與手機唯讀（取人員資料）；人員資料沒手機就改成一句話＋「去個人設定」（到 `/<身分>/me#account`）。成功 toast「家長身分已開啟」、
重讀 `/api/me`，身分清單當場多一個「家長」，**不必登出重登**。API 見
[role-authorization](role-authorization.md) 的「自己開啟家長身分」。

**關閉**（擁有者 12-24，#3278）：同一個選單有「關閉家長身分」，管理員／老師兼家長的人才看得到。按下直接關、不另問
（隨時能再開），toast「家長身分已關閉」；人在家長端就換到剩下的身分。有掛孩子的看得到但按不動，寫「有掛孩子，請找櫃台處理」。

**切到家長身分會重讀孩子清單**（`ChildScopeService.reset()`，12-05 擁有者實機）：切換身分不重載頁面，
孩子清單是 root service；先切家長看過（空的）、回管理端替自己掛孩子、再切回家長時，舊做法一直沿用
第一次讀到的空清單，要整頁重載（登出重登）才出現。現在切進家長就重讀，讀到空的也不記成已載入。

## 登入頁重設計

現狀：一顆孤零零的按鈕。目標：家長與提案對象的第一眼要有品牌與信任感。

方向（實作時 invoke `frontend-design` + `ui-ux-pro-max` + `angular-scss-bem-standards`）：

1. **置中卡片**：Clessia 品牌名 + 一句補習班場景的 tagline、卡片陰影用既有 tokens
2. **背景**：Zinc 底 + Sky accent 的柔和漸層或幾何紋理 —— 用既有 design tokens，
   不引入新色票；禁 viewport 單位（c6），用 `--window-*` 變數
3. **LINE 按鈕遵循 LINE 官方品牌規範**：官方綠 `#06C755`、LINE logo、規範留白 ——
   家長認得的按鈕長相就是信任感。這是唯一允許的 token 外顏色（第三方品牌色）
4. 按鈕下方輔助文案：說明用 LINE 登入、以及「還沒有帳號？請聯絡櫃檯」的出口
5. 既有的報名連結顯示邏輯（`showEnrollmentLink`）保留
6. 角色彈窗同一設計語言：角色卡片（圖示 + 管理員/老師/家長標籤），點選即進

## 登入後回原本那一頁（#2735 H）

從推播或書籤點進受保護的頁、但還沒登入時，原網址一路用 `?returnUrl=` 帶著走：

1. `authGuard`／`roleGuard`／`permissionGuard` 未登入 → `/login?returnUrl=<原網址>`（連線錯誤那支也帶）。`roleGuard` 已登入但目前身分進不了 → `/select-role?returnUrl=`。
2. 登入鍵把它接在 OAuth 的 `callbackURL`（`/select-role?returnUrl=`）與 `errorCallbackURL` 後面 —— 失敗回登入頁再按一次還記得。綁定頁（`/link-line?returnUrl=`）同理：綁定、或「先進入系統」（12-04 前叫「稍後再說」）都帶著去 `/select-role`。
3. `/select-role` 選定角色（單角色自動、多角色選完）後，原網址**落在該角色範圍**（`/parent/…` 給家長）才回去，否則進那個身分的首頁；多角色**不因 returnUrl 替人選角色**。
4. `guestGuard`：已登入的人開 `/login?returnUrl=`，那頁是目前身分的就直接過去。

`core/return-url.ts` 的 `safeReturnUrl` 只收站內路徑（拒 `//`、`/\`、scheme、控制字元，以及 `/login`、`/select-role`、`/link-line` 本身）—— 這個參數在網址上，不擋就是 open redirect。

限制：一次性登入連結（管理員產的、兌換後落在 `/link-line`）不經過 guard，網址上沒有 returnUrl，所以第一次用連結登入的人綁完仍進首頁。

## 登入連結在兌換前送出 LINE 內建瀏覽器（擁有者 12-04 二次實機）

職員、家長幾乎都用 LINE 掃綁定連結的 QR，於是連結開在 **LINE 內建瀏覽器**。第一版（#2769）讓綁定頁在 LINE 裡走
`linkLineInline`（`disable_auto_login=true`、留在視窗），實機結果：LINE 要求帳密登入再輸入驗證碼，**驗證碼顯示在 LINE App 本身**，
人在 LINE 的瀏覽器裡看不到 —— 等於要第二台機器。那個做法對 iOS 主畫面 App 對（#2063，見 [pwa-oauth-handoff](pwa-oauth-handoff.md)），對 LINE 內建瀏覽器錯。

現在的做法是**在連結被兌換之前就把人送出 LINE**：

1. QR／複製文字給的是 web 落點頁 `/join?t=<token>`（API `scripts/login-link.util.ts` 的 `loginLinkLandingUrl`，`login-links/mint.ts` 兩個版本與 CLI 都換），不再是 Better Auth 的 verify。
2. 一般瀏覽器：`joinRedirectGuard` 在路由啟用前就 `location.assign` 到 verify（web 用 `environment.apiUrl` 自組，`join.util.ts` 的 `verifyUrlFor`），使用者看不到落點頁。
3. LINE 內建瀏覽器：**不兌換**，殼層上蓋一張對話框式的卡「即將轉至系統瀏覽器」＋一句說明＋「繼續」（同網址加 LINE 官方的 `openExternalBrowser=1`）；不是一頁、不進手機分頁列（擁有者 12-04）。手機預設瀏覽器打開後才兌換、才綁定；綁定時 LINE 跳 App 自動登入再回瀏覽器，不用帳密與驗證碼。
4. 綁定頁拿掉 LINE 內建瀏覽器那半的 inline，只剩 iOS 主畫面 App 走 `linkLineInline`。

**token 處理**：落點頁只帶 token、不帶整條 verify 網址（帶整條＝開放重導；網域與 callbackURL 由 web 自己決定，callbackURL 同 API `loginLinkCallbackUrl`：同源 `/link-line`）。落點頁不打 API、不進 storage、不 log；網址進瀏覽紀錄沒關係（原本 verify 網址也在）。兩半由 API `login-link.util.spec.ts`（抽 token）與 web `join.spec.ts`（組回 verify）用同一個 token 字串守。

本機沒有 LINE 憑證，`openExternalBrowser=1` 與綁定全程要上線後擁有者實機再測。頁面見 [[specs/sitemap/public/join]]。

## 文件同步

- AGENTS.md「多重角色 → 登入後進 `/select-role`」改為「→ `/select-role`
  （彈窗式角色選擇的載體，見本文件）」—— 使用者判定原措辭過時
- [[specs/public/login]] 隨新版面更新

## 影響的既有元件

- `features/select-role/`（改為薄殼 + 彈窗內容拆分）
- `features/public/pages/login/`（重設計）
- `app.routes.ts` 不動（路由已存在）；root component 不動（維持純 router-outlet）
- 測試：多角色導向的既有測試全部沿用；新增「彈窗不可略過」「動態 import 成功」

## 登出所有裝置

每台裝置各自一個工作階段，帳戶選單的「登出」只登出這一台。選單底部右邊另有小字「登出所有裝置」
（12-12 起退到底部，不跟「登出」並排一樣大）：
先跳確認（「其他手機、電腦上的登入會在 5 分鐘內失效，要繼續嗎？」），確認後 `AuthService.signOutEverywhere()`
先刪這台的推播訂閱（要帶 cookie，所以排在撤銷之前），再 `authClient.revokeSessions()` 撤銷全部
工作階段（含這台），最後走本機收尾導回 `/login`。撤銷失敗仍登出這台，並 toast
「只登出了這一台，其他裝置沒登出成功，請再試一次」。不做「查看登入裝置」清單。

**其他裝置不是立刻失效，最晚 5 分鐘**：`apps/api/src/auth.ts` 開了 `session.cookieCache`（maxAge 5 分鐘），
`getSession` 先信 cookie 裡的快取、不查 DB，所以被撤銷的工作階段在快取過期前仍會通過。
裁定：接受，不關 cookieCache（每個請求多一次 DB 查詢不值得）；改由文案講明 ——
確認框寫「會在 5 分鐘內失效」，成功 toast 寫「已登出所有裝置，其他裝置最晚 5 分鐘內失效」。
