import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { lockClassSeats } from '../lib/class-seats';
import {
  batchEnrollWithFirstInvoices,
  directEnrollWithFirstInvoice,
} from '../lib/enrollment-first-invoice';
import { writeParentRows } from '../lib/parent-create';
import { PERMISSIONS } from '../lib/permissions';
import { withTx } from '../lib/pg-tx';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#3367（擁有者 12-25 R30）：班的結束日過了就不能再加學生、也不能排試聽**，對真 DB。
 *
 * 每個入口各走一次：結束日＝昨天 → 400 `CLASS_ENDED`、訊息帶哪天、整個機構一筆都沒多；
 * 結束日＝今天 → 照常成立（結束當天還可以）。
 *
 * **#3487：班級自己停用的也擋**，同一批入口；只停用課程不擋（#3463）。
 *
 * 路由有前置檢查先擋（訊息早一步），真正的擋點在鎖班的交易裡 —— 下面另外直接叫寫入那一層，
 * 免得前置檢查替它擋住、拿掉了也看不出來。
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
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('已結束的班不能再加學生（#3367）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = {
    ENVIRONMENT: 'contract',
    WEB_URL: 'http://localhost:4200',
    ALLOWED_ORIGINS: '',
    DATABASE_URL: DB,
    BETTER_AUTH_SECRET: 'contract-secret-at-least-32-characters-long',
    BETTER_AUTH_URL: 'http://localhost:8787',
    PLACEHOLDER_EMAIL_DOMAIN: 'phone.internal',
  };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const auth = createAuth(
    {
      DATABASE_URL: DB ?? '',
      BETTER_AUTH_SECRET: 'contract-secret-at-least-32-characters-long',
      BETTER_AUTH_URL: 'http://localhost:8787',
      WEB_URL: 'http://localhost:4200',
      ALLOWED_ORIGINS: '',
      LINE_CLIENT_ID: '',
      LINE_CLIENT_SECRET: '',
    } as never,
    () => undefined,
  );
  const today = getCurrentTaipeiDateString();
  const yesterday = addDaysToDateString(today, -1);
  const [, ym, yd] = yesterday.split('-').map(Number);
  const INACTIVE = { error: '這班已停用', code: 'CLASS_INACTIVE' };
  const ENDED = { error: `這班 ${ym}/${yd} 已結束`, code: 'CLASS_ENDED' };
  const fx = { campus: '', otherCampus: '', course: '', source: '', fee: '' };
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;

  let seq = 0;
  const klass = (endDate: string | null, campus = fx.campus, active = true) =>
    one(
      `insert into classes (org_id, campus_id, course_id, name, end_date, is_active)
       values ($1, $2, $3, $4, $5, $6)`,
      [ctx.orgId, campus, fx.course, `班 ${++seq}`, endDate, active],
    );
  const student = () =>
    one("insert into students (org_id, name, grade) values ($1, $2, 'J1')", [
      ctx.orgId,
      `學生 ${++seq}`,
    ]);
  const plan = () => ({ billingMode: 'monthly' as const, feeTemplateId: fx.fee });
  const email = () => `c3367-${crypto.randomUUID()}@example.com`;

  /** 整個機構現在有幾筆：擋下來的那次，前後要一模一樣 */
  const written = async () =>
    (
      await q<Record<string, number>>(
        `select (select count(*)::int from enrollments where org_id = $1) enrollments,
                (select count(*)::int from invoices where org_id = $1) invoices,
                (select count(*)::int from students where org_id = $1) students,
                (select count(*)::int from parents where org_id = $1) parents,
                (select count(*)::int from trial_requests where org_id = $1) trials,
                (select count(*)::int from ba_user where email like 'c3367-%') accounts,
                (select count(*)::int from trial_requests where org_id = $1 and status = 'pending') pending_trials,
                (select count(*)::int from enrollment_requests where org_id = $1 and status = 'pending') pending_requests`,
        [ctx.orgId],
      )
    )[0]!;

  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3367 契約：已結束的班')", []);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, 'c1')", [ctx.orgId]);
    fx.otherCampus = await one("insert into campuses (org_id, name) values ($1, 'c2')", [
      ctx.orgId,
    ]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    fx.fee = await one(
      "insert into fee_templates (org_id, name, billing_mode, amount) values ($1, 'm', 'monthly', 3100)",
      [ctx.orgId],
    );
    await q("insert into schools (org_id, name) values ($1, '某國中')", [ctx.orgId]);
    // 複製名單的來源班：本身已結束也可以當來源
    fx.source = await klass(yesterday);
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
      [ctx.orgId, fx.source, await student()],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    const users = await q<{ id: string }>("select id from ba_user where email like 'c3367-%'");
    for (const sql of [
      'delete from trial_sessions where trial_request_id in (select id from trial_requests where org_id = $1)',
      'delete from trial_requests where org_id = $1',
      'delete from enrollment_requests where org_id = $1',
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from parent_student_relations where parent_id in (select id from parents where org_id = $1)',
      'delete from parents where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from schools where org_id = $1',
      'delete from fee_templates where org_id = $1',
      'delete from sessions where org_id = $1',
      'delete from schedules where class_id in (select id from classes where org_id = $1)',
      'delete from classes where org_id = $1',
      'delete from courses where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from invoice_no_counters where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
    const authCtx = await auth.$context;
    for (const { id } of users) {
      await q('delete from user_roles where user_id = $1', [id]);
      await authCtx.internalAdapter.deleteUser(id);
    }
  }, 120_000);

  const post = async (path: string, body: unknown) => {
    const res = await app.request(
      `/api${path}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  /** 每個入口：先備好要用的資料（不算進「寫了什麼」），回傳真的送出去的那一步 */
  const entries: Array<[string, (classId: string) => Promise<() => ReturnType<typeof post>>]> = [
    [
      '直接報名',
      async (classId) => {
        const studentId = await student();
        return () => post('/enrollments', { classId, studentId, ...plan(), firstInvoice: {} });
      },
    ],
    [
      '批次報名（班級頁加入學生、Excel 匯入名冊）',
      async (classId) => {
        const studentIds = [await student(), await student()];
        return () => post('/enrollments/batch', { classId, studentIds, ...plan() });
      },
    ],
    [
      '複製名單',
      async (classId) => () =>
        post('/enrollments/copy-from-class', {
          sourceClassId: fx.source,
          targetClassId: classId,
          statuses: ['active'],
          ...plan(),
        }),
    ],
    [
      'Excel 名冊比對',
      async (classId) => () =>
        post('/enrollments/batch-match', { classId, items: [{ name: '甲', school: '某國中' }] }),
    ],
    [
      '核准家長的報名申請',
      async (classId) => {
        const id = await one(
          'insert into enrollment_requests (org_id, student_id, class_id, requested_by) values ($1, $2, $3, $4)',
          [ctx.orgId, await student(), classId, ctx.userId],
        );
        return () =>
          post(`/parent-requests/enrollment/${id}/approve`, { ...plan(), effectiveFrom: today });
      },
    ],
    [
      '匯入家長並報名',
      async (classId) => () =>
        post('/parents/batch-import', {
          rows: [
            {
              parentName: '匯入家長',
              parentEmail: email(),
              studentName: `匯入 ${++seq}`,
              studentGrade: 'J1',
              studentSchool: '某國中',
            },
          ],
          enroll: { classId, ...plan() },
        }),
    ],
    [
      '新增家長並報名',
      async (classId) => () =>
        post('/parents', {
          name: '新家長',
          email: email(),
          newStudent: { name: `新生 ${++seq}`, grade: 'J1' },
          enroll: { classId, ...plan() },
        }),
    ],
    [
      '新增家長並申請試聽',
      async (classId) => () =>
        post('/parents', {
          name: '新家長',
          email: email(),
          newStudent: { name: `新生 ${++seq}`, grade: 'J1' },
          trial: { courseId: fx.course, classId },
        }),
    ],
    [
      '安排試聽',
      async (classId) => {
        const id = await one(
          'insert into trial_requests (org_id, student_id, course_id, requested_by) values ($1, $2, $3, $4)',
          [ctx.orgId, await student(), fx.course, ctx.userId],
        );
        const session = await one(
          `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
           values ($1, $2, $3, '17:00', '19:00', 'scheduled', 'unassigned')`,
          [ctx.orgId, classId, today],
        );
        return () =>
          post(`/parent-requests/trial/${id}/schedule`, { classId, sessionIds: [session] });
      },
    ],
  ];

  it.each(entries)(
    '%s：昨天結束的班 400 帶日期、一筆都沒寫；今天結束的可以',
    async (_, prepare) => {
      const blocked = await prepare(await klass(yesterday));
      const before = await written();
      const out = await blocked();
      expect(out).toMatchObject({ status: 400, body: ENDED });
      expect(await written()).toEqual(before);

      const ok = await (await prepare(await klass(today)))();
      expect([200, 201], JSON.stringify(ok.body)).toContain(ok.status);
    },
  );

  describe('班級自己停用（#3487）', () => {
    it.each(entries)('%s：400、一筆都沒寫', async (_, prepare) => {
      const blocked = await prepare(await klass(null, fx.campus, false));
      const before = await written();
      expect(await blocked()).toMatchObject({ status: 400, body: INACTIVE });
      expect(await written()).toEqual(before);
    });

    it.each([null, today])(
      '按下停用（結束日 %s）後馬上直接報名：擋下、沒開帳單',
      async (endDate) => {
        const classId = await klass(endDate);
        const studentId = await student();
        const before = await written();
        const off = await app.request(
          `/api/classes/${classId}/end`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ deactivate: true }),
          },
          env,
        );
        expect(off.status).toBe(200);
        const out = await post('/enrollments', { classId, studentId, ...plan(), firstInvoice: {} });
        expect(out).toMatchObject({ status: 400, body: INACTIVE });
        expect(await written()).toEqual(before);
      },
    );

    describe('停用只能走「提前結束」（#3522）', () => {
      const send = async (method: string, path: string, body?: object) => {
        const res = await app.request(
          `/api/classes/${path}`,
          {
            method,
            headers: { 'content-type': 'application/json' },
            ...(body ? { body: JSON.stringify(body) } : {}),
          },
          env,
        );
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
      };
      const look = async (id: string) =>
        (
          await q<{ name: string; is_active: boolean }>(
            'select name, is_active from classes where id = $1',
            [id],
          )
        )[0]!;
      const USE_END = {
        status: 409,
        body: { error: '要讓班提前結束，請用「提前結束」', code: 'CLASS_END_REQUIRED' },
      };

      it('編輯班級：開班中的送 isActive:false → 409、班名也沒存；恢復開班、已停用的再存照舊', async () => {
        const open = await klass(null);
        const was = await look(open);
        expect(await send('PUT', open, { name: '改名', isActive: false })).toEqual(USE_END);
        expect(await look(open)).toEqual(was);
        expect((await send('PUT', open, { name: '改名', isActive: true })).status).toBe(200);
        expect(await look(open)).toEqual({ name: '改名', is_active: true });

        const off = await klass(null, fx.campus, false);
        expect((await send('PUT', off, { name: '停用的班', isActive: false })).status).toBe(200);
        expect(await look(off)).toEqual({ name: '停用的班', is_active: false });
        expect((await send('PUT', off, { isActive: true })).status).toBe(200);
        expect(await look(off)).toEqual({ name: '停用的班', is_active: true });
      });

      const plus = (n: number) => addDaysToDateString(today, n);
      it('走提前結束以後，編輯視窗照新的結束日再存：收，不當成又改早', async () => {
        const id = await klass(plus(60));
        expect((await send('POST', `${id}/end`, { endDate: plus(10) })).status).toBe(200);
        const again = { name: '收完改名', endDate: plus(10) };
        expect((await send('PUT', id, again)).status).toBe(200);
        expect((await look(id)).name).toBe('收完改名');
      });

      it('讀完之後、寫入之前有人改了結束日：409、什麼都不蓋', async () => {
        const id = await klass(plus(60));
        const was = await look(id);
        const other = await pool!.connect();
        try {
          await other.query('begin');
          await other.query('update classes set end_date = $2 where id = $1', [id, plus(5)]);
          const saving = send('PUT', id, { name: '改名', endDate: plus(90) });
          await vi.waitFor(async () =>
            expect(
              await q(
                "select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
              ),
            ).not.toHaveLength(0),
          );
          await other.query('commit');
          expect(await saving).toMatchObject({ status: 409, body: { code: 'CLASS_CHANGED' } });
        } finally {
          other.release();
        }
        expect(await look(id)).toEqual(was);
        expect(await q('select end_date::text as e from classes where id = $1', [id])).toEqual([
          { e: plus(5) },
        ]);
      });

      it('切換：停用的班開得回來；開班中的 → 409、沒停用', async () => {
        const id = await klass(null, fx.campus, false);
        expect((await send('PATCH', `${id}/toggle-active`)).status).toBe(200);
        expect((await look(id)).is_active).toBe(true);
        expect(await send('PATCH', `${id}/toggle-active`)).toEqual(USE_END);
        expect((await look(id)).is_active).toBe(true);
      });
    });

    it('停用又已結束：說哪天結束；範圍外照樣 404', async () => {
      const studentId = await student();
      const send = (classId: string) =>
        post('/enrollments', { classId, studentId, ...plan(), firstInvoice: {} });
      expect(await send(await klass(yesterday, fx.campus, false))).toMatchObject({ body: ENDED });
      ctx.campusScope = [fx.campus];
      try {
        const out = await send(await klass(null, fx.otherCampus, false));
        expect(out).toMatchObject({ status: 404, body: { code: 'CLASS_NOT_FOUND' } });
      } finally {
        ctx.campusScope = null;
      }
    });

    it('只停用課程、班還開著：每個入口照常可以（#3463）', async () => {
      await q('update courses set is_active = false where id = $1', [fx.course]);
      try {
        for (const [name, prepare] of entries) {
          const ok = await (await prepare(await klass(null)))();
          expect([200, 201], `${name} ${JSON.stringify(ok.body)}`).toContain(ok.status);
        }
      } finally {
        await q('update courses set is_active = true where id = $1', [fx.course]);
      }
    });
  });

  it('範圍外的班照樣 404，不說它哪天結束', async () => {
    const classId = await klass(yesterday, fx.otherCampus);
    const studentId = await student();
    ctx.campusScope = [fx.campus];
    try {
      const out = await post('/enrollments', { classId, studentId, ...plan(), firstInvoice: {} });
      expect(out).toMatchObject({ status: 404, body: { code: 'CLASS_NOT_FOUND' } });
    } finally {
      ctx.campusScope = null;
    }
  });

  it('撞課又已結束：直接說已結束，不先跳撞課', async () => {
    const [classId, other] = [await klass(yesterday), await klass(null)];
    const studentId = await student();
    await q(
      `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
       select unnest($1::uuid[]), 2, '18:00', '20:00', '2026-01-01'`,
      [[classId, other]],
    );
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
      [ctx.orgId, other, studentId],
    );
    const single = await post('/enrollments', { classId, studentId, ...plan(), firstInvoice: {} });
    expect(single).toMatchObject({ status: 400, body: ENDED });
    const batch = await post('/enrollments/batch', { classId, studentIds: [studentId], ...plan() });
    expect(batch).toMatchObject({ status: 400, body: ENDED });
  });

  it('額滿又已結束：說已結束，不是額滿', async () => {
    const classId = await klass(yesterday);
    await q('update classes set max_students = 1 where id = $1', [classId]);
    const r = await withTx(pool!, async (db) =>
      lockClassSeats(db, {
        orgId: ctx.orgId,
        classId,
        studentIds: [await student(), await student()],
        effectiveFrom: today,
      }),
    );
    expect(r).toEqual({ status: 'class-ended', campusId: fx.campus, endDate: yesterday });
  });

  describe('還沒結束的班：開始日不能晚於結束日（#3392）', () => {
    const ends = addDaysToDateString(today, 10);
    const [, em, ed] = ends.split('-').map(Number);
    const LATE = {
      error: `這班 ${em}/${ed} 結束，開始日不能晚於 ${em}/${ed}`,
      code: 'ENROLLMENT_AFTER_CLASS_END',
    };

    /** 收開始日的三個入口（其他入口的開始日一律是今天） */
    const dated: Array<
      [string, (classId: string, effectiveFrom: string) => Promise<() => ReturnType<typeof post>>]
    > = [
      [
        '直接報名',
        async (classId, effectiveFrom) => {
          const studentId = await student();
          return () =>
            post('/enrollments', {
              classId,
              studentId,
              ...plan(),
              effectiveFrom,
              firstInvoice: {},
            });
        },
      ],
      [
        '批次報名（Excel 匯入名冊）',
        async (classId, effectiveFrom) => {
          const studentIds = [await student(), await student()];
          return () =>
            post('/enrollments/batch', { classId, studentIds, ...plan(), effectiveFrom });
        },
      ],
      [
        '核准家長的報名申請',
        async (classId, effectiveFrom) => {
          const id = await one(
            'insert into enrollment_requests (org_id, student_id, class_id, requested_by) values ($1, $2, $3, $4)',
            [ctx.orgId, await student(), classId, ctx.userId],
          );
          return () =>
            post(`/parent-requests/enrollment/${id}/approve`, { ...plan(), effectiveFrom });
        },
      ],
    ];

    it.each(dated)('%s：晚一天 400 帶日期、一筆都沒寫；結束當天開始可以', async (_, prepare) => {
      const classId = await klass(ends);
      const blocked = await prepare(classId, addDaysToDateString(ends, 1));
      const before = await written();
      expect(await blocked()).toMatchObject({ status: 400, body: LATE });
      expect(await written()).toEqual(before);

      const ok = await (await prepare(classId, ends))();
      expect([200, 201], JSON.stringify(ok.body)).toContain(ok.status);
    });

    it('已結束的先說已結束；額滿的先說開始日；範圍外的班照樣 404', async () => {
      const studentId = await student();
      const send = (classId: string, effectiveFrom: string) =>
        post('/enrollments', { classId, studentId, ...plan(), effectiveFrom, firstInvoice: {} });
      expect(await send(await klass(yesterday), today)).toMatchObject({ status: 400, body: ENDED });

      const full = await klass(ends);
      await q('update classes set max_students = 1 where id = $1', [full]);
      const seats = await withTx(pool!, async (db) =>
        lockClassSeats(db, {
          orgId: ctx.orgId,
          classId: full,
          studentIds: [await student(), await student()],
          effectiveFrom: addDaysToDateString(ends, 1),
        }),
      );
      expect(seats).toEqual({ status: 'class-ended', campusId: fx.campus, endDate: ends });

      ctx.campusScope = [fx.campus];
      try {
        const out = await send(await klass(ends, fx.otherCampus), addDaysToDateString(ends, 1));
        expect(out).toMatchObject({ status: 404, body: { code: 'CLASS_NOT_FOUND' } });
      } finally {
        ctx.campusScope = null;
      }
    });

    it('寫入那一層自己也擋（不靠路由的前置檢查）', async () => {
      const classId = await klass(ends);
      const studentId = await student();
      const input = {
        orgId: ctx.orgId,
        userId: ctx.userId,
        classId,
        ...plan(),
        scope: null,
        effectiveFrom: addDaysToDateString(ends, 1),
        issuedAt: today,
        sessionCount: null,
      };
      const before = await written();
      expect(
        await directEnrollWithFirstInvoice(pool!, {
          ...input,
          studentId,
          agreedAmount: null,
          adjustmentNote: null,
          effectiveTo: null,
          amount: null,
          amountNote: null,
          dueDate: null,
          notes: null,
          canSetPrice: true,
        }),
      ).toEqual({ status: 'class-ended', endDate: ends });
      expect(
        await batchEnrollWithFirstInvoices(pool!, { ...input, studentIds: [studentId] }),
      ).toEqual({ status: 'class-ended', endDate: ends });
      expect(await written()).toEqual(before);
    });
  });

  it('產生課堂與預覽（#3413）：已結束的班 400 帶日期、一堂都沒寫；今天結束的可以；範圍外 404', async () => {
    const withSlots = async (endDate: string, campus = fx.campus) => {
      const classId = await klass(endDate, campus);
      await q(
        `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
         select $1, d, '18:00', '20:00', $2 from generate_series(1, 7) d`,
        [classId, yesterday],
      );
      return classId;
    };
    const range = { from: yesterday, to: today };
    const generate = (classId: string) => post(`/classes/${classId}/sessions/generate`, range);
    const preview = async (classId: string) => {
      const res = await app.request(
        `/api/classes/${classId}/sessions/preview?${new URLSearchParams(range)}`,
        {},
        env,
      );
      return { status: res.status, body: await res.json() };
    };
    const sessions = async (classId: string) =>
      (
        await q<{ n: number }>('select count(*)::int n from sessions where class_id = $1', [
          classId,
        ])
      )[0]!.n;

    const ended = await withSlots(yesterday);
    expect(await preview(ended)).toMatchObject({ status: 400, body: ENDED });
    expect(await generate(ended)).toMatchObject({ status: 400, body: ENDED });
    expect(await sessions(ended)).toBe(0);

    const open = await withSlots(today);
    expect((await preview(open)).status).toBe(200);
    expect((await generate(open)).status).toBe(200);
    expect(await sessions(open)).toBe(2);

    const other = await withSlots(yesterday, fx.otherCampus);
    ctx.campusScope = [fx.campus];
    try {
      expect((await preview(other)).status).toBe(404);
      const blocked = await generate(other);
      expect([403, 404]).toContain(blocked.status);
      expect(blocked.body['code']).not.toBe('CLASS_ENDED');
    } finally {
      ctx.campusScope = null;
    }
  });

  describe('寫入那一層自己也擋（不靠路由的前置檢查）', () => {
    const blocked = [
      ['已結束', { status: 'class-ended', endDate: yesterday }, () => klass(yesterday)],
      ['停用', { status: 'class-inactive' }, () => klass(null, fx.campus, false)],
    ] as const;
    const base = () => ({
      orgId: ctx.orgId,
      userId: ctx.userId,
      ...plan(),
      scope: null,
      effectiveFrom: today,
      issuedAt: today,
      sessionCount: null,
    });

    it.each(blocked)('直接報名與批次：%s', async (_, want, make) => {
      const classId = await make();
      const studentId = await student();
      const before = await written();
      expect(
        await directEnrollWithFirstInvoice(pool!, {
          ...base(),
          classId,
          studentId,
          agreedAmount: null,
          adjustmentNote: null,
          effectiveTo: null,
          amount: null,
          amountNote: null,
          dueDate: null,
          notes: null,
          canSetPrice: true,
        }),
      ).toEqual(want);
      expect(
        await batchEnrollWithFirstInvoices(pool!, { ...base(), classId, studentIds: [studentId] }),
      ).toEqual(want);
      expect(await written()).toEqual(before);
    });

    it.each(
      (['enroll', 'trial'] as const).flatMap((kind) => blocked.map((b) => [kind, ...b] as const)),
    )('建家長附帶的 %s：%s', async (kind, _, want, make) => {
      const classId = await make();
      const abort = new Error('rollback');
      let got: unknown;
      // 看完結果就丟例外回滾：借用的帳號不留下任何東西
      await withTx(pool!, async (db) => {
        got = await writeParentRows(db, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          actorId: ctx.userId,
          name: '借用帳號',
          notes: null,
          studentIds: [],
          newStudent: { name: '新生', grade: 'J1' },
          scope: null,
          today,
          ...(kind === 'enroll'
            ? { enroll: { classId, ...plan() } }
            : { trial: { courseId: fx.course, classId } }),
        });
        throw abort;
      }).catch((err: unknown) => {
        if (err !== abort) throw err;
      });
      expect(got).toEqual(want);
    });
  });
});
