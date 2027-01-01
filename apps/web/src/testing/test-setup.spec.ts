import { describe, expect, it, vi } from 'vitest';

// #3165：守全域 setup（test-setup.ts）有接上——上一條留下的 storage，下一條看不到。
// 兩條依序跑（同一檔內 vitest 照順序）；拿掉 project.json 的 setupFiles，第二條就紅
describe('全域 test setup：每條測試後清 storage', () => {
  it('留下頂欄分校與一筆 sessionStorage（模擬 payments spec 的 c8）', () => {
    localStorage.setItem('clessia.campusContext', 'c8');
    sessionStorage.setItem('leak', '1');
    expect(localStorage.getItem('clessia.campusContext')).toBe('c8');
  });

  it('下一條讀不到上一條留下的', () => {
    expect(localStorage.getItem('clessia.campusContext')).toBeNull();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });
});

describe('全域 test setup：vi.stubGlobal 自動還原', () => {
  it('裝了替身、故意不還原', () => {
    vi.stubGlobal('__leak', 1);
    expect('__leak' in globalThis).toBe(true);
  });

  it('下一條看不到', () => {
    expect('__leak' in globalThis).toBe(false);
  });
});
