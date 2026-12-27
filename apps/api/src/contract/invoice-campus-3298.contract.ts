import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **一張帳單只屬於一間分校（#3298，走查六 R24）**，對真的本機 PostgREST＋Postgres 跑。
 *
 * fixture：甲在 C1、C2 兩校都報名（月繳 1000／2000），3 月在 C1 訂兩份便當（65）、在 C2 訂一份（90）。
 * 開帳拆成兩張、便當各進各的；每一頁選 C1＋選 C2＝全部；只管 C1 的人只看得到 C1 那張。
 */
const URL = process.env['SUPABASE_URL'];
const KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'];
const DB = process.env['DATABASE_URL'];
if ((!URL || !KEY || !DB) && process.env['CONTRACT_REQUIRED']) {
  throw new Error(
    '[contract] CONTRACT_REQUIRED 但沒有 SUPABASE_URL／SUPABASE_SERVICE_ROLE_KEY／DATABASE_URL',
  );
}
const run = URL && KEY && DB ? describe : describe.skip;

const pool = DB ? new Pool({ connectionString: DB }) : null;
afterAll(() => pool?.end());

const ctx: { orgId: string; userId: string; campusScope: string[] | null } = {
  orgId: '',
  userId: '',
  campusScope: null,
};

vi.mock('../middleware/auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('../middleware/auth')>();
  const { createMiddleware } = await import('hono/factory');
  return {
    ...original,
    authMiddleware: createMiddleware(async (c, next) => {
      const supabase = createServiceClientFromEnv({
        SUPABASE_URL: URL!,
        SUPABASE_SECRET_KEY: KEY!,
      } as never);
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', ['admin']);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', ctx.campusScope);
      // 開帳寫入走 withTx（#1943），要 connect
      set('auth', {
        pool: {
          query: pool!.query.bind(pool),
          connect: pool!.connect.bind(pool),
          end: async () => undefined,
        },
      });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('一張帳單只屬於一間分校（#3298）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { c1: '', c2: '', student: '', e1: '', e2: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3298 契約：帳單分校')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.student = await one("insert into students (org_id, name, grade) values ($1, '甲', 'J2')", [
      ctx.orgId,
    ]);
    for (const [key, enrollment, amount, meals, price, start] of [
      ['c1', 'e1', 1000, 2, 65, '18:00'],
      ['c2', 'e2', 2000, 1, 90, '14:00'],
    ] as const) {
      fx[key] = await one('insert into campuses (org_id, name) values ($1, $2)', [ctx.orgId, key]);
      const course = await one(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
        [ctx.orgId, fx[key], `數學 ${key}`, subject],
      );
      const klass = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, fx[key], course, `班 ${key}`],
      );
      fx[enrollment] = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', $4, '2026-01-01')`,
        [ctx.orgId, klass, fx.student, amount],
      );
      // 1/5 開課（開課前的月份不開學費，#3529）；5/4 兩校都有課，C2 比較早
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         select $1, $2, d::date, $3, '20:00', 'scheduled', 'unassigned'
           from unnest(array['2026-01-05', '2026-05-04']) d`,
        [ctx.orgId, klass, start],
      );
      await q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, ordered, chargeable, unit_price)
         select $1, $2, $3, $4::date + d, true, true, $5 from generate_series(0, $6 - 1) d`,
        [ctx.orgId, fx[key], fx.student, key === 'c1' ? '2026-03-02' : '2026-03-09', price, meals],
      );
    }
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'update meal_records set invoice_item_id = null where org_id = $1',
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from meal_records where org_id = $1',
      'delete from sessions where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from classes where org_id = $1',
      'delete from courses where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
  }, 120_000);

  const call = async (scope: string[] | null, method: string, path: string, body?: unknown) => {
    ctx.campusScope = scope;
    try {
      const res = await app.request(
        `/api${path}`,
        {
          method,
          headers: { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        env,
      );
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    } finally {
      ctx.campusScope = null;
    }
  };

  it('開帳：一位學生兩張，學費與便當各進各校；預覽先說兩張、金額一樣', async () => {
    const preview = await call(null, 'POST', '/billing-runs/preview', { periodMonth: '2026-03' });
    expect(preview.body).toMatchObject({
      students: 1,
      invoices: 2,
      tuitionTotal: 3000,
      mealRecords: 3,
      mealTotal: 220,
    });
    const run = await call(null, 'POST', '/billing-runs', { periodMonth: '2026-03' });
    expect(run.body).toMatchObject({
      invoicesCreated: 2,
      mealRecordsSettled: 3,
      failedStudents: [],
    });
    expect(
      await q(
        `select c.name, sum(ii.amount)::int total,
                (select count(*)::int from meal_records m join invoice_items mi on mi.id = m.invoice_item_id
                  where mi.invoice_id = i.id and m.campus_id = i.campus_id) meals
           from invoices i join campuses c on c.id = i.campus_id join invoice_items ii on ii.invoice_id = i.id
          where i.org_id = $1 group by i.id, c.name order by c.name`,
        [ctx.orgId],
      ),
    ).toEqual([
      { name: 'c1', total: 1130, meals: 2 },
      { name: 'c2', total: 2090, meals: 1 },
    ]);
    const again = await call(null, 'POST', '/billing-runs', { periodMonth: '2026-03' });
    expect(again.body['invoicesCreated']).toBe(0);
  });

  it('列表、彙總、報表：選 C1＋選 C2＝全部；只管 C1 的人看到的＝選 C1', async () => {
    const [{ day }] = (await q<{ day: string }>(
      'select issued_at::text as day from invoices where org_id = $1 limit 1',
      [ctx.orgId],
    )) as [{ day: string }];
    const read = async (scope: string[] | null, campusId?: string) => {
      const pick = campusId ? `campusId=${campusId}` : '';
      const list = await call(scope, 'GET', `/invoices?${pick}`);
      const summary = await call(scope, 'GET', `/invoices/summary?${pick}`);
      const report = await call(
        scope,
        'GET',
        `/reports/revenue?dateFrom=${day}&dateTo=${day}&groupBy=campus&${pick}`,
      );
      return {
        invoices: list.body['meta'].total as number,
        outstanding: summary.body['outstanding'] as number,
        billed: report.body['summary'].billed as number,
        groups: (report.body['groups'] as Array<{ key: string }>).map((g) => g.key).sort(),
      };
    };
    const c1 = await read(null, fx.c1);
    expect(c1).toEqual({ invoices: 1, outstanding: 1130, billed: 1130, groups: ['c1'] });
    expect(await read(null, fx.c2)).toEqual({
      invoices: 1,
      outstanding: 2090,
      billed: 2090,
      groups: ['c2'],
    });
    expect(await read(null)).toEqual({
      invoices: 2,
      outstanding: 3220,
      billed: 3220,
      groups: ['c1', 'c2'],
    });
    expect(await read([fx.c1])).toEqual(c1);
  });

  it('跨校的項目擋下：開單、加明細都是 400，什麼都沒寫', async () => {
    const count = async () =>
      (
        await q<{ n: number }>(
          `select (select count(*) from invoices where org_id = $1)::int
                + (select count(*) from invoice_items ii join invoices i on i.id = ii.invoice_id
                    where i.org_id = $1)::int n`,
          [ctx.orgId],
        )
      )[0]!.n;
    const before = await count();
    const item = (enrollmentId: string) => ({ type: 'tuition', enrollmentId, amount: 1 });
    const created = await call(null, 'POST', '/invoices', {
      studentId: fx.student,
      items: [item(fx.e1), item(fx.e2)],
    });
    expect(created.status).toBe(400);
    expect(created.body['code']).toBe('INVOICE_CROSS_CAMPUS');
    const [inv] = await q<{ id: string }>('select id from invoices where campus_id = $1', [fx.c1]);
    const added = await call(null, 'POST', `/invoices/${inv!.id}/items`, item(fx.e2));
    expect(added.status).toBe(400);
    expect(added.body['code']).toBe('INVOICE_CROSS_CAMPUS');
    expect(await count()).toBe(before);
  });

  it('訂餐：沒選分校算當天最早那堂的 C2；之後 C1 看得到、寫著在 C2 訂了，但改不動', async () => {
    const save = (scope: string[] | null, unitPrice: number, campusId?: string) =>
      call(scope, 'POST', '/meals/batch', {
        date: '2026-05-04',
        ...(campusId ? { campusId } : {}),
        rows: [{ studentId: fx.student, ordered: true, unitPrice }],
      });
    const saved = () =>
      q(
        'select campus_id, unit_price::int from meal_records where org_id = $1 and meal_date = $2',
        [ctx.orgId, '2026-05-04'],
      );
    expect((await save(null, 80)).body['updated']).toBe(1);
    expect(await saved()).toEqual([{ campus_id: fx.c2, unit_price: 80 }]);

    for (const attempt of [() => save([fx.c1], 5), () => save(null, 5, fx.c1)]) {
      expect((await attempt()).body).toMatchObject({
        updated: 0,
        otherCampusStudentIds: [fx.student],
      });
    }
    expect(await saved()).toEqual([{ campus_id: fx.c2, unit_price: 80 }]);

    const c1 = await call([fx.c1], 'GET', '/meals?date=2026-05-04');
    expect(c1.body['data']).toMatchObject([{ studentId: fx.student, otherCampusName: 'c2' }]);
    expect(c1.body['meta']).toMatchObject({ total: 0, totalAmount: 0 });
  });

  it('訂餐：C1 那份取消後在「全部分校」重訂，那天只剩 C2 有課 → 記 C2（#3468）', async () => {
    const date = '2026-05-06';
    await q(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       select org_id, class_id, $2, '14:00', '15:00', 'scheduled', 'unassigned' from enrollments where id = $1`,
      [fx.e2, date],
    );
    await q(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, ordered, unit_price)
       values ($1, $2, $3, $4, false, 80)`,
      [ctx.orgId, fx.c1, fx.student, date],
    );
    const res = await call(null, 'POST', '/meals/batch', {
      date,
      rows: [{ studentId: fx.student, ordered: true, unitPrice: 80 }],
    });
    expect(res.body['updated']).toBe(1);
    expect(
      await q('select campus_id, ordered from meal_records where org_id = $1 and meal_date = $2', [
        ctx.orgId,
        date,
      ]),
    ).toEqual([{ campus_id: fx.c2, ordered: true }]);

    // 當天沒課、另外訂餐的人：查不到課就用原本那份的分校
    const noClass = '2026-05-07';
    await q(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, ordered, unit_price)
       values ($1, $2, $3, $4, false, 80)`,
      [ctx.orgId, fx.c1, fx.student, noClass],
    );
    const again = await call(null, 'POST', '/meals/batch', {
      date: noClass,
      rows: [{ studentId: fx.student, ordered: true, unitPrice: 80 }],
    });
    expect(again.body['updated']).toBe(1);
    expect(
      await q('select campus_id, ordered from meal_records where org_id = $1 and meal_date = $2', [
        ctx.orgId,
        noClass,
      ]),
    ).toEqual([{ campus_id: fx.c1, ordered: true }]);
  });

  it('資料庫不收沒有分校的帳單與便當', async () => {
    await expect(
      q('insert into invoices (org_id, student_id) values ($1, $2)', [ctx.orgId, fx.student]),
    ).rejects.toMatchObject({ code: '23502', column: 'campus_id' });
    await expect(
      q("insert into meal_records (org_id, student_id, meal_date) values ($1, $2, '2026-06-01')", [
        ctx.orgId,
        fx.student,
      ]),
    ).rejects.toMatchObject({ code: '23502', column: 'campus_id' });
  });

  it('稽核紀錄的分校看帳單自己那一欄（純便當的帳單也推得出來）', async () => {
    const inv = await one(
      'insert into invoices (org_id, campus_id, student_id) values ($1, $2, $3)',
      [ctx.orgId, fx.c2, fx.student],
    );
    expect(await q("select audit_campus_ids('invoice', $1) as ids", [inv])).toEqual([
      { ids: [fx.c2] },
    ]);
  });
});
