import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { notifyScheduleChange } from '../lib/notify-schedule';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';

/**
 * **#2759 停課的家長通知：記實際通知幾位、已讀幾位、重發不重複**，對真的本機 Postgres／PostgREST 跑。
 *
 * 全部自建（機構、班、課、兩位學生、兩位家長帳號）：單堂停課寫一列 schedule_changes →
 * notifyScheduleChange 寫回 notified_count＝2 → 一位讀了 → `GET /api/sessions/changes` 回
 * notifiedCount 2／readCount 1 → 刪掉另一位那則（模擬沒收到）→ `POST …/notify-retry` 只補他一則，
 * 已讀的那位不會多一則。去重鍵用異動列 id（單堂）是這裡才驗得到的：替身不跑 PostgREST 的 upsert。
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
  userId: 'contract-2759-actor',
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
      set('campusScope', ctx.campusScope);
      set('auth', {
        pool: {
          query: pool!.query.bind(pool),
          connect: pool!.connect.bind(pool),
          end: async () => undefined,
        },
      });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: ctx.campusScope ?? [] });
      await next();
    }),
  };
});

run('#2759 課務異動的家長通知數（對真 DB）', () => {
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
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const users: string[] = [];
  const fx = { sessionId: '', changeId: '', campusA: '', campusB: '', changeB: '', classId: '' };

  beforeAll(async () => {
    app = (await import('../index')).default as typeof app;
    const [org] = await q<{ id: string }>(
      "insert into organizations (name) values ('#2759 契約：停課通知數') returning id",
    );
    ctx.orgId = org!.id;
    const [campus, campusB] = await q<{ id: string }>(
      "insert into campuses (org_id, name, attendance_mode) values ($1, 'A 校', 'per_session'), ($1, 'B 校', 'per_session') returning id",
      [ctx.orgId],
    );
    fx.campusA = campus!.id;
    fx.campusB = campusB!.id;
    const [subject] = await q<{ id: string }>(
      "insert into subjects (org_id, name) values ($1, '數學') returning id",
      [ctx.orgId],
    );
    const [course] = await q<{ id: string }>(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3) returning id",
      [ctx.orgId, campus!.id, subject!.id],
    );
    const [klass] = await q<{ id: string }>(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '數學班') returning id",
      [ctx.orgId, campus!.id, course!.id],
    );
    const [session] = await q<{ id: string }>(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, '2026-10-15', '18:00', '19:00', 'cancelled', 'unassigned') returning id`,
      [ctx.orgId, klass!.id],
    );
    fx.sessionId = session!.id;
    fx.classId = klass!.id;
    for (const name of ['王小明', '林小美']) {
      const { user } = (await auth.api.createUser({
        body: { email: `c-2759-${randomUUID()}@example.com`, name: `${name}家長` },
      })) as { user: { id: string } };
      users.push(user.id);
      const [student] = await q<{ id: string }>(
        "insert into students (org_id, name, grade) values ($1, $2, 'J1') returning id",
        [ctx.orgId, name],
      );
      const [parent] = await q<{ id: string }>(
        'insert into parents (org_id, name, user_id) values ($1, $2, $3) returning id',
        [ctx.orgId, `${name}家長`, user.id],
      );
      await q(
        'insert into parent_student_relations (parent_id, student_id, is_primary) values ($1, $2, true)',
        [parent!.id, student!.id],
      );
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, klass!.id, student!.id],
      );
    }
    const [change] = await q<{ id: string }>(
      `insert into schedule_changes (org_id, session_id, change_type, operation_source, created_by_name)
       values ($1, $2, 'cancellation', 'single', '行政 A') returning id`,
      [ctx.orgId, fx.sessionId],
    );
    fx.changeId = change!.id;

    // B 校的班與一筆停課（分校範圍用；沒有家長，重發也不會發給誰）
    const [klassB] = await q<{ id: string }>(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, 'B 校班') returning id",
      [ctx.orgId, fx.campusB, course!.id],
    );
    const [sessionB] = await q<{ id: string }>(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, '2026-10-16', '18:00', '19:00', 'cancelled', 'unassigned') returning id`,
      [ctx.orgId, klassB!.id],
    );
    const [changeB] = await q<{ id: string }>(
      `insert into schedule_changes (org_id, session_id, change_type, operation_source, notify_error)
       values ($1, $2, 'cancellation', 'single', 'boom') returning id`,
      [ctx.orgId, sessionB!.id],
    );
    fx.changeB = changeB!.id;
  }, 60_000);

  afterAll(async () => {
    if (ctx.orgId) {
      for (const sql of [
        'delete from notifications where org_id = $1',
        'delete from schedule_changes where org_id = $1',
        'delete from sessions where org_id = $1',
        'delete from enrollments where org_id = $1',
        'delete from parent_student_relations where student_id in (select id from students where org_id = $1)',
        'delete from parents where org_id = $1',
        'delete from students where org_id = $1',
        'delete from classes where org_id = $1',
        'delete from courses where org_id = $1',
        'delete from subjects where org_id = $1',
        'delete from campuses where org_id = $1',
        'delete from organizations where id = $1',
      ]) {
        await q(sql, [ctx.orgId]);
      }
    }
    const ctxAuth = await auth.$context;
    for (const id of users) await ctxAuth.internalAdapter.deleteUser(id);
  });

  const parentNotes = () =>
    q<{ user_id: string; dedupe_key: string }>(
      "select user_id, dedupe_key from notifications where org_id = $1 and role = 'parent' order by user_id",
      [ctx.orgId],
    );
  const listAll = async () => {
    const res = await app.request('/api/sessions/changes?from=2026-10-01&to=2026-10-31', {}, env);
    expect(res.status).toBe(200);
    return (
      (await res.json()) as {
        data: { id: string; notifiedCount: number | null; readCount: number | null }[];
      }
    ).data;
  };
  const listed = async () => {
    const res = await app.request('/api/sessions/changes?from=2026-10-01&to=2026-10-31', {}, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        id: string;
        notifiedCount: number | null;
        readCount: number | null;
        notifyError: string | null;
      }[];
    };
    return body.data.find((e) => e.id === fx.changeId);
  };

  it('發完寫回 notified_count；列表回 notifiedCount／readCount（已讀從 notifications 聚合）', async () => {
    await notifyScheduleChange(
      createServiceClientFromEnv({ SUPABASE_URL: URL!, SUPABASE_SECRET_KEY: KEY! } as never),
      {
        orgId: ctx.orgId,
        actorUserId: ctx.userId,
        rows: [{ session_id: fx.sessionId, change_type: 'cancellation' }],
      },
    );
    const notes = await parentNotes();
    expect(notes).toHaveLength(2);
    // 單堂：去重鍵用異動列 id，重發才算得出同一把
    expect(
      notes.every((n) => n.dedupe_key.startsWith(`schedule_change:parent:${fx.changeId}:`)),
    ).toBe(true);
    expect(await listed()).toMatchObject({ notifiedCount: 2, readCount: 0, notifyError: null });

    await q('update notifications set read_at = now() where org_id = $1 and user_id = $2', [
      ctx.orgId,
      users[0],
    ]);
    expect(await listed()).toMatchObject({ notifiedCount: 2, readCount: 1 });
  });

  it('重發：只補沒收到的那位，已收到（已讀）的不多一則；清掉 notify_error', async () => {
    await q('delete from notifications where org_id = $1 and user_id = $2', [ctx.orgId, users[1]]);
    await q("update schedule_changes set notify_error = 'boom' where id = $1", [fx.changeId]);

    const res = await app.request(
      `/api/sessions/changes/${fx.changeId}/notify-retry`,
      { method: 'POST' },
      env,
    );
    expect(res.status).toBe(200);
    // notifiedCount 是應收人數（畫面拿它蓋掉列上的數）；sentCount 是這次真的補了幾則（#3309 G1-2）
    expect(await res.json()).toEqual({
      data: { notifiedCount: 2, sentCount: 1, notifyError: null },
    });
    const notes = await parentNotes();
    expect(notes.map((n) => n.user_id).sort()).toEqual([...users].sort());
    // 再按一次也不重複：0 則新發
    const again = await app.request(
      `/api/sessions/changes/${fx.changeId}/notify-retry`,
      { method: 'POST' },
      env,
    );
    expect(await again.json()).toMatchObject({ data: { notifiedCount: 2, sentCount: 0 } });
    expect(await parentNotes()).toHaveLength(2);
    expect(await listed()).toMatchObject({ notifiedCount: 2, readCount: 1, notifyError: null });
  });

  // scope-contract: POST /api/sessions/changes/:id/notify-retry
  it('分校範圍：受限 A 校重發 B 校的異動 → 403、B 校那列不動；空範圍 → 403；A 校的照常 200', async () => {
    const retry = (id: string) =>
      app.request(`/api/sessions/changes/${id}/notify-retry`, { method: 'POST' }, env);
    try {
      ctx.campusScope = [fx.campusA];
      expect((await retry(fx.changeB)).status).toBe(403);
      const [rowB] = await q<{ notified_count: number | null; notify_error: string | null }>(
        'select notified_count, notify_error from schedule_changes where id = $1',
        [fx.changeB],
      );
      expect(rowB).toEqual({ notified_count: null, notify_error: 'boom' });
      expect((await retry(fx.changeId)).status).toBe(200);

      ctx.campusScope = [];
      expect((await retry(fx.changeId)).status).toBe(403);
      expect((await retry(fx.changeB)).status).toBe(403);
    } finally {
      ctx.campusScope = null;
    }
  });

  // 審核席 Q2：已讀數的去重鍵一批要用 batch_id（單堂才用列 id）
  it('一批：每列 notifiedCount＝班上家長數，家長讀了批次那則 → 那批每列 readCount 1', async () => {
    const batch = randomUUID();
    const ids: string[] = [];
    const sessionIds: string[] = [];
    for (const d of ['2026-10-20', '2026-10-21']) {
      const [s] = await q<{ id: string }>(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, '18:00', '19:00', 'cancelled', 'unassigned') returning id`,
        [ctx.orgId, fx.classId, d],
      );
      sessionIds.push(s!.id);
      const [c] = await q<{ id: string }>(
        `insert into schedule_changes (org_id, session_id, change_type, operation_source, batch_id)
         values ($1, $2, 'cancellation', 'batch', $3) returning id`,
        [ctx.orgId, s!.id, batch],
      );
      ids.push(c!.id);
    }
    await notifyScheduleChange(
      createServiceClientFromEnv({ SUPABASE_URL: URL!, SUPABASE_SECRET_KEY: KEY! } as never),
      {
        orgId: ctx.orgId,
        actorUserId: ctx.userId,
        rows: sessionIds.map((session_id) => ({
          session_id,
          change_type: 'cancellation' as const,
          batch_id: batch,
        })),
      },
    );
    await q(
      'update notifications set read_at = now() where org_id = $1 and user_id = $2 and dedupe_key like $3',
      [ctx.orgId, users[1], `schedule_change:parent:${batch}:%`],
    );
    const rows = (await listAll()).filter((e) => ids.includes(e.id));
    expect(rows.map((r) => [r.notifiedCount, r.readCount])).toEqual([
      [2, 1],
      [2, 1],
    ]);
  });

  // #2924 A1（計畫席 12-09 裁 b）：學生本人也收一則 → 通知數＝家長＋學生，已讀也算學生讀的；重發同一個數
  it('王小明有學生帳號：notifiedCount 3（兩位家長＋他），他讀了 → readCount 1；重發仍 3', async () => {
    const { user } = (await auth.api.createUser({
      body: { email: `c-2759-st-${randomUUID()}@example.com`, name: '王小明' },
    })) as { user: { id: string } };
    users.push(user.id);
    await q("update students set user_id = $2 where org_id = $1 and name = '王小明'", [
      ctx.orgId,
      user.id,
    ]);
    const [s] = await q<{ id: string }>(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, '2026-10-22', '18:00', '19:00', 'cancelled', 'unassigned') returning id`,
      [ctx.orgId, fx.classId],
    );
    const [c] = await q<{ id: string }>(
      `insert into schedule_changes (org_id, session_id, change_type, operation_source)
       values ($1, $2, 'cancellation', 'single') returning id`,
      [ctx.orgId, s!.id],
    );
    await notifyScheduleChange(
      createServiceClientFromEnv({ SUPABASE_URL: URL!, SUPABASE_SECRET_KEY: KEY! } as never),
      {
        orgId: ctx.orgId,
        actorUserId: ctx.userId,
        rows: [{ session_id: s!.id, change_type: 'cancellation' }],
      },
    );
    const row = async () => (await listAll()).find((e) => e.id === c!.id);
    expect(await row()).toMatchObject({ notifiedCount: 3, readCount: 0 });
    await q(
      "update notifications set read_at = now() where org_id = $1 and user_id = $2 and role = 'student'",
      [ctx.orgId, user.id],
    );
    expect(await row()).toMatchObject({ notifiedCount: 3, readCount: 1 });
    const res = await app.request(
      `/api/sessions/changes/${c!.id}/notify-retry`,
      { method: 'POST' },
      env,
    );
    expect(await res.json()).toEqual({
      data: { notifiedCount: 3, sentCount: 0, notifyError: null },
    });
  });

  it('別 org 的異動 id：404', async () => {
    const res = await app.request(
      `/api/sessions/changes/${randomUUID()}/notify-retry`,
      { method: 'POST' },
      env,
    );
    expect(res.status).toBe(404);
  });
});
