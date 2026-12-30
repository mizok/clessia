import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cardPeriodsOf } from '../test-utils/card-periods';

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import studentsRoute from './students';

/**
 * #1314 SD2：`GET /students/{id}/attendance-days`。時鐘釘在 2026-03-10 10:00（台北）。
 *
 * 兩個班：日到班分校與逐堂分校，到了沒都看出勤紀錄（#3227，卡不算）。
 * 逐堂那班 03-08 退班，03-09 那堂不該出現。
 */

const ORG = 'org-a';
const SID = '00000000-0000-0000-0000-0000000000a1';
const NOW = new Date('2026-03-10T10:00:00+08:00');

const session = (
  id: string,
  classId: string,
  date: string,
  start: string,
  extra: Record<string, unknown> = {},
) => ({
  id,
  org_id: ORG,
  event_id: `ev-${id}`,
  class_id: classId,
  session_date: date,
  start_time: `${start}:00`,
  end_time: null,
  status: 'scheduled',
  events: null,
  classes: {
    name: classId === 'c-daily' ? '數學' : '英文',
    campus_id: classId === 'c-daily' ? 'campus-d' : 'campus-s',
  },
  ...extra,
});

/** 多一筆出勤紀錄：[課堂 id, 狀態] */
type ExtraRecord = [string, 'present' | 'absent' | 'on_leave'];

/**
 * 老師教英文班（c-sess）時，那班 3/8 結束、小明上到最後一天（退班日＝班結束日），還在結束後 30 天內 ——
 * 名單照列（#3527）。班還在上時中途退班的另見「中途退班」那則
 */
const SESS_ENDED = '2026-03-08';

let sessStillRunning = false;
const sessEnded = (teacherClassId: string | null) =>
  teacherClassId === 'c-sess' && !sessStillRunning ? SESS_ENDED : null;

function seed(
  teacherClassId: string | null = null,
  extraRecords: ExtraRecord[] = [],
  /** 3/6 那堂（逐堂分校）的紀錄；null＝沒有人點名 */
  s06: string | null = 'absent',
  extraSessions: Array<ReturnType<typeof session>> = [],
) {
  return createMultiOrgDb({
    // 只有 `trial` 開頭的加開堂是試聽（#3341）
    trial_sessions: extraSessions
      .filter((s) => s.id.startsWith('trial'))
      .map((s) => ({
        session_id: s.id,
        trial_requests: { student_id: SID, status: 'scheduled', org_id: ORG },
        sessions: s,
      })),
    staff: [{ id: 'staff-t', user_id: 'u-teacher', org_id: ORG }],
    schedules: teacherClassId
      ? [
          {
            class_id: teacherClassId,
            teacher_id: 'staff-t',
            classes: { org_id: ORG, end_date: sessEnded(teacherClassId) },
          },
        ]
      : [],
    students: [
      {
        id: SID,
        org_id: ORG,
        name: '小明',
        enrollments: [
          { classes: { campus_id: 'campus-d' } },
          { classes: { campus_id: 'campus-s' } },
        ],
      },
    ],
    enrollments: [
      {
        org_id: ORG,
        student_id: SID,
        class_id: 'c-daily',
        status: 'active',
        effective_from: '2026-03-01',
        effective_to: null,
      },
      {
        org_id: ORG,
        student_id: SID,
        class_id: 'c-sess',
        status: 'withdrawal',
        effective_from: '2026-03-01',
        effective_to: '2026-03-08',
        ...(sessEnded(teacherClassId) ? { classes: { end_date: SESS_ENDED } } : {}),
      },
      // 作廢的報名不算
      {
        org_id: ORG,
        student_id: SID,
        class_id: 'c-void',
        status: 'void',
        effective_from: '2026-03-01',
        effective_to: null,
      },
    ],
    sessions: [
      session('s02', 'c-daily', '2026-03-02', '18:00'),
      session('s03', 'c-daily', '2026-03-03', '18:00'),
      session('s04', 'c-daily', '2026-03-04', '18:00', { status: 'cancelled' }),
      session('s05', 'c-sess', '2026-03-05', '18:00'),
      session('s06', 'c-sess', '2026-03-06', '18:00'),
      session('s09', 'c-sess', '2026-03-09', '18:00'),
      session('s10', 'c-daily', '2026-03-10', '15:00'),
      session('s12', 'c-daily', '2026-03-12', '18:00'),
      session('sv', 'c-void', '2026-03-07', '10:00'),
      ...extraSessions,
    ],
    organizations: [{ id: ORG }],
    campuses: [
      // 校名順序刻意跟課堂順序（日到班那校的課先出現）相反，才驗得到「依校名排」
      { id: 'campus-d', org_id: ORG, name: 'B 校', card_periods: cardPeriodsOf('daily_checkin') },
      { id: 'campus-s', org_id: ORG, name: 'A 校', card_periods: cardPeriodsOf('per_session') },
    ],
    daily_checkins: [
      // 每天都有卡：到了沒看紀錄，下面沒有一格能因為這些卡變成「到」
      ...['2026-03-02', '2026-03-03', '2026-03-06', '2026-03-10'].map((checkin_date) => ({
        org_id: ORG,
        student_id: SID,
        checkin_date,
      })),
    ],
    attendance_records: [
      { org_id: ORG, student_id: SID, event_id: 'ev-s02', status: 'present' },
      { org_id: ORG, student_id: SID, event_id: 'ev-s05', status: 'present' },
      ...(s06 ? [{ org_id: ORG, student_id: SID, event_id: 'ev-s06', status: s06 }] : []),
      ...extraRecords.map(([id, status]) => ({
        org_id: ORG,
        student_id: SID,
        event_id: `ev-${id}`,
        status,
      })),
    ],
    leave_requests: [
      {
        org_id: ORG,
        student_id: SID,
        start_date: '2026-03-03',
        end_date: '2026-03-03',
        start_time: null,
        end_time: null,
        leave_request_sessions: [],
      },
    ],
  });
}

/** `teacherClassId`：以老師身分打，他固定任課這個班（null = 管理員） */
function request(
  path: string,
  campusScope: string[] | null = null,
  teacherClassId: string | null = null,
  extraRecords: ExtraRecord[] = [],
  s06: string | null = 'absent',
  extraSessions: Array<ReturnType<typeof session>> = [],
  /** 那天整間分校有沒有任何人刷過卡（#3281） */
  anyCards = true,
) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', seed(teacherClassId, extraRecords, s06, extraSessions).client);
    set('orgId', ORG);
    set('userId', teacherClassId ? 'u-teacher' : 'u1');
    set('roles', teacherClassId ? ['teacher'] : ['admin']);
    set('campusScope', campusScope);
    set('auth', {
      pool: {
        query: async (_sql: string, [, dates]: [string, string[]]) => ({
          rows: anyCards ? dates.map((date) => ({ campus_id: null, date })) : [],
        }),
      },
    });
    await next();
  });
  app.route('/', studentsRoute as unknown as Hono);
  return app.request(path);
}

describe('GET /students/{id}/attendance-days（#1314 SD2）', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it('試聽的堂（#3341）：管理員都看得到；老師只看得到自己教的班的試聽', async () => {
    const trials = [
      session('trial-daily', 'c-daily', '2026-02-20', '18:00'),
      session('trial-sess', 'c-sess', '2026-02-21', '18:00'),
    ];
    const dates = async (teacherClassId: string | null) => {
      const path = `/${SID}/attendance-days?from=2026-02-01&to=2026-02-28`;
      const res = await request(path, null, teacherClassId, [], 'absent', trials);
      expect(res.status).toBe(200);
      const { days } = (await res.json()) as { days: Array<{ date: string; trial: boolean }> };
      return days.map((d) => `${d.date} ${d.trial}`);
    };
    expect(await dates(null)).toEqual(['2026-02-20 true', '2026-02-21 true']);
    expect(await dates('c-daily')).toEqual(['2026-02-20 true']);
  });

  it('一天一格，模式依班的分校判；退班後與作廢報名的課不算', async () => {
    const res = await request(`/${SID}/attendance-days?from=2026-03-01&to=2026-03-31`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      days: Array<{ date: string; state: string }>;
      summary: { due: number; came: number; absentDates: string[] };
      today: { startTime: string | null } | null;
      nextSession: { date: string; startTime: string | null; className: string } | null;
    };

    expect(Object.fromEntries(body.days.map((d) => [d.date, d.state]))).toEqual({
      '2026-03-02': 'came', // 日到班：紀錄 present
      '2026-03-03': 'on_leave',
      '2026-03-04': 'cancelled',
      '2026-03-05': 'came', // 逐堂：出勤 present
      '2026-03-06': 'absent', // 逐堂：有打卡也不算
      '2026-03-10': 'future', // 今天 15:00 還沒開始
      '2026-03-12': 'future',
    });
    expect(body.summary).toEqual({ due: 4, came: 2, absentDates: ['2026-03-06'] });
    expect(body.today).toEqual({ startTime: '15:00' });
    expect(body.nextSession).toEqual({ date: '2026-03-12', startTime: '18:00', className: '數學' });
  });

  // #3213：加開在今天稍晚的堂也是「下一堂」；標頭已寫的那一堂不重複
  it('今天還有第二堂沒開始 → nextSession 是今天那堂，不跳到後天', async () => {
    const res = await request(
      `/${SID}/attendance-days?from=2026-03-01&to=2026-03-31`,
      null,
      null,
      [],
      'absent',
      [session('s10b', 'c-daily', '2026-03-10', '19:00')],
    );
    const body = (await res.json()) as { nextSession: { date: string; startTime: string } };
    expect(body.nextSession).toMatchObject({ date: '2026-03-10', startTime: '19:00' });
  });

  it('今天已經開始的加開堂不算下一堂 → nextSession 是之後還沒開始的那堂', async () => {
    const res = await request(
      `/${SID}/attendance-days?from=2026-03-01&to=2026-03-31`,
      null,
      null,
      [],
      'absent',
      // 現在 10:00：這兩堂都開始了；第一堂已經寫在標頭，要兩堂才看得出第二堂有沒有被當成下一堂
      [
        session('s08', 'c-daily', '2026-03-10', '08:00'),
        session('s09', 'c-daily', '2026-03-10', '09:00'),
      ],
    );
    const body = (await res.json()) as { nextSession: { date: string; startTime: string } };
    expect(body.nextSession).toMatchObject({ date: '2026-03-10', startTime: '15:00' });
  });

  it('每天帶 dailyCheckin：那天的課全在日到班分校 → true（老師端把沒刷卡寫成「無紀錄」，不寫紅字「沒到」，#2500）', async () => {
    const res = await request(`/${SID}/attendance-days?from=2026-03-01&to=2026-03-31`);
    const body = (await res.json()) as { days: Array<{ date: string; dailyCheckin: boolean }> };
    expect(Object.fromEntries(body.days.map((d) => [d.date, d.dailyCheckin]))).toEqual({
      '2026-03-02': true,
      '2026-03-03': true,
      '2026-03-04': false, // 全停課：沒有上的課，不算哪一種
      '2026-03-05': false,
      '2026-03-06': false, // 逐堂分校的缺席是真的點過名
      '2026-03-10': true,
      '2026-03-12': true,
    });
  });

  // R8 A（#3240）：沒有紀錄 ≠ 缺席（rules §6）
  describe('隨堂分校沒有人點名 → untaken', () => {
    const load = async (
      day = '2026-03-06',
      extraSessions: Array<ReturnType<typeof session>> = [],
    ) => {
      const res = await request(
        `/${SID}/attendance-days?from=${day}&to=${day}`,
        null,
        null,
        [],
        null,
        extraSessions,
      );
      const body = (await res.json()) as {
        days: Array<{ state: string }>;
        summary: { due: number; came: number; absentDates: string[] };
        campuses: Array<{ mode: string; sessions?: Array<{ state: string }> }>;
      };
      return {
        day: body.days[0]!.state,
        summary: body.summary,
        rows: body.campuses.flatMap((c) => c.sessions ?? []).map((s) => s.state),
      };
    };

    it('上完了：那堂與那天都是 untaken，不算沒到、也不進該到的分母', async () => {
      expect(await load()).toEqual({
        day: 'untaken',
        summary: { due: 0, came: 0, absentDates: [] },
        rows: ['untaken'],
      });
    });

    it('同一天日到班那校沒有紀錄 → 那天算沒到，隨堂那堂仍是 untaken', async () => {
      const res = await load('2026-03-07', [
        session('x07', 'c-sess', '2026-03-07', '10:00'),
        session('d07', 'c-daily', '2026-03-07', '15:00'),
      ]);
      expect(res.day).toBe('absent');
      expect(res.summary.absentDates).toEqual(['2026-03-07']);
      expect(res.rows).toEqual(['untaken']);
    });

    it('今天：上課中還不寫未點名（future），下課了才是 untaken', async () => {
      const x = [session('x07', 'c-sess', '2026-03-07', '10:00', { end_time: '11:30:00' })];
      const rowAt = async (time: string) => {
        vi.setSystemTime(new Date(`2026-03-07T${time}:00+08:00`));
        return (await load('2026-03-07', x)).rows;
      };
      expect(await rowAt('11:00')).toEqual(['future']);
      expect(await rowAt('11:30')).toEqual(['untaken']);
    });
  });

  // R8 補充（#3281）：機台壞了那天，不能把全班寫成沒到
  it('日到班上完了、整間分校那天沒有任何一張卡 → no_data，不進該到的分母；上課中是 future', async () => {
    const load = async () => {
      const path = `/${SID}/attendance-days?from=2026-03-07&to=2026-03-07`;
      const d07 = session('d07', 'c-daily', '2026-03-07', '15:00', { end_time: '16:00:00' });
      return (await (await request(path, null, null, [], null, [d07], false)).json()) as {
        days: Array<{ state: string }>;
        summary: unknown;
      };
    };
    const over = await load();
    expect(over.days[0]!.state).toBe('no_data');
    expect(over.summary).toEqual({ due: 0, came: 0, absentDates: [] });
    vi.setSystemTime(new Date('2026-03-07T15:30:00+08:00'));
    expect((await load()).days[0]!.state).toBe('future');
  });

  it('只有試聽的那天沒人確認 → 整間分校沒人刷卡也寫 unconfirmed，不寫沒有刷卡資料（#3281、#3341）', async () => {
    const trial = session('trial-daily', 'c-daily', '2026-02-20', '18:00');
    const path = `/${SID}/attendance-days?from=2026-02-20&to=2026-02-20`;
    const states = async (anyCards: boolean) => {
      const res = await request(path, null, null, [], null, [trial], anyCards);
      const body = (await res.json()) as { days: Array<{ state: string; trial: boolean }> };
      return body.days.map((d) => `${d.state} ${d.trial}`);
    };
    expect(await states(false)).toEqual(['unconfirmed true']);
    expect(await states(true)).toEqual(['unconfirmed true']);
  });

  it('今天的課已經開始還沒有紀錄 → absent（不是 future）', async () => {
    vi.setSystemTime(new Date('2026-03-10T15:30:00+08:00'));
    const res = await request(`/${SID}/attendance-days?from=2026-03-10&to=2026-03-10`);
    const body = (await res.json()) as { days: Array<{ state: string }> };
    expect(body.days.map((d) => d.state)).toEqual(['absent']);
  });

  const dayState = async (records: ExtraRecord[], date = '2026-03-10') => {
    const path = `/${SID}/attendance-days?from=${date}&to=${date}`;
    const body = (await (await request(path, null, null, records)).json()) as {
      days: Array<{ state: string }>;
    };
    return body.days.map((d) => d.state);
  };

  it('今天的課還沒開始、但已經有結果 → 照紀錄列（#2317）', async () => {
    expect(await dayState([['s10', 'present']])).toEqual(['came']);
    expect(await dayState([['s10', 'absent']])).toEqual(['absent']);
  });

  // R1（#3227）：這天有卡，人工改過的以人為準；請假的人記了出席就是到，記了缺席就是缺席
  it.each([
    ['日到班有卡、被改成缺席 → absent', ['s10', 'absent'], '2026-03-10', 'absent'],
    ['紀錄寫請假、沒有假單 → on_leave', ['s10', 'on_leave'], '2026-03-10', 'on_leave'],
    ['有假單、記了出席 → came', ['s03', 'present'], '2026-03-03', 'came'],
    ['有假單、記了缺席 → absent', ['s03', 'absent'], '2026-03-03', 'absent'],
  ] as const)('%s', async (_label, record, date, expected) => {
    vi.setSystemTime(new Date('2026-03-10T15:30:00+08:00'));
    expect(await dayState([[...record]], date)).toEqual([expected]);
  });

  it('區間不合法 → 400；超過 366 天 → 400', async () => {
    expect((await request(`/${SID}/attendance-days?from=2026-03-10&to=2026-03-01`)).status).toBe(
      400,
    );
    expect((await request(`/${SID}/attendance-days?from=2025-01-01&to=2026-03-01`)).status).toBe(
      400,
    );
  });

  it('別 org 的學生 404；受限管理員範圍外 404（同 GET /students/{id}）', async () => {
    const other = '00000000-0000-0000-0000-0000000000b9';
    expect((await request(`/${other}/attendance-days?from=2026-03-01&to=2026-03-31`)).status).toBe(
      404,
    );
    expect(
      (await request(`/${SID}/attendance-days?from=2026-03-01&to=2026-03-31`, ['campus-x'])).status,
    ).toBe(404);
    expect(
      (await request(`/${SID}/attendance-days?from=2026-03-01&to=2026-03-31`, ['campus-s'])).status,
    ).toBe(200);
  });

  // reviewer 二讀 #1458：授權函式有守，但「這條路由有呼叫它」沒守 —— 這條守路由
  it('老師讀非任課學生的到班格 → 403；任課學生 → 200', async () => {
    const path = `/${SID}/attendance-days?from=2026-03-01&to=2026-03-31`;
    expect((await request(path, null, 'c-unrelated')).status).toBe(403);
    expect((await request(path, null, 'c-daily')).status).toBe(200);
  });

  // #1100 #51（使用者 10-23 裁定）：老師只看「自己教的班」的到班 ——
  // 別的班的課連一格都不出現，不是出現了再遮掉（看不到的就是看不到）
  it('老師只看到自己固定任課班的日子：別的班的課不出現、不進統計', async () => {
    const res = await request(
      `/${SID}/attendance-days?from=2026-03-01&to=2026-03-31`,
      null,
      'c-daily',
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      days: Array<{ date: string; state: string; sessions?: Array<{ className: string }> }>;
      summary: { due: number; came: number; absentDates: string[] };
    };
    expect(Object.fromEntries(body.days.map((d) => [d.date, d.state]))).toEqual({
      '2026-03-02': 'came',
      '2026-03-03': 'on_leave',
      '2026-03-04': 'cancelled',
      '2026-03-10': 'future',
      '2026-03-12': 'future',
    });
    // 03-05 出席、03-06 缺席都是英文班（c-sess）的 —— 老師不教那班，統計裡也不能有
    expect(body.summary).toEqual({ due: 2, came: 1, absentDates: [] });
    expect(JSON.stringify(body)).not.toContain('英文');
  });

  it('中途退班（班還在上）：老師打不開這位學生的到班格（#3527，跟名單同一個條件）', async () => {
    sessStillRunning = true;
    try {
      const res = await request(
        `/${SID}/attendance-days?from=2026-03-01&to=2026-03-31`,
        null,
        'c-sess',
      );
      expect(res.status).toBe(403);
    } finally {
      sessStillRunning = false;
    }
  });

  it('老師教的是逐堂那班：只看到那班的日子', async () => {
    const res = await request(
      `/${SID}/attendance-days?from=2026-03-01&to=2026-03-31`,
      null,
      'c-sess',
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { days: Array<{ date: string }> };
    expect(body.days.map((d) => d.date)).toEqual(['2026-03-05', '2026-03-06']);
    expect(JSON.stringify(body)).not.toContain('數學');
  });
  // 擁有者 12-06：出勤章先分分校，再依那校的點名方式呈現
  describe('campuses：按分校分組，日到班給格子、隨堂給逐堂', () => {
    type Campus =
      | {
          campusId: string;
          name: string;
          mode: 'daily_checkin';
          days: Array<{
            date: string;
            state: string;
            sessions: Array<{ attendance: string | null }>;
          }>;
          summary: { due: number; came: number; absentDates: string[] };
        }
      | {
          campusId: string;
          name: string;
          mode: 'per_session';
          sessions: Array<{
            sessionId: string;
            date: string;
            classId: string;
            className: string;
            startTime: string | null;
            state: string;
          }>;
        };
    const campusesOf = async (...args: Parameters<typeof request>) =>
      ((await (await request(...args)).json()) as { campuses: Campus[] }).campuses;
    const PATH = `/${SID}/attendance-days?from=2026-03-01&to=2026-03-31`;

    it('一校一組、依校名排；日到班那校只有它的課，隨堂那校逐堂一列（退班後的不算）', async () => {
      const campuses = await campusesOf(PATH);
      expect(campuses.map((c) => [c.name, c.mode])).toEqual([
        ['A 校', 'per_session'],
        ['B 校', 'daily_checkin'],
      ]);
      const [perSession, daily] = campuses;
      if (daily?.mode !== 'daily_checkin' || perSession?.mode !== 'per_session')
        throw new Error('分組形狀不對');
      expect(Object.fromEntries(daily.days.map((d) => [d.date, d.state]))).toEqual({
        '2026-03-02': 'came',
        '2026-03-03': 'on_leave',
        '2026-03-04': 'cancelled',
        '2026-03-10': 'future',
        '2026-03-12': 'future',
      });
      expect(daily.summary).toEqual({ due: 2, came: 1, absentDates: [] });
      expect(perSession.sessions).toEqual([
        expect.objectContaining({
          date: '2026-03-05',
          className: '英文',
          classId: 'c-sess',
          startTime: '18:00',
          state: 'came',
        }),
        expect.objectContaining({
          date: '2026-03-06',
          className: '英文',
          classId: 'c-sess',
          state: 'absent',
        }),
      ]);
    });

    it('日到班那校有卡、被改成缺席 → 那天是缺席，進沒到清單（#3227）', async () => {
      vi.setSystemTime(new Date('2026-03-10T15:30:00+08:00'));
      const [, daily] = await campusesOf(PATH, null, null, [['s10', 'absent']]);
      if (daily?.mode !== 'daily_checkin') throw new Error('第二校（B 校）應是日到班');
      expect(daily.days.find((d) => d.date === '2026-03-10')?.state).toBe('absent');
      expect(daily.summary.absentDates).toEqual(['2026-03-10']);
    });

    // #3294：補登對話框要知道哪堂已有人工紀錄（補登不覆蓋它）
    it('每堂帶人工出勤紀錄：點過名的照寫，只有假單、沒有紀錄的是 null', async () => {
      vi.setSystemTime(new Date('2026-03-10T15:30:00+08:00'));
      const [, daily] = await campusesOf(PATH, null, null, [['s10', 'absent']]);
      if (daily?.mode !== 'daily_checkin') throw new Error('第二校（B 校）應是日到班');
      const marks = (date: string) =>
        daily.days.find((d) => d.date === date)?.sessions.map((s) => s.attendance);
      expect(marks('2026-03-10')).toEqual(['absent']);
      expect(marks('2026-03-02')).toEqual(['present']);
      expect(marks('2026-03-03')).toEqual([null]);
    });

    it('頂層 days／summary 不變（色面與老師端學生卡讀它）', async () => {
      const body = (await (await request(PATH)).json()) as {
        summary: { due: number; came: number };
      };
      expect(body.summary).toMatchObject({ due: 4, came: 2 });
    });

    it('老師只拿到自己任課那班的分校', async () => {
      const campuses = await campusesOf(PATH, null, 'c-sess');
      expect(campuses.map((c) => c.name)).toEqual(['A 校']);
    });
  });
});
