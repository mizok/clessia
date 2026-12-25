import type { ChangeLogEntry } from '@core/sessions.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cancelReason,
  CoreGate,
  changeSummary,
  dailySentence,
  leaveSummary,
  missingReason,
  missingText,
  monthDayWeek,
  nextSessionWindow,
  nowLineIndex,
  pendingAttendanceQuery,
  perSessionSentence,
  rosterLine,
  rowState,
  sessionSubline,
  todoCleared,
  todoTail,
  type SessionLike,
} from './dashboard.util';

/**
 * `pendingAttendanceQuery` 是未點名課堂卡片的**唯一**篩選定義來源——
 * 儀表板算數字用它，卡片連到課堂管理頁時的 `queryParams` 也用它
 * （見 kb/wiki/architecture/admin-todo-alerts.md 的 P1-6）。
 *
 * 「已結束」的判斷本身（跨午夜、沒有結束時間、停課排除……）現在活在後端
 * `hasSessionEndedByNow` / `endedOnly` 裡，這裡不重複測那些情境——
 * 這支函式只負責組出正確的查詢參數，不做任何判斷。
 */
describe('pendingAttendanceQuery', () => {
  const NOON = '2026-08-29';

  it('dateFrom 是回溯天數之前，dateTo 是今天', () => {
    expect(pendingAttendanceQuery(NOON, 7)).toEqual({
      dateFrom: '2026-08-22',
      dateTo: '2026-08-29',
      attendanceTaken: false,
      endedOnly: true,
      statuses: ['scheduled', 'completed'],
    });
  });

  it('回溯天數變了，dateFrom 跟著變，dateTo 不變', () => {
    expect(pendingAttendanceQuery(NOON, 3).dateFrom).toBe('2026-08-26');
    expect(pendingAttendanceQuery(NOON, 3).dateTo).toBe('2026-08-29');
  });

  // 這條是陷阱：如果有人把 dateTo 改回「昨天」（回到拆兩段查以前的寫法），
  // 這條會紅——證明測試真的在盯著這個值，不是巧合通過
  it('dateTo 是今天，不是昨天 —— endedOnly 已經排除今天還沒上完的課', () => {
    expect(pendingAttendanceQuery(NOON, 7).dateTo).not.toBe('2026-08-28');
  });

  it('attendanceTaken 與 endedOnly 永遠是這兩個值', () => {
    const result = pendingAttendanceQuery(NOON, 7);
    expect(result.attendanceTaken).toBe(false);
    expect(result.endedOnly).toBe(true);
  });

  // #456：這裡明著送 statuses，就是為了不吃 `GET /api/attendance/sessions` 的
  // API 預設。**這條的意義不在於值是什麼，在於值是從這裡來的** ——
  // 有人把它刪掉、想「反正 API 預設一樣」，卡片就又回到靠巧合相等。
  it('statuses 明著送，不留給 API 預設決定', () => {
    expect(pendingAttendanceQuery(NOON, 7).statuses).toEqual(['scheduled', 'completed']);
  });

  // 陷阱：停課不該進「未點名」——它不會發生，後端也不替它補建出勤事件。
  // 有人為了「看得比較全」把 cancelled 加進來，這條會紅。
  it('陷阱：statuses 不含 cancelled', () => {
    expect(pendingAttendanceQuery(NOON, 7).statuses).not.toContain('cancelled');
  });
});

describe('missingReason', () => {
  const first = { startTime: '15:30', className: '國三數學' };
  const sessions = [
    { startTime: '15:30', endTime: '17:00', className: '國三數學', status: 'scheduled' },
  ];
  const at = (h: number, m: number) => h * 60 + m;

  it('還沒到上課時間 → 不算該到沒到', () => {
    expect(missingReason(first, sessions, at(15, 29))).toBeNull();
  });

  it('剛好開始 → 上課 0 分鐘', () => {
    expect(missingReason(first, sessions, at(15, 30))).toEqual({ kind: 'started', minutes: 0 });
  });

  it('上到一半 → 上課 N 分鐘', () => {
    expect(missingReason(first, sessions, at(16, 10))).toEqual({ kind: 'started', minutes: 40 });
  });

  it('下課時間到就是已下課', () => {
    expect(missingReason(first, sessions, at(17, 0))).toEqual({ kind: 'ended' });
  });

  it('停課的堂不算', () => {
    expect(missingReason(first, [{ ...sessions[0], status: 'cancelled' }], at(16, 0))).toBeNull();
  });

  it('沒有第一堂 → 不算', () => {
    expect(missingReason(null, sessions, at(16, 0))).toBeNull();
  });

  it('對不到課表時用開始時間判斷', () => {
    expect(missingReason(first, [], at(16, 0))).toEqual({ kind: 'started', minutes: 30 });
  });
});

describe('missingText', () => {
  it('短句', () => {
    expect(missingText({ kind: 'ended' })).toBe('已下課，今天沒掃碼');
    expect(missingText({ kind: 'started', minutes: 40 })).toBe('上課 40 分鐘了，還沒掃碼');
    expect(missingText({ kind: 'started', minutes: 75 })).toBe('上課 1 小時 15 分了，還沒掃碼');
    expect(missingText({ kind: 'started', minutes: 120 })).toBe('上課 2 小時了，還沒掃碼');
  });
});

/** #2735 R4-2：到班名冊與逐堂課表的「現在」線同一支 */
describe('nowLineIndex', () => {
  const at = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  };

  it('插在第一個還沒開始的前面', () => {
    expect(nowLineIndex(['08:00', '13:00', '17:00'], at('10:10'))).toBe(1);
  });

  it('全部還沒開始＝第一項前；全部開始了＝-1（不畫）', () => {
    expect(nowLineIndex(['08:00', '13:00'], at('07:00'))).toBe(0);
    expect(nowLineIndex(['08:00', '13:00'], at('18:00'))).toBe(-1);
  });

  it('剛好開始的不算還沒開始；沒時間的跳過；吃 HH:mm:ss', () => {
    expect(nowLineIndex(['10:10', '11:00:00'], at('10:10'))).toBe(1);
    expect(nowLineIndex([null, '', '13:00'], at('10:10'))).toBe(2);
  });
});

// ── 規格 ③A：色面句判斷順序表，一個狀態一條 ──────────────────────────────
const D = '2026-12-03';
const at = (hhmm: string) => new Date(`${D}T${hhmm}:00`);
const s = (start: string, end: string, over: Partial<SessionLike> = {}): SessionLike => ({
  status: 'scheduled',
  takenAt: null,
  eventDate: D,
  startTime: start,
  endTime: end,
  className: `${start} 班`,
  ...over,
});
const taken = { takenAt: `${D}T08:00:00Z` };
const cancelled = { status: 'cancelled' };

describe('perSessionSentence（逐堂 M2）', () => {
  it.each<[string, SessionLike[], string, string]>([
    ['AD2／AP5 沒排課', [], '15:00', '今天沒有排課。'],
    ['AD3 一堂停課', [s('16:00', '17:30', cancelled)], '15:00', '今天的課停了。'],
    [
      'AD3 全停多堂',
      [s('16:00', '17:30', cancelled), s('18:00', '19:30', cancelled)],
      '15:00',
      '今天的 2 堂課都停了。',
    ],
    [
      'AP1 上完沒點（停課數接在 S 後）',
      [s('13:00', '14:30'), s('16:00', '17:30', cancelled)],
      '15:00',
      '今天 2 堂課（1 堂停課），其中 1 堂上完了還沒點名。',
    ],
    ['AP4 全點完（含提早點）', [s('16:00', '17:30', taken)], '15:00', '今天 1 堂課，全部點完了。'],
    [
      'AP2a 已有上完的、有正在上',
      [s('13:00', '14:30', taken), s('14:40', '16:00')],
      '15:00',
      '今天 2 堂課，上完的都點了；14:40 14:40 班正在上。',
    ],
    [
      'AP2b 還沒有任何一堂上完（T7-1）',
      [s('14:40', '16:00'), s('17:00', '18:30')],
      '15:00',
      '今天 2 堂課，14:40 14:40 班正在上。',
    ],
    [
      'AP2 同時兩堂：等 n 堂',
      [s('14:40', '16:00'), s('14:40', '16:30')],
      '15:00',
      '今天 2 堂課，14:40 14:40 班等 2 堂正在上。',
    ],
    [
      "AP3' 都還沒開始",
      [s('17:00', '18:30'), s('16:00', '17:30')],
      '15:00',
      '今天 2 堂課，第一堂 16:00 16:00 班。',
    ],
    // 判斷順序（審核席 #2761 #1–2）：有上完沒點的，先講它，不管其他堂正在上、還沒上或提早點完
    [
      'AP1 先於 AP2：上完沒點＋正在上',
      [s('13:00', '14:30'), s('14:40', '16:00')],
      '15:00',
      '今天 2 堂課，其中 1 堂上完了還沒點名。',
    ],
    [
      'AP1 先於 AP3：上完沒點＋還沒上',
      [s('13:00', '14:30'), s('16:00', '17:30')],
      '15:00',
      '今天 2 堂課，其中 1 堂上完了還沒點名。',
    ],
    [
      'AP1 先於 AP4：上完沒點＋其他都提早點完',
      [s('13:00', '14:30'), s('16:00', '17:30', taken)],
      '15:00',
      '今天 2 堂課，其中 1 堂上完了還沒點名。',
    ],
    [
      'AP3 上完都點了、下一堂',
      [s('13:00', '14:30', taken), s('16:00', '17:30')],
      '15:00',
      '今天 2 堂課，上完的都點了；下一堂 16:00 16:00 班。',
    ],
  ])('%s', (_name, sessions, now, sentence) => {
    expect(perSessionSentence(sessions, at(now))).toBe(sentence);
  });

  it('「正在上」不算已點的：正在上的那堂點了，就不是 AP2', () => {
    expect(perSessionSentence([s('14:40', '16:00', taken), s('17:00', '18:30')], at('15:00'))).toBe(
      '今天 2 堂課，上完的都點了；下一堂 17:00 17:00 班。',
    );
  });
});

describe('dailySentence（日到班 M1）', () => {
  const one = [s('16:00', '17:30')];
  it.each<[string, SessionLike[], Parameters<typeof dailySentence>[1], string]>([
    ['AD2', [], { roster: 0, expected: 0, arrived: 0, onLeave: 0 }, '今天沒有排課。'],
    [
      'AD3',
      [s('16:00', '17:30', cancelled)],
      { roster: 3, expected: 3, arrived: 0, onLeave: 0 },
      '今天的課停了。',
    ],
    [
      'AD4 名冊 0 人',
      one,
      { roster: 0, expected: 0, arrived: 0, onLeave: 0 },
      '今天 1 堂課，沒有該到的學生。',
    ],
    [
      'AD5 全請假',
      one,
      { roster: 2, expected: 0, arrived: 0, onLeave: 2 },
      '今天 1 堂課，名單上的 2 位都請假了。',
    ],
    [
      'AD1a 還沒有人到',
      one,
      { roster: 5, expected: 5, arrived: 0, onLeave: 0 },
      '今天 1 堂課，5 位該到，還沒有人到。',
    ],
    [
      'AD1',
      one,
      { roster: 6, expected: 5, arrived: 2, onLeave: 1 },
      '今天 1 堂課，5 位該到，到了 2 位。',
    ],
  ])('%s', (_n, sessions, counts, sentence) => {
    expect(dailySentence(sessions, counts)).toBe(sentence);
  });
});

describe('rowState（課表列，#2736 同一判準）', () => {
  it.each<[string, SessionLike, string]>([
    ['還沒上', s('16:00', '17:30'), 'not_yet'],
    ['正在上', s('14:40', '16:00'), 'live'],
    ['未點名＝上完了沒點', s('13:00', '14:30'), 'overdue'],
    ['已點名（含提早點）', s('16:00', '17:30', taken), 'done'],
    ['停課優先於一切', s('13:00', '14:30', { ...cancelled, ...taken }), 'cancelled'],
  ])('%s', (_n, session, state) => {
    expect(rowState(session, at('15:00'))).toBe(state);
  });
});

describe('rosterLine（D-D3／D-D4／D-D7）', () => {
  it('有該到沒到 → null（主段是列）', () => {
    expect(rosterLine(['missing', 'not_yet'])).toBeNull();
  });
  it('D-D3 有人還沒到時間', () => {
    expect(rosterLine(['arrived', 'not_yet'])).toEqual({
      title: '現在沒有該到沒到的人',
      sub: '課開始後還沒掃碼的學生會出現在這裡',
    });
  });
  it('試聽生還沒人確認 → 不說都到了（#3230）', () => {
    expect(rosterLine(['arrived', 'unconfirmed'])).toEqual({
      title: '現在沒有該到沒到的人',
      sub: '試聽的學生有沒有來，還沒有人確認',
    });
    expect(rosterLine(['missing', 'unconfirmed'])).toBeNull();
  });
  it('D-D4 都到了', () => expect(rosterLine(['arrived'])).toEqual({ title: '今天該到的都到了' }));
  it('D-D4 都到了、其他請假', () =>
    expect(rosterLine(['arrived', 'on_leave'])).toEqual({ title: '今天該到的都到了，其他請假' }));
  it('D-D7 全請假／名冊空 → 不畫', () => {
    expect(rosterLine(['on_leave'])).toBeNull();
    expect(rosterLine([])).toBeNull();
  });
});

describe('todoTail（③C 尾句）', () => {
  // #3073：全 0 改畫「沒有待處理的事」那一塊（todoCleared），尾句不畫
  it('全 0：沒有尾句、算清空', () => {
    const all0 = [
      { key: 'untaken', value: 0 },
      { key: 'unbilled', value: 0 },
      { key: 'overdue', value: 0 },
    ] as const;
    expect(todoTail(all0)).toBeNull();
    expect(todoCleared(all0)).toBe(true);
  });
  it('清空：要全部讀到 0；讀取中、讀不到、還有非 0、看不到任何項目都不算', () => {
    expect(todoCleared([{ value: 0 }, { value: null }])).toBe(false);
    expect(todoCleared([{ value: 0 }, { value: 'error' }])).toBe(false);
    expect(todoCleared([{ value: 0 }, { value: 2 }])).toBe(false);
    expect(todoCleared([])).toBe(false);
  });
  it('一列非 0、一列是 0：尾句照寫那句 0 的', () => {
    expect(
      todoTail([
        { key: 'untaken', value: 3 },
        { key: 'overdue', value: 0 },
      ]),
    ).toBe('沒有逾期帳單。');
  });
  it('逾期 0、待開單非 0（B2）：明示「沒有逾期帳單。」', () => {
    expect(
      todoTail([
        { key: 'unbilled', value: 1 },
        { key: 'overdue', value: 0 },
      ]),
    ).toBe('沒有逾期帳單。');
  });
  it('讀不到的不入句', () => {
    expect(
      todoTail([
        { key: 'unbilled', value: 'error' },
        { key: 'overdue', value: 0 },
      ]),
    ).toBe('沒有逾期帳單。');
    expect(todoTail([{ key: 'overdue', value: 'error' }])).toBeNull();
  });
  it('還有項目讀取中：等全部有結果才畫', () => {
    expect(
      todoTail([
        { key: 'untaken', value: null },
        { key: 'overdue', value: 0 },
      ]),
    ).toBeNull();
  });
});

describe('摺疊列摘要', () => {
  it('E2：一位「名 · k 筆」、多位「名 等 n 位 · k 筆」、k 用 meta.total', () => {
    expect(leaveSummary(['王小明'], 1)).toBe('王小明 · 1 筆');
    expect(leaveSummary(['王小明', '林小華', '王小明'], 40)).toBe('王小明 等 2 位 · 40 筆');
    expect(leaveSummary([], 0)).toBe('沒有人請假');
  });

  const change = (over: Partial<ChangeLogEntry>): ChangeLogEntry => ({
    id: 'x',
    sessionId: 's1',
    changeType: 'cancellation',
    summary: '',
    sessionDate: D,
    className: '班',
    reason: null,
    createdByName: null,
    createdAt: `${D}T01:00:00Z`,
    isBatch: false,
    batchId: null,
    ...over,
  });

  it('E3：依種類的堂數（meta.typeRows），順序照 CHANGE_TYPE_LABELS；0 堂不寫', () => {
    expect(changeSummary({ cancellation: 2, substitute: 1, reschedule: 0 })).toBe(
      '代課 1 堂、停課 2 堂',
    );
  });

  it('D-D5 停課原因：同一堂取最新一筆停課（API 是 created_at desc，#2749）', () => {
    const entries = [
      change({ id: 'new', reason: '颱風' }),
      change({ id: 'mid', changeType: 'uncancel' }),
      change({ id: 'old', reason: '老師病假' }),
    ];
    expect(cancelReason(entries, 's1')).toBe('颱風');
    expect(cancelReason(entries, 's2')).toBeNull();
  });
});

describe('其他組字', () => {
  it('小字：課程 · 老師 · 代課，缺的跳過', () => {
    expect(sessionSubline({ courseName: '數學', teacherName: '王老師', isSubstitute: true })).toBe(
      '數學 · 王老師 · 代課',
    );
    expect(sessionSubline({ courseName: null, teacherName: null, isSubstitute: true })).toBe(
      '代課',
    );
    expect(sessionSubline({ courseName: null, teacherName: null, isSubstitute: false })).toBe('');
  });
  it('下一堂窗：明天起 14 天', () => {
    expect(nextSessionWindow('2026-12-31')).toEqual({
      dateFrom: '2027-01-01',
      dateTo: '2027-01-14',
    });
  });
  it('M/D（週）', () => expect(monthDayWeek('2026-12-05')).toBe('12/5（六）'));
});

describe('CoreGate（核心請求等齊才一起畫）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const make = () => {
    const batches: number[] = [];
    const log: string[] = [];
    const g = new CoreGate(new Set(['a', 'b']), 400, (fn) => {
      batches.push(log.length);
      fn();
    });
    g.begin('c1');
    return { g, log, batches };
  };

  it('核心沒到齊前一支都不畫；到齊的那一刻一起畫（同一批）', () => {
    const { g, log, batches } = make();
    g.deliver('a', () => log.push('a'));
    expect(log).toEqual([]);
    g.deliver('b', () => log.push('b'));
    expect(log).toEqual(['a', 'b']);
    expect(batches).toHaveLength(1);
  });

  it('超過 400ms 先畫已到的；晚到的直接補、不再等', () => {
    const { g, log } = make();
    g.deliver('a', () => log.push('a'));
    vi.advanceTimersByTime(399);
    expect(log).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(log).toEqual(['a']);
    g.deliver('b', () => log.push('b'));
    expect(log).toEqual(['a', 'b']);
  });

  it('require 追加的也要等；換分校清掉追加', () => {
    const { g, log } = make();
    g.deliver('a', () => log.push('a'));
    g.require('c');
    g.deliver('b', () => log.push('b'));
    expect(log).toEqual([]);
    g.deliver('c', () => log.push('c'));
    expect(log).toEqual(['a', 'b', 'c']);
    g.begin('c2');
    g.require('c');
    g.begin('c3');
    g.deliver('a', () => log.push('a'));
    g.deliver('b', () => log.push('b'));
    expect(log).toHaveLength(5);
  });

  it('destroy 要清計時器：離開頁後 400ms 不得再 flush', () => {
    const { g, log } = make();
    g.deliver('a', () => log.push('a'));
    g.destroy();
    vi.advanceTimersByTime(1000);
    expect(log).toEqual([]);
  });

  it('開了之後安靜重讀直接交；換分校重新關起來', () => {
    const { g, log } = make();
    g.deliver('a', () => log.push('a1'));
    g.deliver('b', () => log.push('b1'));
    g.deliver('a', () => log.push('a2'));
    expect(log).toEqual(['a1', 'b1', 'a2']);
    g.begin('c2');
    g.deliver('a', () => log.push('a3'));
    expect(log).toHaveLength(3);
  });
});
