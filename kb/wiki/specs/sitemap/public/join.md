---
title: 轉到瀏覽器（/join）
summary: /join 是一次性登入連結的落點（QR 指這裡，不指 verify）：一般瀏覽器立刻導去兌換、看不到；LINE 內建瀏覽器不兌換，殼層上蓋一張「即將轉至系統瀏覽器」＋「繼續」的卡（不是一頁、不進分頁列）。
category: spec
status: developing
tags: [sitemap, public]
created: 2026-12-04
updated: 2026-12-04
---

# 轉到瀏覽器

<!-- generated:route-facts start —— 這一段由 tools/sitemap 生成，不要手改 -->

**路由**：`/join`
**角色**：公開（未登入可進）
**選單位置**：**選單不露出**（只能從別頁導過來或直接打網址）
**額外權限**：無

<!-- generated:route-facts end -->

**進入方式**：管理員產的一次性登入連結（建立職員／家長、重發）給的 QR 與複製文字都是
`<WEB>/join?t=<token>`（API `loginLinkLandingUrl`）。直接打網址沒有 t 就是「連結不完整」。

**為什麼有這一頁**（擁有者 12-04 實機）：台灣使用者幾乎都用 LINE 掃 QR，原本 QR 直接指 verify，
連結在 **LINE 內建瀏覽器**裡就被兌換掉，接著綁 LINE 要帳密＋顯示在 LINE App 裡的驗證碼 —— 人在 LINE 的瀏覽器裡看不到。
所以在兌換**之前**就把人送出 LINE。原因與 token 處理見 [[architecture/login-experience]]。

## 行為

| 環境                                                     | 發生什麼                                                                                                                                                  |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 一般瀏覽器（含手機預設瀏覽器、iOS 主畫面 App、門口平板） | `joinRedirectGuard` 在路由啟用前 `location.assign` 到 `<apiUrl>/api/auth/magic-link/verify?token=<t 原樣>&callbackURL=<同源>/link-line`；**看不到這一頁**。guard 導走後回永遠不結束的 promise、不回 `false`（回 `false` 時 router 先把網址換回 `/` 才被帶走，本機量得到這一筆多的導航） |
| 一般瀏覽器、**已經登入**（`/api/me` 200；擁有者 12-04） | 不自動兌換：卡標題 `改用這條連結登入`、一句 `你現在是 {名字}，繼續會改用這條連結的帳號登入。`、鈕 `繼續`（按了才 assign verify）。登入狀態等 `auth.ready`——那趟 `/api/me` 是 index.html 下載 bundle 時就先發的，沒登入的人不多等；401、讀不到都當沒登入 |
| LINE 內建瀏覽器（UA 帶 ` Line/`）                        | **不兌換**，畫下面的畫面                                                                                                                                  |
| 沒有 t                                                   | 不兌換，一句「這個連結不完整，請向補習班再要一次。」                                                                                                      |

## 畫面（LINE 內建瀏覽器）：蓋在殼層上的卡，不是一頁（擁有者 12-04）

- 殼層照舊（手機停在品牌面、桌機左品牌右白面），整個畫面蓋一層半透明遮罩，正中一張白卡（`role="dialog"`、`aria-modal`）：
  - 標題 `即將轉至系統瀏覽器`
  - 說明 `在 LINE 裡沒辦法綁定，接下來會用手機的瀏覽器打開這個連結。`
  - 已登入時多一句 `你現在是 {名字}，繼續會改用這條連結的帳號登入。`（擁有者 12-04）
  - 主鈕（連結）`繼續`：href＝目前網址加 `openExternalBrowser=1`（LINE 官方參數，改用手機預設瀏覽器開）。
    在那邊打開 → 一般瀏覽器那一列 → 兌換 → 落在 `/link-line` 綁定
- **沒有關閉鈕**：在 LINE 裡唯一能做的事就是到系統瀏覽器開
- **不進分頁列**：手機殼層平常會把「不在入口裡的頁」插進分頁列（綁定、選擇身分），`/join` 例外 —— 分頁列只有「登入、試聽申請、我要報名」。
  手機停在品牌面時白面原本是 `inert`，`/join` 不 inert（卡在白面的 router-outlet 裡，inert 會按不到）
- 缺 t：同一張卡，標題 `連結不完整`、說明 `這個連結不完整，請向補習班再要一次。`，沒有鈕

## 互動元素

| 元素（畫面上的字） | 類型         | 出現條件              | 按了之後                                                    |
| ------------------ | ------------ | --------------------- | ----------------------------------------------------------- |
| 繼續               | 連結（主鈕） | LINE 內建瀏覽器、有 t | 同網址加 `openExternalBrowser=1`，LINE 改用手機預設瀏覽器開 |

## token 不外流

落點頁不打任何 API、不寫 localStorage／sessionStorage、不 log；只在記憶體組好 verify 網址就導過去。
網址進瀏覽紀錄沒關係（原本 verify 網址也在）。**只帶 token、不帶整條 verify 網址**：帶整條的話這頁就成了開放重導。

## 驗證紀錄

- `join.spec.ts`：已登入不自動導、卡含名字、按「繼續」才 assign 一次；LINE 內已登入多一句、鈕照舊 openExternalBrowser；經 router 只 assign 一次、router 不發 NavigationCancel／End（突變：回 `false` → 紅）；一般 UA 立刻 assign verify（token 原樣、callbackURL＝同源 /link-line）；LINE UA 不導航、卡標題「即將轉至系統瀏覽器」、鈕「繼續」帶 `openExternalBrowser=1` 且保留 t；缺 t 不導航；不碰 storage
- `public-shell.component.spec.ts`：手機 `/join` 分頁列只有三個、停在品牌面、白面不 inert
- 12-04 本機 4219 以 LINE UA 截圖（手機 390、桌機 1280）：卡置中、分頁列三個、繼續 href 帶參數
- API `login-link.util.spec.ts`：產出的網址指 `/join?t=`、token 原樣（兩邊同一個 token 字串）
- **實機未驗**：LINE 的 `openExternalBrowser=1` 與綁定全程要上線後擁有者實機測
