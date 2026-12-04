import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { SEED_STAFF_USER } from '../test-utils/seed-borrow';

/**
 * 課堂改日期／時間時 events 跟著改（老師課表重做前置 ③，觸發器 `sessions_sync_event_datetime`），對真的本機 PG 跑。
 *
 * events.event_date 是出勤列表、請假對應、連續請假、到班打卡、工作台今天用的日期；原本只在建 event 時寫一次，
 * 調課後停在原日期。三條寫入路徑各驗一次（單堂調課走 REST、批次調課走 pg 交易、班級批次改時段走 REST）；
 * 另守只動綁到這堂的 event、只在那三欄變動時動。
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
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      // 寫入走池（#2232）：同 #2237 的契約
      set('auth', {
        pool: {
          query: pool!.query.bind(pool),
          connect: pool!.connect.bind(pool),
          end: async () => undefined,
        },
      });
      await next();
    }),
  };
});

run('課堂改日期／時間時 events 同步（老師課表重做前置 ③）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const fx = { klass: '', teacher: '', s: [] as string[] };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(
      "select user_id from user_roles where role = 'admin' order by user_id limit 1",
    );
    ctx.userId = admin!.user_id;
    ctx.orgId = (
      await q<{ id: string }>(
        "insert into organizations (name) values ('前置③ 契約：events 同步') returning id",
      )
    )[0]!.id;
    const one = async (sql: string, values: unknown[]) =>
      (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
    const campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [
      ctx.orgId,
    ]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, campus, subject],
    );
    fx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '班')",
      [ctx.orgId, campus, course],
    );
    const [u] = await q<{ user_id: string }>(
      `select user_id from user_roles where role = 'teacher' and ${SEED_STAFF_USER} order by user_id limit 1`,
    );
    fx.teacher = await one(
      "insert into staff (org_id, user_id, display_name) values ($1, $2, '甲老師')",
      [ctx.orgId, u!.user_id],
    );
    // 四堂，各自綁一個 event（形狀同 lib/attendance-session-events.ts）：2030 年的週一，彼此不撞
    for (const date of ['2030-01-07', '2030-01-14', '2030-01-21', '2030-01-28']) {
      const event = await one(
        `insert into events (org_id, event_type, title, campus_id, event_date, start_time, end_time)
         values ($1, 'session', '班', $2, $3, '18:00', '19:00')`,
        [ctx.orgId, campus, date],
      );
      fx.s.push(
        await one(
          `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, teacher_id, event_id)
           values ($1, $2, $3, '18:00', '19:00', 'scheduled', 'assigned', $4, $5)`,
          [ctx.orgId, fx.klass, date, fx.teacher, event],
        ),
      );
    }
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from schedule_changes where org_id = $1',
      'delete from sessions where org_id = $1',
      'delete from events where org_id = $1',
      'delete from staff where org_id = $1',
      'delete from classes where org_id = $1',
      'delete from courses where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from notifications where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
  }, 120_000);

  const send = async (method: string, path: string, body: Record<string, unknown>) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
    if (res.status !== 200) throw new Error(`${res.status} ${await res.text()}`);
  };
  /** 課堂與它的 event 的日期、時間（`YYYY-MM-DD HH:MM-HH:MM`） */
  const pair = async (sessionId: string) => {
    const [r] = await q<{ s: string; e: string }>(
      `select to_char(s.session_date, 'YYYY-MM-DD') || ' ' || to_char(s.start_time, 'HH24:MI') || '-' || to_char(s.end_time, 'HH24:MI') s,
              to_char(e.event_date, 'YYYY-MM-DD') || ' ' || to_char(e.start_time, 'HH24:MI') || '-' || to_char(e.end_time, 'HH24:MI') e
         from sessions s join events e on e.id = s.event_id where s.id = $1`,
      [sessionId],
    );
    return r!;
  };

  it('單堂調課：event 跟到新日期、新時間；別堂的 event 不動', async () => {
    await send('POST', `/api/sessions/${fx.s[0]}/reschedule`, {
      newSessionDate: '2030-01-09',
      newStartTime: '10:00',
      newEndTime: '11:30',
    });
    expect(await pair(fx.s[0]!)).toEqual({
      s: '2030-01-09 10:00-11:30',
      e: '2030-01-09 10:00-11:30',
    });
    expect((await pair(fx.s[3]!)).e).toBe('2030-01-28 18:00-19:00');
  });

  it('批次調課：每堂的 event 都跟到新日期', async () => {
    await send('PATCH', '/api/sessions/batch-reschedule', {
      sessionIds: [fx.s[1], fx.s[2]],
      dryRun: false,
      dayOffset: 1,
    });
    expect(await pair(fx.s[1]!)).toEqual({
      s: '2030-01-15 18:00-19:00',
      e: '2030-01-15 18:00-19:00',
    });
    expect(await pair(fx.s[2]!)).toEqual({
      s: '2030-01-22 18:00-19:00',
      e: '2030-01-22 18:00-19:00',
    });
  });

  it('班級批次改時段：event 跟到新時間', async () => {
    await send('PATCH', `/api/classes/${fx.klass}/sessions/batch-update-time`, {
      sessionIds: [fx.s[3]],
      dryRun: false,
      startTime: '19:30',
      endTime: '21:00',
    });
    expect(await pair(fx.s[3]!)).toEqual({
      s: '2030-01-28 19:30-21:00',
      e: '2030-01-28 19:30-21:00',
    });
  });

  it('只改別的欄（換老師、停課）不動 event', async () => {
    // 讓 event 刻意跟課堂不同：如果觸發器在別的欄變動時也跑，會被拉回課堂的日期
    await q(
      "update events set event_date = '2031-01-01' where id = (select event_id from sessions where id = $1)",
      [fx.s[3]],
    );
    await q(
      "update sessions set status = 'cancelled', teacher_id = null, assignment_status = 'unassigned' where id = $1",
      [fx.s[3]],
    );
    expect((await pair(fx.s[3]!)).e).toBe('2031-01-01 19:30-21:00');
  });
});
