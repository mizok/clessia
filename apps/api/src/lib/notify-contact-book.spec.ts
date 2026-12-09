import { describe, expect, it, vi } from 'vitest';

import { sendContactBookPublished } from './notify-contact-book';

/**
 * #2924 第五輪 T1（審核 N4）：通知寫入失敗時回 `null`，不回 0 —— 路由拿 null 當「通知失敗」，
 * 卡片只寫「已發布」、不寫回 notified_count；回 0 會變成「已發布 · 通知了 0 位」，是一句騙人的話。
 */
function ctx(supabase: unknown) {
  const vars: Record<string, unknown> = { supabase, orgId: 'org', userId: 'actor' };
  return { get: (k: string) => vars[k] } as never;
}

/** 每一步都回自己；`await`／`range` 結尾回讀取失敗 */
function failingDb() {
  const result = { data: null, error: { message: 'boom' } };
  const q: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'neq', 'lte', 'or', 'order', 'range', 'upsert']) q[m] = () => q;
  q['then'] = (ok: (v: unknown) => unknown) => Promise.resolve(result).then(ok);
  return { from: () => q };
}

describe('sendContactBookPublished', () => {
  it('寫通知失敗：回 null（不是 0）、不丟例外，只記 log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const n = await sendContactBookPublished(ctx(failingDb()), {
        classId: 'c',
        className: '國二數學',
        date: '2026-12-08',
      });
      expect(n).toBeNull();
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
