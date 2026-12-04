---
title: 登入連結（/join）
summary: /join 是一次性登入連結的落點（QR 指這裡，不指 verify）：一般瀏覽器在路由啟用前就導去兌換、看不到這頁；LINE 內建瀏覽器不兌換，只說「請用手機的瀏覽器打開」＋「用瀏覽器開啟」。
category: spec
status: developing
tags: [sitemap, public]
created: 2026-12-04
updated: 2026-12-04
---

# 登入連結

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
| 一般瀏覽器（含手機預設瀏覽器、iOS 主畫面 App、門口平板） | `joinRedirectGuard` 在路由啟用前 `location.assign` 到 `<apiUrl>/api/auth/magic-link/verify?token=<t 原樣>&callbackURL=<同源>/link-line`；**看不到這一頁** |
| LINE 內建瀏覽器（UA 帶 ` Line/`）                        | **不兌換**，畫下面的畫面                                                                                                                                  |
| 沒有 t                                                   | 不兌換，一句「這個連結不完整，請向補習班再要一次。」                                                                                                      |

## 畫面區塊（LINE 內建瀏覽器）

- 標題 `請用手機的瀏覽器打開`
- 內文 `請用手機的瀏覽器打開這個連結，才能綁定。`
- 主鈕（連結）`用瀏覽器開啟`：href＝目前網址加 `openExternalBrowser=1`（LINE 官方參數，改用手機預設瀏覽器開）。
  在那邊打開 → 一般瀏覽器那一列 → 兌換 → `/link-line` 綁 LINE 時 LINE 跳 App 自動登入再回瀏覽器，不用帳密與驗證碼

## 互動元素

| 元素（畫面上的字） | 類型         | 出現條件              | 按了之後                                                    |
| ------------------ | ------------ | --------------------- | ----------------------------------------------------------- |
| 用瀏覽器開啟       | 連結（主鈕） | LINE 內建瀏覽器、有 t | 同網址加 `openExternalBrowser=1`，LINE 改用手機預設瀏覽器開 |

## token 不外流

落點頁不打任何 API、不寫 localStorage／sessionStorage、不 log；只在記憶體組好 verify 網址就導過去。
網址進瀏覽紀錄沒關係（原本 verify 網址也在）。**只帶 token、不帶整條 verify 網址**：帶整條的話這頁就成了開放重導。

## 驗證紀錄

- `join.spec.ts`：一般 UA 立刻 assign verify（token 原樣、callbackURL＝同源 /link-line）；LINE UA 不導航、鈕帶 `openExternalBrowser=1` 且保留 t；缺 t 不導航；不碰 storage
- API `login-link.util.spec.ts`：產出的網址指 `/join?t=`、token 原樣（兩邊同一個 token 字串）
- **實機未驗**：LINE 的 `openExternalBrowser=1` 與綁定全程要上線後擁有者實機測
