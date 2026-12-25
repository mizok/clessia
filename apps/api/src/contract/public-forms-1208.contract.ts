import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { createServiceClientFromEnv } from '../lib/supabase';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { altchaPayload } from '../test-utils/altcha-payload';
import { SEED_PARENT_USER } from '../test-utils/seed-borrow';

/**
 * **公開試聽／報名表單邏輯收斂（擁有者 12-08）**，對真的本機 PostgREST＋Postgres 跑 ——
 * 替身回整列、不解析 select／embed，少撈 `schedules`／`is_trial_open` 在替身上看不出來。
 *
 * (b) 一套「可報名班／可試聽班」判準：公開目錄、家長目錄、公開試聽、家長試聽都看時段、課程停用、開放試聽
 * (c) 目錄帶起訖日；公開報名的期望開始日要在今天～班結束日
 * (d) 額滿兩端一致：家長端報名額滿自動候補（不再 409），公開端記候補
 * (e) 同一聯絡方式 7 天內對同一班重送 → 200 已收到、不新增
 *
 * fixture（同一門課，課程 X 另開一門停用的）：
 *   OPEN    啟用、公開、開放試聽、有時段、30 天後結束
 *   FULL    同 OPEN，上限 1、已有 1 位在籍
 *   NO_SLOT 沒排時段
 *   NO_TRIAL 關了試聽
 *   PRIVATE 沒開放線上報名（家長端看得到）
 *   OFF     課程停用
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

const ctx = { orgId: '', userId: '', child: '' };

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
      set('roles', ['parent']);
      set('permissions', []);
      set('activeRole', 'parent');
      set('studentScope', [ctx.child]);
      set('childDb', createChildDb(supabase as never, [ctx.child], ctx.orgId));
      set('campusScope', null);
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('12-08 公開表單判準收斂（真 DB）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const slug = `contract-1208-${Date.now()}`;
  const env = {
    ENVIRONMENT: 'contract',
    WEB_URL: 'http://localhost:4200',
    ALLOWED_ORIGINS: '',
    SUPABASE_URL: URL!,
    SUPABASE_SECRET_KEY: KEY!,
    PUBLIC_ORG_SLUG: slug,
    BETTER_AUTH_SECRET: 'test-secret',
  };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx: Record<string, string> = {};
  const today = getCurrentTaipeiDateString();
  const plusDays = (n: number) => {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const ends = plusDays(30);

  beforeAll(async () => {
    const [parent] = await q<{ user_id: string }>(
      `select user_id from user_roles where role = 'parent' and ${SEED_PARENT_USER} order by user_id limit 1`,
    );
    ctx.userId = parent!.user_id;
    ctx.orgId = await one('insert into organizations (name, slug) values ($1, $2)', [
      '12-08 契約：公開表單判準',
      slug,
    ]);
    const campus = await one('insert into campuses (org_id, name) values ($1, $2)', [
      ctx.orgId,
      '本校',
    ]);
    const subject = await one('insert into subjects (org_id, name) values ($1, $2)', [
      ctx.orgId,
      '數學',
    ]);
    const course = async (name: string, active: boolean) =>
      one(
        'insert into courses (org_id, campus_id, name, subject_id, is_active) values ($1, $2, $3, $4, $5)',
        [ctx.orgId, campus, name, subject, active],
      );
    fx['course'] = await course('數學', true);
    const offCourse = await course('停開', false);
    const klass = async (key: string, extra: Record<string, unknown> = {}, slot = true) => {
      const v = {
        course_id: fx['course'],
        max_students: 10,
        is_public_enrollment: true,
        is_trial_open: true,
        ...extra,
      };
      fx[key] = await one(
        `insert into classes (org_id, campus_id, course_id, name, max_students, is_active,
           is_public_enrollment, is_trial_open, start_date, end_date)
         values ($1, $2, $3, $4, $5, true, $6, $7, $8, $9)`,
        [
          ctx.orgId,
          campus,
          v.course_id,
          key,
          v.max_students,
          v.is_public_enrollment,
          v.is_trial_open,
          today,
          ends,
        ],
      );
      if (slot) {
        await q(
          `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
           values ($1, 3, '18:00', '20:00', $2)`,
          [fx[key], today],
        );
      }
    };
    await klass('OPEN');
    await klass('FULL', { max_students: 1 });
    await klass('NO_SLOT', {}, false);
    await klass('NO_TRIAL', { is_trial_open: false });
    await klass('PRIVATE', { is_public_enrollment: false });
    await klass('OFF', { course_id: offCourse });

    const [child, other] = (
      await q<{ id: string }>(
        `insert into students (org_id, name, grade) select $1, '生 ' || n, 'J2'
         from generate_series(1, 2) n returning id`,
        [ctx.orgId],
      )
    ).map((r) => r.id);
    ctx.child = child!;
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, $4)`,
      [ctx.orgId, fx['FULL'], other, today],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from notifications where org_id = $1',
      'delete from trial_requests where org_id = $1',
      'delete from enrollment_requests where org_id = $1',
      'delete from public_application_targets where application_id in (select id from public_applications where org_id = $1)',
      'delete from public_applications where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from schedules where class_id in (select id from classes where org_id = $1)',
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

  type CatalogRow = {
    classId: string;
    trialOpen: boolean;
    startDate: string | null;
    endDate: string | null;
  };
  const names = (rows: CatalogRow[]) =>
    rows.map((r) => Object.keys(fx).find((k) => fx[k] === r.classId)).sort();

  const publicPost = async (path: string, body: Record<string, unknown>) => {
    const res = await app.request(
      `/api/public/${path}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          parent: { name: '王媽媽', phone: '+886 912-000-123', relation: 'mother' },
          student: { name: '王小明', grade: 'J2', school: '信義國中' },
          consent: true,
          captchaToken: await altchaPayload(),
          ...body,
        }),
      },
      env,
    );
    return { status: res.status, json: (await res.json()) as any };
  };
  const parentPost = async (path: string, body: Record<string, unknown>) => {
    const res = await app.request(
      `/api/me/${path}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ studentId: ctx.child, ...body }),
      },
      env,
    );
    return { status: res.status, json: (await res.json()) as any };
  };

  it('(b)(c) 公開目錄：只列可報名班（有時段、課程啟用、開放線上報名），帶起訖日與開放試聽', async () => {
    const res = await app.request('/api/public/catalog', {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const rows = ((await res.json()) as { data: CatalogRow[] }).data;
    expect(names(rows)).toEqual(['FULL', 'NO_TRIAL', 'OPEN']);
    expect(rows.find((r) => r.classId === fx['OPEN'])).toMatchObject({
      trialOpen: true,
      startDate: today,
      endDate: ends,
    });
    expect(rows.find((r) => r.classId === fx['NO_TRIAL'])!.trialOpen).toBe(false);
  });

  it('(b) 家長目錄：同一套判準，但不看開放線上報名', async () => {
    const res = await app.request(`/api/me/catalog?childId=${ctx.child}`, {}, env);
    expect(res.status).toBe(200);
    expect(names(((await res.json()) as { data: CatalogRow[] }).data)).toEqual([
      'FULL',
      'NO_TRIAL',
      'OPEN',
      'PRIVATE',
    ]);
  });

  it('(b) 公開試聽：選班；關了試聽、沒時段、課程停用的班 400；可試聽班寫 class_id', async () => {
    for (const key of ['NO_TRIAL', 'NO_SLOT', 'OFF', 'PRIVATE']) {
      const r = await publicPost('trial-applications', { classIds: [fx[key]] });
      expect(r.status, key).toBe(400);
      expect(r.json.code).toBe('INVALID_CLASS');
    }
    const ok = await publicPost('trial-applications', { classIds: [fx['OPEN']] });
    expect(ok.status).toBe(201);
    const targets = await q<{ class_id: string | null; course_id: string | null }>(
      'select class_id, course_id from public_application_targets where application_id = $1',
      [ok.json.id],
    );
    expect(targets).toEqual([{ class_id: fx['OPEN'], course_id: null }]);
    // 電話正規化後存（+886 → 09）
    const [app0] = await q<{ parent_phone: string }>(
      'select parent_phone from public_applications where id = $1',
      [ok.json.id],
    );
    expect(app0!.parent_phone).toBe('0912000123');
  });

  it('(e) 同一支電話 7 天內再送同一班試聽：200 已收到、回同一筆、不新增', async () => {
    const before = await q<{ n: string }>(
      "select count(*)::text n from public_applications where org_id = $1 and kind = 'trial'",
      [ctx.orgId],
    );
    // 換一種寫法的同一支電話也算
    const again = await publicPost('trial-applications', {
      classIds: [fx['OPEN']],
      parent: { name: '王媽媽', phone: '0912-000-123', relation: 'mother' },
    });
    expect(again.status).toBe(200);
    expect(again.json.alreadyReceived).toBe(true);
    const after = await q<{ n: string }>(
      "select count(*)::text n from public_applications where org_id = $1 and kind = 'trial'",
      [ctx.orgId],
    );
    expect(after[0]!.n).toBe(before[0]!.n);
  });

  it('(c) 公開報名的期望開始日：早於今天、晚於班結束日都 400 講人話；結束那天可以', async () => {
    const early = await publicPost('enrollment-applications', {
      classIds: [fx['OPEN']],
      preferredStartDate: plusDays(-1),
    });
    expect(early.status).toBe(400);
    expect(early.json.code).toBe('INVALID_START_DATE');
    const late = await publicPost('enrollment-applications', {
      classIds: [fx['OPEN']],
      preferredStartDate: plusDays(31),
    });
    expect(late.status).toBe(400);
    expect(late.json.error).toContain('就結束了');
    const ok = await publicPost('enrollment-applications', {
      classIds: [fx['OPEN']],
      preferredStartDate: ends,
    });
    expect(ok.status).toBe(201);
  });

  it('(d) 額滿兩端一致：公開報名記候補；家長端報名自動候補（201 waitlist，不再 409）', async () => {
    const pub = await publicPost('enrollment-applications', {
      classIds: [fx['FULL']],
      parent: { name: '陳爸爸', email: 'chen@example.test', relation: 'father' },
    });
    expect(pub.status).toBe(201);
    expect(pub.json.waitlistClassIds).toEqual([fx['FULL']]);

    const parent = await parentPost('enrollment-requests', { classId: fx['FULL'] });
    expect(parent.status).toBe(201);
    expect(parent.json.status).toBe('waitlist');
  });

  it('家長端報名的期望開始日晚於班結束日：400 帶日期、沒寫進去；結束那天可以（#3392）', async () => {
    const [, m, d] = ends.split('-').map(Number);
    const count = async () =>
      (
        await q<{ n: string }>(
          'select count(*)::text n from enrollment_requests where org_id = $1 and class_id = $2',
          [ctx.orgId, fx['NO_TRIAL']],
        )
      )[0]!.n;
    const late = await parentPost('enrollment-requests', {
      classId: fx['NO_TRIAL'],
      preferredStartDate: plusDays(31),
    });
    expect(late).toMatchObject({
      status: 400,
      json: {
        error: `這班 ${m}/${d} 結束，開始日不能晚於 ${m}/${d}`,
        code: 'ENROLLMENT_AFTER_CLASS_END',
      },
    });
    expect(await count()).toBe('0');
    const ok = await parentPost('enrollment-requests', {
      classId: fx['NO_TRIAL'],
      preferredStartDate: ends,
    });
    expect(ok.status).toBe(201);
    expect(await count()).toBe('1');
  });

  it('(b) 家長端報名：沒時段、課程停用 409；沒開放線上報名照收', async () => {
    for (const key of ['NO_SLOT', 'OFF']) {
      const r = await parentPost('enrollment-requests', { classId: fx[key] });
      expect(r.status, key).toBe(409);
      expect(r.json.code).toBe('CLASS_NOT_OPEN');
    }
    expect((await parentPost('enrollment-requests', { classId: fx['PRIVATE'] })).status).toBe(201);
  });

  it('(b) 家長試聽：選班；關了試聽 409；可試聽班寫 class_id＋由班推的 course_id', async () => {
    const closed = await parentPost('trial-requests', { classIds: [fx['NO_TRIAL']] });
    expect(closed.status).toBe(409);
    expect(closed.json.code).toBe('CLASS_NOT_OPEN');

    const ok = await parentPost('trial-requests', { classIds: [fx['OPEN']] });
    expect(ok.status).toBe(201);
    const rows = await q<{ class_id: string; course_id: string; status: string }>(
      'select class_id, course_id, status from trial_requests where org_id = $1',
      [ctx.orgId],
    );
    expect(rows).toEqual([{ class_id: fx['OPEN'], course_id: fx['course'], status: 'pending' }]);
  });
});
