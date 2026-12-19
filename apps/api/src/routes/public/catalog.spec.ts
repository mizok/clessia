import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMultiOrgDb } from '../../test-utils/multi-org-db';
import { publicOrgMiddleware } from '../../lib/public-org';
import publicCatalogRoute from './catalog';

/**
 * #1125：公開課程目錄（免登入）。org 不從網址來，從部署設定 `PUBLIC_ORG_SLUG`（c12：一部署一客戶）；
 * 沒設就 404 —— 沒準備好招生的客戶不會不小心開著。斷言一律寫 `code`。
 */

const ORG = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const TODAY = '2026-10-04';

const course = (extra: Record<string, unknown> = {}) => ({
  id: 'course-1',
  name: '國中數學',
  description: '會考衝刺',
  is_active: true,
  subjects: { name: '數學' },
  ...extra,
});

function cls(cid: string, extra: Record<string, unknown> = {}) {
  return {
    id: cid,
    org_id: ORG,
    name: `班 ${cid.slice(-2)}`,
    grade_levels: ['junior_2'],
    max_students: 3,
    is_active: true,
    start_date: '2026-09-01',
    end_date: null,
    is_public_enrollment: true,
    is_trial_open: true,
    courses: course(),
    campuses: { name: '信義校', phone: '02-2345-6789', address: '台北市信義區松仁路 1 號' },
    schedules: [
      {
        weekday: 2,
        start_time: '18:00:00',
        end_time: '20:00:00',
        effective_to: null,
        teacher: { display_name: '王老師' },
      },
    ],
    fee_template: null,
    ...extra,
  };
}

const enrollment = (classId: string, status: string, org = ORG) => ({
  org_id: org,
  class_id: classId,
  student_id: `s-${Math.random()}`,
  status,
});

function seed() {
  return createMultiOrgDb({
    organizations: [
      { id: ORG, slug: 'demo' },
      { id: ORG_B, slug: 'other' },
    ],
    classes: [
      cls(id(11), {
        fee_template: { amount: 4500, billing_mode: 'monthly', is_active: true },
      }),
      cls(id(12), { fee_template: { amount: 9000, billing_mode: 'period', is_active: false } }),
      cls(id(13), { is_active: false }),
      cls(id(14), { end_date: '2026-10-03' }),
      cls(id(15), { courses: course({ is_active: false }) }),
      cls(id(16), { org_id: ORG_B }),
      cls(id(17), { is_public_enrollment: false }),
      cls(id(18), { schedules: [] }), // 沒排時段
      // 時段都已結束
      cls(id(19), {
        schedules: [
          { weekday: 2, start_time: '18:00:00', end_time: '20:00:00', effective_to: '2026-10-03' },
        ],
      }),
      cls(id(20), {
        is_trial_open: false,
        end_date: '2026-12-31',
        fee_template: {
          amount: 6000,
          billing_mode: 'session_pack',
          session_count: 12,
          is_active: true,
        },
      }),
    ],
    enrollments: [
      enrollment(id(11), 'active'),
      enrollment(id(11), 'pending_payment'),
      enrollment(id(11), 'withdrawn'),
      enrollment(id(11), 'active', ORG_B),
    ],
  });
}

function call(db: ReturnType<typeof seed>, slug: string | undefined) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    // 正式的 middleware 用 env 建 service client；測試換成替身
    (c as unknown as { set: (k: string, v: unknown) => void }).set('supabase', db.client);
    await next();
  });
  app.use('*', publicOrgMiddleware);
  app.route('/', publicCatalogRoute as unknown as Hono);
  return app.request('/', {}, { PUBLIC_ORG_SLUG: slug });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${TODAY}T04:00:00Z`));
});
afterEach(() => vi.useRealTimers());

describe('GET /api/public/catalog', () => {
  it('沒設 PUBLIC_ORG_SLUG：404 PUBLIC_DISABLED', async () => {
    const res = await call(seed(), undefined);

    expect(res.status).toBe(404);
    expect(((await res.json()) as any).code).toBe('PUBLIC_DISABLED');
  });

  it('slug 對不到任何 org：同樣 404 PUBLIC_DISABLED', async () => {
    const res = await call(seed(), 'nope');

    expect(res.status).toBe(404);
    expect(((await res.json()) as any).code).toBe('PUBLIC_DISABLED');
  });

  // 擁有者 12-08：可報名班＝啟用、未結束、課程啟用、有今天以後的時段、開放線上報名
  it('只回部署那個 org、啟用中、未結束、課程啟用中、有今天以後時段的班', async () => {
    const res = await call(seed(), 'demo');
    const ids = ((await res.json()) as any).data.map((c: { classId: string }) => c.classId);

    expect(res.status).toBe(200);
    expect(ids.sort()).toEqual([id(11), id(12), id(20)]);
  });

  it('每班帶起訖日與開放試聽（試聽頁只拿 trialOpen 的班）', async () => {
    const byId = new Map(
      ((await (await call(seed(), 'demo')).json()) as any).data.map((c: { classId: string }) => [
        c.classId,
        c,
      ]),
    );

    expect(byId.get(id(11))).toMatchObject({
      startDate: '2026-09-01',
      endDate: null,
      trialOpen: true,
    });
    expect(byId.get(id(20))).toMatchObject({
      startDate: '2026-09-01',
      endDate: '2026-12-31',
      trialOpen: false,
    });
  });

  it('名額＝上限 − active／pending_payment（不算 withdrawn、不算別 org）；費用停用回 null', async () => {
    const res = await call(seed(), 'demo');
    const byId = new Map(
      ((await res.json()) as any).data.map((c: { classId: string }) => [c.classId, c]),
    );

    expect(byId.get(id(11))).toMatchObject({
      remainingSeats: 1,
      fee: { amount: 4500, billingMode: 'monthly', sessionCount: null },
      slots: [{ weekday: 2, startTime: '18:00', endTime: '20:00' }],
    });
    expect((byId.get(id(12)) as any).fee).toBeNull();
    // #2945：堂數包回幾堂，公開頁才寫得出「6,000 元／12 堂」
    expect((byId.get(id(20)) as any).fee).toEqual({
      amount: 6000,
      billingMode: 'session_pack',
      sessionCount: 12,
    });
  });

  it('沒有舊的 teacherNames 欄位（老師只走 teacherNicknames）', async () => {
    const body = JSON.stringify(await (await call(seed(), 'demo')).json());

    expect(body).not.toContain('teacherNames');
  });

  it('行政關掉「開放公開報名」的班不列（#1665 Q5）', async () => {
    const ids = ((await (await call(seed(), 'demo')).json()) as any).data.map(
      (c: { classId: string }) => c.classId,
    );

    expect(ids).not.toContain(id(17));
  });

  describe('老師：有暱稱用暱稱，沒填顯示本名（#1637 Q6，使用者 11-05 改判）', () => {
    const slot = (teacher: Record<string, unknown>, effective_to: string | null = null) => ({
      weekday: 3,
      start_time: '18:00:00',
      end_time: '20:00:00',
      effective_to,
      teacher,
    });
    const withTeachers = () =>
      createMultiOrgDb({
        organizations: [{ id: ORG, slug: 'demo' }],
        classes: [
          cls(id(21), { schedules: [slot({ display_name: '王小明', nickname: null })] }),
          cls(id(22), {
            schedules: [
              slot({ display_name: '陳大文', nickname: '大文老師' }),
              slot({ display_name: '陳大文', nickname: '大文老師' }),
              slot({ display_name: '林美玲', nickname: '   ' }),
              slot({ display_name: '張志豪', nickname: '過期老師' }, '2026-10-01'),
            ],
          }),
        ],
        enrollments: [],
      });

    it('沒設暱稱：顯示本名', async () => {
      const byId = new Map(
        ((await (await call(withTeachers(), 'demo')).json()) as any).data.map((c: any) => [
          c.classId,
          c,
        ]),
      );

      expect((byId.get(id(21)) as any).teacherNicknames).toEqual(['王小明']);
    });

    it('有暱稱用暱稱、空白暱稱當沒填退回本名；去重、不含過期時段', async () => {
      const byId = new Map(
        ((await (await call(withTeachers(), 'demo')).json()) as any).data.map((c: any) => [
          c.classId,
          c,
        ]),
      );

      // 陳大文有暱稱 → 只出暱稱；林美玲暱稱是空白 → 本名；張志豪的時段過期 → 不列
      expect((byId.get(id(22)) as any).teacherNicknames).toEqual(['大文老師', '林美玲']);
    });

    it('查詢同時選 nickname 與 display_name（fallback 才拿得到本名）', async () => {
      const db = withTeachers();
      const selects: string[] = [];
      const client = new Proxy(db.client as any, {
        get(target, prop) {
          if (prop !== 'from') return Reflect.get(target, prop);
          return (table: string) => {
            const builder = target.from(table);
            return new Proxy(builder, {
              get(b, p) {
                if (p === 'select')
                  return (cols: string, o?: unknown) => {
                    selects.push(`${table}: ${cols}`);
                    return b.select(cols, o);
                  };
                const v = Reflect.get(b, p);
                return typeof v === 'function' ? v.bind(b) : v;
              },
            });
          };
        },
      });

      expect((await call({ ...db, client } as typeof db, 'demo')).status).toBe(200);
      const classSelect = selects.find((s) => s.startsWith('classes:')) ?? '';
      expect(classSelect).toContain('nickname');
      expect(classSelect).toContain('display_name');
    });
  });

  it('campuses：有開放班的分校的對外聯絡資訊（去重）', async () => {
    const json = (await (await call(seed(), 'demo')).json()) as any;

    expect(json.campuses).toEqual([
      {
        name: '信義校',
        phone: '02-2345-6789',
        address: '台北市信義區松仁路 1 號',
        // #2677：沒填營業時間 → null（成功畫面整行不畫）
        businessHours: null,
        // #2695：沒傳門口照 → null（成功畫面那區只顯示電話）
        photoUrl: null,
      },
    ]);
  });

  it('campuses：填了營業時間就帶出（去空白）', async () => {
    const db = createMultiOrgDb({
      organizations: [{ id: ORG, slug: 'demo' }],
      classes: [
        cls(id(11), {
          fee_template: { amount: 4500, billing_mode: 'monthly', is_active: true },
          campuses: {
            name: '信義校',
            phone: '02-2345-6789',
            address: null,
            business_hours: ' 週一至週五 14:00–21:00 ',
          },
        }),
      ],
    });
    const json = (await (await call(db, 'demo')).json()) as any;

    expect(json.campuses[0].businessHours).toBe('週一至週五 14:00–21:00');
  });

  // 擁有者 12-08：「適合」標籤同家長端 —— 班有填用班的，沒填退回課程的
  it('gradeLevels：班有填用班的、沒填用課程的', async () => {
    const db = createMultiOrgDb({
      organizations: [{ id: ORG, slug: 'demo' }],
      classes: [
        cls(id(11), { grade_levels: ['J1'], courses: course({ grade_levels: ['J2', 'J3'] }) }),
        cls(id(12), { grade_levels: [], courses: course({ grade_levels: ['J2', 'J3'] }) }),
      ],
      enrollments: [],
    });
    const byId = new Map(
      ((await (await call(db, 'demo')).json()) as any).data.map(
        (c: { classId: string; gradeLevels: string[] }) => [c.classId, c.gradeLevels],
      ),
    );
    expect([byId.get(id(11)), byId.get(id(12))]).toEqual([['J1'], ['J2', 'J3']]);
  });

  // 擁有者 12-08：表單每次打開都要看到現在的名額與開放狀態
  it('不快取', async () => {
    const res = await call(seed(), 'demo');

    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});
