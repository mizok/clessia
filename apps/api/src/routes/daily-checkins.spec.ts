import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { cardPeriodsOf } from '../test-utils/card-periods';

import { queueArrivalCancel } from '../lib/notify-arrival';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import dailyCheckinsApp from './daily-checkins';

// 到班通知的更正（#3276）：只看路由有沒有每張卡各排一次，實際行為照舊
vi.mock('../lib/notify-arrival', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/notify-arrival')>();
  return { ...actual, queueArrivalCancel: vi.fn(actual.queueArrivalCancel) };
});

/**
 * 掃碼是**自動寫入**：機器讀到一張卡，就替該學生當天所有課程記一筆 `present`。
 *
 * **它不得覆蓋人工改過的紀錄。** 老師把某個學生改成缺席、學生事後補掃了碼，
 * 原本的 upsert（`ignoreDuplicates: false`）會把它改回 present，而且不留痕跡 ——
 * 老師的判斷被一張卡推翻，沒有人會知道。
 *
 * 這裡守的是 upsert 的**選項**，不是結果：兩種寫法在假 supabase 的回傳上看不出差別，
 * 差別只存在於「送給 PostgREST 的是哪一組參數」。
 */
const C1 = '00000000-0000-4000-8000-0000000000c1';
const C2 = '00000000-0000-4000-8000-0000000000c2';

function createCheckinApp(
  fixture: {
    events?: Array<{ id: string; sessions: unknown; start_time?: string; end_time?: string }>;
    enrollments?: Array<{ class_id: string; effective_from: string; effective_to: string | null }>;
    /**
     * 唯一那間分校（`C1`）的 點名方式；預設日到班（DB 預設，#976）。
     * 點名方式只有分校一層（12-05）。沒給 `campus_id` 的課堂／班級都算在 C1
     */
    mode?: 'daily_checkin' | 'per_session';
    /** 第二間分校 `C2` 的點名方式（沒指名分校時跨分校打卡用） */
    otherCampusMode?: 'daily_checkin' | 'per_session';
    modeError?: boolean;
    /** 當天已經打過卡（#1127）：衝突時 upsert 什麼都不回，路由要讀回原本那筆 */
    existingCheckedInAt?: string;
    /** 既有那筆到班的來源（#2708：manual 遇到掃碼會升級） */
    existingSource?: 'scan' | 'manual';
    /** #1127：誰在打（預設不受分校限制的管理員） */
    roles?: string[];
    campusScope?: readonly string[] | null;
    /** #1127 確認畫面：當天的課堂（`sessions` 表，`class_id` 會照 `.in()` 過濾） */
    sessions?: Array<Record<string, unknown>>;
    /** 涵蓋當天的假單（`leave_requests` 的列，含 `leave_request_sessions` embed） */
    leaves?: Array<Record<string, unknown>>;
    /** 寫完之後讀回的出勤紀錄 */
    records?: Array<{ event_id: string; status: string }>;
    /** #1100 #42：`checkin_cards` 的列（代碼查卡、舊卡判斷都讀它） */
    cards?: Array<{ code: string; student_id: string; revoked_at: string | null }>;
    /** #2706：學生已停用（`students.is_active = false`） */
    studentInactive?: boolean;
    /** #3237：補登期限（`organizations`），沒給就是沒有期限 */
    org?: { attendance_responsible: string; attendance_retroactive_days: number };
  } = {},
) {
  const upsertCalls: Array<{ table: string; rows: unknown; options: unknown }> = [];
  const checkinRow = (checkedInAt: string) => ({
    id: '00000000-0000-4000-8000-000000000001',
    org_id: '00000000-0000-4000-8000-0000000000a1',
    student_id: '00000000-0000-4000-8000-0000000000b1',
    campus_id: null,
    checkin_date: '2026-04-01',
    checked_in_at: checkedInAt,
    created_at: '2026-04-01T00:00:00Z',
    source: fixture.existingSource ?? null,
  });
  const insertCalls: Array<{ table: string; row: unknown }> = [];

  const supabase = {
    from(table: string) {
      let classIdFilter: readonly string[] | null = null;
      let updatePatch: Record<string, unknown> | null = null;
      const eqs: Record<string, unknown> = {};
      const cardRows = () =>
        (fixture.cards ?? []).filter(
          (k) =>
            (eqs['code'] === undefined || k.code === eqs['code']) &&
            (eqs['student_id'] === undefined || k.student_id === eqs['student_id']),
        );
      const query = {
        // `logAudit` 走 `.insert()` —— 替身少了它，稽核就會靜默失敗，
        // 而這個檔的 setup 會把「靜默失敗」變成紅燈（那是對的）。
        insert(row: unknown) {
          insertCalls.push({ table, row });
          return Promise.resolve({ error: null });
        },
        upsert(rows: unknown, options: unknown) {
          upsertCalls.push({ table, rows, options });
          return {
            // `ignoreDuplicates` 衝突時 PostgREST 回空陣列 —— 不能接 `.single()`
            select: () =>
              Promise.resolve({
                data: fixture.existingCheckedInAt ? [] : [checkinRow('2026-04-01T00:00:00Z')],
                error: null,
              }),
            then: (onfulfilled?: ((value: { error: null }) => unknown) | null) =>
              Promise.resolve({ error: null }).then(onfulfilled ?? undefined),
          };
        },
        // #2708：條件式升級（`update … eq('source','manual') … select()`）
        update(patch: Record<string, unknown>) {
          updatePatch = patch;
          return query;
        },
        select: () => query,
        eq: (column: string, value: unknown) => {
          eqs[column] = value;
          return query;
        },
        // 重掃讀回同校那筆：沒指名分校時是 `.is('campus_id', null)`（一人一校一天一筆，12-06）
        is: (column: string, value: unknown) => {
          eqs[column] = value;
          return query;
        },
        // 受分校限制的人（機台）打卡時，events 會再帶一次 `.in('campus_id', scope)`
        in: (column: string, values: readonly string[]) => {
          if (column === 'class_id') classIdFilter = values;
          return query;
        },
        or: () => query, // 在籍狀態（#3217）：這裡的報名都是在讀，語意由契約 953 驗
        limit: () => query,
        // 確認資訊撈涵蓋當天的假單
        lte: () => query,
        gte: () => query,
        // `logAudit` 先查 `profiles` 拿 `user_name` 才寫 `audit_logs`，
        // 鏈是 select().eq().maybeSingle() —— 少一段就靜默失敗。
        // #966 B6：寫入前先驗學生屬於本 org（`students` 的 findInOrg）
        maybeSingle: () =>
          Promise.resolve(
            table === 'checkin_cards'
              ? { data: cardRows()[0] ?? null, error: null }
              : table === 'daily_checkins'
                ? { data: checkinRow(fixture.existingCheckedInAt ?? ''), error: null }
                : {
                    data:
                      table === 'students'
                        ? { id: 'stu-1', name: '王小明', is_active: !fixture.studentInactive }
                        : table === 'organizations'
                          ? (fixture.org ?? null)
                          : null,
                    error: null,
                  },
          ),
        then: (onfulfilled?: ((value: { data: unknown[] }) => unknown) | null) => {
          if (updatePatch && table === 'daily_checkins') {
            const hit = eqs['source'] === fixture.existingSource;
            return Promise.resolve({
              data: hit
                ? [{ ...checkinRow(fixture.existingCheckedInAt ?? ''), ...updatePatch }]
                : [],
            }).then(onfulfilled ?? undefined);
          }
          if (table === 'campuses') {
            return Promise.resolve(
              fixture.modeError
                ? { data: null, error: { message: 'boom' } }
                : {
                    data: [
                      { id: C1, card_periods: cardPeriodsOf(fixture.mode ?? 'daily_checkin') },
                      {
                        id: C2,
                        card_periods: cardPeriodsOf(fixture.otherCampusMode ?? 'per_session'),
                      },
                    ],
                    error: null,
                  },
            ).then(onfulfilled as never);
          }
          const inC1 = (row: Record<string, any>) =>
            row['campus_id'] !== undefined ? row : { ...row, campus_id: C1 };
          const data =
            table === 'checkin_cards'
              ? cardRows()
              : table === 'enrollments'
                ? (
                    fixture.enrollments ?? [
                      { class_id: 'class-1', effective_from: '2020-01-01', effective_to: null },
                    ]
                  ).map((e) => ({ status: 'active', classes: { campus_id: C1 }, ...e }))
                : table === 'leave_requests'
                  ? (fixture.leaves ?? [])
                  : table === 'attendance_records'
                    ? (fixture.records ?? [])
                    : table === 'sessions'
                      ? (fixture.sessions ?? []).filter(
                          (row) =>
                            !classIdFilter || classIdFilter.includes(row['class_id'] as string),
                        )
                      : (
                          (fixture.events ?? [
                            { id: 'event-1', sessions: [{ class_id: 'class-1' }] },
                            { id: 'event-2', sessions: [{ class_id: 'class-1' }] },
                          ]) as Array<Record<string, any>>
                        ).map(inC1);
          return Promise.resolve({ data }).then(onfulfilled ?? undefined);
        },
      };
      return query;
    },
  };

  const app = new Hono();
  app.use('/api/*', async (c, next) => {
    const context = c as unknown as { set: (key: string, value: unknown) => void };
    context.set('supabase', supabase);
    context.set('orgId', '00000000-0000-4000-8000-0000000000a1');
    context.set('userId', 'user-1');
    context.set('roles', fixture.roles ?? ['admin']);
    // 這組測試的主題不是分校範圍 —— 宣告成「不受分校限制」，那也是正式站對
    // 老師／家長的實際值（`resolveCampusScope` 對非管理員回 null）。**不宣告的話
    // 會走進 `getCampusScope` 的缺席分支，那是 authMiddleware 沒跑的錯誤狀態。**
    context.set('campusScope', fixture.campusScope ?? null);
    await next();
  });
  app.route('/api/daily-checkins', dailyCheckinsApp);

  return { app, upsertCalls, insertCalls };
}

/**
 * #1127：掃碼機台（kiosk 角色）。放在門口的平板 —— 只能打卡，不能讀任何東西；
 * 分校取帳號綁的那一個、日期取台北今天，body 給別的一律 403（不是默默改掉）。
 */
describe('daily-checkins —— 掃碼機台（kiosk，#1127）', () => {
  const CAMPUS = '00000000-0000-4000-8000-0000000000c1';
  const OTHER = '00000000-0000-4000-8000-0000000000c2';
  const STUDENT = '00000000-0000-4000-8000-0000000000b1';
  const CODE = 'CK1-0123456789ABCDEF';
  // 機台只收到班卡代碼（#2053 關掉舊 QR 路徑）
  const kiosk = (campusScope: readonly string[] = [CAMPUS]) =>
    createCheckinApp({
      roles: ['kiosk'],
      campusScope,
      cards: [{ code: CODE, student_id: STUDENT, revoked_at: null }],
    });
  const post = (app: ReturnType<typeof kiosk>['app'], body: object) =>
    app.request('/api/daily-checkins', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        cardCode: CODE,
        checkinDate: getCurrentTaipeiDateString(),
        ...body,
      }),
    });

  it('沒給 campusId：用帳號綁的分校寫入', async () => {
    const { app, upsertCalls } = kiosk();
    const res = await post(app, {});

    expect(res.status).toBe(201);
    const row = upsertCalls.find((c) => c.table === 'daily_checkins')?.rows as {
      campus_id: string;
    };
    expect(row.campus_id).toBe(CAMPUS);
  });

  it('body 指定別的分校：403，沒寫', async () => {
    const { app, upsertCalls } = kiosk();
    expect((await post(app, { campusId: OTHER })).status).toBe(403);
    expect(upsertCalls).toHaveLength(0);
  });

  it('不是今天：403（機台不補登），沒寫', async () => {
    const { app, upsertCalls } = kiosk();
    const res = await post(app, { checkinDate: '2020-01-01' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'KIOSK_DATE_MISMATCH' });
    expect(upsertCalls).toHaveLength(0);
  });

  it('帳號沒有綁剛好一個分校：403（不猜是哪一校）', async () => {
    expect((await post(kiosk([]).app, {})).status).toBe(403);
    expect((await post(kiosk([CAMPUS, OTHER]).app, {})).status).toBe(403);
  });

  it('只能打卡：GET 與 DELETE 都 403', async () => {
    const { app } = kiosk();
    expect((await app.request('/api/daily-checkins?date=2026-04-01')).status).toBe(403);
    expect((await app.request(`/api/daily-checkins/${STUDENT}`, { method: 'DELETE' })).status).toBe(
      403,
    );
  });
});

/**
 * #1100 #52：到班來源由伺服器決定（計畫席 10-23）——能由伺服器判斷的就不信前端。
 * 機台一律 scan（帶 manual 也一樣）；行政照參數，沒帶當 manual（沒有證據說是掃碼，就不寫掃碼）。
 */
describe('POST /api/daily-checkins —— 到班來源（#1100 #52）', () => {
  const STUDENT = '00000000-0000-4000-8000-0000000000b1';
  const CAMPUS = '00000000-0000-4000-8000-0000000000c1';
  async function sourceWritten(fixture: Parameters<typeof createCheckinApp>[0], body: object) {
    const { app, upsertCalls } = createCheckinApp(fixture);
    const res = await app.request('/api/daily-checkins', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        studentId: STUDENT,
        checkinDate: getCurrentTaipeiDateString(),
        ...body,
      }),
    });
    expect(res.status).toBe(201);
    return (upsertCalls.find((c) => c.table === 'daily_checkins')?.rows as { source: string })
      .source;
  }

  // 掃碼只收到班卡代碼（#2053）：studentId 換成 cardCode
  const cards = [{ code: 'CK1-0123456789ABCDEF', student_id: STUDENT, revoked_at: null }];
  const byCard = { studentId: undefined, cardCode: 'CK1-0123456789ABCDEF' };

  it('機台：一律 scan —— 帶 manual 也照樣寫 scan（不信前端）', async () => {
    const kiosk = { roles: ['kiosk'], campusScope: [CAMPUS], cards };
    expect(await sourceWritten(kiosk, byCard)).toBe('scan');
    expect(await sourceWritten(kiosk, { ...byCard, source: 'manual' })).toBe('scan');
  });

  it('行政的掃碼站帶 scan → scan', async () => {
    expect(await sourceWritten({ cards }, { ...byCard, source: 'scan' })).toBe('scan');
  });

  it('行政沒帶 → manual（儀表板手動標記走這條）', async () => {
    expect(await sourceWritten({}, {})).toBe('manual');
  });
});

describe('POST /api/daily-checkins', () => {
  /**
   * #1127：一天最多打卡一次（specs/public/qr-checkin.md）。原本的 upsert 沒有
   * `ignoreDuplicates`，重掃一次就把 `checked_in_at` 改成重掃的時間 —— 「幾點到的」被後來那張卡蓋掉。
   */
  it('重掃不覆寫第一次的打卡時間', async () => {
    const { app, upsertCalls } = createCheckinApp({ existingCheckedInAt: '2026-04-01T08:00:00Z' });

    const response = await app.request('/api/daily-checkins', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        studentId: '00000000-0000-4000-8000-0000000000b1',
        checkinDate: '2026-04-01',
      }),
    });

    const checkinUpsert = upsertCalls.find((call) => call.table === 'daily_checkins');
    expect(checkinUpsert?.options).toMatchObject({ ignoreDuplicates: true });
    expect(response.status).toBe(201);
    expect(((await response.json()) as { checkedInAt: string }).checkedInAt).toBe(
      '2026-04-01T08:00:00Z',
    );
  });

  it('never overwrites an existing attendance record', async () => {
    const { app, upsertCalls } = createCheckinApp();

    const response = await app.request('/api/daily-checkins', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        studentId: '00000000-0000-4000-8000-0000000000b1',
        checkinDate: '2026-04-01',
      }),
    });

    expect(response.status).toBe(201);

    const attendanceUpsert = upsertCalls.find((call) => call.table === 'attendance_records');
    expect(attendanceUpsert).toBeDefined();
    // 已經有紀錄的就跳過 —— 那筆可能是老師手動改的
    expect(attendanceUpsert?.options).toMatchObject({ ignoreDuplicates: true });
  });

  it('records the scan as an automatic write', async () => {
    const { app, upsertCalls } = createCheckinApp();

    await app.request('/api/daily-checkins', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        studentId: '00000000-0000-4000-8000-0000000000b1',
        checkinDate: '2026-04-01',
      }),
    });

    const rows = upsertCalls.find((call) => call.table === 'attendance_records')?.rows as Array<
      Record<string, unknown>
    >;

    // 掃碼是機器寫的，不是人 —— 這一欄之後要用來分辨「能不能覆蓋」
    expect(rows.every((row) => row['recorded_by_role'] === 'system')).toBe(true);
    expect(rows.every((row) => row['status'] === 'present')).toBe(true);
  });

  /**
   * 取消打卡一直有稽核、建立卻沒有（#919）—— 於是「這個人今天被標成到班過」
   * 在 `audit_logs` 上**只留得下後半段**：查稽核的人會看到一筆
   * `cancel_checkin`，而那筆取消的東西在紀錄裡從來沒有出現過。
   */
  it('把建立到班也寫進 audit_logs —— 不是只有取消才留痕（#919）', async () => {
    const { app, insertCalls } = createCheckinApp();

    await app.request('/api/daily-checkins', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        studentId: '00000000-0000-4000-8000-0000000000b1',
        checkinDate: '2026-04-01',
      }),
    });

    const audit = insertCalls.find((call) => call.table === 'audit_logs')?.row as Record<
      string,
      unknown
    >;

    expect(audit).toBeDefined();
    expect(audit['action']).toBe('checkin');
    expect(audit['resource_type']).toBe('attendance');
    // 衍生出勤列的筆數要跟得上 —— `cancel_checkin` 那支記的是
    // `attendanceRecordsRemoved`，兩邊對得起來才查得出「建了幾筆、刪了幾筆」
    expect(audit['details']).toMatchObject({
      studentId: '00000000-0000-4000-8000-0000000000b1',
      checkinDate: '2026-04-01',
      attendanceRecordsCreated: 2,
    });
  });
});

/**
 * **掃碼只算報名的課**（使用者 2026-09-03 裁定）。
 *
 * 原本是「當天這個分校的所有課堂」都寫 present —— 包含學生根本沒報名的班，
 * 於是出勤紀錄裡冒出他從來沒上過的課，而那些紀錄會流進扣課與月結。
 *
 * 純函式（`enrolled-events.spec.ts`）守的是過濾規則本身；這裡守的是
 * **路由真的去查了在籍、而且真的拿去濾** —— 完全不濾的版本一樣通過那些測試。
 */
describe('POST /api/daily-checkins —— 只寫有報名的課堂', () => {
  async function checkin(fixture: Parameters<typeof createCheckinApp>[0], campusId?: string) {
    const { app, upsertCalls } = createCheckinApp(fixture);
    const response = await app.request('/api/daily-checkins', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        studentId: '00000000-0000-4000-8000-0000000000b1',
        checkinDate: '2026-04-06',
        campusId,
      }),
    });
    const attendance = upsertCalls.find((call) => call.table === 'attendance_records');
    return {
      status: response.status,
      statusByEvent: Object.fromEntries(
        ((attendance?.rows ?? []) as Array<Record<string, unknown>>).map((row) => [
          row['event_id'],
          row['status'],
        ]),
      ),
      wroteCheckin: upsertCalls.some((call) => call.table === 'daily_checkins'),
      eventIds: ((attendance?.rows ?? []) as Array<Record<string, unknown>>).map(
        (row) => row['event_id'],
      ),
    };
  }

  it('沒報名的班不寫出勤', async () => {
    const { eventIds } = await checkin({
      events: [
        { id: 'ev-enrolled', sessions: [{ class_id: 'class-1' }] },
        { id: 'ev-other', sessions: [{ class_id: 'class-2' }] },
      ],
      enrollments: [{ class_id: 'class-1', effective_from: '2020-01-01', effective_to: null }],
    });

    expect(eventIds).toEqual(['ev-enrolled']);
  });

  it('一堂都沒報名時 —— 到班紀錄照建，只是不產生課堂出勤', async () => {
    const { status, eventIds } = await checkin({
      events: [{ id: 'ev-other', sessions: [{ class_id: 'class-2' }] }],
      enrollments: [],
    });

    // 人到了就是到了，即使他今天一堂課都沒有 —— 兩層分開
    expect(status).toBe(201);
    expect(eventIds).toEqual([]);
  });

  /**
   * #1099：課堂模式（per_session）下打卡只記到班時間，不直接完成課堂出勤
   * （rules/attendance-rules.md 1.2）。原本整支沒讀點名方式，兩種模式都替課堂寫 present。
   */
  it('課堂模式：到班紀錄照建，但不寫任何課堂出勤', async () => {
    const { status, wroteCheckin, eventIds } = await checkin({ mode: 'per_session' });

    expect(status).toBe(201);
    expect(wroteCheckin).toBe(true);
    expect(eventIds).toEqual([]);
  });

  it('日到班模式：照舊替有報名的課堂寫 present', async () => {
    const { eventIds } = await checkin({ mode: 'daily_checkin' });

    expect(eventIds).toEqual(['event-1', 'event-2']);
  });

  /**
   * #1201：假單建立時那堂的 event 多半還沒生成（家長提前請假），連動寫不到 `on_leave`；
   * 學生到校一掃碼，那堂就被寫成 present、流進扣課。判準跟點名名單同一支 `leaveCoversSession`。
   */
  const TWO_SESSIONS = [
    {
      id: 'ev-am',
      start_time: '09:00',
      end_time: '10:00',
      sessions: [{ id: 'ses-am', class_id: 'class-1' }],
    },
    {
      id: 'ev-pm',
      start_time: '14:00',
      end_time: '15:00',
      sessions: [{ id: 'ses-pm', class_id: 'class-1' }],
    },
  ];
  const LEAVE_DAY = { start_date: '2026-04-06', end_date: '2026-04-06' };

  it('被假單（時間窗）蓋到的課堂寫 on_leave，其他照寫 present', async () => {
    const { statusByEvent } = await checkin({
      events: TWO_SESSIONS,
      leaves: [{ ...LEAVE_DAY, start_time: '08:00', end_time: '12:00' }],
    });

    expect(statusByEvent).toEqual({ 'ev-am': 'on_leave', 'ev-pm': 'present' });
  });

  it('綁定堂次的假只蓋那一堂（看 session id，不看時間）', async () => {
    const { statusByEvent } = await checkin({
      events: TWO_SESSIONS,
      leaves: [
        {
          ...LEAVE_DAY,
          start_time: null,
          end_time: null,
          leave_request_sessions: [
            { session_id: 'ses-pm', sessions: { session_date: '2026-04-06' } },
          ],
        },
      ],
    });

    expect(statusByEvent).toEqual({ 'ev-am': 'present', 'ev-pm': 'on_leave' });
  });

  // 點名方式只有分校一層（12-05）：打卡帶了分校，那間的值直接生效
  const CAMPUS = C1;

  it('指名分校、那間是隨堂點名：到班照記，不寫課堂出勤', async () => {
    const { wroteCheckin, eventIds } = await checkin({ mode: 'per_session' }, CAMPUS);

    expect(wroteCheckin).toBe(true);
    expect(eventIds).toEqual([]);
  });

  it('指名分校、那間是日到班：寫課堂出勤', async () => {
    const { eventIds } = await checkin({ mode: 'daily_checkin' }, CAMPUS);

    expect(eventIds).toEqual(['event-1', 'event-2']);
  });

  // 行政掃碼站不帶分校：同一個學生當天可能在兩種分校各有課 —— 逐堂看課堂所在分校
  it('沒指名分校：只替日到班分校的課寫出席，隨堂分校的課留給老師點', async () => {
    const { statusByEvent } = await checkin({
      mode: 'daily_checkin',
      otherCampusMode: 'per_session',
      events: [
        { id: 'ev-c1', campus_id: C1, sessions: [{ class_id: 'class-1' }] },
        { id: 'ev-c2', campus_id: C2, sessions: [{ class_id: 'class-1' }] },
      ] as never,
    });

    expect(statusByEvent).toEqual({ 'ev-c1': 'present' });
  });

  // 讀不到點名方式就不知道該不該寫出勤 —— 在任何寫入之前停下，不猜
  it('讀分校點名方式失敗：500，到班紀錄也不寫', async () => {
    const { status, wroteCheckin, eventIds } = await checkin({ modeError: true });

    expect(status).toBe(500);
    expect(wroteCheckin).toBe(false);
    expect(eventIds).toEqual([]);
  });

  it('在籍已經結束的班不寫', async () => {
    const { eventIds } = await checkin({
      events: [{ id: 'ev-1', sessions: [{ class_id: 'class-1' }] }],
      enrollments: [
        { class_id: 'class-1', effective_from: '2020-01-01', effective_to: '2026-04-05' },
      ],
    });

    expect(eventIds).toEqual([]);
  });
});

/** #3237：未來日期不收；補登過去照寫，超過補登期限的在稽核標窗外 */
describe('POST /api/daily-checkins —— 日期', () => {
  const today = getCurrentTaipeiDateString();
  const shift = (days: number) =>
    new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const teacherLed = { attendance_responsible: 'teacher', attendance_retroactive_days: 7 };
  const post = async (
    checkinDate: string,
    fixture: Parameters<typeof createCheckinApp>[0] = {},
  ) => {
    const { app, upsertCalls, insertCalls } = createCheckinApp(fixture);
    const res = await app.request('/api/daily-checkins', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ studentId: '00000000-0000-4000-8000-0000000000b1', checkinDate }),
    });
    const audit = insertCalls.find((c) => c.table === 'audit_logs')?.row as
      { details: Record<string, unknown> } | undefined;
    return { status: res.status, body: (await res.json()) as any, upsertCalls, audit };
  };

  it('明天 → 400 FUTURE_DATE，什麼都沒寫', async () => {
    const r = await post(shift(1));
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('FUTURE_DATE');
    expect(r.upsertCalls).toHaveLength(0);
    expect(r.audit).toBeUndefined();
  });

  it.each([
    ['今天', 0, teacherLed, false],
    ['期限內最後一天', -7, teacherLed, false],
    ['超過期限一天', -8, teacherLed, true],
    ['期限設 0（不限）', -90, { ...teacherLed, attendance_retroactive_days: 0 }, false],
    ['行政負責點名（沒有期限）', -90, { ...teacherLed, attendance_responsible: 'admin' }, false],
  ])('%s：照寫，稽核標不標窗外照補登期限', async (_name, days, org, outOfWindow) => {
    const r = await post(shift(days), { org });
    expect(r.status).toBe(201);
    expect(r.upsertCalls.some((c) => c.table === 'daily_checkins')).toBe(true);
    expect(r.audit?.details['outOfWindowByAdmin']).toBe(outOfWindow);
  });
});

/**
 * 取消打卡。**兩件事只在路由層看得到**：走的是既有的補登窗（不是另一套），
 * 以及衍生紀錄是**刪掉而不是改成 absent**。
 */
describe('DELETE /api/daily-checkins/:id', () => {
  function createCancelApp(options: {
    otherCards?: Array<{ id: string; campus_id: string | null }>;
    /** 讀當天其他卡失敗 */
    otherCardsFail?: boolean;
    eventDate: string;
    responsible?: string;
    retroDays?: number;
  }) {
    const calls: Array<{
      table: string;
      op: string;
      filters: Array<[string, unknown]>;
      payload?: Record<string, unknown>;
    }> = [];
    const queriedTables: string[] = [];
    const audits: Array<{ details?: Record<string, unknown> }> = [];

    const supabase = {
      from(table: string) {
        queriedTables.push(table);
        const filters: Array<[string, unknown]> = [];
        const query: Record<string, unknown> = {
          select: () => query,
          eq: (column: string, value: unknown) => {
            filters.push([column, value]);
            return query;
          },
          in: () => query,
          // 同一天其餘的卡（一人一校一天一筆，12-06）：這裡沒有別張，`then` 回空陣列
          neq: () => query,
          maybeSingle: () =>
            Promise.resolve({
              data:
                table === 'daily_checkins'
                  ? {
                      id: 'checkin-1',
                      student_id: 'stu-1',
                      checkin_date: options.eventDate,
                      campus_id: null,
                    }
                  : table === 'students'
                    ? { id: 'stu-1' }
                    : table === 'organizations'
                      ? {
                          attendance_responsible: options.responsible ?? 'admin',
                          attendance_retroactive_days: options.retroDays ?? 0,
                        }
                      : null,
              error: null,
            }),
          delete: () => {
            calls.push({ table, op: 'delete', filters });
            return query;
          },
          update: (payload: Record<string, unknown>) => {
            calls.push({ table, op: 'update', filters, payload });
            return query;
          },
          insert: (row: { details?: Record<string, unknown> }) => {
            if (table === 'audit_logs') audits.push(row);
            return Promise.resolve({ error: null });
          },
          then: (
            onfulfilled?: ((value: { data: unknown[] | null; error?: unknown }) => unknown) | null,
          ) => {
            if (table === 'daily_checkins' && options.otherCardsFail) {
              return Promise.resolve({ data: null, error: { message: 'boom' } }).then(
                onfulfilled ?? undefined,
              );
            }
            const data =
              table === 'events'
                ? [{ id: 'ev-1' }]
                : table === 'attendance_records'
                  ? [{ id: 'rec-1' }]
                  : table === 'daily_checkins'
                    ? (options.otherCards ?? [])
                    : [];
            return Promise.resolve({ data }).then(onfulfilled ?? undefined);
          },
        };
        return query;
      },
    };

    const app = new Hono();
    app.use('/api/*', async (c, next) => {
      const context = c as unknown as { set: (key: string, value: unknown) => void };
      context.set('supabase', supabase);
      context.set('orgId', 'org-1');
      context.set('userId', 'user-1');
      context.set('roles', ['admin']);
      context.set('campusScope', null);
      await next();
    });
    app.route('/api/daily-checkins', dailyCheckinsApp);

    return { app, calls, queriedTables, audits };
  }

  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());

  async function cancel(options: Parameters<typeof createCancelApp>[0]) {
    const { app, calls, queriedTables, audits } = createCancelApp(options);
    const response = await app.request(
      '/api/daily-checkins/00000000-0000-4000-8000-000000000001',
      { method: 'DELETE' },
      undefined,
      { waitUntil: () => undefined, passThroughOnException: () => undefined } as never,
    );
    return {
      status: response.status,
      body: await response.json().catch(() => null),
      calls,
      queriedTables,
      audits,
    };
  }

  it('刪掉打卡與它寫出來的出勤紀錄 —— 不是改成 absent', async () => {
    const { status, body, calls } = await cancel({ eventDate: today });

    expect(status).toBe(200);
    expect(body).toMatchObject({ attendanceRecordsRemoved: 1 });
    expect(calls.some((call) => call.table === 'attendance_records' && call.op === 'delete')).toBe(
      true,
    );
    // 改成 absent 就是替沒發生過的判斷寫一個答案
    // （唯一的 update 是清掉請假記的原值，#3228 —— 不碰 status）
    const updates = calls.filter((c) => c.table === 'attendance_records' && c.op === 'update');
    expect(updates.map((c) => Object.keys(c.payload ?? {}))).toEqual([
      ['replaced_status', 'replaced_by', 'replaced_by_role'],
    ]);
    expect(calls.some((call) => call.table === 'daily_checkins' && call.op === 'delete')).toBe(
      true,
    );
  });

  it('只刪掃碼寫的那些 —— 老師手動改過的不能被一次取消打卡抹掉', async () => {
    const { calls } = await cancel({ eventDate: today });

    const del = calls.find((call) => call.table === 'attendance_records' && call.op === 'delete');
    expect(del?.filters).toContainEqual(['recorded_by_role', 'system']);
    expect(del?.filters).toContainEqual(['status', 'present']);
  });

  // #3212：只刪一張的話另一張還蓋著，人照樣是「到」
  it('同一天還有別張卡 → 全部刪掉', async () => {
    const { status, calls, audits } = await cancel({
      eventDate: today,
      otherCards: [{ id: 'checkin-2', campus_id: 'campus-b' }],
    });

    expect(status).toBe(200);
    const deletedIds = calls
      .filter((call) => call.table === 'daily_checkins' && call.op === 'delete')
      .map((call) => call.filters.find(([column]) => column === 'id')?.[1]);
    // 目標卡用的是路由上的 id
    expect(deletedIds).toEqual(['checkin-2', '00000000-0000-4000-8000-000000000001']);
    // 稽核在背景寫
    await vi.waitFor(() => expect(audits).toHaveLength(1));
    expect(audits[0]!.details).toMatchObject({ cardsRemoved: 2 });
  });

  // #3276：每一張被刪的卡各自補一則更正，分校用那張卡自己的
  it('同一天兩張卡 → 每張卡各排一則到班更正，帶各自的分校', async () => {
    vi.mocked(queueArrivalCancel).mockClear();
    await cancel({ eventDate: today, otherCards: [{ id: 'checkin-2', campus_id: 'campus-b' }] });

    expect(vi.mocked(queueArrivalCancel).mock.calls.map(([, card]) => card)).toEqual([
      { studentId: 'stu-1', checkinDate: today, campusId: 'campus-b' },
      { studentId: 'stu-1', checkinDate: today, campusId: null },
    ]);
  });

  it('讀當天其他卡失敗 → 500，一張都不刪（只刪一張會留下「還是到」的半套）', async () => {
    const { status, calls } = await cancel({ eventDate: today, otherCardsFail: true });

    expect(status).toBe(500);
    expect(calls).toEqual([]);
  });

  it('走既有的補登窗 —— 而不是另寫一份判斷', async () => {
    const { queriedTables } = await cancel({ eventDate: '2020-01-01' });

    // `assertAttendanceWindow` 讀 organizations 的 attendance_responsible /
    // attendance_retroactive_days。沒有這一步就代表這支端點自己判斷了時窗 ——
    // 那樣同一間補習班對「昨天還能不能改」會有兩個答案。
    expect(queriedTables).toContain('organizations');
  });
});

/**
 * #1127：機台掃完要讓學生看到「是我、今天有這些課」。確認資訊放在 POST 的回應裡
 * （不另開讀端點 —— 機台不能讀任何東西），而且**只回剛打卡的那一位**。
 */
describe('POST /api/daily-checkins —— 確認資訊（學生名＋今日課堂）', () => {
  const session = (id: string, classId: string, start: string, status = 'scheduled') => ({
    id,
    event_id: `ev-${id}`,
    class_id: classId,
    start_time: start,
    end_time: '21:00:00',
    status,
    classes: { name: `班-${classId}`, campus_id: C1 },
  });
  const sessions = [
    session('s-late', 'class-1', '19:00:00'),
    session('s-early', 'class-1', '17:00:00'),
    session('s-cancelled', 'class-1', '15:00:00', 'cancelled'),
    session('s-other', 'class-9', '16:00:00'),
  ];
  const post = async (
    mode: 'daily_checkin' | 'per_session',
    extra: Parameters<typeof createCheckinApp>[0] = {},
  ) => {
    const { app } = createCheckinApp({ sessions, mode, ...extra });
    const res = await app.request('/api/daily-checkins', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        studentId: '00000000-0000-4000-8000-0000000000b1',
        checkinDate: '2026-04-06',
      }),
    });
    return {
      status: res.status,
      body: (await res.json()) as {
        student: { name: string };
        alreadyCheckedIn: boolean;
        attendanceMode: string;
        todaySessions: Array<{
          sessionId: string;
          className: string;
          startTime: string;
          endTime: string;
          onLeave: boolean;
          attendance: string | null;
        }>;
      },
    };
  };

  it('回學生名與當天有報名、沒停課的課堂，依開始時間排序', async () => {
    const { status, body } = await post('daily_checkin');
    expect(status).toBe(201);
    expect(body.student).toEqual({ name: '王小明' });
    expect(
      body.todaySessions.map(({ sessionId, className, startTime, endTime }) => ({
        sessionId,
        className,
        startTime,
        endTime,
      })),
    ).toEqual([
      { sessionId: 's-early', className: '班-class-1', startTime: '17:00:00', endTime: '21:00:00' },
      { sessionId: 's-late', className: '班-class-1', startTime: '19:00:00', endTime: '21:00:00' },
    ]);
    expect(body.attendanceMode).toBe('daily_checkin');
    expect(body.alreadyCheckedIn).toBe(false);
  });

  it('課堂模式也回今日課堂（顯示用，不寫出勤）', async () => {
    const { body } = await post('per_session');
    expect(body.todaySessions.map((s) => s.sessionId)).toEqual(['s-early', 's-late']);
  });

  // 設計稿 b6「今天已經打過」：不是錯誤，畫面要講第一次的時間
  it('重掃：alreadyCheckedIn = true', async () => {
    const { body } = await post('daily_checkin', { existingCheckedInAt: '2026-04-06T08:41:00Z' });
    expect(body.alreadyCheckedIn).toBe(true);
  });

  // 設計稿 b6「今天請假」：跟點名名單同一套判準（leaveCoversSession），綁定堂次只蓋那一堂
  it('請假蓋到的堂標 onLeave；每堂帶寫完之後的實際出勤紀錄', async () => {
    const { body } = await post('daily_checkin', {
      leaves: [
        {
          start_date: '2026-04-06',
          end_date: '2026-04-06',
          start_time: null,
          end_time: null,
          leave_request_sessions: [
            { session_id: 's-late', sessions: { session_date: '2026-04-06' } },
          ],
        },
      ],
      records: [
        { event_id: 'ev-s-early', status: 'present' },
        { event_id: 'ev-s-late', status: 'on_leave' },
      ],
    });
    const byId = Object.fromEntries(body.todaySessions.map((s) => [s.sessionId, s]));
    expect(byId['s-early']).toMatchObject({ onLeave: false, attendance: 'present' });
    expect(byId['s-late']).toMatchObject({ onLeave: true, attendance: 'on_leave' });
  });

  /** 點名方式逐堂看分校（12-05 拿掉機構層）：回應的 attendanceMode 也跟著分校走 */
  const postWith = async (
    extra: Parameters<typeof createCheckinApp>[0],
    campusId?: string,
  ): Promise<string> => {
    const { app } = createCheckinApp(extra);
    const res = await app.request('/api/daily-checkins', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        studentId: '00000000-0000-4000-8000-0000000000b1',
        checkinDate: '2026-04-06',
        ...(campusId ? { campusId } : {}),
      }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { attendanceMode: string }).attendanceMode;
  };

  it('沒指名分校、今天一堂在隨堂分校一堂在日到班分校：日到班（有一堂就算）', async () => {
    const mixed = [
      session('s-c1', 'class-1', '17:00:00'),
      { ...session('s-c2', 'class-1', '19:00:00'), classes: { name: '班', campus_id: C2 } },
    ];
    expect(
      await postWith({ sessions: mixed, mode: 'per_session', otherCampusMode: 'daily_checkin' }),
    ).toBe('daily_checkin');
    expect(
      await postWith({ sessions: mixed, mode: 'per_session', otherCampusMode: 'per_session' }),
    ).toBe('per_session');
  });

  it('指名分校：看那一間 —— 今天一堂課都沒有也照那間的設定', async () => {
    expect(await postWith({ sessions: [], mode: 'daily_checkin' }, C1)).toBe('daily_checkin');
    expect(
      await postWith({ sessions, mode: 'per_session', otherCampusMode: 'daily_checkin' }, C1),
    ).toBe('per_session');
  });

  it('還沒有出勤紀錄的堂：attendance = null（課堂模式等老師點名）', async () => {
    const { body } = await post('per_session');
    expect(body.attendanceMode).toBe('per_session');
    expect(body.todaySessions.every((s) => s.attendance === null && !s.onLeave)).toBe(true);
  });
});

/**
 * #1100 #42：可作廢的到班卡。機台掃到 `CK1-` 送 `cardCode`，伺服器查卡換成學生；
 * 作廢的卡、被新卡取代的舊卡（QR＝學生 id）都不能再打卡 —— 補發要真的讓舊卡失效。
 */
describe('POST /api/daily-checkins —— 到班卡代碼（#1100 #42）', () => {
  const CAMPUS = '00000000-0000-4000-8000-0000000000c1';
  const STUDENT = '00000000-0000-4000-8000-0000000000b1';
  const CODE = 'CK1-0123456789ABCDEF';
  const kiosk = { roles: ['kiosk'], campusScope: [CAMPUS] };
  async function post(fixture: Parameters<typeof createCheckinApp>[0], body: object) {
    const { app, upsertCalls } = createCheckinApp(fixture);
    const res = await app.request('/api/daily-checkins', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ checkinDate: getCurrentTaipeiDateString(), ...body }),
    });
    const written = upsertCalls.find((c) => c.table === 'daily_checkins')?.rows as
      { student_id: string } | undefined;
    return { status: res.status, body: (await res.json()) as { code?: string }, written };
  }

  it('有效卡：寫到卡的學生；卡面分組、小寫、手打的 O/I 都認', async () => {
    const cards = [{ code: CODE, student_id: STUDENT, revoked_at: null }];
    for (const typed of [CODE, 'ck1-0123-4567-89ab-cdef', 'CK1-O123-4567-89AB-CDEF']) {
      const out = await post({ ...kiosk, cards }, { cardCode: typed });
      expect(out.status).toBe(201);
      expect(out.written?.student_id).toBe(STUDENT);
    }
  });

  it('認不得的代碼：404 CARD_NOT_FOUND，沒寫', async () => {
    const out = await post(kiosk, { cardCode: CODE });
    expect(out.status).toBe(404);
    expect(out.body.code).toBe('CARD_NOT_FOUND');
    expect(out.written).toBeUndefined();
    expect((await post(kiosk, { cardCode: 'hello' })).status).toBe(404);
  });

  it('已作廢的卡：409 CARD_REVOKED，沒寫', async () => {
    const cards = [{ code: CODE, student_id: STUDENT, revoked_at: '2026-10-01T00:00:00Z' }];
    const out = await post({ ...kiosk, cards }, { cardCode: CODE });
    expect(out.status).toBe(409);
    expect(out.body.code).toBe('CARD_REVOKED');
    expect(out.written).toBeUndefined();
  });

  // #3304：形狀對、日子不存在的，以前會一路進 DB 回 500
  it('不存在的日期（2/30）：400 指出欄位，沒寫', async () => {
    const cards = [{ code: CODE, student_id: STUDENT, revoked_at: null }];
    const out = await post({ ...kiosk, cards }, { cardCode: CODE, checkinDate: '2026-02-30' });
    expect(out.status).toBe(400);
    expect(JSON.stringify(out.body)).toContain('checkinDate');
    expect(out.written).toBeUndefined();
  });

  it('studentId 與 cardCode 都給或都沒給：400', async () => {
    expect((await post(kiosk, {})).status).toBe(400);
    expect((await post(kiosk, { studentId: STUDENT, cardCode: CODE })).status).toBe(400);
  });

  it('舊卡（QR＝學生 id，#2053 關閉）：掃碼帶 studentId 一律 409 LEGACY_CARD，有沒有新卡都一樣', async () => {
    for (const cards of [[], [{ code: CODE, student_id: STUDENT, revoked_at: null }]]) {
      const out = await post({ ...kiosk, cards }, { studentId: STUDENT });
      expect(out.status).toBe(409);
      expect(out.body.code).toBe('LEGACY_CARD');
      expect(out.written).toBeUndefined();
      // 行政的掃碼站（source=scan）也一樣
      const station = await post({ cards }, { studentId: STUDENT, source: 'scan' });
      expect(station.status).toBe(409);
      expect(station.written).toBeUndefined();
    }
  });

  it('舊卡的 QR 當代碼送進來（UUID）：409 LEGACY_CARD 而不是 404 —— 學生要知道去找櫃台換卡', async () => {
    const out = await post(kiosk, { cardCode: ` ${STUDENT} ` });
    expect(out.status).toBe(409);
    expect(out.body.code).toBe('LEGACY_CARD');
    expect(out.written).toBeUndefined();
  });

  it('行政在名單上選人（manual）不是拿卡：有新卡也照舊打得進', async () => {
    const cards = [{ code: CODE, student_id: STUDENT, revoked_at: null }];
    expect((await post({ cards }, { studentId: STUDENT })).status).toBe(201);
  });
});

// #2706：停用學生不打卡、不寫出席 —— 卡與名單選人兩條路一樣
describe('POST /api/daily-checkins —— 停用學生（#2706）', () => {
  const CARD = 'CK1-0123456789ABCDEF';
  const cards = [{ code: CARD, student_id: 'stu-1', revoked_at: null }];
  const post = (app: Hono, body: object) =>
    app.request('/api/daily-checkins', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ checkinDate: '2026-04-01', ...body }),
    });

  it('掃卡：409 STUDENT_INACTIVE，一筆都沒寫', async () => {
    const { app, upsertCalls } = createCheckinApp({ studentInactive: true, cards });
    const res = await post(app, { cardCode: CARD });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'STUDENT_INACTIVE' });
    expect(upsertCalls).toHaveLength(0);
  });

  it('行政在名單上選人（studentId）：一樣 409，沒寫', async () => {
    const { app, upsertCalls } = createCheckinApp({ studentInactive: true });
    const res = await post(app, {
      studentId: '00000000-0000-4000-8000-0000000000b1',
    });
    expect(res.status).toBe(409);
    expect(upsertCalls).toHaveLength(0);
  });

  it('啟用的學生照常打卡（對照）', async () => {
    const { app, upsertCalls } = createCheckinApp({});
    const res = await post(app, { studentId: '00000000-0000-4000-8000-0000000000b1' });
    expect(res.status).toBe(201);
    expect(upsertCalls.length).toBeGreaterThan(0);
  });
});

// #2708：老師先標（manual）、學生後掃碼 → 回應與稽核都要帶 upgradedFromManual
describe('POST /api/daily-checkins —— 掃碼升級人工標記（#2708）', () => {
  const CARD = 'CK1-0123456789ABCDEF';
  const cards = [{ code: CARD, student_id: 'stu-1', revoked_at: null }];
  const scan = async (fixture: Parameters<typeof createCheckinApp>[0]) => {
    const { app, insertCalls } = createCheckinApp({ roles: ['admin'], cards, ...fixture });
    const res = await app.request('/api/daily-checkins', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cardCode: CARD, checkinDate: '2026-04-01', source: 'scan' }),
    });
    const audit = insertCalls.find((c) => c.table === 'audit_logs')?.row as {
      details: Record<string, unknown>;
    };
    return { res, body: (await res.json()) as Record<string, unknown>, audit };
  };

  it('既有 manual、這次 scan：回應 upgradedFromManual:true、alreadyCheckedIn:false，稽核 details 也是 true', async () => {
    const { res, body, audit } = await scan({
      existingCheckedInAt: '2026-04-01T01:00:00Z',
      existingSource: 'manual',
    });
    expect(res.status).toBe(201);
    expect(body).toMatchObject({ upgradedFromManual: true, alreadyCheckedIn: false });
    expect(body['checkedInAt']).toBe('2026-04-01T01:00:00Z'); // 時間保留較早的
    expect(audit.details['upgradedFromManual']).toBe(true);
  });

  it('既有 scan、這次又 scan（重掃）：upgradedFromManual:false、alreadyCheckedIn:true，稽核 false', async () => {
    const { body, audit } = await scan({
      existingCheckedInAt: '2026-04-01T01:00:00Z',
      existingSource: 'scan',
    });
    expect(body).toMatchObject({ upgradedFromManual: false, alreadyCheckedIn: true });
    expect(audit.details['upgradedFromManual']).toBe(false);
  });

  it('第一次到班：upgradedFromManual:false', async () => {
    const { body } = await scan({});
    expect(body).toMatchObject({ upgradedFromManual: false, alreadyCheckedIn: false });
  });
});
