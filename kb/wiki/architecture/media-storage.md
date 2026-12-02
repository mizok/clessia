---
title: 圖片放 Storage：分校門口照與課程封面
summary: '#2695 是 repo 第一次真的用 Supabase Storage（收款憑證 proofPath 只是字串，沒有上傳）。public bucket media（bucket 層限 5 MB、png/jpeg）、欄位只存路徑、網址由 API 組、換圖先傳新檔再寫欄位最後刪舊檔；上傳 API 走 lib/media.ts 的 handleMediaWrite。'
category: architecture
status: draft
updated: 2026-12-02
tags: [architecture, storage, api]
---

# 圖片放 Storage：分校門口照與課程封面

#2695 之前 repo 沒有任何 `storage.from(...)`：收款憑證的 `proofPath` 只是一個字串欄位，沒有上傳路徑。
這頁記第一次接 Storage 時定下的做法，下一個要存檔案的功能照這套走。

## 做法

| 項目     | 決定                                                                                              | 為什麼                                                                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| bucket   | `media`，**public**                                                                               | 給未登入的公開報名頁看；照片與封面沒有個資（計畫席 12-02）。有個資的檔案（憑證、身分證）**不能**放這裡，要另開 private bucket＋簽章網址 |
| 限制     | bucket 本身設 `file_size_limit` 5 MB、`allowed_mime_types` png/jpeg（migration `20261202224727`） | API 也擋，但 bucket 層是 Storage 自己拒，不靠呼叫端記得；契約 `media-2695.contract.ts` 繞過 API 直傳來守                                |
| DB 欄位  | 只存路徑 `<org_id>/<table>/<id>/<uuid>.<ext>`                                                     | 網址跟部署走（SUPABASE_URL），路徑不跟；org 前綴讓客戶取走資料時好切（c12）                                                             |
| 網址     | API 用 `mediaUrl(supabaseUrlOf(c), path)` 組，回 `photoUrl`／`coverUrl`                           | web 沒有 supabase-js，也不該知道 bucket 名                                                                                              |
| 檔名     | 每次新 uuid，不覆寫                                                                               | public 網址會被快取，覆寫同名檔會看到舊圖                                                                                               |
| 型別判斷 | 看檔頭（magic bytes），不信 Content-Type                                                          | 副檔名與 MIME 都是呼叫端說了算                                                                                                          |

## 換圖的順序

**先傳新檔 → 寫欄位 → 成功才刪舊檔。** 刪舊失敗只記 log、仍回 200。

反過來（先刪舊）的話，寫欄位失敗就留下「欄位指向已刪的檔」——畫面出現破圖。
現在的順序最壞只是 Storage 多一個孤兒檔，沒人看得到。刪分校／課程時也順手刪它的圖，同樣失敗不回錯。

## 端點

`PUT /api/campuses/:id/photo`、`PUT /api/courses/:id/cover`（multipart `file`）與同路徑的 `DELETE`，
都走 `apps/api/src/lib/media.ts` 的 `handleMediaWrite`。授權跟同表其他寫入一致：角色與 write 權限在
`index.ts` 的 `mount` 擋；org（別 org 回 404，c1）與分校範圍在 handler 裡 ——分校範圍外回 403（#1133），
課程範圍外回 404（#2493 W2）。

## 相關

- [[architecture/demo-data]] —— `db:demo` 把展示圖傳進 Storage
- [[architecture/constitution]] —— c1、c12
