---
title: 存失敗時選項不會自己跳回去
summary: 改了就存的 radio／select 只綁「已存好的設定」，存失敗時綁定值沒變，Angular 不回寫 DOM，使用者點的那個一直亮著、看起來像存好了。要先顯示暫存值、失敗再清掉，讓綁定有一次「新 → 舊」。
category: lesson
status: active
updated: 2026-12-12
tags: [lessons, angular, forms, optimistic-ui]
---

# 存失敗時選項不會自己跳回去

**情境**：個人設定頁的慣用手（radio）與預設分校／孩子（select）是「改了就存」。直覺寫法是
`[checked]="settings().hand === 'left'"`，`settings()` 只在 PUT 成功後更新 —— 「沒存成就沒變，畫面自然是舊值」。

**實際**：使用者點「左手」的那一刻，瀏覽器已經把 DOM 的 `checked` 改了。Angular 的屬性綁定只在**綁定值改變時**才寫 DOM；
存失敗時 `settings()` 從頭到尾都是「右手」，綁定值一直是 `true／false` 沒變 —— **Angular 不會把 DOM 改回來**，
畫面停在「左手」，跟「存好了」長得一樣。spec 抓到的（`me-settings.page.spec.ts`「存不進去」）。

**沒用的修法**：`@for` 的 `track` 帶一個版本號、失敗時 +1 想讓整組重建 —— 集合本身（常數陣列）沒換，
`@for` 不會重算 track，DOM 原封不動。

**有用的修法**：畫面綁 `view = pending() ?? settings()`。送出前 `pending.set(next)`（下一輪變更偵測畫出新值），
成功或失敗都 `pending.set(null)`。失敗時綁定值有一次「新 → 舊」，DOM 被改回來。

**spec 要注意**：測試裡點完要先 `fixture.detectChanges()`（瀏覽器裡 zone 會在 click 後跑一次）再 flush 錯誤，
否則綁定從沒看過新值，「新 → 舊」不存在，測的不是真實順序。
