import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { periodSessions } from '../lib/period-sessions';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * 調課、改時間之後再產生課堂，不會多排一堂（#3625）。對真的本機 Postgres 跑。
 *
 * 班每週四 19:00，2027 年 3 月已經產生 3/4、3/11、3/18、3/25 四堂。
 * 「已經有課」除了現在那一格，同一個固定時段、原本日期是那天的課也算（用時段現在的開始時間）。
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
          end: async () => {},
        },
      });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

const MARCH = { from: '2027-03-01', to: '2027-03-31' };
const THURSDAYS = ['2027-03-04', '2027-03-11', '2027-03-18', '2027-03-25'];

interface Preview {
  sessionDate: string;
  startTime: string;
  exists: boolean;
  canCreate: boolean;
  movedTo: string | null;
}

run('調課、改時間之後再產生課堂不會多一堂（#3625）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', course: '' };

  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  /** 每週四 19:00（可再加別的時段）的班，產生了三月四堂；回班級 id 與每堂 id */
  const klass = async (
    extraSlots: readonly string[] = [],
    dates: readonly string[] = THURSDAYS,
  ) => {
    const id = await one(
      `insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國二班' || gen_random_uuid())`,
      [ctx.orgId, fx.campus, fx.course],
    );
    const slot = await one(
      `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
       values ($1, 4, '19:00', '21:00', '2027-01-01')`,
      [id],
    );
    for (const start of extraSlots)
      await q(
        `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
         values ($1, 4, $2, $2::time + interval '1 hour', '2027-01-01')`,
        [id, start],
      );
    const sessions: string[] = [];
    for (const date of dates)
      sessions.push(
        await one(
          `insert into sessions (org_id, class_id, schedule_id, session_date, start_time, end_time, status, assignment_status)
           values ($1, $2, $3, $4, '19:00', '21:00', 'scheduled', 'unassigned')`,
          [ctx.orgId, id, slot, date],
        ),
      );
    return { id, slot, sessions };
  };
  const preview = async (classId: string) => {
    const res = await send(
      'GET',
      `/api/classes/${classId}/sessions/preview?from=${MARCH.from}&to=${MARCH.to}`,
    );
    expect(res.status).toBe(200);
    return res.body['data'] as Preview[];
  };
  const generate = async (classId: string) => {
    // 時段沒有老師：要帶「沒老師也建立」，不然一堂都不會建、斷言全都空轉
    const res = await send('POST', `/api/classes/${classId}/sessions/generate`, {
      ...MARCH,
      includeUnassigned: true,
    });
    expect(res.status).toBe(200);
    return res.body;
  };
  const slots = async (classId: string) =>
    (
      await q<{ s: string }>(
        `select session_date::text || ' ' || to_char(start_time, 'HH24:MI') as s from sessions
          where class_id = $1 order by session_date, start_time`,
        [classId],
      )
    ).map((r) => r.s);
  const reschedule = async (sessionId: string, date: string) => {
    const res = await send('POST', `/api/sessions/${sessionId}/reschedule`, {
      newSessionDate: date,
      newStartTime: '19:00',
      newEndTime: '21:00',
    });
    expect(res.status).toBe(200);
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name) values ('#3625 契約：再產生不多一堂')",
      [],
    );
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    for (const table of ['sessions', 'events', 'classes'])
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
  };
  beforeEach(clear);
  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear();
    for (const table of ['audit_logs', 'courses', 'subjects', 'campuses'])
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    await q('delete from organizations where id = $1', [ctx.orgId]);
  });

  it('調到別天：原本那天不建立，預覽寫已經調到哪天；三月的堂數不變', async () => {
    const c = await klass();
    await reschedule(c.sessions[0]!, '2027-03-06');
    const period = { start: MARCH.from, end: MARCH.to };
    const count = async () =>
      (await periodSessions(pool!, { orgId: ctx.orgId, classIds: [c.id], period })).get(c.id)
        ?.length ?? 0;
    expect(await count()).toBe(4);

    const all = await preview(c.id);
    const p = all.find((x) => x.sessionDate === '2027-03-04')!;
    expect(p).toMatchObject({ exists: true, canCreate: false, movedTo: '2027-03-06' });
    // 沒調過的那幾天照舊是已存在、沒有 movedTo
    expect(all.find((x) => x.sessionDate === '2027-03-11')).toMatchObject({
      exists: true,
      movedTo: null,
    });
    expect((await generate(c.id))['createdUnassigned']).toBe(0);
    expect(await slots(c.id)).not.toContain('2027-03-04 19:00');
    // 中途加入的人分母照舊：三月還是 4 堂
    expect(await count()).toBe(4);
  });

  it('調到產生範圍以外（3/25 → 4/1）：產生三月時 3/25 不建立', async () => {
    const c = await klass();
    await reschedule(c.sessions[3]!, '2027-04-01');
    await generate(c.id);
    expect(await slots(c.id)).toEqual([
      '2027-03-04 19:00',
      '2027-03-11 19:00',
      '2027-03-18 19:00',
      '2027-04-01 19:00',
    ]);
  });

  it('上個月的課調進來（2/25 → 3/4）：產生三月成功，3/4 只有調來那堂，其他天照樣建立', async () => {
    const c = await klass([], ['2027-02-25']);
    await reschedule(c.sessions[0]!, '2027-03-04');
    await generate(c.id);
    expect(await slots(c.id)).toEqual([
      '2027-03-04 19:00',
      '2027-03-11 19:00',
      '2027-03-18 19:00',
      '2027-03-25 19:00',
    ]);
  });

  it('連調兩次（3/4 → 3/6 → 3/8）：看最早那次的原本日期，3/4 不建立', async () => {
    const c = await klass();
    await reschedule(c.sessions[0]!, '2027-03-06');
    await reschedule(c.sessions[0]!, '2027-03-08');
    const p = (await preview(c.id)).find((x) => x.sessionDate === '2027-03-04')!;
    expect(p).toMatchObject({ exists: true, movedTo: '2027-03-08' });
    await generate(c.id);
    expect(await slots(c.id)).not.toContain('2027-03-04 19:00');
  });

  it('改了那堂的上課時間：同一天不會多一堂原本時間的', async () => {
    const c = await klass();
    await q("update sessions set start_time = '18:30', end_time = '20:30' where id = $1", [
      c.sessions[1],
    ]);
    await generate(c.id);
    expect((await slots(c.id)).filter((s) => s.startsWith('2027-03-11'))).toEqual([
      '2027-03-11 18:30',
    ]);
  });

  it('直接編輯固定時段的時間：已經有課的日子不會多一堂新時間的', async () => {
    const c = await klass();
    await q("update schedules set start_time = '18:30', end_time = '20:30' where id = $1", [
      c.slot,
    ]);
    const p = await preview(c.id);
    expect(p.filter((x) => x.canCreate)).toEqual([]);
    await generate(c.id);
    expect(await slots(c.id)).toHaveLength(4);
  });

  it('沒有固定時段的加開調走：原本那天的固定課還沒產生的照樣建立', async () => {
    const c = await klass([], THURSDAYS.slice(1));
    const extra = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, '2027-03-04', '19:00', '21:00', 'scheduled', 'unassigned')`,
      [ctx.orgId, c.id],
    );
    await reschedule(extra, '2027-03-06');
    await generate(c.id);
    expect((await slots(c.id)).filter((s) => s.startsWith('2027-03-0'))).toEqual([
      '2027-03-04 19:00',
      '2027-03-06 19:00',
    ]);
  });

  it('別班同一時段已經有課，不算進這一班：這一班還沒產生的照樣建立', async () => {
    await klass();
    const c = await klass([], []);
    await generate(c.id);
    expect(await slots(c.id)).toEqual(THURSDAYS.map((d) => `${d} 19:00`));
  });

  it('同一天兩個時段，其中一堂調走：另一個時段還沒產生的照樣產生', async () => {
    const c = await klass(['21:00']);
    await reschedule(c.sessions[0]!, '2027-03-06');
    await generate(c.id);
    const day = (await slots(c.id)).filter((s) => s.startsWith('2027-03-04'));
    expect(day).toEqual(['2027-03-04 21:00']);
  });
});
