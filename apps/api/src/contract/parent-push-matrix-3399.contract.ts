import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { notifyContactBookPublished } from '../lib/notify-contact-book';
import { notifyScheduleChange, type ScheduleNoticeKind } from '../lib/notify-schedule';
import { PERMISSIONS } from '../lib/permissions';
import { runPush, type PushRunOptions } from '../lib/push-run';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { toB64u } from '../lib/web-push';

/**
 * **R46（#3399）：哪些通知會跳到手機、哪些可以關、晚上怎麼順延** —— 從寫入通知到排程送出，對真的本機 DB 跑。
 *
 * 全部自建，帳號走 createUser（理由同 contact-book-published 契約）。甲（家長 mom、本人 self）與乙（家長 dad）
 * 同班；三個帳號各有一台訂閱的裝置。只有時鐘是假的（`Date`），送出用替身、不打任何推播服務。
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

/** 走真的路由：替身只換掉登入，其餘照 index 掛的跑 */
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

const P256DH =
  'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
const AUTH = 'BTBZMqHH6r4Tts7J_aSIgg';

run('家長推播矩陣（#3399）', () => {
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
  const one = async (text: string, values: unknown[]) =>
    (await q<{ id: string }>(`${text} returning id`, values))[0]!.id;

  type Who = 'mom' | 'dad' | 'self';
  const fx = { orgId: '', classId: '', kids: { 甲: '', 乙: '' }, users: {} as Record<Who, string> };
  const today = getCurrentTaipeiDateString();
  const day = (n: number) => addDaysToDateString(today, n);
  let vapid = { publicKey: '', privateKey: '' };
  let sent: Who[] = [];

  /** 把時鐘撥到台灣時間的某一刻（只換 Date，計時器照舊） */
  const clock = (date: string, time: string) =>
    vi.setSystemTime(new Date(`${date}T${time}:00+08:00`));

  beforeAll(async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
    ])) as CryptoKeyPair;
    vapid = {
      publicKey: toB64u(
        new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer),
      ),
      privateKey: ((await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey).d!,
    };
    fx.orgId = await one('insert into organizations (name) values ($1)', ['#3399 契約：推播矩陣']);
    const org = fx.orgId;
    const campus = await one("insert into campuses (org_id, name) values ($1, 'A 校')", [org]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [org]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [org, campus, subject],
    );
    fx.classId = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國二數學')",
      [org, campus, course],
    );
    for (const who of ['mom', 'dad', 'self'] as const) {
      const { user } = (await auth.api.createUser({
        body: { email: `c3399-${who}-${randomUUID()}@example.com`, name: who },
      })) as { user: { id: string } };
      fx.users[who] = user.id;
      await q(
        `insert into push_subscriptions (org_id, user_id, endpoint, p256dh, auth, vapid_public_key)
         values ($1, $2, $3, $4, $5, 'x')`,
        [org, user.id, `https://fcm.googleapis.com/fcm/send/${who}-${randomUUID()}`, P256DH, AUTH],
      );
    }
    for (const [name, parent, self] of [
      ['甲', 'mom', fx.users.self],
      ['乙', 'dad', null],
    ] as const) {
      fx.kids[name] = await one(
        "insert into students (org_id, name, grade, user_id) values ($1, $2, 'J2', $3)",
        [org, name, self],
      );
      const p = await one(
        "insert into parents (org_id, user_id, name, status) values ($1, $2, $3, 'active')",
        [org, fx.users[parent], parent],
      );
      await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
        p,
        fx.kids[name],
      ]);
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2020-01-01')`,
        [org, fx.classId, fx.kids[name]],
      );
    }
    ctx.orgId = org;
    ctx.userId = 'nobody';
  }, 120_000);

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    clock(today, '12:00');
    sent = [];
    for (const table of [
      'notifications',
      'notification_preferences',
      'schedule_changes',
      'sessions',
      'audit_logs',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [fx.orgId]);
    }
    await q(
      "update enrollments set status = 'active', status_changed_at = null where org_id = $1",
      [fx.orgId],
    );
    await q('delete from enrollment_pauses where org_id = $1', [fx.orgId]);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    if (fx.orgId) {
      for (const sql of [
        'delete from notifications where org_id = $1',
        'delete from notification_preferences where org_id = $1',
        'delete from push_subscriptions where org_id = $1',
        'delete from schedule_changes where org_id = $1',
        'delete from sessions where org_id = $1',
        'delete from audit_logs where org_id = $1',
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
    const { internalAdapter } = await auth.$context;
    for (const id of Object.values(fx.users)) await internalAdapter.deleteUser(id);
    await pool.end();
  }, 120_000);

  const session = (date: string, start = '18:00', end = '19:00') =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, $4, $5, 'scheduled', 'unassigned')`,
      [fx.orgId, fx.classId, date, start, end],
    );
  const notice = (id: string, change_type: ScheduleNoticeKind = 'cancellation') =>
    notifyScheduleChange(supabase, {
      orgId: fx.orgId,
      actorUserId: 'nobody',
      rows: [{ session_id: id, change_type, batch_id: randomUUID() }],
    });
  const contactBook = (date = today) =>
    notifyContactBookPublished(supabase, {
      orgId: fx.orgId,
      actorUserId: 'nobody',
      classId: fx.classId,
      className: '國二數學',
      date,
      homework: '習作',
    });
  /** 每分鐘那一輪；回這一輪送到了誰的手機 */
  const push = async (opts: Partial<PushRunOptions> = {}) => {
    sent = [];
    await runPush(pool, {
      orgIds: [fx.orgId],
      today,
      batchSize: 10,
      sendOnly: true,
      push: { vapid, subject: 'mailto:contract@example.invalid' },
      send: async (url) => {
        sent.push(url.split('/').at(-1)!.split('-')[0] as Who);
        return { status: 201 };
      },
      ...opts,
    });
    return [...sent].sort();
  };
  const state = async () =>
    (
      await q<{ who: string; s: string }>(
        `select user_id as who, push_status::text || coalesce('/' || push_error, '') as s
           from notifications where org_id = $1 and role in ('parent', 'student')`,
        [fx.orgId],
      )
    )
      .map((r) => `${Object.entries(fx.users).find(([, id]) => id === r.who)![0]} ${r.s}`)
      .sort();
  const mute = (who: Who, role: string, kind: string) =>
    q(
      `insert into notification_preferences (user_id, org_id, role, kind, enabled)
       values ($1, $2, $3, $4, false)`,
      [fx.users[who], fx.orgId, role, kind],
    );
  const EVERYONE = ['dad', 'mom', 'self'];

  it.each<ScheduleNoticeKind>([
    'cancellation',
    'reschedule',
    'time_change',
    'uncancel',
    'creation',
    'makeup',
  ])('%s：下一輪就送給家長與學生本人；設定裡硬塞「關掉」也照送', async (kind) => {
    await mute('mom', 'parent', 'schedule_change');
    await notice(await session(day(3)), kind);
    expect(await push()).toEqual(EVERYONE);
    expect(await push()).toEqual([]);
  });

  it.each<ScheduleNoticeKind>(['substitute', 'assign_teacher'])(
    '%s：只留在系統裡',
    async (kind) => {
      await notice(await session(day(3)), kind);
      expect(await push()).toEqual([]);
      expect(await state()).toEqual(EVERYONE.map((w) => `${w} skipped/KIND_PUSH_DISABLED`));
    },
  );

  it('聯絡簿：發布就送；關掉的人手機不跳、通知中心照樣有；改內容再發布不再送', async () => {
    await mute('mom', 'parent', 'contact_book_published');
    await mute('self', 'student', 'contact_book_published');
    await contactBook();
    expect(await push()).toEqual(['dad']);
    expect(await state()).toEqual([
      'dad sent',
      'mom skipped/PUSH_DISABLED',
      'self skipped/PUSH_DISABLED',
    ]);
    await contactBook();
    expect(await push()).toEqual([]);
    expect(await state()).toHaveLength(3);
  });

  it.each(['enrollment_approved', 'enrollment_completed', 'invoice_due', 'invoice_overdue'])(
    '%s：預設送，關掉就不送',
    async (kind) => {
      await mute('mom', 'parent', kind);
      for (const who of ['mom', 'dad'] as const) {
        await q(
          `insert into notifications (org_id, user_id, role, kind, dedupe_key, payload)
           values ($1, $2, 'parent', $3, 'k', '{"title":"t","body":"b","url":"/"}')`,
          [fx.orgId, fx.users[who], kind],
        );
      }
      expect(await push()).toEqual(['dad']);
    },
  );

  it('晚上 10 點半停三天後的課、發布聯絡簿：半夜都不送，早上 7 點一起送', async () => {
    clock(today, '22:30');
    await notice(await session(day(3)));
    await contactBook();
    expect(await push()).toEqual([]);
    clock(day(1), '06:59');
    expect(await push()).toEqual([]);
    clock(day(1), '07:00');
    expect(await push()).toEqual([...EVERYONE, ...EVERYONE].sort());
  });

  it('晚上 11 點停明早 8:30 的課：馬上送；同時發布的聯絡簿照樣等早上', async () => {
    clock(today, '23:00');
    await notice(await session(day(1), '08:30', '10:00'));
    await contactBook();
    expect(await push()).toEqual(EVERYONE);
    expect(await push()).toEqual([]);
  });

  it('晚上把明早 8 點的課改掉：現在的時段不早，原本的早，一樣馬上送（班級頁批次改時間）', async () => {
    clock(today, '23:00');
    const id = await session(day(1), '08:00', '09:30');
    const app = (await import('../index')).default as unknown as {
      request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response>;
    };
    const res = await app.request(
      `/api/classes/${fx.classId}/sessions/batch-update-time`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionIds: [id],
          startTime: '14:00',
          endTime: '15:30',
          dryRun: false,
        }),
      },
      {
        ENVIRONMENT: 'contract',
        // 批次改時間走連線池（#3238），要給它連線來源
        DATABASE_URL: DB,
        WEB_URL: 'http://localhost:4200',
        ALLOWED_ORIGINS: '',
      },
    );
    expect(res.status, await res.clone().text()).toBe(200);
    // 原時段要寫進流水：漏寫會被當成 00:00，半夜什麼課都照推，光看有沒有送看不出來
    expect(
      await q(
        `select original_session_date::text as d, original_start_time::text as s, original_end_time::text as e
           from schedule_changes where session_id = $1`,
        [id],
      ),
    ).toEqual([{ d: day(1), s: '08:00:00', e: '09:30:00' }]);
    expect(await push()).toEqual(EVERYONE);
  });

  it('已經上完的課才停課：不送，系統裡看得到', async () => {
    await notice(await session(day(-1)));
    expect(await push()).toEqual([]);
    expect(await state()).toEqual(EVERYONE.map((w) => `${w} skipped/SESSION_ENDED`));
  });

  it('甲停權：停權日起的課不通知他和他的家長，之前的照發；乙的家長都收', async () => {
    await q(
      "update enrollments set status = 'suspended', status_changed_at = $2 where student_id = $1",
      [fx.kids.甲, day(2)],
    );
    // 停權一定是當下辦的；這裡要「之前的照發」，把起點往後挪
    await q(
      `update enrollment_pauses set started_at = $2::timestamp at time zone 'Asia/Taipei'
        where org_id = $1`,
      [fx.orgId, day(2)],
    );
    await notice(await session(day(2)));
    expect(await push()).toEqual(['dad']);
    await notice(await session(day(1)));
    expect(await push()).toEqual(EVERYONE);
  });

  /** 甲今天零點停權、今天有課：停權當天看當天的課，課都在停權之後才不算他（#3535） */
  const suspendToday = async () => {
    await session(today);
    await q(
      "update enrollments set status = 'suspended', status_changed_at = $2 where student_id = $1",
      [fx.kids.甲, today],
    );
    await q(
      `update enrollment_pauses set started_at = $2::timestamp at time zone 'Asia/Taipei'
        where org_id = $1`,
      [fx.orgId, today],
    );
  };

  it('甲停權：停權日起的聯絡簿連系統裡都不寫給他和他的家長，之前的照發；乙的家長都收', async () => {
    await suspendToday();
    expect(await contactBook()).toBe(1);
    expect(await state()).toEqual(['dad pending']);
    expect(await contactBook(day(-1))).toBe(3);
  });

  it('同一位家長兩個孩子，只有一個停權：只收另一個孩子的聯絡簿', async () => {
    const link = [fx.users.dad, fx.kids.甲, fx.orgId];
    await q(
      `insert into parent_student_relations (parent_id, student_id)
       select id, $2 from parents where user_id = $1 and org_id = $3`,
      link,
    );
    try {
      await suspendToday();
      await contactBook();
      const got = await q<{ title: string }>(
        "select payload->>'title' as title from notifications where org_id = $1 and user_id = $2",
        [fx.orgId, fx.users.dad],
      );
      expect(got).toHaveLength(1);
      expect(got[0]!.title).toMatch(/^乙 /);
    } finally {
      await q(
        `delete from parent_student_relations where student_id = $2
          and parent_id in (select id from parents where user_id = $1 and org_id = $3)`,
        link,
      );
    }
  });

  it('一輪裝不下時課務異動先送，不排在比較早的聯絡簿後面', async () => {
    await contactBook();
    await notice(await session(day(3)));
    await push({ batchSize: 3 });
    const done = await q<{ kind: string }>(
      "select distinct kind::text from notifications where org_id = $1 and push_status = 'sent'",
      [fx.orgId],
    );
    expect(done).toEqual([{ kind: 'schedule_change' }]);
  });

  it('送失敗：下一分鐘不重試，隔 9 分鐘以上才再送', async () => {
    await notice(await session(day(3)));
    await push({ send: async () => ({ status: 500 }) });
    expect(await push()).toEqual([]);
    await q(
      "update notifications set push_updated_at = now() - interval '10 minutes' where org_id = $1",
      [fx.orgId],
    );
    expect(await push()).toEqual(EVERYONE);
  });
});
