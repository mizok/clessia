import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { notifyContactBookPublished } from '../lib/notify-contact-book';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';

/**
 * **#2862：聯絡簿（一班一天）發布 → 家長與學生本人**，對真的 PostgREST（巢狀 embed、`.or(effective_to…)`、
 * upsert 去重、偏好表，替身都不驗）。
 *
 * 全部自建（機構、班、學生、帳號），不借 seed —— 理由同 notify-schedule-parents（#2874）：帳號走 createUser、
 * 不給 orgId 也不給角色，identity-sql 那支掃不到它們。
 *
 * fixture（那天＝2026-12-08）：
 * - 甲、乙兩個孩子都在籍；家長 A 同時是兩個孩子的家長 → **一位孩子一則**（兩則）
 * - 家長 B 是甲的家長但 status inactive → 不收
 * - 甲有自己的帳號、啟用 → 本人一則（role student）
 * - 丙在籍，家長 C 把「聯絡簿發布」關掉 → 不寫
 * - 丁的報名在那天之前就結束、戊的報名作廢 → 他們的家長 D、E 不收
 */
const DB = process.env['DATABASE_URL'];
const URL = process.env['SUPABASE_URL'];
const KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'];
if ((!DB || !URL || !KEY) && process.env['CONTRACT_REQUIRED']) {
  throw new Error(
    '[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL／SUPABASE_URL／SUPABASE_SERVICE_ROLE_KEY',
  );
}
const run = DB && URL && KEY ? describe : describe.skip;

/** 走真的發布路由那一則用（#3353 N9）：替身只換掉登入，其餘照 index 掛的跑 */
const ctx = { orgId: '', userId: '' };
vi.mock('../middleware/auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('../middleware/auth')>();
  const { createMiddleware } = await import('hono/factory');
  return {
    ...original,
    authMiddleware: createMiddleware(async (c, next) => {
      const sb = createServiceClientFromEnv({
        SUPABASE_URL: URL!,
        SUPABASE_SECRET_KEY: KEY!,
      } as never);
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', sb);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', ['admin']);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(sb as never, null, ctx.orgId));
      set('campusScope', null);
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('聯絡簿發布通知（#2862）對真 DB', () => {
  const pool = new Pool({ connectionString: DB });
  const supabase = createClient(URL!, KEY!, { auth: { persistSession: false } });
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
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool.query(text, values)).rows as T[];
  const DATE = '2026-12-08';
  const fx = {
    orgId: '',
    classId: '',
    users: {} as Record<'A' | 'B' | 'C' | 'D' | 'E' | 'self', string>,
    kids: {} as Record<'甲' | '乙' | '丙' | '丁' | '戊', string>,
  };

  beforeAll(async () => {
    [{ id: fx.orgId }] = await q<{ id: string }>(
      "insert into organizations (name) values ('#2862 契約：聯絡簿發布') returning id",
    );
    const [campus] = await q<{ id: string }>(
      "insert into campuses (org_id, name) values ($1, 'A 校') returning id",
      [fx.orgId],
    );
    const [subject] = await q<{ id: string }>(
      "insert into subjects (org_id, name) values ($1, '數學') returning id",
      [fx.orgId],
    );
    const [course] = await q<{ id: string }>(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3) returning id",
      [fx.orgId, campus!.id, subject!.id],
    );
    [{ id: fx.classId }] = await q<{ id: string }>(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國二數學') returning id",
      [fx.orgId, campus!.id, course!.id],
    );
    for (const key of ['A', 'B', 'C', 'D', 'E', 'self'] as const) {
      const { user } = (await auth.api.createUser({
        body: { email: `c2862-${key}-${randomUUID()}@example.com`, name: key },
      })) as { user: { id: string } };
      fx.users[key] = user.id;
    }
    const enroll: Record<string, [string, string | null]> = {
      甲: ['active', null],
      乙: ['active', null],
      丙: ['active', null],
      丁: ['active', '2026-11-30'],
      戊: ['void', null],
    };
    for (const name of ['甲', '乙', '丙', '丁', '戊'] as const) {
      const [s] = await q<{ id: string }>(
        `insert into students (org_id, name, grade, user_id) values ($1, $2, 'J2', $3) returning id`,
        [fx.orgId, name, name === '甲' ? fx.users.self : null],
      );
      fx.kids[name] = s!.id;
      const [status, to] = enroll[name]!;
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from, effective_to)
         values ($1, $2, $3, $4, 'monthly', 1000, '2026-09-01', $5)`,
        [fx.orgId, fx.classId, s!.id, status, to],
      );
    }
    const parent = async (key: 'A' | 'B' | 'C' | 'D' | 'E', status: string, kids: string[]) => {
      const [p] = await q<{ id: string }>(
        'insert into parents (org_id, user_id, name, status) values ($1, $2, $3, $4) returning id',
        [fx.orgId, fx.users[key], `家長${key}`, status],
      );
      for (const k of kids) {
        await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
          p!.id,
          k,
        ]);
      }
    };
    await parent('A', 'active', [fx.kids.甲, fx.kids.乙]);
    await parent('B', 'inactive', [fx.kids.甲]);
    await parent('C', 'active', [fx.kids.丙]);
    await parent('D', 'active', [fx.kids.丁]);
    await parent('E', 'active', [fx.kids.戊]);
    await q(
      `insert into notification_preferences (user_id, org_id, role, kind, enabled)
       values ($1, $2, 'parent', 'contact_book_published', false)`,
      [fx.users.C, fx.orgId],
    );
  }, 120_000);

  afterAll(async () => {
    if (fx.orgId) {
      for (const sql of [
        'delete from notifications where org_id = $1',
        'delete from notification_preferences where org_id = $1',
        'delete from class_logs where org_id = $1',
        'delete from parent_student_relations where parent_id in (select id from parents where org_id = $1)',
        'delete from parents where org_id = $1',
        'delete from enrollments where org_id = $1',
        'delete from students where org_id = $1',
        'delete from classes where org_id = $1',
        'delete from courses where org_id = $1',
        'delete from subjects where org_id = $1',
        'delete from campuses where org_id = $1',
        'delete from organizations where id = $1',
      ]) {
        await q(sql, [fx.orgId]);
      }
    }
    const ctx = await auth.$context;
    for (const id of Object.values(fx.users)) await ctx.internalAdapter.deleteUser(id);
    await pool.end();
  }, 120_000);

  const publish = () =>
    notifyContactBookPublished(supabase, {
      orgId: fx.orgId,
      actorUserId: 'nobody',
      classId: fx.classId,
      className: '國二數學',
      date: DATE,
      homework: '習作 p.12–13',
    });
  const notes = () =>
    q<{ user_id: string; role: string; dedupe_key: string; push_status: string; payload: any }>(
      `select user_id, role, dedupe_key, push_status::text, payload from notifications
        where org_id = $1 and kind = 'contact_book_published' order by role, dedupe_key`,
      [fx.orgId],
    );

  it('收件人：A 一位孩子一則（甲、乙），甲本人一則；B 停用、C 關掉、D 已結束、E 作廢都不收', async () => {
    // #2924 T1：回「通知了幾位」——A 兩個孩子算一位，加甲本人＝2
    expect(await publish()).toBe(2);
    const got = await notes();
    const who = Object.fromEntries(Object.entries(fx.users).map(([k, v]) => [v, k]));
    expect(got.map((n) => [who[n.user_id], n.role])).toEqual(
      expect.arrayContaining([
        ['A', 'parent'],
        ['A', 'parent'],
        ['self', 'student'],
      ]),
    );
    expect(got).toHaveLength(3);
    const keys = got.map((n) => n.dedupe_key).sort();
    expect(keys).toEqual(
      [
        `contact_book_published:parent:${fx.classId}:${DATE}:${fx.kids.甲}`,
        `contact_book_published:parent:${fx.classId}:${DATE}:${fx.kids.乙}`,
        `contact_book_published:student:${fx.classId}:${DATE}`,
      ].sort(),
    );
    // v1 不推播；文案與連結
    expect(got.every((n) => n.push_status === 'skipped')).toBe(true);
    const forKid = got.find((n) => n.dedupe_key.endsWith(fx.kids.乙))!;
    expect(forKid.payload).toEqual({
      // #2924 P2：家長那則標題就帶孩子名
      title: '乙 國二數學 12/8 的聯絡簿已發布',
      // #3309 G3-1：內文放作業安排，不再是標題重寫一次
      body: '習作 p.12–13',
      url: `/parent/schedule?date=${DATE}&classId=${fx.classId}&child=${fx.kids.乙}`,
    });
  });

  it('同一班同一天再跑一次：不重複（去重鍵）', async () => {
    await publish();
    expect(await notes()).toHaveLength(3);
  });

  it('發布的人自己不收（老師剛好也是家長）', async () => {
    await q("delete from notifications where org_id = $1 and kind = 'contact_book_published'", [
      fx.orgId,
    ]);
    await notifyContactBookPublished(supabase, {
      orgId: fx.orgId,
      actorUserId: fx.users.A,
      classId: fx.classId,
      className: '國二數學',
      date: DATE,
      homework: '習作 p.12–13',
    });
    expect((await notes()).map((n) => n.user_id)).toEqual([fx.users.self]);
  });

  // ── 審核突變補強（#2914 二讀）──
  const studentNotes = async () =>
    (await notes()).filter((n) => n.role === 'student').map((n) => n.user_id);
  const reset = () =>
    q("delete from notifications where org_id = $1 and kind = 'contact_book_published'", [
      fx.orgId,
    ]);

  it.each([
    [false, true, '學生停用'],
    [true, false, '學生帳號停用'],
  ])('%s／%s（%s）：本人不收，家長照收', async (isActive, accountActive) => {
    await reset();
    await q('update students set is_active = $1, account_active = $2 where id = $3', [
      isActive,
      accountActive,
      fx.kids.甲,
    ]);
    try {
      await publish();
      expect(await studentNotes()).toEqual([]);
      expect((await notes()).filter((n) => n.role === 'parent')).toHaveLength(2);
    } finally {
      await q('update students set is_active = true, account_active = true where id = $1', [
        fx.kids.甲,
      ]);
    }
  });

  it('發布的人是學生本人：本人不收，家長照收', async () => {
    await reset();
    await notifyContactBookPublished(supabase, {
      orgId: fx.orgId,
      actorUserId: fx.users.self,
      classId: fx.classId,
      className: '國二數學',
      date: DATE,
      homework: '習作 p.12–13',
    });
    expect(await studentNotes()).toEqual([]);
    expect((await notes()).filter((n) => n.role === 'parent')).toHaveLength(2);
  });

  it('偏好分角色：學生本人關掉（role student）→ 本人不收；家長 A 不受影響', async () => {
    await reset();
    await q(
      `insert into notification_preferences (user_id, org_id, role, kind, enabled)
       values ($1, $2, 'student', 'contact_book_published', false)`,
      [fx.users.self, fx.orgId],
    );
    // 同一個帳號的 parent 偏好關掉，不影響他以學生身分收（反向：偏好不能跨角色套）
    await q(
      `insert into notification_preferences (user_id, org_id, role, kind, enabled)
       values ($1, $2, 'student', 'contact_book_published', false)`,
      [fx.users.A, fx.orgId],
    );
    try {
      await publish();
      expect(await studentNotes()).toEqual([]);
      expect((await notes()).filter((n) => n.role === 'parent')).toHaveLength(2);
    } finally {
      await q("delete from notification_preferences where org_id = $1 and role = 'student'", [
        fx.orgId,
      ]);
    }
  });
  it('發布路由：發一則有作業安排的日誌 → 家長與學生收到的通知內文就是那段作業（#3353 N9）', async () => {
    // 換一天，不跟上面幾則的去重鍵撞；發布的人是不收通知的家長 D
    const day = '2026-12-09';
    ctx.orgId = fx.orgId;
    ctx.userId = fx.users.D;
    const homework = '習作 p.20–21\n背公式三條';
    const [log] = await q<{ id: string }>(
      `insert into class_logs (org_id, class_id, log_date, teaching_record, homework)
       values ($1, $2, $3, '內部：這段家長看不到', $4) returning id`,
      [fx.orgId, fx.classId, day, homework],
    );
    const app = (await import('../index')).default as unknown as {
      request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response>;
    };
    const res = await app.request(
      `/api/class-logs/${log!.id}/publish`,
      { method: 'POST' },
      { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' },
    );
    expect(res.status).toBe(200);
    const got = (await notes()).filter((n) => n.dedupe_key.includes(`:${day}`));
    // A 一位孩子一則（甲、乙）＋甲本人；B 停用、C 關掉、D 是發布的人
    expect(got.map((n) => n.role).sort()).toEqual(['parent', 'parent', 'student']);
    expect(got.map((n) => n.payload.body)).toEqual([homework, homework, homework]);
    expect(got.some((n) => String(n.payload.body).includes('內部'))).toBe(false);
  });
});
