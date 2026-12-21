/**
 * web 全部 spec 共用的 setup（project.json `test.options.setupFiles`；`test:timetravel` 的 setup 也 import 這支）。
 *
 * **每條測試後清 localStorage／sessionStorage**（#3165）：Angular 的 unit-test builder 跑 vitest 用
 * `isolate: false`，同一個 worker 的 spec 檔共用一個 jsdom —— storage 跨檔留著。#3163 就是
 * payments spec 選了分校 'c8'（頂欄分校記在 localStorage）沒清，CI 同 worker 後跑的 applications spec
 * 每一條讀取都多出 `campusIds`；本機 worker 分配不同所以綠。清在這裡一處，誰都不用靠運氣。
 */
import { afterEach } from 'vitest';

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
