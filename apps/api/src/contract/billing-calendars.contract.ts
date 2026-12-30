import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **期制**（billing-rules 規則 1，擁有者 12-07）對真的本機 PostgREST＋Postgres 跑（保留類：金額）。
 *
 * - DB：期繳方案一定指期制、其他模式一定不指（CHECK）；期制要是同機構的（複合 FK）
 * - API：同期制的期重疊 → 409 並說撞到哪一期；相鄰 → 可以；跨期制重疊跟機構開關走（預設 400，開了 201）
 * - 期列表的報名數與期 run：只算／只收方案期制＝這期期制的報名（真的 PostgREST embed 篩選）
 * - 期制的稽核寫得進去（audit_logs 的 resource_type CHECK 有 'billing_calendar'）
 *
 * fixture：學期制（上學期 2/1–7/31）、衝刺制（3/1–5/31，跟上學期重疊）；學生甲報學期制方案、乙報衝刺制方案。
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

const ctx = { orgId: '', userId: '' };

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
      set('campusScope', null);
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

run('期制（billing_calendars）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { term: '', exam: '', termPeriod: '', examPeriod: '', eA: '', eB: '', otherOrg: '' };
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('期制契約')", []);
    fx.otherOrg = await one("insert into organizations (name) values ('期制契約：別家')", []);
    const calendar = (name: string) =>
      one('insert into billing_calendars (org_id, name) values ($1, $2)', [ctx.orgId, name]);
    fx.term = await calendar('學期制');
    fx.exam = await calendar('衝刺制');
    const period = (calendarId: string, name: string, start: string, end: string) =>
      one(
        'insert into billing_periods (org_id, calendar_id, name, start_date, end_date) values ($1, $2, $3, $4, $5)',
        [ctx.orgId, calendarId, name, start, end],
      );
    fx.termPeriod = await period(fx.term, '上學期', '2026-02-01', '2026-07-31');
    fx.examPeriod = await period(fx.exam, '衝刺', '2026-03-01', '2026-05-31');
    const tpl = (name: string, calendarId: string) =>
      one(
        "insert into fee_templates (org_id, name, billing_mode, amount, calendar_id) values ($1, $2, 'period', 6000, $3)",
        [ctx.orgId, name, calendarId],
      );
    const termTpl = await tpl('學期期繳', fx.term);
    const examTpl = await tpl('衝刺期繳', fx.exam);

    const subject = await one('insert into subjects (org_id, name) values ($1, $2)', [
      ctx.orgId,
      '數學',
    ]);
    const campus = await one('insert into campuses (org_id, name) values ($1, $2)', [
      ctx.orgId,
      '本校',
    ]);
    const course = await one(
      'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
      [ctx.orgId, campus, '數學', subject],
    );
    const klass = await one(
      'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
      [ctx.orgId, campus, course, '數學班'],
    );
    const enroll = async (name: string, tplId: string) => {
      const student = await one(
        "insert into students (org_id, name, grade) values ($1, $2, 'J2')",
        [ctx.orgId, name],
      );
      return one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'period', $4, 6000, '2026-01-01')`,
        [ctx.orgId, klass, student, tplId],
      );
    };
    fx.eA = await enroll('甲', termTpl);
    fx.eB = await enroll('乙', examTpl);
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    const db = await pool!.connect();
    try {
      await db.query('BEGIN');
      await db.query('SET LOCAL session_replication_role = replica');
      await db.query(
        'DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE org_id = $1)',
        [ctx.orgId],
      );
      for (const t of [
        'invoices',
        'enrollments',
        'students',
        'classes',
        'courses',
        'subjects',
        'campuses',
        'fee_templates',
        'billing_periods',
        'billing_calendars',
        'audit_logs',
      ]) {
        await db.query(`DELETE FROM ${t} WHERE org_id = $1`, [ctx.orgId]);
      }
      await db.query('DELETE FROM organizations WHERE id = ANY($1)', [[ctx.orgId, fx.otherOrg]]);
      await db.query('COMMIT');
    } finally {
      db.release();
    }
  }, 120_000);

  describe('DB 約束', () => {
    const sqlError = async (sql: string, values: unknown[]) => {
      try {
        await q(sql, values);
        return null;
      } catch (err) {
        return (err as { code?: string }).code;
      }
    };

    it('期繳方案沒有期制 → CHECK 擋（23514）；月繳帶期制 → 也擋', async () => {
      expect(
        await sqlError(
          "insert into fee_templates (org_id, name, billing_mode, amount) values ($1, 'x', 'period', 1)",
          [ctx.orgId],
        ),
      ).toBe('23514');
      expect(
        await sqlError(
          "insert into fee_templates (org_id, name, billing_mode, amount, calendar_id) values ($1, 'y', 'monthly', 1, $2)",
          [ctx.orgId, fx.term],
        ),
      ).toBe('23514');
    });

    it('期指到別機構的期制 → 複合 FK 擋（23503）', async () => {
      expect(
        await sqlError(
          "insert into billing_periods (org_id, calendar_id, name, start_date, end_date) values ($1, $2, 'z', '2030-01-01', '2030-02-01')",
          [fx.otherOrg, fx.term],
        ),
      ).toBe('23503');
    });
  });

  describe('POST /api/billing-periods：同期制不重疊', () => {
    const create = (calendarId: string, name: string, startDate: string, endDate: string) =>
      call('POST', '/api/billing-periods', { calendarId, name, startDate, endDate });

    it('同期制重疊 → 409，說撞到「上學期」與日期', async () => {
      const res = await create(fx.term, '暑假', '2026-07-15', '2026-08-31');
      expect(res.status).toBe(409);
      expect(res.body['error']).toBe(
        '跟同一期制的「上學期」（2026-02-01 ～ 2026-07-31）重疊。同一期制裡的期不能重疊',
      );
    });

    it('相鄰（迄日＝下一期起日前一天）→ 201', async () => {
      expect((await create(fx.term, '下學期', '2026-08-01', '2027-01-31')).status).toBe(201);
    });

    // 易用性第 2 線④（擁有者 12-10）：跨期制重疊跟機構開關走；新機構的預設（migration DEFAULT false）＝不允許
    it('跨期制重疊：開關關著（預設）→ 400 講撞到哪一期、去哪裡開；打開後 → 201', async () => {
      const [org] = await q<{ allow_cross_calendar_overlap: boolean }>(
        'select allow_cross_calendar_overlap from organizations where id = $1',
        [ctx.orgId],
      );
      expect(org!.allow_cross_calendar_overlap).toBe(false);
      const blocked = await create(fx.exam, '暑期衝刺', '2026-07-01', '2026-08-31');
      expect([blocked.status, blocked.body['code']]).toEqual([400, 'CROSS_CALENDAR_OVERLAP']);
      expect(blocked.body['error']).toBe(
        '跟「學期制」的「上學期」（2026-02-01 ～ 2026-07-31）重疊。不同期制的期預設不能重疊；真的要重疊，請到「系統設定 › 繳費」打開「允許不同期制的期重疊」',
      );

      // 兩端都含（SQL 條件只有契約驗得到）：只撞一天也擋；相鄰可以
      const endEdge = await create(fx.exam, '寒假衝刺', '2027-01-31', '2027-02-10');
      expect([endEdge.status, endEdge.body['code']]).toEqual([400, 'CROSS_CALENDAR_OVERLAP']);
      expect(endEdge.body['error']).toContain('「下學期」（2026-08-01 ～ 2027-01-31）');
      const startEdge = await create(fx.exam, '春前衝刺', '2026-01-15', '2026-02-01');
      expect([startEdge.status, startEdge.body['code']]).toEqual([400, 'CROSS_CALENDAR_OVERLAP']);
      expect(startEdge.body['error']).toContain('「上學期」（2026-02-01 ～ 2026-07-31）');
      expect((await create(fx.exam, '寒假衝刺', '2027-02-01', '2027-02-28')).status).toBe(201);

      const put = await call('PATCH', '/api/org/settings', { allowCrossCalendarOverlap: true });
      expect([put.status, put.body['allowCrossCalendarOverlap']]).toEqual([200, true]);
      expect((await create(fx.exam, '暑期衝刺', '2026-07-01', '2026-08-31')).status).toBe(201);
    });
  });

  it('GET /api/billing-periods：報名數只算方案期制＝這期期制的（日期都重疊）', async () => {
    const res = await call('GET', '/api/billing-periods');
    const rows = res.body['data'] as Array<{ id: string; overlappingEnrollmentCount: number }>;
    const count = (id: string) => rows.find((r) => r.id === id)?.overlappingEnrollmentCount;
    expect([count(fx.termPeriod), count(fx.examPeriod)]).toEqual([1, 1]);
  });

  it('POST /api/billing-runs 期 run：只開這期期制的報名；兩期各跑一次，每筆只被收一次', async () => {
    expect(
      (await call('POST', '/api/billing-runs', { billingPeriodId: fx.termPeriod })).status,
    ).toBe(200);
    expect(
      (await call('POST', '/api/billing-runs', { billingPeriodId: fx.examPeriod })).status,
    ).toBe(200);
    const items = await q<{ enrollment_id: string; billing_period_id: string }>(
      `select ii.enrollment_id, ii.billing_period_id from invoice_items ii
         join invoices i on i.id = ii.invoice_id
        where i.org_id = $1 and ii.type = 'tuition' order by ii.billing_period_id = $2 desc`,
      [ctx.orgId, fx.termPeriod],
    );
    expect(items).toEqual([
      { enrollment_id: fx.eA, billing_period_id: fx.termPeriod },
      { enrollment_id: fx.eB, billing_period_id: fx.examPeriod },
    ]);
  });

  it('期制新增、改名、停用；稽核寫得進去（resource_type 有 billing_calendar）', async () => {
    const created = await call('POST', '/api/billing-calendars', { name: '暑期制' });
    expect(created.status).toBe(201);
    const id = (created.body['data'] as { id: string }).id;
    expect((await call('POST', '/api/billing-calendars', { name: '暑期制' })).status).toBe(409);
    const updated = await call('PUT', `/api/billing-calendars/${id}`, {
      name: '暑期班制',
      isActive: false,
    });
    expect(updated.body['data']).toMatchObject({ name: '暑期班制', isActive: false });
    // 停用的期制不能再長新的期
    const period = await call('POST', '/api/billing-periods', {
      calendarId: id,
      name: '暑期',
      startDate: '2026-07-01',
      endDate: '2026-08-31',
    });
    expect([period.status, period.body['code']]).toEqual([400, 'CALENDAR_INACTIVE']);

    // 稽核是背景寫（fire-and-forget），等它落地；兩筆各寫各的，誰先寫進去不一定（#3561）
    let actions: string[] = [];
    for (let i = 0; i < 20 && actions.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 100));
      actions = (
        await q<{ action: string }>(
          "select action from audit_logs where org_id = $1 and resource_type = 'billing_calendar' and resource_id = $2",
          [ctx.orgId, id],
        )
      ).map((r) => r.action);
    }
    expect(actions.sort()).toEqual(['create', 'update']);
  });
});
