import { describe, expect, it } from 'vitest';
import type { EventSessionSummary } from '@core/attendance.service';
import type { TeacherSessionChange } from '@core/sessions.service';

import {
  ROLL_CALL_LEAD_MIN,
  arrivalLine,
  asideRows,
  attendanceToneOf,
  cancelReason,
  cardView,
  changeRows,
  dayPreview,
  fmtDay,
  formatMinutes,
  hero,
  mergedTodo,
  rollLine,
  todoLinks,
  upcomingCardTitle,
  upcomingIn,
  weekCell,
  type CardInput,
  type ScheduleCtx,
} from './schedule.util';

/**
 * 規格 `kb/wiki/specs/teacher/schedule.md` ③：每個狀態一列，名稱用狀態編號。
 * 假「今天」2027-03-05（五）——刻意不是真實今天；`now` 是台北牆上時鐘（本地欄位＝台北）。
 */
const TODAY = '2027-03-05';
const YESTERDAY = '2027-03-04';
const LAST_FRI = '2027-02-26';
const at = (hh: number, mm = 0, date = TODAY) => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d, hh, mm);
};

function s(over: Partial<EventSessionSummary> = {}): EventSessionSummary {
  return {
    eventId: 'e1',
    sessionId: 's1',
    status: 'scheduled',
    isSubstitute: false,
    examCount: 0,
    classId: 'c1',
    className: '國二數學 A 班',
    usesContactBook: false,
    courseName: null,
    teacherName: null,
    campusId: null,
    campusName: '文山旗艦校',
    eventDate: TODAY,
    startTime: '19:00',
    endTime: '20:30',
    enrolledCount: 9,
    presentCount: 0,
    onLeaveCount: 0,
    excusedCount: 0,
    absentCount: 0,
    takenAt: null,
    attendanceMode: 'per_session',
    checkedInCount: null,
    ...over,
  };
}

function ch(over: Partial<TeacherSessionChange>): TeacherSessionChange {
  return {
    id: 'x1',
    sessionId: 's1',
    changeType: 'cancellation',
    summary: '',
    sessionDate: TODAY,
    sessionStartTime: '19:00',
    sessionEndTime: '20:30',
    className: '國二數學 A 班',
    reason: null,
    createdByName: null,
    createdAt: '2027-03-01T00:00:00Z',
    isBatch: false,
    batchId: null,
    substituteDirection: null,
    handedTo: null,
    originalTeacherName: null,
    fromDate: null,
    fromStartTime: null,
    fromEndTime: null,
    makeupForDate: null,
    ...over,
  };
}

const ctx = (over: Partial<ScheduleCtx> = {}): ScheduleCtx => ({
  today: TODAY,
  now: at(12),
  teacherLed: true,
  retroDays: 3,
  ...over,
});

const card = (over: Partial<CardInput> & { session: EventSessionSummary }) =>
  cardView({
    ctx: ctx(),
    isNext: false,
    changes: [],
    missing: undefined,
    log: null,
    examTodos: [],
    ...over,
  });

const handedOut = (over: Partial<TeacherSessionChange> = {}) =>
  ch({
    id: 'h1',
    sessionId: 'sx',
    changeType: 'substitute',
    substituteDirection: 'out',
    handedTo: '游佩珊',
    sessionStartTime: '15:00',
    sessionEndTime: '16:30',
    className: '國三數學 A 班',
    ...over,
  });

describe('格式', () => {
  it('formatMinutes：<60 寫分、≥60 寫小時、整點不拖 0 分', () => {
    expect(formatMinutes(59)).toBe('59 分');
    expect(formatMinutes(60)).toBe('1 小時');
    expect(formatMinutes(99)).toBe('1 小時 39 分');
  });
  it('fmtDay：「3/5（五）」', () => expect(fmtDay(TODAY)).toBe('3/5（五）'));
});

describe('A 色面', () => {
  const H = (over: Partial<Parameters<typeof hero>[0]>) =>
    hero({ recent: [], changes: [], upcoming: undefined, ctx: ctx(), ...over });

  it.each([
    ['A0 讀取中：寫頁名', { recent: undefined }, null, ''],
    ['A1 讀不到', { recent: null }, null, '今天的課沒有讀到。'],
  ])('%s', (_n, input, h1, sub) => {
    const r = H(input as never);
    expect(r.h1).toBe(h1);
    expect(r.sub).toBe(sub);
  });

  it('A2 上課中：倒數下課、副行分校＋之後還有幾堂（不含這堂）', () => {
    const r = H({
      recent: [s(), s({ sessionId: 's2', startTime: '20:40', endTime: '21:30' })],
      ctx: ctx({ now: at(19, 40) }),
    });
    expect(r.state).toBe('A2');
    expect(r.h1).toBe('國二數學 A 班 上課中，還有 50 分下課。');
    expect(r.sub).toBe('文山旗艦校 · 今天還有 1 堂');
  });

  it('A2 優先於 A3（同時有上課中與還沒開始）；只有這堂時副行只有分校', () => {
    expect(H({ recent: [s()], ctx: ctx({ now: at(19) }) }).sub).toBe('文山旗艦校');
  });

  it('A3 還沒開始：「下一堂 {時} {班}，還有 {N 分}。」；N≥2 才寫今天還有 N 堂（含這堂）', () => {
    const one = H({ recent: [s()], ctx: ctx({ now: at(17, 21) }) });
    expect(one.state).toBe('A3');
    expect(one.h1).toBe('下一堂 19:00 國二數學 A 班，還有 1 小時 39 分。');
    expect(one.sub).toBe('文山旗艦校');
    const two = H({
      recent: [s(), s({ sessionId: 's2', startTime: '21:00', endTime: '22:00' })],
      ctx: ctx({ now: at(17) }),
    });
    expect(two.sub).toBe('文山旗艦校 · 今天還有 2 堂');
  });

  it('A3 停課的那堂不算「今天還有」', () => {
    const r = H({
      recent: [s(), s({ sessionId: 's2', startTime: '21:00', status: 'cancelled' })],
      ctx: ctx({ now: at(17) }),
    });
    expect(r.sub).toBe('文山旗艦校');
  });

  it('A4 都上完了：副行下一堂；剛好下課那一分算上完', () => {
    const r = H({
      recent: [s()],
      upcoming: s({ eventDate: '2027-03-06', startTime: '10:00', className: '國三英文' }),
      ctx: ctx({ now: at(20, 30) }),
    });
    expect(r.state).toBe('A4');
    expect(r.h1).toBe('今天的課都上完了。');
    expect(r.sub).toBe('下一堂 3/6（六） 10:00 國三英文。');
    expect(H({ recent: [s()], upcoming: null, ctx: ctx({ now: at(21) }) }).sub).toBe('');
  });

  it("A5 今天沒課（下一堂只在 C12 講）；A5' 兩週內也沒有", () => {
    expect(H({ upcoming: s({ eventDate: '2027-03-08' }) })).toEqual({
      h1: '今天沒有課。',
      sub: '',
      state: 'A5',
    });
    expect(H({ upcoming: null }).h1).toBe('今天沒有課，兩週內也沒有你的課。');
    // 下一週查失敗（undefined）不說「兩週內也沒有」
    expect(H({ upcoming: undefined }).state).toBe('A5');
  });

  it('A6 今天的課交給別人代：h1 寫代課老師；副行逐堂，另有停課接在後面，再接下一堂', () => {
    const r = H({
      recent: [s({ startTime: '17:00', className: '國一自然', status: 'cancelled' })],
      changes: [handedOut()],
      upcoming: s({ eventDate: '2027-03-08', startTime: '19:00' }),
    });
    expect(r.state).toBe('A6');
    expect(r.h1).toBe('今天的課交給游佩珊代。');
    expect(r.sub).toBe(
      '15:00 國三數學 A 班交給游佩珊代課；17:00 國一自然停課。下一堂 3/8（一） 19:00 國二數學 A 班。',
    );
  });

  it('A6 兩位以上：「今天的課交給別的老師代。」', () => {
    const r = H({
      changes: [handedOut(), handedOut({ id: 'h2', sessionId: 'sy', handedTo: '何靜宜' })],
    });
    expect(r.h1).toBe('今天的課交給別的老師代。');
  });

  it('A6 有我自己的課時不成立（交出去的只在清單）', () => {
    expect(H({ recent: [s()], changes: [handedOut()], ctx: ctx({ now: at(17) }) }).state).toBe(
      'A3',
    );
  });

  it('A7 全部停課：同一原因一句；沒原因逐堂；原因不同逐堂帶原因', () => {
    const a = s({ sessionId: 'a', startTime: '15:00', status: 'cancelled' });
    const b = s({ sessionId: 'b', startTime: '19:00', status: 'cancelled', className: '國三英文' });
    const reason = (id: string, r: string) => ch({ id: `c${id}`, sessionId: id, reason: r });
    expect(H({ recent: [a, b], changes: [reason('a', '颱風'), reason('b', '颱風')] }).sub).toBe(
      '今天的課停課：颱風。',
    );
    const none = H({ recent: [a, b], changes: [] });
    expect(none.state).toBe('A7');
    expect(none.h1).toBe('今天的課停了。');
    expect(none.sub).toBe('15:00 國二數學 A 班停課；19:00 國三英文停課。');
    expect(H({ recent: [a, b], changes: [reason('a', '老師請假'), reason('b', '颱風')] }).sub).toBe(
      '15:00 國二數學 A 班停課：老師請假；19:00 國三英文停課：颱風。',
    );
  });

  it('A7 異動讀不到時走「沒原因」那句', () => {
    expect(H({ recent: [s({ status: 'cancelled' })], changes: null }).sub).toBe(
      '19:00 國二數學 A 班停課。',
    );
  });

  it("A7' 今天的課調走：h1 今天沒有課、副行「{原時} {班}調到 {日} {時}。」", () => {
    const r = H({
      changes: [
        ch({
          changeType: 'reschedule',
          fromDate: TODAY,
          fromStartTime: '19:00',
          fromEndTime: '20:30',
          sessionDate: '2027-03-08',
          sessionStartTime: '18:00',
        }),
      ],
    });
    expect(r.state).toBe("A7'");
    expect(r.h1).toBe('今天沒有課。');
    expect(r.sub).toBe('19:00 國二數學 A 班調到 3/8（一） 18:00。');
  });
});

describe('A8／A9 色面待辦', () => {
  const ended = (date: string, id = date) =>
    s({ sessionId: id, eventDate: date, startTime: '10:00', endTime: '11:00' });

  it('A8 一天：「N 堂漏點名 · {日}」；多天寫「最早」並落在最早那天（含上週）', () => {
    expect(todoLinks([ended(YESTERDAY)], new Map(), ctx())[0]).toMatchObject({
      text: '1 堂漏點名 · 3/4（四）',
      date: YESTERDAY,
      state: 'A8',
    });
    const two = todoLinks([ended(YESTERDAY), ended(LAST_FRI)], new Map(), ctx({ retroDays: 0 }));
    expect(two[0]).toMatchObject({ text: '2 堂漏點名 · 最早 2/26（五）', date: LAST_FRI });
  });

  it('A8 補登窗外、行政負責、設定讀不到、日到班、已點名都不算', () => {
    expect(todoLinks([ended(LAST_FRI)], new Map(), ctx({ retroDays: 3 }))).toEqual([]);
    expect(todoLinks([ended(YESTERDAY)], new Map(), ctx({ teacherLed: false }))).toEqual([]);
    expect(todoLinks([ended(YESTERDAY)], new Map(), ctx({ teacherLed: null }))).toEqual([]);
    const daily = s({ eventDate: YESTERDAY, attendanceMode: 'daily_checkin' });
    expect(todoLinks([daily], new Map(), ctx())).toEqual([]);
    const taken = s({ eventDate: YESTERDAY, takenAt: '2027-03-04T11:00:00Z' });
    expect(todoLinks([taken], new Map(), ctx())).toEqual([]);
  });

  it('A8 停課的堂不算漏點名（recent 帶 cancelled 撈，已過結束時間、沒點名）', () => {
    const cancelled = s({
      eventDate: YESTERDAY,
      status: 'cancelled',
      startTime: '10:00',
      endTime: '11:00',
    });
    expect(todoLinks([cancelled], new Map(), ctx()).filter((t) => t.kind === 'roll')).toEqual([]);
  });

  it('A8 補登窗邊界：剛好 N 天還在窗內、N+1 天出窗', () => {
    expect(todoLinks([ended('2027-03-02')], new Map(), ctx({ retroDays: 3 }))).toHaveLength(1);
    expect(todoLinks([ended('2027-03-01')], new Map(), ctx({ retroDays: 3 }))).toHaveLength(0);
  });

  it('A9 缺漏加總；多天寫最早；0 的不印', () => {
    const map = new Map([
      [YESTERDAY, 2],
      [LAST_FRI, 1],
      [TODAY, 0],
    ]);
    const out = todoLinks([], map, ctx());
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      kind: 'book',
      text: '3 則聯絡簿沒寫 · 最早 2/26（五）',
      date: LAST_FRI,
      state: 'A9',
    });
    expect(todoLinks([], new Map([[TODAY, 0]]), ctx())).toEqual([]);
  });

  it('首屏降級 ③：兩條併一行，去兩者最早那天；同一天不寫最早；只有一條不併', () => {
    const roll = s({ eventDate: YESTERDAY, startTime: '10:00', endTime: '11:00' });
    const both = todoLinks([roll], new Map([[LAST_FRI, 2]]), ctx({ retroDays: 0 }));
    expect(mergedTodo(both)).toMatchObject({
      text: '1 堂漏點名、2 則聯絡簿沒寫 · 最早 2/26（五）',
      date: LAST_FRI,
      kind: 'book',
    });
    const sameDay = todoLinks([roll], new Map([[YESTERDAY, 2]]), ctx());
    expect(mergedTodo(sameDay)?.text).toBe('1 堂漏點名、2 則聯絡簿沒寫 · 3/4（四）');
    expect(mergedTodo(sameDay)?.kind).toBe('roll');
    expect(mergedTodo(todoLinks([roll], new Map(), ctx()))).toBeNull();
  });

  it('A10 課表讀取中或讀不到：兩條都不印（落點保證不了）', () => {
    const map = new Map([[YESTERDAY, 2]]);
    expect(todoLinks(undefined, map, ctx())).toEqual([]);
    expect(todoLinks(null, map, ctx())).toEqual([]);
  });

  it('A10 缺漏讀不到（null）不印 A9', () => {
    expect(todoLinks([], null, ctx())).toEqual([]);
  });
});

describe('B 週條', () => {
  const c = ctx({ now: at(21) });
  it('B1 N 堂；已上完沒點＝漏點名點、點過＝已點名、還沒上完不畫', () => {
    expect(weekCell([s()], 0, c)).toMatchObject({ label: '1 堂', tone: 'overdue', state: 'B1' });
    expect(weekCell([s({ takenAt: 'x' })], 0, c).tone).toBe('done');
    expect(weekCell([s()], 0, ctx({ now: at(12) })).tone).toBeNull();
  });
  // #2924 T5（計畫席選 A）：老師負責點名才畫待點名的圓；行政點名時老師沒事可做，不放假待辦
  it('B1 行政點名：沒點的不畫圓（不是 pending）；行政點過的照畫已點名', () => {
    const admin = ctx({ now: at(21), teacherLed: false });
    expect(weekCell([s()], 0, admin).tone).toBeNull();
    expect(weekCell([s({ takenAt: 'x' })], 0, admin).tone).toBe('done');
    // 設定讀不到（null）同行政負責
    expect(weekCell([s()], 0, ctx({ now: at(21), teacherLed: null })).tone).toBeNull();
  });
  it('B1 補登窗外的不畫點；漏點名優先於已點名', () => {
    expect(weekCell([s({ eventDate: '2027-03-01' })], 0, c).tone).toBeNull();
    expect(
      weekCell(
        [s({ takenAt: 'x' }), s({ sessionId: 's2', startTime: '10:00', endTime: '11:00' })],
        0,
        c,
      ).tone,
    ).toBe('overdue');
  });
  it('B2 沒課；B5 只有交出去的「請人代」；有我的課時照 B1、交出去的不算', () => {
    expect(weekCell([], 0, c)).toMatchObject({ label: '沒課', srLabel: '沒有課', state: 'B2' });
    expect(weekCell([], 2, c)).toMatchObject({
      label: '請人代',
      srLabel: '2 堂請人代課',
      state: 'B5',
    });
    expect(weekCell([s()], 1, c).label).toBe('1 堂');
  });
  it('B5 優先於 B13：交出去一堂、另一堂停課 →「請人代」（同色面 A6 先於 A7）', () => {
    expect(weekCell([s({ status: 'cancelled' })], 1, c).state).toBe('B5');
  });
  it('B13 整天停課：「停課」、不畫點', () => {
    expect(weekCell([s({ status: 'cancelled' })], 0, c)).toMatchObject({
      label: '停課',
      tone: null,
      state: 'B13',
    });
  });
  it('B7 預覽：至多兩行、停課不列、超過寫另 N 堂', () => {
    const list = ['08:00', '10:00', '13:00', '15:00'].map((t, i) =>
      s({ sessionId: `p${i}`, startTime: t }),
    );
    const p = dayPreview([...list, s({ sessionId: 'x', startTime: '07:00', status: 'cancelled' })]);
    expect(p.lines).toEqual([
      { time: '08:00', name: '國二數學 A 班' },
      { time: '10:00', name: '國二數學 A 班' },
    ]);
    expect(p.more).toBe(2);
  });
  it('點名點：日到班、停課沒有點', () => {
    expect(attendanceToneOf(s({ attendanceMode: 'daily_checkin' }), c)).toBeNull();
    expect(attendanceToneOf(s({ status: 'cancelled' }), c)).toBeNull();
  });
});

describe('C 卡片', () => {
  const daily = (over: Partial<EventSessionSummary> = {}) =>
    s({ attendanceMode: 'daily_checkin', ...over });

  it('C1 開始前超過 15 分：「{N 分}後開始」；接下來那堂只寫「還沒開始」；隨堂沒有出勤句與點名鈕', () => {
    const v = card({ session: s(), ctx: ctx({ now: at(18, 44) }) });
    expect(v.state).toBe('C1');
    expect(v.stateText).toBe('16 分後開始');
    expect(v.att).toBeNull();
    expect(v.actions.map((a) => a.label)).toEqual(['寫聯絡簿']);
    expect(card({ session: s(), isNext: true, ctx: ctx({ now: at(18, 44) }) }).stateText).toBe(
      '還沒開始',
    );
  });

  it(`C1b 開始前 ${ROLL_CALL_LEAD_MIN} 分內：「還沒點名」＋主鈕「開始點名」（16 分沒有、15 分有）`, () => {
    const v = card({ session: s(), ctx: ctx({ now: at(18, 45) }) });
    expect(v.state).toBe('C1b');
    expect(v.stateText).toBe('15 分後開始');
    expect(v.att).toMatchObject({ text: '還沒點名' });
    expect(v.actions[0]).toEqual({ kind: 'roll', label: '開始點名', primary: true });
  });

  it('C2 上課中：「上課中 · 還有 {N 分}下課」、接下來那堂只寫「上課中」；沒點主鈕開始點名', () => {
    const v = card({ session: s(), ctx: ctx({ now: at(19, 40) }) });
    expect(v.state).toBe('C2');
    expect(v.stateText).toBe('上課中 · 還有 50 分下課');
    expect(v.actions[0]).toMatchObject({ label: '開始點名', primary: true });
    expect(card({ session: s(), isNext: true, ctx: ctx({ now: at(19) }) }).stateText).toBe(
      '上課中',
    );
  });

  it('C2 已點：「已點名」＋到假缺、鈕「修改點名」（白框）', () => {
    const v = card({
      session: s({ takenAt: 'x', presentCount: 7, onLeaveCount: 1, absentCount: 1 }),
      ctx: ctx({ now: at(19, 30) }),
    });
    expect(v.att).toEqual({
      tone: 'done',
      text: '已點名',
      counts: { present: 7, leave: 1, absent: 1 },
    });
    expect(v.actions[0]).toMatchObject({ label: '修改點名', primary: false });
  });

  it('C2 日到班：到班名單是主鈕；出勤句同 C1', () => {
    const v = card({
      session: daily({ checkedInCount: 5, onLeaveCount: 1, excusedCount: 1 }),
      ctx: ctx({ now: at(19, 30) }),
    });
    expect(v.att?.text).toBe('已掃碼到班 5／9 · 還沒到 3 · 請假 1');
    expect(v.actions[0]).toMatchObject({ label: '到班名單', primary: true });
  });

  it('C3 已上完沒點、窗內：「漏點名，還來得及補」＋主鈕「補點名」', () => {
    const v = card({ session: s({ eventDate: YESTERDAY }) });
    expect(v.state).toBe('C3');
    expect(v.stateText).toBe('已上完');
    expect(v.att?.text).toBe('漏點名，還來得及補');
    expect(v.actions[0]).toMatchObject({ label: '補點名', primary: true });
  });

  it('C3 窗外：「點名已截止（超過 N 天，要改請找行政）」、沒有點名鈕', () => {
    const v = card({ session: s({ eventDate: '2027-03-01' }) });
    expect(v.att?.text).toBe('點名已截止（超過 3 天，要改請找行政）');
    expect(v.actions.some((a) => a.kind === 'roll')).toBe(false);
  });

  it('C3 窗外已點也不給修改點名', () => {
    const v = card({ session: s({ eventDate: '2027-03-01', takenAt: 'x' }) });
    expect(v.actions.some((a) => a.kind === 'roll')).toBe(false);
  });

  it('C3 日到班：過去「到班 a／n」、白框到班名單', () => {
    const v = card({ session: daily({ eventDate: YESTERDAY, checkedInCount: 8 }) });
    expect(v.att?.text).toBe('到班 8／9');
    expect(v.actions[0]).toMatchObject({ label: '到班名單', primary: false });
  });

  it('C1 日到班今天：沒人到「還沒有人掃碼到班（0／n）」', () => {
    expect(arrivalLine(daily({ checkedInCount: 0 }), TODAY)).toBe('還沒有人掃碼到班（0／9）');
    // #2962 第 15 列：假單核准在先、event 後生成 → 出缺席沒有 on_leave，但點名名單算他請假；卡片要同一個數
    expect(arrivalLine(daily({ checkedInCount: 5, onLeaveCount: 0, excusedCount: 1 }), TODAY)).toBe(
      '已掃碼到班 5／9 · 還沒到 3 · 請假 1',
    );
  });

  it('C4 別天還沒到：「還沒開始」、不印出勤句（D24）、只有寫日誌；聯絡簿模式沒有鈕', () => {
    const v = card({ session: daily({ eventDate: '2027-03-08' }) });
    expect(v.state).toBe('C4');
    expect(v.stateText).toBe('還沒開始');
    expect(v.att).toBeNull();
    expect(v.actions.map((a) => a.label)).toEqual(['寫聯絡簿']);
    expect(
      card({ session: s({ eventDate: '2027-03-08', usesContactBook: true }) }).actions,
    ).toEqual([]);
  });

  it('C5 行政負責：上完沒點「未點名」、已點「已點名」、還沒上空；今天已開始與過去「看名單」', () => {
    const admin = ctx({ teacherLed: false });
    const past = card({ session: s({ eventDate: YESTERDAY }), ctx: admin });
    expect(past.state).toBe('C5');
    expect(past.att).toMatchObject({ tone: 'pending', text: '未點名' });
    expect(past.actions[0]).toEqual({ kind: 'roll-view', label: '看名單', primary: false });
    const before = card({ session: s(), ctx: { ...admin, now: at(18, 50) } });
    expect(before.att).toBeNull();
    expect(before.actions.some((a) => a.kind === 'roll-view')).toBe(false);
  });

  it('E3 設定讀不到＝照行政負責：不寫漏點名、不給點名鈕', () => {
    const v = card({ session: s({ eventDate: YESTERDAY }), ctx: ctx({ teacherLed: null }) });
    expect(v.att?.text).toBe('未點名');
    expect(v.actions.some((a) => a.kind === 'roll')).toBe(false);
  });

  it('C6 停課：「已停課」、無鈕無出勤句、標籤帶原因', () => {
    const v = card({
      session: s({ status: 'cancelled' }),
      changes: [ch({ reason: '何老師臨時有事' })],
    });
    expect(v).toMatchObject({ state: 'C6', stateText: '已停課', att: null, actions: [] });
    expect(v.tags).toEqual(['停課 · 何老師臨時有事']);
  });

  it('沒有出勤事件：只留寫日誌／寫聯絡簿', () => {
    const v = card({ session: s({ eventId: null, eventDate: YESTERDAY }) });
    expect(v.actions.map((a) => a.kind)).toEqual(['log']);
  });
});

describe('C7 標籤', () => {
  const tags = (session: EventSessionSummary, changes: TeacherSessionChange[] | null) =>
    card({ session, changes }).tags;

  it('C7a 代課：讀 in 那列最新的原老師；讀不到只寫「代課」', () => {
    const sub = s({ isSubstitute: true });
    const inRow = (id: string, name: string, at: string) =>
      ch({
        id,
        changeType: 'substitute',
        substituteDirection: 'in',
        originalTeacherName: name,
        createdAt: at,
      });
    expect(
      tags(sub, [
        inRow('a', '舊名', '2027-03-01T00:00:00Z'),
        inRow('b', '何靜宜', '2027-03-02T00:00:00Z'),
      ]),
    ).toEqual(['代課 · 代何靜宜']);
    expect(tags(sub, null)).toEqual(['代課']);
    expect(tags(sub, [])).toEqual(['代課']);
  });

  it('C7b 調到同一天（同日改時段走 reschedule）不標「調課 · 從 … 移來」', () => {
    const moved = ch({ changeType: 'reschedule', fromDate: TODAY, fromStartTime: '18:00' });
    expect(tags(s(), [moved]).filter((x) => x.startsWith('調課'))).toEqual([]);
  });

  it('C7b 調課：「調課 · 從 {M/D} 移來」；C7c 改時間：「改時間 · 原 {起訖}」', () => {
    expect(tags(s(), [ch({ changeType: 'reschedule', fromDate: '2027-03-03' })])).toEqual([
      '調課 · 從 3/3 移來',
    ]);
    expect(
      tags(s(), [ch({ changeType: 'time_change', fromStartTime: '18:00', fromEndTime: '19:30' })]),
    ).toEqual(['改時間 · 原 18:00–19:30']);
  });

  it('C7d 補課：「補課 · 補 {M/D}」、讀不到只寫補課；C7e 恢復上課不加；C7g 小考 ×N', () => {
    expect(tags(s(), [ch({ changeType: 'makeup', makeupForDate: '2027-03-03' })])).toEqual([
      '補課 · 補 3/3',
    ]);
    expect(tags(s(), [ch({ changeType: 'makeup' })])).toEqual(['補課']);
    expect(tags(s(), [ch({ changeType: 'uncancel' })])).toEqual([]);
    expect(tags(s({ examCount: 1 }), [])).toEqual(['小考']);
    expect(tags(s({ examCount: 2 }), [])).toEqual(['小考 ×2']);
  });

  it('C7f 停課原因：同一堂多筆以最後一筆為準（#2749）', () => {
    const list = [
      ch({ id: 'a', reason: '舊', createdAt: '2027-03-01T00:00:00Z' }),
      ch({ id: 'b', reason: '新', createdAt: '2027-03-02T00:00:00Z' }),
    ];
    expect(cancelReason(list, 's1')).toBe('新');
    expect(cancelReason([...list].reverse(), 's1')).toBe('新');
  });
});

describe('C8／C9 待辦句與寫入鈕', () => {
  const book = s({ usesContactBook: true, eventDate: YESTERDAY });

  it('C8a 聯絡簿已上完還有人沒寫：「聯絡簿還有 N 位還沒寫」＋鈕「寫聯絡簿（還差 N）」', () => {
    const v = card({ session: book, missing: 2 });
    expect(v.todos).toEqual(['聯絡簿還有 2 位還沒寫']);
    expect(v.actions.at(-1)).toEqual({ kind: 'book', label: '寫聯絡簿（還差 2）', primary: false });
  });

  it('C8a 還沒上完不寫（/missing 不濾還沒上完的）', () => {
    const v = card({
      session: s({ usesContactBook: true }),
      missing: 2,
      ctx: ctx({ now: at(19) }),
    });
    expect(v.todos).toEqual([]);
    expect(v.actions.at(-1)?.label).toBe('寫聯絡簿');
  });

  it('C8b 缺漏讀不到：不寫、鈕「寫聯絡簿」', () => {
    const v = card({ session: book, missing: null });
    expect(v.todos).toEqual([]);
    expect(v.actions.at(-1)?.label).toBe('寫聯絡簿');
  });

  it('C8c 成績未登錄：是連到登分頁的連結（帶考試 id，#3122），不在一般待辦句裡', () => {
    const v = card({ session: book, examTodos: [{ id: 'e4', name: '第四次小考' }] });
    expect(v.examLinks).toEqual([{ id: 'e4', label: '第四次小考成績未登錄' }]);
    expect(v.todos).not.toContain('第四次小考成績未登錄');
  });

  it('C9a 日誌沒寫；C9b 寫了沒發布；C9c 已發布不寫、鈕「改日誌」；C9d 讀不到不寫、鈕「寫日誌」', () => {
    const past = s({ eventDate: YESTERDAY });
    expect(card({ session: past, log: null }).todos).toEqual(['還沒寫聯絡簿']);
    const draft = card({ session: past, log: { published: false } });
    expect(draft.todos).toEqual(['聯絡簿寫了，還沒發布']);
    expect(draft.actions.at(-1)?.label).toBe('改聯絡簿');
    expect(draft.logNote).toBeNull();
    const done = card({ session: past, log: { published: true } });
    expect(done.todos).toEqual([]);
    expect(done.logNote).toBe('已發布');
    expect(done.actions.at(-1)?.label).toBe('改聯絡簿');
    const unknown = card({ session: past, log: undefined });
    expect(unknown.todos).toEqual([]);
    expect(unknown.actions.at(-1)?.label).toBe('寫聯絡簿');
  });

  it('#2924 T1：日誌已發布卡片寫「已發布 · 通知了 N 位」；開聯絡簿的班不寫', () => {
    const past = s({ eventDate: YESTERDAY });
    expect(card({ session: past, log: { published: true, notifiedCount: 12 } }).logNote).toBe(
      '已發布 · 通知了 12 位',
    );
    expect(card({ session: past, log: { published: true, notifiedCount: 0 } }).logNote).toBe(
      '已發布 · 通知了 0 位',
    );
    expect(card({ session: past, log: null }).logNote).toBeNull();
    // 審核 L3：人數是 null（通知失敗）只寫已發布，不能變成「通知了 null 位」
    expect(card({ session: past, log: { published: true, notifiedCount: null } }).logNote).toBe(
      '已發布',
    );
    // 審核 L4：開聯絡簿的班（國小模式）不出日誌那句
    expect(
      card({
        session: s({ eventDate: YESTERDAY, usesContactBook: true }),
        log: { published: true, notifiedCount: 5 },
      }).logNote,
    ).toBeNull();
  });

  it('C9a 還沒上完不寫「日誌沒寫」，但給寫日誌（老師會先寫作業）', () => {
    const v = card({ session: s({ eventDate: '2027-03-08' }), log: null });
    expect(v.todos).toEqual([]);
    expect(v.actions.map((a) => a.label)).toEqual(['寫聯絡簿']);
  });

  it('代課進來的堂照樣給寫入鈕（前置 ①②）', () => {
    expect(
      card({ session: { ...book, isSubstitute: true } }).actions.some((a) => a.kind === 'book'),
    ).toBe(true);
  });
});

describe('C11／C11b 交出去、調走的那堂', () => {
  it('C11：out 且帶 handedTo 的那列；原因接在後面', () => {
    const rows = asideRows([handedOut({ reason: '病假' })], TODAY);
    expect(rows).toEqual([
      expect.objectContaining({
        kind: 'handed',
        time: '15:00–16:30',
        className: '國三數學 A 班',
        line: '交給游佩珊代課 · 病假',
      }),
    ]);
  });

  it('C11：A→B→C 舊的那列（沒有 handedTo）不列、別天不列、異動讀不到不列', () => {
    expect(asideRows([handedOut({ handedTo: null })], TODAY)).toEqual([]);
    expect(asideRows([handedOut()], YESTERDAY)).toEqual([]);
    expect(asideRows(null, TODAY)).toEqual([]);
  });

  it('C11b：原日期那天一列「調到 {日} {時}」、點了換到新日期；只取最新那筆調課', () => {
    const older = ch({
      id: 'r1',
      changeType: 'reschedule',
      fromDate: TODAY,
      fromStartTime: '19:00',
      fromEndTime: '20:30',
      sessionDate: '2027-03-08',
      sessionStartTime: '18:00',
      createdAt: '2027-03-01T00:00:00Z',
    });
    const rows = asideRows([older], TODAY);
    expect(rows[0]).toMatchObject({
      kind: 'moved',
      time: '19:00–20:30',
      line: '調到 3/8（一） 18:00',
      target: '2027-03-08',
    });
    // 後來又從 3/6 調回別天：3/5 那筆不是最新，不列
    const newer = ch({
      ...older,
      id: 'r2',
      fromDate: '2027-03-06',
      createdAt: '2027-03-02T00:00:00Z',
    });
    expect(asideRows([older, newer], TODAY)).toEqual([]);
  });

  it('C11b：改時間（同一天）不列；交出去的那堂不當我的', () => {
    expect(
      asideRows([ch({ changeType: 'reschedule', fromDate: TODAY, sessionDate: TODAY })], TODAY),
    ).toEqual([]);
    const moved = ch({
      sessionId: 'sx',
      changeType: 'reschedule',
      fromDate: TODAY,
      sessionDate: '2027-03-08',
    });
    expect(asideRows([moved, handedOut({ sessionDate: '2027-03-08' })], TODAY)).toEqual([]);
  });
});

describe('D 這週你的課務異動', () => {
  const W = ['2027-03-01', '2027-03-07'] as const;
  const rows = (list: TeacherSessionChange[]) =>
    changeRows(list, ...W).map((r) => `${r.label}｜${r.text}`);

  it('D3 同一堂多筆代進來（A→我、之後改原因／重派給我）只列一行', () => {
    const inRow = (id: string, at: string) =>
      ch({
        id,
        changeType: 'substitute',
        substituteDirection: 'in',
        originalTeacherName: '何靜宜',
        createdAt: at,
      });
    expect(rows([inRow('a', '2027-03-02T00:00:00Z'), inRow('b', '2027-03-03T00:00:00Z')])).toEqual([
      '代課｜3/5 19:00 國二數學 A 班 · 代何靜宜',
    ]);
  });

  it.each<[string, Partial<TeacherSessionChange>, string]>([
    [
      'D1 停課',
      { changeType: 'cancellation', reason: '颱風' },
      '停課｜3/5 19:00 國二數學 A 班 · 颱風',
    ],
    ['D2 恢復上課', { changeType: 'uncancel' }, '恢復上課｜3/5 19:00 國二數學 A 班'],
    [
      'D3 代課（我代別人）',
      { changeType: 'substitute', substituteDirection: 'in', originalTeacherName: '何靜宜' },
      '代課｜3/5 19:00 國二數學 A 班 · 代何靜宜',
    ],
    [
      'D4 交出去',
      { changeType: 'substitute', substituteDirection: 'out', handedTo: '游佩珊' },
      '請人代課｜3/5 19:00 國二數學 A 班 · 游佩珊',
    ],
    [
      'D5 調課',
      { changeType: 'reschedule', fromDate: '2027-03-03' },
      '調課｜國二數學 A 班 從 3/3 移到 3/5 19:00',
    ],
    [
      'D6 改時間',
      { changeType: 'time_change', fromStartTime: '18:00', fromEndTime: '19:30' },
      '改時間｜3/5 國二數學 A 班 · 18:00–19:30 → 19:00–20:30',
    ],
    [
      'D7 補課',
      { changeType: 'makeup', makeupForDate: '2027-02-26' },
      '補課｜3/5 19:00 國二數學 A 班 · 補 2/26',
    ],
    ['D8 加開', { changeType: 'creation' }, '加開｜3/5 19:00 國二數學 A 班'],
  ])('%s', (_n, over, text) => expect(rows([ch(over)])).toEqual([text]));

  it('同班別位老師之間（方向 null）不列；交出去沒有 handedTo 的舊列不列', () => {
    expect(rows([ch({ changeType: 'substitute' })])).toEqual([]);
    expect(rows([ch({ changeType: 'substitute', substituteDirection: 'out' })])).toEqual([]);
  });

  it('調出這週（新日期在週外、原日期在週內）也列；點了換到新日期；依日期排', () => {
    const out = changeRows(
      [
        ch({ id: 'b', changeType: 'cancellation', sessionDate: '2027-03-02' }),
        ch({
          id: 'a',
          changeType: 'reschedule',
          fromDate: '2027-03-04',
          sessionDate: '2027-03-08',
        }),
      ],
      ...W,
    );
    expect(out.map((r) => r.date)).toEqual(['2027-03-02', '2027-03-08']);
  });

  it('週外的不列', () => {
    expect(rows([ch({ sessionDate: '2027-03-09' })])).toEqual([]);
  });
});

describe('下一堂', () => {
  it('upcomingIn：今天之後第一堂沒停課的；C12 標題', () => {
    const list = [
      s({ sessionId: 'a', eventDate: '2027-03-08', startTime: '19:00' }),
      s({ sessionId: 'b', eventDate: '2027-03-06', startTime: '10:00', status: 'cancelled' }),
      s({ sessionId: 'c', eventDate: '2027-03-08', startTime: '09:00' }),
      s({ sessionId: 'd', eventDate: TODAY, startTime: '23:00' }),
    ];
    expect(upcomingIn(list, TODAY)?.sessionId).toBe('c');
    expect(upcomingCardTitle('2027-03-08')).toBe('下一堂 · 3/8（一）');
  });
});

// 易用性第 5 線（#2991）：色面下講誰點名；老師端只寫白話、不寫「依設定」（擁有者 12-11）
describe('rollLine', () => {
  it('行政負責 → 每堂由行政人員點名', () => {
    expect(rollLine(ctx({ teacherLed: false }), [s()])).toBe('每堂由行政人員點名。');
  });
  it('老師負責＋補點名期限 → 寫出天數；不限 → 只寫由你點名', () => {
    expect(rollLine(ctx({ retroDays: 3 }), [s()])).toBe('每堂由你點名，上課日後 3 天內可補。');
    expect(rollLine(ctx({ retroDays: 0 }), [s()])).toBe('每堂由你點名。');
  });
  it('設定還沒讀到、這週沒有課、或全是日到班（不逐堂點名）→ 不寫', () => {
    expect(rollLine(ctx({ teacherLed: null }), [s()])).toBeNull();
    expect(rollLine(ctx(), [])).toBeNull();
    expect(rollLine(ctx(), undefined)).toBeNull();
    expect(rollLine(ctx(), [s({ attendanceMode: 'daily_checkin' })])).toBeNull();
  });
});
