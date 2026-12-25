import type { ParentCatalogClass } from '@core/parent-applications.service';
import type { ParentInvoiceListResponse } from '@core/parent-billing.service';
import type { ChildDue, TodayArrival } from '@core/family-due.service';
import type { ParentScoreRecord } from '@core/parent-grades.service';
import type {
  ParentClassLog,
  ParentContactBookEntry,
  ParentSession,
  ParentSessionChange,
} from '@core/parent-sessions.service';
import {
  bookTag,
  canAskLeave,
  dayLabel,
  examRows,
  feeUnit,
  latestLogs,
  leaveQuery,
  lessonCount,
  payStrip,
  recommendations,
  shownSessions,
  siblingBill,
  siblingToday,
  slotsLabel,
  todayStatus,
} from './dashboard.util';

/**
 * 規格 kb/wiki/specs/parent/dashboard.md ③：每個狀態一列（數狀態與文案，不數 class）。
 * 今天 2026-10-22（週四）；時間一律台北分鐘數。
 */
const TODAY = '2026-10-22';
const at = (hhmm: string) => +hhmm.slice(0, 2) * 60 + +hhmm.slice(3, 5);

const ses = (date: string, over: Partial<ParentSession> = {}): ParentSession => ({
  sessionId: `s-${date}-${over.startTime ?? '17'}-${over.className ?? ''}`,
  date,
  startTime: '17:00:00',
  endTime: '19:00:00',
  status: 'scheduled',
  classId: 'c1',
  className: '國三數學',
  courseName: null,
  campusId: 'daily-1',
  campusName: '文山旗艦校',
  usesContactBook: false,
  campusPhone: '02-2930-1234',
  campusBusinessHours: null,
  classroomName: null,
  teacherName: '王老師',
  isSubstitute: false,
  originalTeacherName: null,
  examCount: 0,
  examNames: [],
  changes: [],
  attendance: null,
  ...over,
});
const change = (over: Partial<ParentSessionChange>): ParentSessionChange => ({
  changeType: 'cancellation',
  originalDate: null,
  originalStartTime: null,
  originalEndTime: null,
  newDate: null,
  newStartTime: null,
  newEndTime: null,
  reason: null,
  ...over,
});
const leave = { status: 'on_leave' as const, checkedInAt: null };
const present = { status: 'present' as const, checkedInAt: null };
const absent = { status: 'absent' as const, checkedInAt: null };
const cancelled = { changes: [change({ reason: '颱風停課' })] };

const DAILY = new Set(['daily-1']);
const arr = (time?: string): TodayArrival => ({ time, dailyCampusIds: DAILY });
/** 逐堂點名分校的堂 */
const per = (over: Partial<ParentSession> = {}) =>
  ses(TODAY, { campusId: 'per-1', campusName: '景美分校', campusPhone: '02-8663-0000', ...over });

const status = (
  sessions: ParentSession[] | null,
  arrival: TodayArrival | null,
  now: string,
  notEnrolled = false,
) => {
  const r = todayStatus({ sessions, arrival, notEnrolled, today: TODAY, nowMin: at(now) });
  const call = r.call ? `${r.call.lead}${r.call.campus} ${r.call.phone}` : '';
  return [r.title, `${r.sub}${call}`];
};

describe('dashboard.util', () => {
  it('dayLabel', () => {
    expect(dayLabel('2026-10-22')).toBe('10/22（四）');
  });

  describe('todayStatus（③A 色面）', () => {
    const nextWeek = ses('2026-10-27', { className: '國三英文' });
    it.each<
      [
        string,
        ParentSession[] | null,
        TodayArrival | null,
        string,
        boolean,
        [string | null, string],
      ]
    >([
      // 日到班
      [
        'A1 還沒到、還沒上課',
        [ses(TODAY)],
        arr(),
        '15:00',
        false,
        ['還沒到，17:00 有課。', '今天 19:00 下課。'],
      ],
      [
        'A2 課開始了、沒有到班紀錄 → 打給分校',
        [ses(TODAY)],
        arr(),
        '17:20',
        false,
        ['還沒到班。', '17:00 的課已經開始，還沒有到班紀錄。打給文山旗艦校 02-2930-1234'],
      ],
      [
        'A3 下課了、沒有到班紀錄',
        [ses(TODAY)],
        arr(),
        '19:30',
        false,
        ['今天沒有到班紀錄。', '今天的課 19:00 已經下課。有疑問打給文山旗艦校 02-2930-1234'],
      ],
      [
        'A3 剛好下課那一分鐘就算下課（#2756 二讀）',
        [ses(TODAY)],
        arr(),
        '19:00',
        false,
        ['今天沒有到班紀錄。', '今天的課 19:00 已經下課。有疑問打給文山旗艦校 02-2930-1234'],
      ],
      [
        'A4 到班了（上課中）',
        [ses(TODAY)],
        arr('16:41'),
        '17:30',
        false,
        ['16:41 到班了。', '今天 19:00 下課。'],
      ],
      [
        'A4 到班了（下課後）',
        [ses(TODAY)],
        arr('16:41'),
        '19:30',
        false,
        ['16:41 到班了。', '19:00 已經下課。'],
      ],
      [
        '#3227 沒有卡、紀錄寫出席',
        [ses(TODAY, { attendance: present })],
        arr(),
        '17:30',
        false,
        ['今天有到。', '今天 19:00 下課。'],
      ],
      [
        '#3227 有卡、課被記缺席 → 以紀錄為準，卡只說幾點到班',
        [ses(TODAY, { attendance: absent })],
        arr('16:41'),
        '17:30',
        false,
        ['17:00 的課點名：沒到。', '16:41 到班。有疑問打給文山旗艦校 02-2930-1234'],
      ],
      [
        'A5 全請假',
        [ses(TODAY, { attendance: leave })],
        arr(),
        '15:00',
        false,
        ['今天請假。', '已請假：17:00 國三數學'],
      ],
      [
        "A5' 部分請假 → 副行尾巴",
        [
          ses(TODAY, { attendance: leave }),
          ses(TODAY, { startTime: '19:10:00', endTime: '21:00:00', className: '國三英文' }),
        ],
        arr(),
        '15:00',
        false,
        ['還沒到，19:10 有課。', '今天 21:00 下課。17:00 國三數學已請假。'],
      ],
      [
        'A6 今天沒課 → 下一堂',
        [nextWeek],
        arr(),
        '15:00',
        false,
        ['今天沒有課。', '下一堂 10/27（二）17:00 國三英文'],
      ],
      [
        'A6 今天沒課但有打卡',
        [nextWeek],
        arr('14:05'),
        '15:00',
        false,
        ['今天沒有課 · 14:05 到班。', '下一堂 10/27（二）17:00 國三英文'],
      ],
      [
        "A6' 今天的課改到別天",
        [
          ses('2026-10-24', {
            startTime: '10:00:00',
            changes: [
              change({
                changeType: 'reschedule',
                originalDate: TODAY,
                originalStartTime: '17:00:00',
              }),
            ],
          }),
        ],
        arr(),
        '15:00',
        false,
        ['今天沒有課。', '17:00 的國三數學改到 10/24（六）10:00。'],
      ],
      [
        'A7 今天全停',
        [ses(TODAY, cancelled), nextWeek],
        arr(),
        '15:00',
        false,
        ['今天的課停了。', '國三數學停課：颱風停課。下一堂 10/27（二）17:00'],
      ],
      [
        'A7 停課後又恢復（以最後一筆為準）→ 不算停',
        [
          ses(TODAY, {
            changes: [change({ reason: '颱風停課' }), change({ changeType: 'uncancel' })],
          }),
        ],
        arr(),
        '15:00',
        false,
        ['還沒到，17:00 有課。', '今天 19:00 下課。'],
      ],
      // 逐堂點名
      ['A8a 還沒上課', [per()], arr(), '15:00', false, ['17:00 有課。', '今天 19:00 下課。']],
      [
        'A8b 上課中還沒點名',
        [per()],
        arr(),
        '17:30',
        false,
        ['17:00 的課還沒點名。', '今天 19:00 下課。'],
      ],
      [
        'A8b 下課了還沒點名',
        [per()],
        arr(),
        '19:30',
        false,
        ['17:00 的課還沒點名。', '老師還沒點名，有疑問打給景美分校 02-8663-0000'],
      ],
      [
        'A8b 剛好下課那一分鐘就算下課（#2756 二讀）',
        [per()],
        arr(),
        '19:00',
        false,
        ['17:00 的課還沒點名。', '老師還沒點名，有疑問打給景美分校 02-8663-0000'],
      ],
      [
        'A8c 兩堂都點過：講最後那堂（前一堂沒到、後一堂有到）',
        [
          per({ endTime: '18:00:00', attendance: absent }),
          per({ sessionId: 's2', startTime: '18:30:00', endTime: '20:00:00', attendance: present }),
        ],
        arr(),
        '19:00',
        false,
        ['18:30 的課點名：有到。', '今天 20:00 下課。'],
      ],
      [
        'A8d 兩堂都點過：講最後那堂（前一堂有到、後一堂沒到）',
        [
          per({ endTime: '18:00:00', attendance: present }),
          per({ sessionId: 's2', startTime: '18:30:00', endTime: '20:00:00', attendance: absent }),
        ],
        arr(),
        '19:00',
        false,
        ['18:30 的課點名：沒到。', '有疑問打給景美分校 02-8663-0000'],
      ],
      [
        'A8c 點名有到',
        [per({ attendance: present })],
        arr(),
        '17:30',
        false,
        ['17:00 的課點名：有到。', '今天 19:00 下課。'],
      ],
      [
        'A8d 點名沒到',
        [per({ attendance: absent })],
        arr(),
        '17:30',
        false,
        ['17:00 的課點名：沒到。', '有疑問打給景美分校 02-8663-0000'],
      ],
      ['A9 沒報名', [], arr(), '15:00', true, ['目前沒有報名的課。', '']],
      ['A10 課表讀不到', null, arr(), '15:00', false, [null, '今天的課沒有讀到。']],
      [
        'A11 到班讀不到',
        [ses(TODAY)],
        null,
        '17:20',
        false,
        ['17:00 有課。', '沒有讀到到班紀錄，可能是連線問題。'],
      ],
    ])('%s', (_name, sessions, arrival, now, notEnrolled, expected) => {
      expect(status(sessions, arrival, now, notEnrolled)).toEqual(expected);
    });

    it('A2 的「那堂」是最近一堂已經開始的，不是第一堂', () => {
      const two = [
        ses(TODAY, { startTime: '14:00:00', endTime: '16:00:00', className: '國三英文' }),
        ses(TODAY),
      ];
      expect(status(two, arr(), '17:10')[1]).toContain('17:00 的課已經開始');
    });

    it('A2 分校沒有電話 → 不寫「打給」', () => {
      expect(status([ses(TODAY, { campusPhone: null })], arr(), '17:20')[1]).toBe(
        '17:00 的課已經開始，還沒有到班紀錄。',
      );
    });
  });

  it('補登的卡（time null）算到班、寫「補登到班」不寫時刻（#3213）', () => {
    const arrival = { time: null, dailyCampusIds: new Set<string>() };
    expect(status([], arrival, '18:00')[0]).toBe('今天沒有課 · 補登到班。');
  });

  it('今天有課、只有人工標記（time null）：算到了，寫老師確認／補登，手足列也一樣（#3213）', () => {
    const arrival = (recordedByRole: 'admin' | 'teacher'): TodayArrival => ({
      time: null,
      recordedByRole,
      dailyCampusIds: new Set(['daily-1']),
    });
    expect(status([ses(TODAY)], arrival('teacher'), '18:00')[0]).toBe('老師確認到班了。');
    expect(status([ses(TODAY)], arrival('admin'), '18:00')[0]).toBe('補登到班了。');
    expect(siblingToday([ses(TODAY)], arrival('teacher'), TODAY, at('18:00'))).toBe('老師確認到班');
    // 課被記缺席：以紀錄為準（#3227），人工標記只在副行；記了出席照寫是誰標的
    const absentDay = [ses(TODAY, { attendance: absent })];
    expect(status(absentDay, arrival('teacher'), '17:30')).toEqual([
      '17:00 的課點名：沒到。',
      '老師確認到班。有疑問打給文山旗艦校 02-2930-1234',
    ]);
    expect(siblingToday(absentDay, arrival('teacher'), TODAY, at('17:30'))).toBe('17:00 點名沒到');
    const presentDay = [ses(TODAY, { attendance: present })];
    expect(status(presentDay, arrival('teacher'), '17:30')[0]).toBe('老師確認到班了。');
    expect(siblingToday(presentDay, arrival('teacher'), TODAY, at('17:30'))).toBe('老師確認到班');
  });

  describe('③B 今天的課', () => {
    it('今天有課顯示今天；否則接下來 3 天；再沒有就接下來 3 堂', () => {
      expect(shownSessions([ses(TODAY), ses('2026-10-23')], TODAY)).toEqual({
        today: true,
        rows: [ses(TODAY)],
      });
      expect(shownSessions([ses('2026-10-24'), ses('2026-10-30')], TODAY).rows).toHaveLength(1);
      expect(
        shownSessions(
          [ses('2026-10-28'), ses('2026-10-29'), ses('2026-10-30'), ses('2026-10-31')],
          TODAY,
        ).rows,
      ).toHaveLength(3);
    });

    it('N 堂：全停或全請假不寫', () => {
      expect(
        lessonCount([ses(TODAY), ses(TODAY, { startTime: '19:10:00' })], TODAY, at('15:00')),
      ).toBe(2);
      expect(lessonCount([ses(TODAY, cancelled)], TODAY, at('15:00'))).toBeNull();
      expect(lessonCount([ses(TODAY, { attendance: leave })], TODAY, at('15:00'))).toBeNull();
    });

    it('B8 列外請假：沒停、沒請假、還沒下課才有（今天或接下來的課，R5-4）', () => {
      expect(canAskLeave(ses(TODAY), TODAY, at('15:00'))).toBe(true);
      expect(canAskLeave(ses(TODAY), TODAY, at('17:30'))).toBe(true);
      expect(canAskLeave(ses(TODAY), TODAY, at('19:30'))).toBe(false);
      expect(canAskLeave(ses(TODAY, cancelled), TODAY, at('15:00'))).toBe(false);
      // 試聽不能請假（④）
      expect(canAskLeave({ ...ses(TODAY), trial: true }, TODAY, at('15:00'))).toBe(false);
      // 停課後又恢復（以最後一筆為準）：照常上課，要能請假（#2756 二讀）
      expect(
        canAskLeave(
          ses(TODAY, {
            changes: [change({ reason: '颱風停課' }), change({ changeType: 'uncancel' })],
          }),
          TODAY,
          at('15:00'),
        ),
      ).toBe(true);
      expect(canAskLeave(ses(TODAY, { attendance: leave }), TODAY, at('15:00'))).toBe(false);
      // R5-4：明天的課也能請假；明天停課、已請假的不給；過去的不給
      expect(canAskLeave(ses('2026-10-23'), TODAY, at('22:00'))).toBe(true);
      expect(canAskLeave(ses('2026-10-23', cancelled), TODAY, at('15:00'))).toBe(false);
      expect(canAskLeave(ses('2026-10-23', { attendance: leave }), TODAY, at('15:00'))).toBe(false);
      expect(canAskLeave(ses('2026-10-21'), TODAY, at('15:00'))).toBe(false);
      expect(leaveQuery(ses(TODAY))).toEqual({
        leave: 1,
        date: TODAY,
        start: '17:00',
        end: '19:00',
      });
    });

    it('B8 已開始而且出席就不給請假，按了一定被擋（#3271，規則同 #3239）', () => {
      // 已開始＋出席：送出會回 ALL_ATTENDED，所以不出鈕（開始那一分鐘就算開始，跟伺服器同邊界）
      expect(canAskLeave(ses(TODAY, { attendance: present }), TODAY, at('17:30'))).toBe(false);
      expect(canAskLeave(ses(TODAY, { attendance: present }), TODAY, at('17:00'))).toBe(false);
      // 還沒開始＋出席（下午刷了卡、晚上的課）：可以請
      expect(canAskLeave(ses(TODAY, { attendance: present }), TODAY, at('16:59'))).toBe(true);
      expect(canAskLeave(ses('2026-10-23', { attendance: present }), TODAY, at('17:30'))).toBe(
        true,
      );
      // 已開始＋缺席或沒有紀錄：可以補請
      expect(canAskLeave(ses(TODAY, { attendance: absent }), TODAY, at('17:30'))).toBe(true);
      expect(canAskLeave(ses(TODAY, { attendance: null }), TODAY, at('17:30'))).toBe(true);
    });
  });

  describe('payStrip（③C 待繳條）', () => {
    const meta = (over: Partial<ParentInvoiceListResponse['meta']>) =>
      ({
        total: 1,
        page: 1,
        pageSize: 50,
        totalDue: 4800,
        counts: { pending: 1, paid: 0, voided: 0 },
        overdueSince: null,
        nextDue: '2026-11-05',
        paymentInfo: [],
        contacts: [],
        ...over,
      }) as ParentInvoiceListResponse['meta'];

    it.each([
      ['C4 沒待繳', meta({ totalDue: 0 }), null],
      ['C1 還早', meta({}), { amount: 4800, due: '2026-11-05', tag: null, level: 'later' }],
      [
        'C2 3 天內到期',
        meta({ nextDue: '2026-10-25' }),
        {
          amount: 4800,
          due: '2026-10-25',
          tag: { tone: 'warn', label: '3 天後到期' },
          level: 'soon',
        },
      ],
      [
        'C1 4 天後到期：還沒到 3 天門檻，不標',
        meta({ nextDue: '2026-10-26' }),
        { amount: 4800, due: '2026-10-26', tag: null, level: 'later' },
      ],
      [
        'C2 今天到期',
        meta({ nextDue: TODAY }),
        { amount: 4800, due: TODAY, tag: { tone: 'warn', label: '今天到期' }, level: 'soon' },
      ],
      [
        'C3 逾期：不寫到期日',
        meta({
          overdueSince: '2026-10-12',
          nextDue: '2026-11-05',
          counts: { pending: 2, paid: 0, voided: 0 },
        }),
        {
          amount: 4800,
          due: null,
          tag: { tone: 'error', label: '最早一張逾期 10 天' },
          level: 'overdue',
        },
      ],
      [
        'C3 頁開過午夜：nextDue 已經是昨天也算逾期',
        meta({ nextDue: '2026-10-21', counts: { pending: 2, paid: 0, voided: 0 } }),
        {
          amount: 4800,
          due: null,
          tag: { tone: 'error', label: '最早一張逾期 1 天' },
          level: 'overdue',
        },
      ],
      [
        'C3 只有 1 張逾期：不寫「最早一張」（繳費頁重做 X1）',
        meta({ overdueSince: '2026-10-12', nextDue: null }),
        { amount: 4800, due: null, tag: { tone: 'error', label: '逾期 10 天' }, level: 'overdue' },
      ],
      [
        '伺服器先過午夜（overdueSince＝今天）：不算逾期、不出「逾期 0 天」',
        meta({ overdueSince: TODAY, nextDue: null }),
        { amount: 4800, due: TODAY, tag: { tone: 'warn', label: '今天到期' }, level: 'soon' },
      ],
    ])('%s', (_name, m, expected) => {
      expect(payStrip(m, TODAY)).toEqual(expected);
    });
  });

  describe('③D 其他孩子', () => {
    const t = (
      todays: ParentSession[] | null | undefined,
      arrival: TodayArrival | null | undefined,
      now: string,
    ) => siblingToday(todays, arrival, TODAY, at(now));

    it.each<
      [
        string,
        ParentSession[] | null | undefined,
        TodayArrival | null | undefined,
        string,
        string | null,
      ]
    >([
      ['還在讀 → null（畫骨架）', undefined, undefined, '15:00', null],
      ['課表讀不到', null, undefined, '15:00', '課表沒讀到'],
      ['沒有課', [], undefined, '15:00', '沒有課'],
      ['停課', [ses(TODAY, cancelled)], undefined, '15:00', '停課'],
      ['請假', [ses(TODAY, { attendance: leave })], undefined, '15:00', '請假'],
      ['還沒上課（到班還沒回來也能說）', [ses(TODAY)], undefined, '15:00', '17:00 有課'],
      ['課開始了、到班還沒回來 → 不先寫結論', [ses(TODAY)], undefined, '17:30', null],
      ['到班讀不到', [ses(TODAY)], null, '17:30', '到班沒讀到'],
      ['日到班：到了', [ses(TODAY)], arr('16:50'), '17:30', '16:50 到班'],
      ['日到班：沒有卡、記了出席', [ses(TODAY, { attendance: present })], arr(), '17:30', '有到'],
      [
        '日到班：有卡、被記缺席',
        [ses(TODAY, { attendance: absent })],
        arr('16:50'),
        '17:30',
        '17:00 點名沒到',
      ],
      ['日到班：還沒到班', [ses(TODAY)], arr(), '17:30', '還沒到班'],
      ['日到班：下課了沒紀錄', [ses(TODAY)], arr(), '19:30', '沒有到班紀錄'],
      ['逐堂：有到', [per({ attendance: present })], arr(), '17:30', '17:00 有到'],
      ['逐堂：沒到', [per({ attendance: absent })], arr(), '17:30', '17:00 點名沒到'],
      ['逐堂：還沒點名', [per()], arr(), '17:30', '17:00 還沒點名'],
    ])('%s', (_name, todays, arrival, now, expected) => {
      expect(t(todays, arrival, now)).toBe(expected);
    });

    it('帳單：沒有待繳／N 元待繳／逾期 N 天', () => {
      const due = (over: Partial<ChildDue>): ChildDue => ({
        id: 'k',
        name: '張允澤',
        totalDue: 0,
        pending: 0,
        overdueSince: null,
        nextDue: null,
        paymentInfo: [],
        contacts: [],
        ...over,
      });
      expect(siblingBill(due({}), TODAY)).toEqual({ text: '沒有待繳', overdue: false });
      expect(siblingBill(due({ totalDue: 3200 }), TODAY)).toEqual({
        text: '3,200 元待繳',
        overdue: false,
      });
      expect(siblingBill(due({ totalDue: 3200, overdueSince: '2026-10-15' }), TODAY)).toEqual({
        text: '3,200 元，逾期 7 天',
        overdue: true,
      });
    });
  });

  describe('③E 聯絡簿', () => {
    const log = (classId: string, logDate: string): ParentClassLog => ({
      id: `${classId}-${logDate}`,
      classId,
      className: classId,
      logDate,
      homework: '習作 p.12',
    });
    const entry = (over: Partial<ParentContactBookEntry> = {}): ParentContactBookEntry => ({
      id: 'e1',
      entryDate: '2026-10-21',
      content: '今天表現很好',
      lastEditedByName: null,
      updatedAt: '2026-10-21T10:00:00Z',
      signedAt: null,
      signedByName: null,
      editedAfterSign: false,
      ...over,
    });

    it('每班最新一篇＋個人聯絡簿最新一則，日期新到舊', () => {
      const cards = latestLogs(
        [log('數學', '2026-10-15'), log('數學', '2026-10-20'), log('英文', '2026-10-18')],
        [entry({ id: 'old', entryDate: '2026-10-10' }), entry()],
      );
      expect(cards.map((c) => `${c.kind}:${c.date}`)).toEqual([
        'book:2026-10-21',
        'log:2026-10-20',
        'log:2026-10-18',
      ]);
    });

    it('還沒簽收／簽收後改過／已簽收', () => {
      expect(bookTag(entry())).toEqual({ tone: 'warn', label: '還沒簽收' });
      expect(bookTag(entry({ signedAt: 'x', editedAfterSign: true }))).toEqual({
        tone: 'quiet',
        label: '有更新',
      });
      expect(bookTag(entry({ signedAt: 'x' }))).toBeNull();
    });
  });

  describe('examRows（③F）', () => {
    const score = (over: Partial<ParentScoreRecord> = {}): ParentScoreRecord => ({
      id: `sc-${over.examName ?? 'x'}`,
      type: 'academy',
      examName: '第三次小考',
      examDate: '2026-10-20',
      subjectName: '數學',
      className: '國三數學',
      createdAt: '2026-10-21T10:00:00Z',
      score: 80,
      totalScore: 100,
      status: 'scored',
      description: null,
      teacherName: null,
      recordedByName: null,
      ...over,
    });
    const rows = (scores: ParentScoreRecord[], sessions: ParentSession[] = []) =>
      examRows(scores, sessions, TODAY, at('15:00'));

    it('及格線照 isFailingScore：有 passScore 用它（70 分，及格線 75 → 不及格）', () => {
      const [r] = rows([score({ score: 70, passScore: 75 })]).rows;
      expect(r.tags).toEqual([{ tone: 'error', label: '不及格' }]);
      expect(r.passLine).toBe('及格 75 分');
      expect(rows([score({ score: 58, passScore: 50 })]).rows[0].tags).toEqual([]);
    });

    it('沒設及格線：總分 × 0.6', () => {
      expect(rows([score({ score: 40, totalScore: 80 })]).rows[0].passLine).toBe('及格 48 分');
    });

    it('滿分、缺考、補考不列', () => {
      const r = rows([
        score({ examName: 'a', score: 100 }),
        score({ examName: 'b', status: 'absent', score: null }),
        score({ examName: 'c', status: 'makeup' }),
      ]).rows;
      expect(r.map((x) => x.tags.map((t) => t.label).join())).toEqual(['缺考', '滿分']);
    });

    it('要考的排最前，「N 天後考」；停課那堂的考試不列', () => {
      const r = rows(
        [],
        [
          ses('2026-10-24', { examNames: ['期中考'] }),
          ses('2026-10-23', { examNames: ['單字考'], ...cancelled }),
        ],
      ).rows;
      expect(r.map((x) => `${x.title}|${x.tags[0].label}`)).toEqual(['國三數學 · 期中考|2 天後考']);
    });

    it('今天考、已經有成績 → 只出成績那列', () => {
      const r = rows(
        [score({ examName: '單字考', examDate: TODAY })],
        [ses(TODAY, { examNames: ['單字考'] })],
      ).rows;
      expect(r).toHaveLength(1);
      expect(r[0].score).toBe(80);
    });

    it('最多 3 列，有不及格時至少留 1 列給它；其餘算「還有 N 場」', () => {
      const upcoming = ['a', 'b', 'c'].map((n, i) =>
        ses(`2026-10-2${3 + i}`, { examNames: [n], sessionId: n }),
      );
      const r = rows([score({ score: 40 })], upcoming);
      expect(r.rows).toHaveLength(3);
      expect(r.rows[2].tags[0].label).toBe('不及格');
      expect(r.more).toBe(1);
    });
  });

  describe('③G 推薦', () => {
    const cls = (over: Partial<ParentCatalogClass>): ParentCatalogClass =>
      ({
        classId: 'x',
        className: '國三理化',
        enrolled: false,
        matchesGrade: true,
        remainingSeats: 3,
        slots: [{ weekday: 3, startTime: '18:00:00', endTime: '20:00:00' }],
        ...over,
      }) as ParentCatalogClass;

    it('只推同年級、沒報、有時段、有名額；同年級沒有就不推', () => {
      expect(
        recommendations([
          cls({ classId: 'ok' }),
          cls({ classId: 'other-grade', matchesGrade: false }),
          cls({ classId: 'enrolled', enrolled: true }),
          cls({ classId: 'full', remainingSeats: 0 }),
          cls({ classId: 'no-slot', slots: [] }),
        ]).map((c) => c.classId),
      ).toEqual(['ok']);
      expect(recommendations([cls({ matchesGrade: false })])).toEqual([]);
      expect(slotsLabel(cls({}))).toBe('週三 18:00–20:00');
    });
  });
});

// #2945：家長端三頁（首頁推薦、報名申請、加選）共用的費用單位；堂數包寫幾堂，同公開頁
describe('feeUnit', () => {
  it('月繳「月」、期繳「期」、堂數包「12 堂」', () => {
    expect(feeUnit({ billingMode: 'monthly', sessionCount: null })).toBe('月');
    expect(feeUnit({ billingMode: 'period', sessionCount: null })).toBe('期');
    expect(feeUnit({ billingMode: 'session_pack', sessionCount: 12 })).toBe('12 堂');
  });
});
