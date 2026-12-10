import { describe, it, expect } from 'vitest';
import { SETUP_STEPS, toProgress } from './setup-progress';

const allDone = Object.fromEntries(SETUP_STEPS.map((k) => [k, true])) as Record<
  (typeof SETUP_STEPS)[number],
  boolean
>;

describe('建置進度的完成判斷', () => {
  it('八步照順序：分校 → … → 第一筆報名', () => {
    expect(toProgress(allDone, []).steps.map((s) => s.key)).toEqual([
      'campuses',
      'courses',
      'classes',
      'feeTemplates',
      'schools',
      'staff',
      'students',
      'enrollments',
    ]);
  });

  it('每步都有資料＝完成', () => {
    expect(toProgress(allDone, []).complete).toBe(true);
  });

  it('學校、人員沒建但略過了，也算完成', () => {
    const p = toProgress({ ...allDone, schools: false, staff: false }, ['schools', 'staff']);
    expect(p.complete).toBe(true);
    expect(p.steps.filter((s) => s.skipped).map((s) => s.key)).toEqual(['schools', 'staff']);
  });

  it('少一步沒建也沒略過＝未完成', () => {
    expect(toProgress({ ...allDone, enrollments: false }, []).complete).toBe(false);
    expect(toProgress({ ...allDone, schools: false }, []).complete).toBe(false);
  });

  it('已經建了又在略過清單上：只算完成，不顯示略過', () => {
    const step = toProgress(allDone, ['schools']).steps.find((s) => s.key === 'schools');
    expect(step).toEqual({ key: 'schools', done: true, skipped: false });
  });
});

/**
 * 路由的錯誤路徑（審核席 #2970 S3／S9）：數不出來不能回「未完成」（會把人導去建置頁），
 * 寫入失敗不能回 200（畫面以為略過成功）。用最小的鏈式替身，每張表給一個結果。
 */
type Result = { count?: number | null; data?: unknown; error: unknown };
function fakeDb(results: Record<string, Result>, updateError: unknown = null) {
  const builder = (table: string) => {
    const result = results[table] ?? { count: 0, data: null, error: null };
    const b: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'neq']) b[m] = () => b;
    b['single'] = () => Promise.resolve(result);
    b['update'] = () => ({ eq: () => Promise.resolve({ error: updateError }) });
    b['then'] = (ok: (v: Result) => unknown) => Promise.resolve(result).then(ok);
    return b;
  };
  return { from: builder };
}

async function request(db: unknown, method: string, path: string, body?: unknown) {
  const { Hono } = await import('hono');
  const route = (await import('./setup-progress')).default;
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db);
    set('orgId', 'org-1');
    set('userId', 'user-1');
    await next();
  });
  app.route('/', route as unknown as InstanceType<typeof Hono>);
  return app.request(path, {
    method,
    ...(body
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
}

describe('建置進度路由的錯誤路徑', () => {
  const org = { data: { setup_skipped: [] }, error: null };

  it('任一張表數不出來 → 500，不回「未完成」', async () => {
    const res = await request(
      fakeDb({ organizations: org, schedules: { count: null, error: { message: 'boom' } } }),
      'GET',
      '/',
    );
    expect(res.status).toBe(500);
  });

  it('讀不到略過清單 → 500', async () => {
    const res = await request(
      fakeDb({ organizations: { data: null, error: { message: 'boom' } } }),
      'GET',
      '/',
    );
    expect(res.status).toBe(500);
  });

  it('全部數得出來 → 200', async () => {
    const res = await request(fakeDb({ organizations: org }), 'GET', '/');
    expect(res.status).toBe(200);
  });

  it('略過寫入失敗 → 500，不回 200', async () => {
    const res = await request(
      fakeDb({ organizations: org }, { message: 'boom' }),
      'PUT',
      '/skipped',
      {
        key: 'schools',
        skipped: true,
      },
    );
    expect(res.status).toBe(500);
  });
});
