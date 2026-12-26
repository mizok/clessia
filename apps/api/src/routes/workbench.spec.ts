import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { cardPeriodsOf } from '../test-utils/card-periods';

import workbenchApp from './workbench';
import { restBackedSummaryPool } from '../test-utils/rest-backed-summary-pool';

/**
 * 作業台聚合端點。**驗收的核心是「形狀由 API 決定」** ——
 * `mode` 決定哪些陣列有內容，而**四個陣列一律存在**（不適用時是空陣列）。
 * 缺欄位會讓前端到處寫 `?.` 防禦，之後補上也不會有人發現。
 */
function createWorkbenchApp(fixture: {
  /** 分校的點名方式（只有分校一層，12-05）。不給 `campuses` 時＝唯一一間分校的值 */
  mode: 'per_session' | 'daily_checkin';
  /** 多校時逐間的點名方式；不給＝一間 `campus-1`，值是 `mode` */
  campuses?: Array<{ id: string; card_periods: string }>;
  sessions?: Array<Record<string, unknown>>;
  enrollments?: Array<Record<string, unknown>>;
  checkins?: Array<Record<string, unknown>>;
  leaves?: Array<Record<string, unknown>>;
  relations?: Array<Record<string, unknown>>;
  baUsers?: Array<Record<string, unknown>>;
  /** 出勤紀錄（點名數字與 #2758 的缺席名單共用） */
  attendance?: Array<Record<string, unknown>>;
  /** 這個請求的分校範圍。預設 null = 不受分校限制（多數測試的主題不是分校） */
  campusScope?: readonly string[] | null;
}) {
  const queried: string[] = [];
  const inCalls: Array<{ table: string; column: string; values: string[] }> = [];
  const neqCalls: Array<{ table: string; column: string; value: unknown }> = [];

  const supabase = {
    from(table: string) {
      queried.push(table);
      const query: Record<string, unknown> = {
        select: () => query,
        eq: () => query,
        // **記錄 `in` 的欄位與值**，不只是回自己 —— 分校範圍是靠這條下到查詢上的，
        // 而「有下」與「沒下」在替身的回傳值上完全一樣（它本來就回固定的 fixture）。
        // 這是 charter 那條「替身分不出對錯時，改測送出去的查詢長什麼樣」。
        in: (column: string, values: readonly string[]) => {
          inCalls.push({ table, column, values: [...values] });
          return query;
        },
        neq: (column: string, value: unknown) => {
          neqCalls.push({ table, column, value });
          return query;
        },
        lte: () => query,
        gte: () => query,
        lt: () => query,
        or: () => query,
        order: () => query,
        // 日到班的在籍、打卡翻頁讀（fetchAllPages，#1928）：fixture 都小於一頁
        range: () => query,
        maybeSingle: () =>
          Promise.resolve({
            data: table === 'campuses' ? { card_periods: cardPeriodsOf(fixture.mode) } : null,
            error: null,
          }),
        then: (onfulfilled?: ((value: { data: unknown[]; error: null }) => unknown) | null) => {
          const data =
            table === 'campuses'
              ? (fixture.campuses ?? [
                  { id: 'campus-1', card_periods: cardPeriodsOf(fixture.mode) },
                ])
              : table === 'sessions'
                ? (fixture.sessions ?? [])
                : table === 'enrollments'
                  ? (fixture.enrollments ?? [])
                  : table === 'daily_checkins'
                    ? (fixture.checkins ?? [])
                    : table === 'leave_requests'
                      ? (fixture.leaves ?? [])
                      : table === 'parent_student_relations'
                        ? (fixture.relations ?? [])
                        : table === 'ba_user'
                          ? (fixture.baUsers ?? [])
                          : table === 'attendance_records'
                            ? (fixture.attendance ?? [])
                            : [];
          return Promise.resolve({ data, error: null }).then(onfulfilled ?? undefined);
        },
      };
      return query;
    },
  };

  const app = new Hono();
  app.use('/api/*', async (c, next) => {
    const context = c as unknown as { set: (key: string, value: unknown) => void };
    context.set('supabase', supabase);
    context.set('auth', { pool: restBackedSummaryPool(supabase) } as never);
    context.set('orgId', 'org-1');
    context.set('userId', 'user-1');
    context.set('roles', ['admin']);
    context.set('campusScope', fixture.campusScope ?? null);
    await next();
  });
  app.route('/api/workbench', workbenchApp);

  return { app, queried, inCalls, neqCalls };
}

const sessionRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'session-1',
  event_id: 'event-1',
  session_date: '2026-04-06',
  start_time: '09:00:00',
  end_time: '11:00:00',
  status: 'scheduled',
  class_id: 'class-1',
  teacher_id: null,
  teacher: null,
  schedules: null,
  classes: {
    name: '數學 A',
    course_id: 'course-1',
    campus_id: 'campus-1',
    campuses: { name: '中正' },
    courses: { name: '數學' },
  },
  events: {
    id: 'event-1',
    event_date: '2026-04-06',
    start_time: '09:00:00',
    end_time: '11:00:00',
    attendance_taken_at: null,
    campus_id: 'campus-1',
    campuses: { name: '中正' },
  },
  ...overrides,
});

async function today(fixture: Parameters<typeof createWorkbenchApp>[0], query = '') {
  const { app, queried, inCalls } = createWorkbenchApp(fixture);
  const response = await app.request(`/api/workbench/today?date=2026-04-06${query}`);
  return { status: response.status, body: (await response.json()) as any, queried, inCalls };
}

describe('GET /api/workbench/today', () => {
  // #2758：逐堂點名分校的「點名缺席，打給家長」—— 只列標 absent 的（沒點名不算，§6），停課的堂不算
  // 審核席 A5：同一個開始時間的缺席學生依姓名排（fixture 故意倒序：拿掉姓名排序就照插入順序、轉紅）
  it('逐堂：absent 同一堂的人依姓名排', async () => {
    const rec = (student_id: string, name: string) => ({
      event_id: 'event-1',
      student_id,
      status: 'absent',
      students: { name, grade: null, org_id: 'org-1' },
    });
    const { body } = await today({
      mode: 'per_session',
      sessions: [sessionRow()],
      attendance: [rec('s-c', '陳丙'), rec('s-a', '王甲'), rec('s-b', '林乙')],
    });
    const expected = ['陳丙', '王甲', '林乙'].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
    expect(expected).not.toEqual(['陳丙', '王甲', '林乙']); // 確認 fixture 真的是亂序
    expect(body.absent.map((a: { studentName: string }) => a.studentName)).toEqual(expected);
  });

  it('逐堂：absent 列點名標缺席的學生（一人一列、缺的堂依時間）＋主要家長；出席、請假、停課那堂、別 org 的學生不列', async () => {
    const ev = (id: string, start: string) => ({
      id,
      event_date: '2026-04-06',
      start_time: start,
      end_time: '23:00:00',
      attendance_taken_at: '2026-04-06T08:00:00Z',
      campus_id: 'campus-1',
      campuses: { name: '中正' },
    });
    const rec = (event_id: string, student_id: string, status: string, org_id = 'org-1') => ({
      event_id,
      student_id,
      status,
      students: { name: `生-${student_id}`, grade: 'J2', org_id },
    });
    const { body } = await today({
      mode: 'per_session',
      sessions: [
        sessionRow({
          id: 'ses-late',
          event_id: 'ev-late',
          start_time: '14:00:00',
          events: ev('ev-late', '14:00:00'),
        }),
        sessionRow({ id: 'ses-early', event_id: 'ev-early', events: ev('ev-early', '09:00:00') }),
        sessionRow({
          id: 'ses-off',
          event_id: 'ev-off',
          status: 'cancelled',
          events: ev('ev-off', '16:00:00'),
        }),
      ],
      attendance: [
        rec('ev-late', 'a', 'absent'),
        rec('ev-early', 'a', 'absent'),
        rec('ev-early', 'b', 'present'),
        rec('ev-early', 'c', 'on_leave'),
        rec('ev-off', 'd', 'absent'),
        rec('ev-early', 'x', 'absent', 'org-2'),
      ],
      relations: [
        {
          student_id: 'a',
          relation: '父親',
          is_primary: true,
          parents: { name: '甲爸爸', user_id: 'u-a', org_id: 'org-1' },
        },
      ],
      baUsers: [{ id: 'u-a', phone: '0922000111' }],
    });
    expect(body.absent).toEqual([
      {
        studentId: 'a',
        studentName: '生-a',
        grade: 'J2',
        sessions: [
          { sessionId: 'ses-early', startTime: '09:00', className: '數學 A' },
          { sessionId: 'ses-late', startTime: '14:00', className: '數學 A' },
        ],
        primaryParent: { name: '甲爸爸', relation: '父親', phone: '0922000111' },
        lastContact: null,
      },
    ]);
    expect(body.expected).toEqual([]);
  });

  it('逐堂點名機構：mode 正確、rosters 有值、其餘是空陣列（不是缺欄位）', async () => {
    const { status, body } = await today({ mode: 'per_session', sessions: [sessionRow()] });

    expect(status).toBe(200);
    expect(body.mode).toBe('per_session');
    expect(body.sessions).toHaveLength(1);
    expect(body.rosters).toEqual([
      { eventId: 'event-1', enrolledCount: 0, presentCount: 0, onLeaveCount: 0, takenAt: null },
    ]);
    // 一律存在 —— 缺欄位會讓前端到處寫 ?. 防禦
    expect(body.expected).toEqual([]);
    expect(body.arrived).toEqual([]);
    expect(body.onLeave).toEqual([]);
  });

  it('日到班機構：expected / arrived / onLeave 有值，rosters 是空的', async () => {
    const { body } = await today({
      mode: 'daily_checkin',
      sessions: [sessionRow()],
      enrollments: [
        { student_id: 'stu-1', class_id: 'class-1', students: { name: '王小明', grade: 'J1' } },
      ],
      checkins: [{ id: 'checkin-1', student_id: 'stu-1', checked_in_at: '2026-04-06T01:00:00Z' }],
      attendance: [{ event_id: 'event-1', student_id: 'stu-1', status: 'present' }],
      leaves: [
        {
          student_id: 'stu-1',
          start_date: '2026-04-06',
          end_date: '2026-04-06',
          start_time: null,
          end_time: null,
          submitted_by_role: 'parent',
          reason: '發燒',
        },
      ],
      relations: [
        {
          student_id: 'stu-1',
          relation: '母親',
          is_primary: true,
          parents: { name: '王媽媽', user_id: 'u-mom', org_id: 'org-1' },
        },
      ],
      baUsers: [{ id: 'u-mom', phone: '0912345678' }],
    });

    expect(body.mode).toBe('daily_checkin');
    expect(body.rosters).toEqual([]);
    expect(body.absent).toEqual([]); // #2758 點名缺席只在逐堂模式
    expect(body.expected).toEqual([
      {
        studentId: 'stu-1',
        studentName: '王小明',
        grade: 'J1',
        // 前端靠這兩個欄位依分校分組
        campusId: 'campus-1',
        campusName: '中正',
        firstSession: { startTime: '09:00', className: '數學 A' },
        trial: false,
        needsCard: false,
        // #1314 D1：該到沒到的列直接撥
        primaryParent: { name: '王媽媽', relation: '母親', phone: '0912345678' },
        lastContact: null,
      },
    ]);
    expect(body.arrived).toEqual([
      { studentId: 'stu-1', checkedInAt: '2026-04-06T01:00:00Z', checkinId: 'checkin-1' },
    ]);
    expect(body.onLeave[0]).toMatchObject({
      studentId: 'stu-1',
      submittedByRole: 'parent',
      reason: '發燒',
    });
  });

  // #1314 SL1（計畫席 10-10 裁）：當天停課的班不讓學生「應到」；同一天另一班有課的照樣應到
  it('停課的班的學生不在 expected（另一班有課的仍在）', async () => {
    const { app, neqCalls } = createWorkbenchApp({
      mode: 'daily_checkin',
      sessions: [
        sessionRow(),
        sessionRow({
          id: 'session-2',
          class_id: 'class-2',
          status: 'cancelled',
          event_id: null,
          events: null,
        }),
      ],
      enrollments: [
        {
          student_id: 'only-cancelled',
          class_id: 'class-2',
          students: { name: '甲', grade: null },
        },
        { student_id: 'both', class_id: 'class-2', students: { name: '乙', grade: null } },
        { student_id: 'both', class_id: 'class-1', students: { name: '乙', grade: null } },
      ],
    });
    await app.request('/api/workbench/today?date=2026-04-06');

    // 替身回固定 fixture、不照條件過濾 —— 所以測送出去的條件：應到名單用 embed 排除停課的課（#2227）
    expect(neqCalls).toContainEqual({
      table: 'enrollments',
      column: 'classes.sessions.status',
      value: 'cancelled',
    });
  });

  // #1314 D1：is_primary 優先（不論列序）；沒有家長 → null；家長沒帳號 → phone null
  it('primaryParent：主要家長優先、沒家長是 null、沒帳號沒電話', async () => {
    const enrollment = (id: string) => ({
      student_id: id,
      class_id: 'class-1',
      students: { name: id, grade: null },
    });
    const { body } = await today({
      mode: 'daily_checkin',
      sessions: [sessionRow()],
      enrollments: [enrollment('stu-1'), enrollment('stu-2'), enrollment('stu-3')],
      relations: [
        {
          student_id: 'stu-1',
          relation: '父親',
          is_primary: false,
          parents: { name: '爸爸', user_id: 'u-dad', org_id: 'org-1' },
        },
        {
          student_id: 'stu-1',
          relation: '母親',
          is_primary: true,
          parents: { name: '媽媽', user_id: 'u-mom', org_id: 'org-1' },
        },
        {
          student_id: 'stu-3',
          relation: null,
          is_primary: false,
          parents: { name: '阿姨', user_id: null, org_id: 'org-1' },
        },
      ],
      baUsers: [
        { id: 'u-dad', phone: '0900000001' },
        { id: 'u-mom', phone: '0900000002' },
      ],
    });

    const parentOf = (id: string) =>
      (body.expected as Array<{ studentId: string; primaryParent: unknown }>).find(
        (e) => e.studentId === id,
      )?.primaryParent;
    expect(parentOf('stu-1')).toEqual({ name: '媽媽', relation: '母親', phone: '0900000002' });
    expect(parentOf('stu-2')).toBeNull();
    expect(parentOf('stu-3')).toEqual({ name: '阿姨', relation: null, phone: null });
  });

  it('mode 由伺服器讀，呼叫端傳的不算數', async () => {
    // 讓呼叫端傳等於同一個機構可能拿到兩種形狀，而那個不一致沒有人會發現
    const { body } = await today(
      { mode: 'per_session', sessions: [sessionRow()] },
      '&mode=daily_checkin',
    );

    expect(body.mode).toBe('per_session');
    expect(body.rosters).toHaveLength(1);
  });

  it('停課（沒有 eventId）不進 rosters —— 沒有事件就點不了名', async () => {
    const { body } = await today({
      mode: 'per_session',
      sessions: [sessionRow({ status: 'cancelled', event_id: null, events: null })],
    });

    expect(body.sessions).toHaveLength(1);
    expect(body.rosters).toEqual([]);
  });

  it('不帶 date 時用台北時區的今天', async () => {
    const { app } = createWorkbenchApp({ mode: 'per_session', sessions: [] });
    const response = await app.request('/api/workbench/today');
    const body = (await response.json()) as { date: string };

    const taipeiToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(
      new Date(),
    );
    expect(body.date).toBe(taipeiToday);
  });

  it('逐堂模式不去查在籍、打卡與請假 —— 那三支是日到班才要的', async () => {
    const { queried } = await today({ mode: 'per_session', sessions: [sessionRow()] });

    expect(queried).not.toContain('daily_checkins');
    expect(queried).not.toContain('leave_requests');
  });

  // 點名方式只有分校一層（12-05）。作業台一次只回一個 mode —— 單一分校用那間的
  const CAMPUS = '00000000-0000-4000-8000-0000000000c1';
  const OTHER = '00000000-0000-4000-8000-0000000000c2';

  it('帶 campusId：mode 是那間分校的', async () => {
    const { body } = await today({ mode: 'daily_checkin' }, `&campusId=${CAMPUS}`);

    expect(body.mode).toBe('daily_checkin');
  });

  it('沒帶 campusId、但只管一個分校：用那個分校的設定', async () => {
    const { body } = await today({ mode: 'per_session', campusScope: [CAMPUS] });

    expect(body.mode).toBe('per_session');
  });

  // 多校：逐間看，不再有機構預設（#2735 B 同名冊）
  it('看多個分校、混用：有日到班分校＝日到班，該到名單只算日到班那幾間', async () => {
    const { body, inCalls } = await today({
      mode: 'per_session',
      sessions: [sessionRow()],
      campuses: [
        { id: CAMPUS, card_periods: cardPeriodsOf('daily_checkin') },
        { id: OTHER, card_periods: cardPeriodsOf('per_session') },
      ],
    });

    expect(body.mode).toBe('daily_checkin');
    expect(inCalls).toContainEqual({
      table: 'enrollments',
      column: 'classes.campus_id',
      values: [CAMPUS],
    });
  });

  it('看多個分校、全是隨堂：隨堂點名', async () => {
    const { body } = await today({
      mode: 'daily_checkin',
      campuses: [
        { id: CAMPUS, card_periods: cardPeriodsOf('per_session') },
        { id: OTHER, card_periods: cardPeriodsOf('per_session') },
      ],
    });

    expect(body.mode).toBe('per_session');
  });
});

/**
 * 分校範圍有沒有真的下到查詢上（#515 下半）。
 *
 * **這條只能斷言查詢形狀，不能斷言回傳值** —— 這支的替身回的是固定的 fixture，
 * 不管條件下對下錯都回一樣的東西。charter：**當「對的實作」與「錯的實作」會產生
 * 同樣的觀察值時，這個測試就沒有在測那件事** —— 那就換一個看得出差別的觀察點。
 *
 * 補這條的理由：`campusScope` 補上身分宣告之後（#523），這些 spec 全部綠 ——
 * 但它們驗到的是「有拿到範圍」，**不是「範圍被套用」**。後者在此之前沒有任何
 * 測試守著。
 */
describe('GET /api/workbench/today —— 分校範圍要下到查詢上', () => {
  it('受限管理員的課堂查詢帶著他的分校清單', async () => {
    const { inCalls } = await today({
      mode: 'per_session',
      sessions: [sessionRow()],
      campusScope: ['campus-1'],
    });

    expect(inCalls).toContainEqual({
      table: 'sessions',
      column: 'classes.campus_id',
      values: ['campus-1'],
    });
  });

  it('不受分校限制時不下這個條件（確認上一條不是無腦通過）', async () => {
    const { inCalls } = await today({
      mode: 'per_session',
      sessions: [sessionRow()],
      campusScope: null,
    });

    expect(inCalls.some((call) => call.column === 'classes.campus_id')).toBe(false);
  });
});

describe('GET /api/workbench/today 走 pg（#1595 P2 ①）', () => {
  const appWith = (pool: unknown) => {
    const app = new Hono();
    app.use('/api/*', async (c, next) => {
      const context = c as unknown as { set: (key: string, value: unknown) => void };
      context.set('orgId', 'org-1');
      context.set('userId', 'user-1');
      context.set('roles', ['admin']);
      context.set('campusScope', ['campus-1']);
      if (pool) context.set('auth', { pool });
      await next();
    });
    app.route('/api/workbench', workbenchApp);
    return app;
  };

  it('沒有 pool → 500，不退回 REST', async () => {
    const res = await appWith(null).request('/api/workbench/today?date=2026-06-01');
    expect(res.status).toBe(500);
  });

  it('SQL 拋錯 → 500', async () => {
    const pool = { query: vi.fn().mockRejectedValue(new Error('boom')) };
    const res = await appWith(pool).request('/api/workbench/today?date=2026-06-01');
    expect(res.status).toBe(500);
  });

  it('第一波一支 SQL：org、日期、分校範圍（受限＝他的分校）、單一分校時帶分校 id', async () => {
    const pool = {
      query: vi.fn().mockResolvedValue({
        rows: [{ result: { campusMode: 'per_session', campuses: [], sessions: [] } }],
      }),
    };
    const res = await appWith(pool).request('/api/workbench/today?date=2026-06-01');
    expect(res.status).toBe(200);
    expect(pool.query.mock.calls[0]![1]).toEqual(['org-1', '2026-06-01', ['campus-1'], 'campus-1']);
  });
});
