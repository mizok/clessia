import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/taipei-date', () => ({ getCurrentTaipeiDateString: () => '2027-01-04' }));

import mealsTodayApp from './meals-today';

/**
 * `GET /api/meals-today`（#3705 D）的單元：查詢失敗、欄位、照堂標請假、`classElsewhere`。
 * 權限與分校範圍、真的 SQL 由契約 meals-today-3705 守。
 */
type Row = Record<string, unknown>;

async function get(results: Array<Row[] | Error>, campusScope: string[] | null = null) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    query: async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      const next = results[calls.length - 1] ?? [];
      if (next instanceof Error) throw next;
      return { rows: next };
    },
  };
  const app = new Hono();
  app.use('/api/*', async (c, next) => {
    const ctx = c as unknown as { set: (k: string, v: unknown) => void };
    ctx.set('orgId', 'org-1');
    ctx.set('campusScope', campusScope);
    ctx.set('auth', { pool });
    await next();
  });
  app.route('/api/meals-today', mealsTodayApp);
  const res = await app.request('/api/meals-today');
  return { res, calls };
}

const meal = (student_id: string, student_name: string) => ({
  student_id,
  student_name,
  campus_name: '本校',
});
const session = (student_id: string, session_id: string, start: string, campus_id = 'c1') => ({
  student_id,
  session_id,
  class_name: `班${session_id}`,
  campus_id,
  start_time: `${start}:00`,
  end_time: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00:00`,
});

describe('GET /api/meals-today', () => {
  it.each([0, 1, 2])('第 %i 段查詢失敗 → 500，不回空名單', async (failAt) => {
    const results: Array<Row[] | Error> = [[meal('s1', '甲')], [], []];
    results[failAt] = new Error('boom');
    const { res } = await get(results);
    expect(res.status).toBe(500);
  });

  it('用台北的今天查；沒人訂就不查課與假', async () => {
    const { res, calls } = await get([[]]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.params).toEqual(['org-1', '2027-01-04', null]);
  });

  it('欄位剛好那幾個；請假照堂標；課只在範圍外的是 classElsewhere、不帶班名', async () => {
    const { res, calls } = await get(
      [
        [meal('s2', '乙'), meal('s1', '甲'), meal('s3', '丙'), meal('s4', '丁')],
        [session('s1', 'pm', '14'), session('s1', 'am', '09'), session('s3', 'x', '10', 'c2')],
        [
          {
            student_id: 's1',
            start_date: '2027-01-04',
            end_date: '2027-01-04',
            start_time: null,
            end_time: null,
            leave_request_sessions: [
              { session_id: 'am', sessions: { session_date: '2027-01-04' } },
            ],
          },
        ],
      ],
      ['c1'],
    );
    expect(res.status).toBe(200);
    expect(calls[0]!.params).toEqual(['org-1', '2027-01-04', ['c1']]);
    const body = (await res.json()) as { data: Row[] };
    expect(Object.keys(body)).toEqual(['data']);
    expect(body.data).toEqual([
      // 照姓名排（zh-Hant 筆畫：乙丁丙甲）
      {
        studentId: 's2',
        studentName: '乙',
        campusName: '本校',
        sessions: [],
        classElsewhere: false,
      },
      {
        studentId: 's4',
        studentName: '丁',
        campusName: '本校',
        sessions: [],
        classElsewhere: false,
      },
      {
        studentId: 's3',
        studentName: '丙',
        campusName: '本校',
        sessions: [],
        classElsewhere: true,
      },
      {
        studentId: 's1',
        studentName: '甲',
        campusName: '本校',
        sessions: [
          { className: '班am', startTime: '09:00', onLeave: true },
          { className: '班pm', startTime: '14:00', onLeave: false },
        ],
        classElsewhere: false,
      },
    ]);
    expect(JSON.stringify(body)).not.toContain('班x');
  });
});
