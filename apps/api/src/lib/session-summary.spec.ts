import { describe, expect, it } from 'vitest';

import { restBackedSummaryPool } from '../test-utils/rest-backed-summary-pool';
import { summariseSessions, summariseSessionsWithArrived } from './session-summary';

/**
 * 只實作這支函式用得到的鏈：`.select().eq()...` 一路回自己，await 時給空陣列。
 * 這組測試不關心出勤/在籍/考試的統計邏輯（那些有各自的純函式測試），
 * 只釘住 `classes.uses_contact_book` → `usesContactBook` 這條新映射。
 */
function chainable(): any {
  const obj: any = {
    eq: () => obj,
    in: () => obj,
    gte: () => obj,
    lte: () => obj,
    select: () => obj,
    then: (resolve: (value: { data: unknown[] }) => unknown) => resolve({ data: [] }),
  };
  return obj;
}

function fakeSupabase(): any {
  return { from: () => chainable() };
}

describe('summariseSessions 的 usesContactBook 映射', () => {
  it('把 classes.uses_contact_book 帶進 usesContactBook', async () => {
    const sessions = [
      {
        id: 's1',
        event_id: null,
        session_date: '2026-09-05',
        status: 'scheduled',
        class_id: 'c1',
        teacher_id: null,
        teacher: null,
        schedules: null,
        classes: { name: 'A班', course_id: null, campus_id: null, uses_contact_book: true },
        events: null,
      },
    ];

    const [result] = await summariseSessions(
      restBackedSummaryPool(fakeSupabase()),
      'org-1',
      sessions,
    );

    expect(result.usesContactBook).toBe(true);
  });

  // 老師端要靠這個欄位分入口（聯絡簿 vs 教務日誌），沒有值時預設 false 才不會
  // 把「還沒設定」的班誤導成聯絡簿模式
  it('classes.uses_contact_book 缺席時預設 false', async () => {
    const sessions = [
      {
        id: 's2',
        event_id: null,
        session_date: '2026-09-05',
        status: 'scheduled',
        class_id: 'c2',
        teacher_id: null,
        teacher: null,
        schedules: null,
        classes: { name: 'B班', course_id: null, campus_id: null },
        events: null,
      },
    ];

    const [result] = await summariseSessions(
      restBackedSummaryPool(fakeSupabase()),
      'org-1',
      sessions,
    );

    expect(result.usesContactBook).toBe(false);
  });
});

/** #3227（擁有者 R1）：日到班的到班數看紀錄。在籍才算、一人一次；人改成缺席的不算，請假又來了的算到 */
describe('summariseSessionsWithArrived 的 arrivedCount', () => {
  const range = (student_id: string, over: Record<string, unknown> = {}) => ({
    student_id,
    class_id: 'c1',
    effective_from: '2026-09-01',
    effective_to: null,
    ...over,
  });
  const rows: Record<string, unknown[]> = {
    enrollments: [
      range('來了'),
      range('來了', { effective_from: '2026-09-03' }), // 同班兩筆在籍報名
      range('請假又來了'),
      range('改成缺席'),
      range('已經退班', { effective_to: '2026-09-04' }),
    ],
    attendance_records: [
      { event_id: 'e1', student_id: '來了', status: 'present' },
      { event_id: 'e1', student_id: '請假又來了', status: 'present' },
      { event_id: 'e1', student_id: '改成缺席', status: 'absent' },
      { event_id: 'e1', student_id: '已經退班', status: 'present' },
    ],
    leave_requests: [
      { student_id: '請假又來了', start_date: '2026-09-05', end_date: '2026-09-05' },
    ],
  };
  const client = {
    from: (table: string) => {
      const q = chainable();
      q.then = (resolve: (v: unknown) => unknown) => resolve({ data: rows[table] ?? [] });
      return q;
    },
  };

  it('只數在籍、紀錄出席的人；不外露給 summariseSessions', async () => {
    const sessions = [
      {
        id: 's1',
        event_id: 'e1',
        session_date: '2026-09-05',
        status: 'scheduled',
        class_id: 'c1',
        classes: { name: 'A班' },
        events: { id: 'e1' },
      },
    ];
    const pool = () => restBackedSummaryPool(client as never);
    const [row] = await summariseSessionsWithArrived(pool(), 'org-1', sessions);
    expect(row).toMatchObject({ arrivedCount: 2, excusedCount: 0 });
    const [plain] = await summariseSessions(pool(), 'org-1', sessions);
    expect(plain).not.toHaveProperty('arrivedCount');
  });
});
