import { describe, expect, it, vi } from 'vitest';

import {
  contactBookBody,
  notifyContactBookPublished,
  sendContactBookPublished,
} from './notify-contact-book';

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
        homework: '',
      });
      expect(n).toBeNull();
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});

/** 讀什麼回什麼：enrollments 回 rows、偏好回空；upsert 收下寫入的列 */
function okDb(rows: unknown[]) {
  const written: Array<Record<string, unknown>> = [];
  const from = (table: string) => {
    const result = { data: table === 'enrollments' ? rows : [], error: null };
    const q: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'neq', 'lte', 'or', 'order', 'range']) q[m] = () => q;
    q['upsert'] = (out: Array<Record<string, unknown>>) => {
      written.push(...out);
      return Promise.resolve({ error: null });
    };
    q['then'] = (ok: (v: unknown) => unknown) => Promise.resolve(result).then(ok);
    return q;
  };
  return { db: { from } as never, written };
}

// #2924 P2：家長一則一個孩子，收合時只看得到標題 —— 標題就要帶孩子名；學生本人那則不寫自己的名字
describe('notifyContactBookPublished —— 標題格式', () => {
  it('家長：「{孩子} {班名} {M/D} 的聯絡簿已發布」；學生本人：「{班名} {M/D} 的聯絡簿已發布」', async () => {
    const { db, written } = okDb([
      {
        effective_from: '2026-09-01',
        effective_to: null,
        students: {
          id: 's1',
          name: '林子晴',
          user_id: 'u-stu',
          is_active: true,
          account_active: true,
          parent_student_relations: [
            { parents: { user_id: 'u-par', org_id: 'org', status: 'active' } },
          ],
        },
      },
    ]);
    await notifyContactBookPublished(db, {
      orgId: 'org',
      actorUserId: 'actor',
      classId: 'c',
      className: '國三英文 A 班',
      date: '2026-12-09',
      homework: '  背單字 Unit 3\n寫講義第 2 頁  ',
    });
    const titleOf = (role: string) =>
      (written.find((r) => r['role'] === role)!['payload'] as { title: string }).title;
    expect(titleOf('parent')).toBe('林子晴 國三英文 A 班 12/9 的聯絡簿已發布');
    expect(titleOf('student')).toBe('國三英文 A 班 12/9 的聯絡簿已發布');
  });

  it('內文是作業安排（去頭尾空白），家長與學生同一段，不重寫標題（#3309 G3-1）', async () => {
    const { db, written } = okDb([
      {
        effective_from: '2026-09-01',
        effective_to: null,
        students: {
          id: 's1',
          name: '林子晴',
          user_id: 'u-stu',
          is_active: true,
          account_active: true,
          parent_student_relations: [
            { parents: { user_id: 'u-par', org_id: 'org', status: 'active' } },
          ],
        },
      },
    ]);
    await notifyContactBookPublished(db, {
      orgId: 'org',
      actorUserId: 'actor',
      classId: 'c',
      className: '國三英文 A 班',
      date: '2026-12-09',
      homework: '  背單字 Unit 3\n寫講義第 2 頁  ',
    });
    const bodies = written.map((r) => (r['payload'] as { body: string }).body);
    expect(bodies).toEqual(['背單字 Unit 3\n寫講義第 2 頁', '背單字 Unit 3\n寫講義第 2 頁']);
  });
});

describe('contactBookBody（#3309 G3-1）', () => {
  it('沒寫作業 → 「這堂沒有作業。」', () => {
    expect(contactBookBody('')).toBe('這堂沒有作業。');
    expect(contactBookBody('  \n ')).toBe('這堂沒有作業。');
  });

  it('超過 200 字截斷、結尾一個刪節號，總長 200', () => {
    const out = contactBookBody('作'.repeat(250));
    expect(out).toHaveLength(200);
    expect(out.endsWith('…')).toBe(true);
    expect(contactBookBody('作'.repeat(200))).toBe('作'.repeat(200));
  });
});
