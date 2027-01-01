---
title: web 的 spec 檔共用一個 jsdom，localStorage 會跨檔外洩
summary: Angular 的 unit-test builder 跑 vitest 用 isolate:false，同一個 worker 的 spec 檔共用 localStorage。#3163 一支 spec 選了分校沒清，CI 上排在它後面的公開申請 spec 14 項紅、本機全綠。現在由全域 setup 每條測試後清 storage；CI 紅本機綠時先懷疑順序外洩。
category: lesson
status: active
updated: 2027-01-01
tags: [lessons, testing, vitest, local-green-is-not-repo-green]
---

# web 的 spec 檔共用一個 jsdom，localStorage 會跨檔外洩

## 發生什麼

#3163 的 CI verify 紅了：`applications.page.spec.ts` 14 項全是「讀取時多帶了 `campusIds: ['c8']`」。
同一個 head 在本機跑全套（`--skip-nx-cache`）全綠。main 也沒有新進的 commit。

## 根因

- web 的測試由 `@angular/build:unit-test` 跑 vitest，它寫死 `isolate: false`：**同一個 worker 裡的 spec 檔共用一個 jsdom**，
  localStorage／sessionStorage 不會在檔與檔之間重置（TestBed 每條測試會重置，storage 不會）。
- 頂欄分校記在 localStorage（`clessia.campusContext`、`.single`，見 [[architecture/campus-context]]）。
  `payments.page.spec.ts` 有一條 `select('c8')` 之後沒清。
- CI 的 worker 數跟本機不同，檔案分到哪個 worker、誰先誰後也不同。CI 剛好讓 payments 先跑、公開申請後跑，
  公開申請頁一建立就讀到 `c8`，所有「讀取帶什麼參數」的斷言都多一個欄位。本機分配不同，所以綠。

把 `localStorage.setItem('clessia.campusContext', 'c8')` 塞在公開申請 spec 的檔頂，本機就能穩定重現同樣的 14 項。

## 現在的做法（#3165）

- `apps/web/src/testing/test-setup.ts` 在**每條測試後** `localStorage.clear()`、`sessionStorage.clear()`，
  掛在 `apps/web/project.json` 的 `test.options.setupFiles`。spec 不用各自清，也不會再有誰靠排序運氣綠。
- `test:timetravel` 用命令列 `--setup-files` 會**取代** project.json 那份，所以 `timetravel.setup.ts` 自己 import 這支。
- `test-setup.spec.ts` 守著它：第一條寫 storage、第二條斷言已清空。把 setupFiles 拿掉，第二條就紅。

一支 spec 如果要「上一條留下的 storage」才綠，那支本來就錯了——在它自己的 `beforeEach` 準備好它要的狀態。

## 全域替身也一樣：用 `vi.stubGlobal`，不要直接指派全域

`window.matchMedia = …`、`globalThis.X ??= …` 這種直接指派，誰都還原不了，會一路留給同一個 worker 後面的 spec
（#3735：搜尋用的測試工具這樣裝了 `matchMedia`，害 `sessions-week` 紅 10 則）。改用 `vi.stubGlobal`，
`test-setup.ts` 會在每則測試前、每支檔案跑完後自動還原。

不用 vitest 的 `unstubGlobals: true`：它只在下一則測試開始前還原，一支檔案最後一則裝的替身會漏到下一支檔案的 `beforeAll`。

## 下次遇到

**CI 紅、本機綠、而且 head 一樣**：先懷疑跨檔外洩（storage、模組層級的單例、`HTMLElement.prototype` 上補的替身），
再懷疑時區（UTC，#1558）或時鐘（`test:timetravel`）。重現法是把懷疑的殘留直接塞進受害 spec 的檔頂，不要去猜 CI 的檔案順序。
相關：[[lessons/local-green-is-not-repo-green]]。
