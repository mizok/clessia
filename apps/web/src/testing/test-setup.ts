/**
 * web 全部 spec 共用的 setup（project.json `test.options.setupFiles`；`test:timetravel` 的 setup 也 import 這支）。
 *
 * **每條測試後清 localStorage／sessionStorage**（#3165）：Angular 的 unit-test builder 跑 vitest 用
 * `isolate: false`，同一個 worker 的 spec 檔共用一個 jsdom —— storage 跨檔留著。#3163 就是
 * payments spec 選了分校 'c8'（頂欄分校記在 localStorage）沒清，CI 同 worker 後跑的 applications spec
 * 每一條讀取都多出 `campusIds`；本機 worker 分配不同所以綠。清在這裡一處，誰都不用靠運氣。
 *
 * **`vi.stubGlobal` 裝的替身也在這裡還原**：同一個理由，漏了會弄壞同 worker 後面的 spec。
 * 每則測試前（不放 afterEach：會早於 Angular 銷毀元件，銷毀時還會用到替身）＋整支檔跑完（否則最後一則會漏到
 * 下一支的 beforeAll，`ResizeObserver ??= …` 那種就跳過不裝）。直接指派的全域（`window.x = …`）還原不了，要用 stubGlobal。
 */
import { afterAll, afterEach, beforeEach, vi } from 'vitest';

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

beforeEach(() => void vi.unstubAllGlobals());
afterAll(() => void vi.unstubAllGlobals());
