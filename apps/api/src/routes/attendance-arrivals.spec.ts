import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import attendanceRoute from './attendance';
import { annotateArrivals, checkinCoversSession } from '../lib/session-arrivals';

/**
 * #1314 TS3：日到班的到班名單。
 *
 * - `POST /roster/{eventId}/check-in`（「他到了」）：老師只能記自己任課／代課、當天、在籍、
 *   日到班分校的課；行政負責點名時不給。
 * - `GET /roster/{eventId}`：受限分校的管理員讀範圍外的課堂 → 404，body 跟不存在一字不差。
 *
 * 替身不照條件過濾：每張表回固定列。「是誰擋的」看狀態碼＋`code`。
 */
const ORG = '00000000-0000-0000-0000-0000000000aa';
const A = '00000000-0000-0000-0000-0000000000c1';
const B = '00000000-0000-0000-0000-0000000000c2';
const STUDENT = '00000000-0000-0000-0000-0000000000e1';
const EVENT = '00000000-0000-0000-0000-0000000000e2';
const CLASS = '00000000-0000-0000-0000-0000000000e3';
const ME = '00000000-0000-0000-0000-0000000000f1';
const OTHER = '00000000-0000-0000-0000-0000000000f2';
const TODAY = '2026-04-06';

type Rows = Record<string, Array<Record<string, unknown>>>;

interface Failures {
  /** 清單讀取回 error（單筆讀取不受影響） */
  readonly failing?: readonly string[];
  /** `maybeSingle` 讀取回 error（單一分校的點名方式讀 campuses 走這條） */
  readonly failingSingle?: readonly string[];
  /** upsert 回 error */
  readonly failingWrites?: readonly string[];
}

/**
 * `annotateArrivals` 的報名與打卡走 pg（#2230 ③）。這個替身照 SQL 的條件**真的過濾**同一份 rows
 * （org、`status = 'active'`、班 id、日期區間、打卡只限這些班在籍過的學生）——
 * 列上沒填的欄位當作符合（多數 fixture 只填要測的那幾欄）。`failing` 指名的表丟例外。
 * SQL 本身的語意由 `contract/session-arrivals-2230.contract.ts` 對真 Postgres 守。
 */
function arrivalsPool(rows: Rows, failing: readonly string[] = []) {
  const has = (r: Record<string, unknown>, c: string, ok: (v: unknown) => boolean) =>
    !(c in r) || ok(r[c]);
  return {
    query: async (sql: string, values: unknown[]) => {
      const [orgId, classIds, from, to] = values as [string, string[], string?, string?];
      const enrolled = (rows['enrollments'] ?? []).filter(
        (r) =>
          has(r, 'org_id', (v) => v === orgId) &&
          has(r, 'status', (v) => v === 'active') &&
          has(r, 'class_id', (v) => classIds.includes(v as string)),
      );
      if (sql.includes('from public.daily_checkins')) {
        if (failing.includes('daily_checkins')) throw new Error('daily_checkins 讀取失敗');
        const students = new Set(enrolled.map((r) => r['student_id']));
        return {
          rows: (rows['daily_checkins'] ?? []).filter(
            (r) =>
              has(r, 'org_id', (v) => v === orgId) &&
              has(r, 'checkin_date', (v) => (v as string) >= from! && (v as string) <= to!) &&
              students.has(r['student_id']),
          ),
        };
      }
      if (failing.includes('enrollments')) throw new Error('enrollments 讀取失敗');
      return { rows: enrolled };
    },
  };
}

function fakeDb(rows: Rows, failures: Failures | readonly string[] = {}) {
  const f: Failures = Array.isArray(failures) ? { failing: failures } : (failures as Failures);
  const failing = f.failing ?? [];
  const writes: Array<{ table: string; payload: unknown }> = [];
  /** 被刪的表（依呼叫順序）；刪除之後的 `.select()` 回這張表的 fixture 列，當作被刪掉的那些 */
  const deletes: string[] = [];
  const make = (table: string) => {
    const data = rows[table] ?? [];
    // `maybeSingle` 照 eq 條件挑列 —— 只比列上有的欄位（多數 fixture 只填了要測的那幾欄）
    const eqs: Array<[string, unknown]> = [];
    const picked = () => data.filter((r) => eqs.every(([c, v]) => !(c in r) || r[c] === v));
    const neqs: Array<[string, unknown]> = [];
    const terminal = {
      eq: (c: string, v: unknown) => {
        eqs.push([c, v]);
        return builder;
      },
      is: (c: string, v: unknown) => {
        eqs.push([c, v]);
        return builder;
      },
      // 取消時讀「同一天其餘的卡」（12-06）：清單讀取只照 neq 排除，其他條件照舊不過濾
      neq: (c: string, v: unknown) => {
        neqs.push([c, v]);
        return builder;
      },
      maybeSingle: () =>
        Promise.resolve(
          f.failingSingle?.includes(table)
            ? { data: null, error: { message: `${table} 讀取失敗` } }
            : { data: picked()[0] ?? null, error: null },
        ),
      single: () => Promise.resolve({ data: data[0] ?? null, error: null }),
      delete: () => {
        deletes.push(table);
        return builder;
      },
      // 單筆點名（POST /）接 `.select(...).single()` 讀回剛寫的列；其他 insert 直接 await
      insert: (payload: unknown) => {
        writes.push({ table, payload });
        const row = { id: 'rec-1', ...(payload as Record<string, unknown>) };
        return Object.assign(Promise.resolve({ error: null }), {
          select: () => ({ single: () => Promise.resolve({ data: row, error: null }) }),
        });
      },
      upsert: (payload: unknown) => {
        writes.push({ table, payload });
        if (f.failingWrites?.includes(table)) {
          return { select: () => Promise.resolve({ data: null, error: { message: '寫入失敗' } }) };
        }
        // 同校已經有卡（UNIQUE student_id＋checkin_date＋campus_id 衝突，12-06）：
        // ignoreDuplicates 回空陣列，lib 會回頭讀那一筆
        const { checkin_date: day, campus_id: campus } = payload as Record<string, unknown>;
        if (
          table === 'daily_checkins' &&
          data.some(
            (r) =>
              (!('checkin_date' in r) || r['checkin_date'] === day) &&
              (!('campus_id' in r) || r['campus_id'] === campus),
          )
        ) {
          return { select: () => Promise.resolve({ data: [], error: null }) };
        }
        // 打卡 upsert 接 `.select()`：回剛寫入的那一列
        const row = { id: 'checkin-1', ...(payload as Record<string, unknown>) };
        return { select: () => Promise.resolve({ data: [row], error: null }) };
      },
      then: (resolve: (v: unknown) => unknown) =>
        Promise.resolve(
          failing.includes(table)
            ? { data: null, error: { message: `${table} 讀取失敗` } }
            : { data: data.filter((r) => neqs.every(([c, v]) => r[c] !== v)), error: null },
        ).then(resolve),
    };
    const builder: Record<string, unknown> = new Proxy(terminal, {
      get(target, prop: string) {
        if (prop in target) return (target as Record<string, unknown>)[prop];
        return () => builder;
      },
    });
    return builder;
  };
  return {
    from: (table: string) => make(table),
    writes,
    deletes,
    pool: arrivalsPool(rows, failing),
  };
}

async function call(
  rows: Rows,
  opts: {
    method: string;
    path: string;
    roles?: string[];
    scope?: string[] | null;
    failing?: string[];
    failingSingle?: string[];
    failingWrites?: string[];
    /** POST 的 body；預設 `{ studentId }`（打卡） */
    body?: Record<string, unknown>;
  },
) {
  const db = fakeDb(rows, opts);
  const background: Promise<unknown>[] = [];
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db);
    set('orgId', ORG);
    set('userId', 'caller');
    set('roles', opts.roles ?? ['teacher']);
    set('permissions', []);
    set('campusScope', opts.scope ?? null);
    await next();
  });
  app.route('/', attendanceRoute);
  const res = await app.request(
    opts.path,
    {
      method: opts.method,
      headers: { 'content-type': 'application/json' },
      body:
        opts.method === 'POST' ? JSON.stringify(opts.body ?? { studentId: STUDENT }) : undefined,
    },
    undefined,
    {
      waitUntil: (p: Promise<unknown>) => background.push(p),
      passThroughOnException: () => undefined,
    } as never,
  );
  // 稽核走 waitUntil —— 等它寫完再斷言
  await Promise.all(background);
  return {
    status: res.status,
    json: (await res.json().catch(() => null)) as {
      error?: string;
      code?: string;
      attendanceMode?: string;
      alreadyCheckedIn?: boolean;
      checkedInAt?: string;
      checkInSource?: string | null;
      attendanceRecordsRemoved?: number;
      students?: Array<{ checkedInAt: string | null; checkInSource?: string | null }>;
    } | null,
    writes: db.writes,
    deletes: db.deletes,
  };
}

/** 一切都對的情況：老師任課、當天、在籍、分校日到班、老師負責點名 */
function happy(over: Partial<Rows> = {}): Rows {
  return {
    organizations: [{ attendance_responsible: 'teacher' }],
    campuses: [{ id: A, attendance_mode: 'daily_checkin' }],
    staff: [{ id: ME }],
    sessions: [{ teacher_id: ME, schedules: { teacher_id: ME } }],
    events: [{ id: EVENT, event_date: TODAY, campus_id: A, sessions: [{ class_id: CLASS }] }],
    enrollments: [{ class_id: CLASS, effective_from: '2026-01-01', effective_to: null }],
    leave_requests: [],
    daily_checkins: [],
    attendance_records: [],
    ...over,
  };
}

const checkIn = (rows: Rows, roles?: string[], scope?: string[] | null) =>
  call(rows, { method: 'POST', path: `/roster/${EVENT}/check-in`, roles, scope });

describe('POST /roster/{eventId}/check-in —— 他到了', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${TODAY}T04:00:00Z`)); // 台北 12:00
  });
  afterEach(() => vi.useRealTimers());

  it('任課老師、當天、在籍、日到班 → 201，寫一筆到班打卡（記錄人是老師）', async () => {
    const r = await checkIn(happy());
    expect(r.status).toBe(201);
    const checkin = r.writes.find((w) => w.table === 'daily_checkins');
    expect(checkin?.payload).toMatchObject({
      student_id: STUDENT,
      checkin_date: TODAY,
      campus_id: A,
      checked_in_by: 'caller',
      // #1100 #52：老師在名單上標的一律 manual，不收前端參數
      source: 'manual',
    });
    expect(r.json?.checkInSource).toBe('manual');
  });

  it('不是自己任課（也不是代課）的課 → 403 FORBIDDEN，不寫', async () => {
    const r = await checkIn(
      happy({ sessions: [{ teacher_id: OTHER, schedules: { teacher_id: OTHER } }] }),
    );
    expect(r.status).toBe(403);
    expect(r.json?.code).toBe('FORBIDDEN');
    expect(r.writes).toHaveLength(0);
  });

  it('代課的課 → 放行（點名是當天的事，代課老師就是要記那堂）', async () => {
    const r = await checkIn(
      happy({ sessions: [{ teacher_id: ME, schedules: { teacher_id: OTHER } }] }),
    );
    expect(r.status).toBe(201);
  });

  it('已停課的堂 → 409 SESSION_CANCELLED，不寫卡（#3229；其餘寫入由 session-completed-2546 契約守）', async () => {
    const r = await checkIn(
      happy({
        events: [
          {
            id: EVENT,
            event_date: TODAY,
            campus_id: A,
            sessions: [{ class_id: CLASS, status: 'cancelled' }],
          },
        ],
      }),
    );
    expect(r.status).toBe(409);
    expect(r.json?.code).toBe('SESSION_CANCELLED');
    expect(r.writes).toHaveLength(0);
  });

  it('行政負責點名 → 403 NOT_RESPONSIBLE（老師端只看名單）', async () => {
    const r = await checkIn(
      happy({
        organizations: [{ attendance_responsible: 'admin' }],
      }),
    );
    expect(r.status).toBe(403);
    expect(r.json?.code).toBe('NOT_RESPONSIBLE');
    expect(r.writes).toHaveLength(0);
  });

  it('不是當天的課 → 403 NOT_TODAY', async () => {
    const r = await checkIn(
      happy({
        events: [
          { id: EVENT, event_date: '2026-04-05', campus_id: A, sessions: [{ class_id: CLASS }] },
        ],
      }),
    );
    expect(r.status).toBe(403);
    expect(r.json?.code).toBe('NOT_TODAY');
    expect(r.writes).toHaveLength(0);
  });

  it('學生不在這堂課的名單上（沒報名、或報名當天不生效）→ 404 NOT_ENROLLED', async () => {
    for (const enrollments of [
      [],
      [{ class_id: CLASS, effective_from: '2026-05-01', effective_to: null }],
      [{ class_id: CLASS, effective_from: '2026-01-01', effective_to: '2026-04-05' }],
    ]) {
      const r = await checkIn(happy({ enrollments }));
      expect(r.status).toBe(404);
      expect(r.json?.code).toBe('NOT_ENROLLED');
      expect(r.writes).toHaveLength(0);
    }
  });

  // ④（計畫席 12-08 裁定 3）：試聽生可以人工標到（機台掃碼不管）
  it('沒報名但這堂是他的試聽 → 201 照寫；試聽讀取失敗 → 500', async () => {
    const trialRows = happy({
      enrollments: [],
      events: [
        {
          id: EVENT,
          event_date: TODAY,
          campus_id: A,
          sessions: [{ id: 'sess-1', class_id: CLASS }],
        },
      ],
      trial_sessions: [{ trial_requests: { student_id: STUDENT, students: { name: '試聽生' } } }],
    });
    const ok = await checkIn(trialRows);
    expect(ok.status).toBe(201);
    expect(ok.writes.find((w) => w.table === 'daily_checkins')?.payload).toMatchObject({
      student_id: STUDENT,
    });

    const failed = await call(trialRows, {
      method: 'POST',
      path: `/roster/${EVENT}/check-in`,
      failing: ['trial_sessions'],
    });
    expect(failed.status).toBe(500);
    expect(failed.writes).toHaveLength(0);
  });

  it('報名讀取失敗 → 500，不當成「不在籍」', async () => {
    const r = await call(happy(), {
      method: 'POST',
      path: `/roster/${EVENT}/check-in`,
      failing: ['enrollments'],
    });
    expect(r.status).toBe(500);
    expect(r.writes).toHaveLength(0);
  });

  it('分校是隨堂點名 → 409 NOT_DAILY_CHECKIN（記到班不會變成出席，老師會以為記了）', async () => {
    const r = await checkIn(happy({ campuses: [{ id: A, attendance_mode: 'per_session' }] }));
    expect(r.status).toBe(409);
    expect(r.json?.code).toBe('NOT_DAILY_CHECKIN');
    expect(r.writes).toHaveLength(0);
  });

  // 點名方式只有分校一層（12-05）：讀不到分校＝沒有日到班的依據，不去看機構
  it('讀不到這堂課的分校 → 當隨堂點名，409', async () => {
    const r = await checkIn(happy({ campuses: [] }));
    expect(r.status).toBe(409);
    expect(r.writes).toHaveLength(0);
  });

  // 一人一校一天一筆（12-06）：卡在別校不擋，寫這一校自己的那筆
  it('他今天已在別校掃過卡 → 201，寫這一校的卡與出勤', async () => {
    const r = await checkIn(happy({ daily_checkins: [{ campus_id: B }] }));
    expect(r.status).toBe(201);
    expect(r.json?.alreadyCheckedIn).toBe(false);
    expect(r.writes.find((w) => w.table === 'daily_checkins')?.payload).toMatchObject({
      campus_id: A,
      source: 'manual',
    });
    expect(r.writes.some((w) => w.table === 'attendance_records')).toBe(true);
  });

  // 審核席 E8：讀既有卡要限「當天」—— 前一天別校的卡不能擋今天
  it('前一天有別校的卡、今天沒有 → 照常 201，不擋', async () => {
    const r = await checkIn(
      happy({ daily_checkins: [{ campus_id: B, checkin_date: '2026-04-05' }] }),
    );
    expect(r.status).toBe(201);
    expect(r.json?.alreadyCheckedIn).toBe(false);
  });

  it('卡在同一校 → 照常回 alreadyCheckedIn，時間是第一次那筆', async () => {
    for (const campus_id of [A]) {
      const r = await checkIn(
        happy({ daily_checkins: [{ campus_id, checked_in_at: '2026-04-06T01:00:00Z' }] }),
      );
      expect(r.status).toBe(201);
      expect(r.json).toMatchObject({
        alreadyCheckedIn: true,
        checkedInAt: '2026-04-06T01:00:00Z',
      });
    }
  });

  it('同校重記、讀回第一次那筆失敗 → 500', async () => {
    const r = await call(happy({ daily_checkins: [{ campus_id: A }] }), {
      method: 'POST',
      path: `/roster/${EVENT}/check-in`,
      failingSingle: ['daily_checkins'],
    });
    expect(r.status).toBe(500);
    expect(r.writes.some((w) => w.table === 'attendance_records')).toBe(false);
  });

  it('受限分校的管理員記範圍外的課 → 403，不寫', async () => {
    const r = await checkIn(happy(), ['admin'], [B]);
    expect(r.status).toBe(403);
    expect(r.writes).toHaveLength(0);
  });

  it('管理員也只能記當天的（#3237）→ 403 NOT_TODAY，不寫', async () => {
    const r = await checkIn(
      happy({
        events: [
          { id: EVENT, event_date: '2026-04-05', campus_id: A, sessions: [{ class_id: CLASS }] },
        ],
      }),
      ['admin'],
    );
    expect(r.status).toBe(403);
    expect(r.json?.code).toBe('NOT_TODAY');
    expect(r.writes).toHaveLength(0);
  });
});

// #3225：單筆點名原本只驗「這堂是不是他的課」，studentId 照收——老師在自己的課上能替別班（甚至別機構）的學生
// 建出勤紀錄，而出勤是扣堂上游。現在跟名單、到班打卡同一條（onRoster：在籍或試聽生）
describe('POST / —— 單筆點名只收這堂名單上的學生（#3225）', () => {
  const record = (rows: Rows, extra: Partial<Parameters<typeof call>[1]> = {}) =>
    call(rows, {
      method: 'POST',
      path: '/',
      body: { eventId: EVENT, studentId: STUDENT, status: 'present' },
      ...extra,
    });
  const recordWrites = (w: Array<{ table: string }>) =>
    w.filter((x) => x.table === 'attendance_records');

  it('在籍 → 201，寫一筆', async () => {
    const r = await record(happy());
    expect(r.status).toBe(201);
    expect(recordWrites(r.writes)).toHaveLength(1);
  });

  it('不在名單上（沒報名、報名還沒生效、已結束）→ 404 NOT_ENROLLED，不寫', async () => {
    for (const enrollments of [
      [],
      [{ class_id: CLASS, effective_from: '2026-05-01', effective_to: null }],
      [{ class_id: CLASS, effective_from: '2026-01-01', effective_to: '2026-04-05' }],
    ]) {
      const r = await record(happy({ enrollments }));
      expect(r.status).toBe(404);
      expect(r.json?.code).toBe('NOT_ENROLLED');
      expect(recordWrites(r.writes)).toHaveLength(0);
    }
  });

  it('管理員同一條：名單外的學生也 404，不寫', async () => {
    const r = await record(happy({ enrollments: [] }), { roles: ['admin'] });
    expect(r.status).toBe(404);
    expect(recordWrites(r.writes)).toHaveLength(0);
  });

  it('沒報名但這堂是他的試聽 → 201', async () => {
    const r = await record(
      happy({
        enrollments: [],
        events: [
          {
            id: EVENT,
            event_date: TODAY,
            campus_id: A,
            sessions: [{ id: 'sess-1', class_id: CLASS }],
          },
        ],
        trial_sessions: [{ trial_requests: { student_id: STUDENT, students: { name: '試聽生' } } }],
      }),
    );
    expect(r.status).toBe(201);
    expect(recordWrites(r.writes)).toHaveLength(1);
  });

  it('報名讀取失敗 → 500，不當成「不在名單」也不寫', async () => {
    const r = await record(happy(), { failing: ['enrollments'] });
    expect(r.status).toBe(500);
    expect(recordWrites(r.writes)).toHaveLength(0);
  });
});

describe('GET /roster/{eventId} —— 分校範圍與到班時間', () => {
  const missing = { error: '找不到課堂' };

  it('受限分校的管理員讀範圍外課堂 → 404，body 跟不存在一字不差', async () => {
    const outOfScope = await call(happy(), {
      method: 'GET',
      path: `/roster/${EVENT}`,
      roles: ['admin'],
      scope: [B],
    });
    const notFound = await call(happy({ events: [] }), {
      method: 'GET',
      path: `/roster/${EVENT}`,
      roles: ['admin'],
      scope: [B],
    });
    expect(outOfScope.status).toBe(404);
    expect(outOfScope.json).toEqual(missing);
    expect(notFound.json).toEqual(outOfScope.json);
  });

  it('範圍內 → 200，帶出勤模式與每人的到班時間', async () => {
    const r = await call(
      happy({
        enrollments: [
          {
            student_id: STUDENT,
            effective_from: '2026-01-01',
            effective_to: null,
            students: { name: '王小明' },
          },
        ],
        daily_checkins: [
          { student_id: STUDENT, checked_in_at: '2026-04-06T08:12:00Z', campus_id: A },
        ],
      }),
      { method: 'GET', path: `/roster/${EVENT}`, roles: ['admin'], scope: [A] },
    );
    expect(r.status).toBe(200);
    expect(r.json?.attendanceMode).toBe('daily_checkin');
    expect(r.json?.students?.[0]?.checkedInAt).toBe('2026-04-06T08:12:00Z');
  });

  // #1100 #52：名單帶來源；這欄出現之前的舊紀錄是 null（只寫時間，不猜）
  it.each([
    ['scan', 'scan'],
    ['manual', 'manual'],
    [undefined, null],
  ])('打卡紀錄的 source=%s → checkInSource=%s', async (source, expected) => {
    const r = await call(
      happy({
        enrollments: [{ student_id: STUDENT, effective_from: '2026-01-01', effective_to: null }],
        daily_checkins: [
          {
            student_id: STUDENT,
            checked_in_at: '2026-04-06T08:12:00Z',
            campus_id: A,
            ...(source ? { source } : {}),
          },
        ],
      }),
      { method: 'GET', path: `/roster/${EVENT}`, roles: ['admin'], scope: [A] },
    );
    expect(r.json?.students?.[0]?.checkInSource).toBe(expected);
  });

  it('到班打卡或出勤紀錄讀取失敗 → 500，不退回「全部還沒到」', async () => {
    for (const table of ['daily_checkins', 'attendance_records']) {
      const r = await call(
        happy({
          enrollments: [{ student_id: STUDENT, effective_from: '2026-01-01', effective_to: null }],
        }),
        { method: 'GET', path: `/roster/${EVENT}`, roles: ['admin'], failing: [table] },
      );
      expect(r.status).toBe(500);
    }
  });

  it('打卡指名了別的分校 → 不算到這堂（checkedInAt 是 null）', async () => {
    const r = await call(
      happy({
        enrollments: [{ student_id: STUDENT, effective_from: '2026-01-01', effective_to: null }],
        daily_checkins: [
          { student_id: STUDENT, checked_in_at: '2026-04-06T08:12:00Z', campus_id: B },
        ],
      }),
      { method: 'GET', path: `/roster/${EVENT}`, roles: ['admin'] },
    );
    expect(r.json?.students?.[0]?.checkedInAt).toBeNull();
  });

  // 一人一校一天一筆（12-06）：A 校卡＋這堂（A）自己的卡／不限分校的卡 —— 任一張蓋到就算到，取最早
  it('同一天別校一張、這一校一張 → 算到，時間是這一校那張', async () => {
    const r = await call(
      happy({
        enrollments: [{ student_id: STUDENT, effective_from: '2026-01-01', effective_to: null }],
        daily_checkins: [
          { student_id: STUDENT, checked_in_at: '2026-04-06T01:00:00Z', campus_id: B },
          { student_id: STUDENT, checked_in_at: '2026-04-06T08:12:00Z', campus_id: A },
        ],
      }),
      { method: 'GET', path: `/roster/${EVENT}`, roles: ['admin'] },
    );
    expect(r.json?.students?.[0]?.checkedInAt).toBe('2026-04-06T08:12:00Z');
  });

  // 審核席 A2：兩張都蓋得到 → 取最早，不是取最後讀到的那張
  it('兩張都蓋得到（本校＋不限分校）→ 時間是最早那張', async () => {
    const r = await call(
      happy({
        enrollments: [{ student_id: STUDENT, effective_from: '2026-01-01', effective_to: null }],
        daily_checkins: [
          { student_id: STUDENT, checked_in_at: '2026-04-06T09:00:00Z', campus_id: A },
          { student_id: STUDENT, checked_in_at: '2026-04-06T08:00:00Z', campus_id: null },
          { student_id: STUDENT, checked_in_at: '2026-04-06T10:00:00Z', campus_id: A },
        ],
      }),
      { method: 'GET', path: `/roster/${EVENT}`, roles: ['admin'] },
    );
    expect(r.json?.students).toHaveLength(1);
    expect(r.json?.students?.[0]?.checkedInAt).toBe('2026-04-06T08:00:00Z');
  });

  it('不限分校的卡（NULL）→ 算到', async () => {
    const r = await call(
      happy({
        enrollments: [{ student_id: STUDENT, effective_from: '2026-01-01', effective_to: null }],
        daily_checkins: [
          { student_id: STUDENT, checked_in_at: '2026-04-06T08:12:00Z', campus_id: null },
        ],
      }),
      { method: 'GET', path: `/roster/${EVENT}`, roles: ['admin'] },
    );
    expect(r.json?.students?.[0]?.checkedInAt).toBe('2026-04-06T08:12:00Z');
  });
});

/** 自訂的假 db（只換掉一張表的那種）沒有 pool：給一個空的，它在用到 pool 之前就該回錯 */
const poolOf = (db: unknown) =>
  (db as { pool?: ReturnType<typeof arrivalsPool> }).pool ?? arrivalsPool({});

describe('annotateArrivals —— 課堂列表的模式與到班數', () => {
  const session = (over: Record<string, unknown> = {}) => ({
    classId: CLASS,
    campusId: A as string | null,
    eventDate: TODAY,
    excusedStudentIds: new Set<string>(),
    ...over,
  });

  it('日到班：在籍且當天打卡的人數；隨堂：null', async () => {
    const db = fakeDb({
      campuses: [
        { id: A, attendance_mode: 'daily_checkin' },
        { id: B, attendance_mode: 'per_session' },
      ],
      enrollments: [
        { student_id: 's1', class_id: CLASS, effective_from: '2026-01-01', effective_to: null },
        { student_id: 's2', class_id: CLASS, effective_from: '2026-01-01', effective_to: null },
        // 報名還沒生效 —— 打了卡也不算這班的人
        { student_id: 's3', class_id: CLASS, effective_from: '2026-05-01', effective_to: null },
      ],
      daily_checkins: [
        { student_id: 's1', checkin_date: TODAY, campus_id: A },
        { student_id: 's3', checkin_date: TODAY, campus_id: A },
        // 別天的卡
        { student_id: 's2', checkin_date: '2026-04-05', campus_id: A },
      ],
    });
    const r = await annotateArrivals(db as never, poolOf(db), ORG, [
      session(),
      session({ campusId: B }),
    ]);
    expect(r.error).toBeNull();
    expect(r.data?.[0]).toMatchObject({ attendanceMode: 'daily_checkin', checkedInCount: 1 });
    // B 是隨堂點名 → 不數到班
    expect(r.data?.[1]).toMatchObject({ attendanceMode: 'per_session', checkedInCount: null });
  });

  it('讀不到分校點名方式 → 回錯誤，不猜模式', async () => {
    const db = fakeDb({}, ['campuses']);
    const r = await annotateArrivals(db as never, poolOf(db), ORG, [session()]);
    expect(r.error).not.toBeNull();
    expect(r.data).toBeNull();
  });
});

describe('checkinCoversSession', () => {
  it('沒帶分校的卡算當天每一堂；帶了分校只算那個分校', () => {
    expect(checkinCoversSession(null, A)).toBe(true);
    expect(checkinCoversSession(A, A)).toBe(true);
    expect(checkinCoversSession(B, A)).toBe(false);
  });
});

/**
 * 審核席二讀（#1811 留言 6331085937）列出的存活突變，一條一條釘住。
 */
describe('讀寫失敗不能看起來正常', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${TODAY}T04:00:00Z`));
  });
  afterEach(() => vi.useRealTimers());

  it('roster 讀出勤模式失敗 → 500，不退回隨堂＋空名單', async () => {
    const r = await call(happy(), {
      method: 'GET',
      path: `/roster/${EVENT}`,
      roles: ['admin'],
      failingSingle: ['campuses'],
    });
    expect(r.status).toBe(500);
  });

  it('GET /sessions 讀出勤模式失敗 → 500', async () => {
    const r = await call(
      happy({
        sessions: [
          {
            id: 'sess-1',
            class_id: CLASS,
            event_id: EVENT,
            session_date: TODAY,
            status: 'scheduled',
            classes: { name: '班', campus_id: A },
            events: { id: EVENT, event_date: TODAY, campus_id: A },
          },
        ],
      }),
      {
        method: 'GET',
        path: `/sessions?dateFrom=${TODAY}&dateTo=${TODAY}`,
        roles: ['admin'],
        failing: ['campuses'],
      },
    );
    expect(r.status).toBe(500);
  });

  it('check-in 寫入失敗 → 500，不回 201', async () => {
    const r = await call(happy(), {
      method: 'POST',
      path: `/roster/${EVENT}/check-in`,
      failingWrites: ['daily_checkins'],
    });
    expect(r.status).toBe(500);
  });

  it('check-in 的稽核標明是名單上記的（via: roster），分得出跟掃碼', async () => {
    const r = await call(happy(), { method: 'POST', path: `/roster/${EVENT}/check-in` });
    expect(r.status).toBe(201);
    const audit = r.writes.find((w) => w.table === 'audit_logs');
    expect(audit?.payload).toMatchObject({
      action: 'checkin',
      details: { via: 'roster', eventId: EVENT, studentId: STUDENT },
    });
  });
});

/** 會照 eq／in／gte／lte 過濾的替身 —— 到班數的計算靠查詢條件，固定回列的替身驗不出來 */
function filteringDb(rows: Rows, failing: readonly string[] = []) {
  const make = (table: string) => {
    const preds: Array<(r: Record<string, unknown>) => boolean> = [];
    const result = () =>
      failing.includes(table)
        ? { data: null, error: { message: `${table} 讀取失敗` } }
        : { data: (rows[table] ?? []).filter((r) => preds.every((p) => p(r))), error: null };
    const q: Record<string, unknown> = {
      select: () => q,
      eq: (c: string, v: unknown) => (preds.push((r) => r[c] === v), q),
      in: (c: string, v: unknown[]) => (preds.push((r) => v.includes(r[c])), q),
      gte: (c: string, v: string) => (preds.push((r) => String(r[c]) >= v), q),
      lte: (c: string, v: string) => (preds.push((r) => String(r[c]) <= v), q),
      maybeSingle: () => {
        const r = result();
        return Promise.resolve({ data: r.data?.[0] ?? null, error: r.error });
      },
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(result()).then(resolve),
    };
    return q;
  };
  return { from: make, pool: arrivalsPool(rows, failing) };
}

describe('annotateArrivals —— 查詢條件與計數', () => {
  const C2 = '00000000-0000-0000-0000-0000000000e9';
  const base: Rows = {
    campuses: [{ id: A, org_id: ORG, attendance_mode: 'daily_checkin' }],
  };
  const enr = (student: string, klass = CLASS, over: Record<string, unknown> = {}) => ({
    org_id: ORG,
    student_id: student,
    class_id: klass,
    status: 'active',
    effective_from: '2026-01-01',
    effective_to: null,
    ...over,
  });
  const chk = (student: string, date = TODAY) => ({
    org_id: ORG,
    student_id: student,
    checkin_date: date,
    campus_id: A,
  });
  const sess = (over: Record<string, unknown> = {}) => ({
    classId: CLASS,
    campusId: A as string | null,
    eventDate: TODAY,
    excusedStudentIds: new Set<string>(),
    ...over,
  });

  // 一人一校一天一筆（12-06）：一天可能有好幾張卡，任一張蓋到這堂就算一個人
  it.each([
    ['只有別校的卡 → 0', [B], 0],
    ['這一校的卡 → 1', [A], 1],
    ['不限分校的卡（NULL）→ 1', [null], 1],
    ['別校一張＋這一校一張 → 1（不重複算）', [B, A], 1],
  ])('%s', async (_label, campuses, expected) => {
    const db = filteringDb({
      ...base,
      enrollments: [enr('s1')],
      daily_checkins: campuses.map((campus_id) => ({ ...chk('s1'), campus_id })),
    });
    const r = await annotateArrivals(db as never, poolOf(db), ORG, [sess()]);
    expect(r.data?.[0]?.checkedInCount).toBe(expected);
  });

  it('同一班兩筆在籍報名的學生只算一次', async () => {
    const db = filteringDb({
      ...base,
      enrollments: [enr('s1'), enr('s1', CLASS, { effective_from: '2026-02-01' })],
      daily_checkins: [chk('s1')],
    });
    const r = await annotateArrivals(db as never, poolOf(db), ORG, [sess()]);
    expect(r.data?.[0]?.checkedInCount).toBe(1);
  });

  // #3215：先掃碼、又請了假 —— 請假那邊已經算了他，這裡再算就會「到＋沒到＋請假」大於應到
  it('有卡又請假的人只算請假；那堂沒請假的照算，回應不帶名單', async () => {
    const db = filteringDb({
      ...base,
      enrollments: [enr('s1'), enr('s2')],
      daily_checkins: [chk('s1'), chk('s2')],
    });
    const r = await annotateArrivals(db as never, poolOf(db), ORG, [
      sess({ excusedStudentIds: new Set(['s1']) }),
      sess(),
    ]);
    expect(r.data?.map((s) => s.checkedInCount)).toEqual([1, 2]);
    expect(r.data?.[0]).not.toHaveProperty('excusedStudentIds');
  });

  it('只算這一班的人：同頁另一班的到班不灌進來', async () => {
    const db = filteringDb({
      ...base,
      enrollments: [enr('s1'), enr('s2', C2)],
      daily_checkins: [chk('s1'), chk('s2')],
    });
    const r = await annotateArrivals(db as never, poolOf(db), ORG, [sess(), sess({ classId: C2 })]);
    expect(r.data?.map((s) => s.checkedInCount)).toEqual([1, 1]);
  });

  it('跨日的頁面：最後一天的到班也算得到（日期上界是最晚那天）', async () => {
    const LATER = '2026-04-08';
    const db = filteringDb({
      ...base,
      enrollments: [enr('s1')],
      daily_checkins: [chk('s1', TODAY), chk('s1', LATER)],
    });
    const r = await annotateArrivals(db as never, poolOf(db), ORG, [
      sess(),
      sess({ eventDate: LATER }),
    ]);
    expect(r.data?.map((s) => s.checkedInCount)).toEqual([1, 1]);
  });

  it('非 active 的報名（退班、暫停）不算進到班數', async () => {
    const db = filteringDb({
      ...base,
      enrollments: [enr('s1'), enr('s2', CLASS, { status: 'withdrawn' })],
      daily_checkins: [chk('s1'), chk('s2')],
    });
    const r = await annotateArrivals(db as never, poolOf(db), ORG, [sess()]);
    expect(r.data?.[0]?.checkedInCount).toBe(1);
  });

  it('讀報名失敗 → 回錯誤，不退回 null 照常回', async () => {
    const db = filteringDb({ ...base, enrollments: [enr('s1')] }, ['enrollments']);
    const r = await annotateArrivals(db as never, poolOf(db), ORG, [sess()]);
    expect(r.error).not.toBeNull();
  });

  it('讀到班打卡失敗 → 回錯誤，不退回 null 照常回', async () => {
    const db = filteringDb({ ...base, enrollments: [enr('s1')] }, ['daily_checkins']);
    const r = await annotateArrivals(db as never, poolOf(db), ORG, [sess()]);
    expect(r.error).not.toBeNull();
  });
});

describe('DELETE /roster/{eventId}/check-in/{studentId} —— 復原「他到了」（#2651 N-14、#2626）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${TODAY}T04:00:00Z`)); // 台北 12:00
  });
  afterEach(() => vi.useRealTimers());

  /** 我剛標的那一筆（替身的 userId 是 'caller'） */
  const mine = (over: Record<string, unknown> = {}) => ({
    id: 'checkin-1',
    student_id: STUDENT,
    checkin_date: TODAY,
    campus_id: A,
    source: 'manual',
    checked_in_by: 'caller',
    ...over,
  });
  const undo = (rows: Rows, roles?: string[], scope?: string[] | null) =>
    call(rows, { method: 'DELETE', path: `/roster/${EVENT}/check-in/${STUDENT}`, roles, scope });

  it('自己當天標的人工到班 → 200，先刪推算出來的出勤、再刪打卡，稽核 checkin_undo', async () => {
    const r = await undo(
      happy({
        daily_checkins: [mine()],
        attendance_records: [{ id: 'ar-1' }],
      }),
    );
    expect(r.status).toBe(200);
    expect(r.json?.attendanceRecordsRemoved).toBe(1);
    expect(r.deletes).toEqual(['attendance_records', 'daily_checkins']);
    const audit = r.writes.find((w) => w.table === 'audit_logs');
    expect(audit?.payload).toMatchObject({ action: 'checkin_undo' });
  });

  // 一人一校一天一筆（12-06）：復原只找這堂分校那張，別校的卡不動
  it('同一天別校還有一張掃碼卡 → 撤的是這一校自己標的那張', async () => {
    const r = await undo(
      happy({
        daily_checkins: [
          {
            id: 'checkin-b',
            student_id: STUDENT,
            checkin_date: TODAY,
            campus_id: B,
            source: 'scan',
          },
          mine(),
        ],
      }),
    );
    expect(r.status).toBe(200);
  });

  it('只有別校的卡 → 404，不刪', async () => {
    const r = await undo(happy({ daily_checkins: [mine({ campus_id: B })] }));
    expect(r.status).toBe(404);
    expect(r.deletes).toHaveLength(0);
  });

  it('掃碼的 → 403 NOT_YOURS，不刪', async () => {
    const r = await undo(happy({ daily_checkins: [mine({ source: 'scan' })] }));
    expect(r.status).toBe(403);
    expect(r.json?.code).toBe('NOT_YOURS');
    expect(r.deletes).toHaveLength(0);
  });

  it('掃碼升級後（source=scan、checked_in_by 清空）→ 403 NOT_YOURS，不刪（#2708）', async () => {
    const r = await undo(
      happy({ daily_checkins: [mine({ source: 'scan', checked_in_by: null })] }),
    );
    expect(r.status).toBe(403);
    expect(r.json?.code).toBe('NOT_YOURS');
    expect(r.deletes).toHaveLength(0);
  });

  it('別人（行政或別的老師）標的 → 403 NOT_YOURS，不刪', async () => {
    const r = await undo(happy({ daily_checkins: [mine({ checked_in_by: OTHER })] }));
    expect(r.status).toBe(403);
    expect(r.json?.code).toBe('NOT_YOURS');
    expect(r.deletes).toHaveLength(0);
  });

  it('他今天沒有到班紀錄 → 404', async () => {
    const r = await undo(happy());
    expect(r.status).toBe(404);
    expect(r.deletes).toHaveLength(0);
  });

  it('不是當天的課 → 403 NOT_TODAY', async () => {
    const r = await undo(
      happy({
        events: [{ id: EVENT, event_date: '2026-04-05', campus_id: A }],
        daily_checkins: [mine({ checkin_date: '2026-04-05' })],
      }),
    );
    expect(r.status).toBe(403);
    expect(r.json?.code).toBe('NOT_TODAY');
    expect(r.deletes).toHaveLength(0);
  });

  it('管理員也只能復原當天的（#3237，同「他到了」）→ 403 NOT_TODAY，不刪', async () => {
    const r = await undo(
      happy({
        events: [{ id: EVENT, event_date: '2026-04-05', campus_id: A }],
        daily_checkins: [mine({ checkin_date: '2026-04-05' })],
      }),
      ['admin'],
    );
    expect(r.status).toBe(403);
    expect(r.json?.code).toBe('NOT_TODAY');
    expect(r.deletes).toHaveLength(0);
  });

  it('不是自己任課的課 → 403 FORBIDDEN；行政負責點名 → 403 NOT_RESPONSIBLE', async () => {
    const notMine = await undo(
      happy({
        sessions: [{ teacher_id: OTHER, schedules: { teacher_id: OTHER } }],
        daily_checkins: [mine()],
      }),
    );
    expect(notMine.json?.code).toBe('FORBIDDEN');
    const admin = await undo(
      happy({
        organizations: [{ attendance_responsible: 'admin' }],
        daily_checkins: [mine()],
      }),
    );
    expect(admin.json?.code).toBe('NOT_RESPONSIBLE');
    expect([...notMine.deletes, ...admin.deletes]).toHaveLength(0);
  });

  it('分校是隨堂點名 → 409 NOT_DAILY_CHECKIN', async () => {
    const r = await undo(
      happy({
        campuses: [{ id: A, attendance_mode: 'per_session' }],
        daily_checkins: [mine()],
      }),
    );
    expect(r.status).toBe(409);
    expect(r.json?.code).toBe('NOT_DAILY_CHECKIN');
  });

  it('讀到班紀錄失敗 → 500，不刪', async () => {
    const r = await call(happy({ daily_checkins: [mine()] }), {
      method: 'DELETE',
      path: `/roster/${EVENT}/check-in/${STUDENT}`,
      failingSingle: ['daily_checkins'],
    });
    expect(r.status).toBe(500);
    expect(r.deletes).toHaveLength(0);
  });
});
