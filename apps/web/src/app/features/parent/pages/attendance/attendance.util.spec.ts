import type { ParentAttendanceDayRow, ParentCheckinCard } from '@core/parent-attendance.service';
import type { ParentSession } from '@core/parent-sessions.service';
import {
  ATTENDANCE_STATUS_TONE,
  arrivalLine,
  buildDays,
  earliestCheckins,
  heroLine,
  modeLine,
  rowStatus,
  sessionChipLabel,
} from './attendance.util';

const record = (overrides: Partial<ParentAttendanceDayRow> = {}): ParentAttendanceDayRow => ({
  id: 'r1',
  sessionId: 'r1',
  eventId: 'e1',
  eventDate: '2026-09-01',
  startTime: '09:00',
  endTime: '10:00',
  campusId: 'daily',
  campusName: '台北校',
  className: '數學班',
  sessionStatus: 'scheduled',
  status: 'present',
  note: null,
  leaveSubmittedBy: null,
  leaveReason: null,
  derived: null,
  trial: false,
  teacherName: null,
  classroomName: null,
  ...overrides,
});

/** 還沒有出勤紀錄的堂（`record()` 預設是出席） */
const blank = (over: Partial<ParentAttendanceDayRow> = {}) => record({ status: null, ...over });

const card = (
  time: string | null,
  date = '2026-09-01',
  campusId: string | null = 'daily',
  campusName: string | null = '台北校',
  recordedByRole: ParentCheckinCard['recordedByRole'] = time === null ? 'admin' : null,
): ParentCheckinCard => ({ date, time, campusId, campusName, recordedByRole });

describe('attendance.util', () => {
  const DAILY = new Set(['daily']);

  it('補登的卡（time null）寫「補登到班」、不寫時刻（#3213）', () => {
    expect(arrivalLine([record()], [card(null)], DAILY, false)?.text).toBe('補登到班');
    expect(arrivalLine([record()], [card(null)], DAILY, false, true)?.text).toBe('台北校補登到班');
    const teacher = card(null, '2026-09-01', 'daily', '台北校', 'teacher');
    expect(arrivalLine([record()], [teacher], DAILY, false)?.text).toBe('老師確認到班');
    expect(earliestCheckins([card(null), card('16:42')]).get('2026-09-01')?.time).toBe('16:42');
    expect(earliestCheckins([card(null), teacher]).get('2026-09-01')).toBe(teacher);
  });

  describe('arrivalLine（設計稿 §1 四種字）', () => {
    it('有刷卡 → HH:mm 到班', () => {
      expect(arrivalLine([blank()], [card('16:42')], DAILY, false)).toEqual({
        text: '16:42 到班',
        missing: false,
      });
    });

    it('沒刷卡：全是請假或停課 → 這天不用到；今天 → 還沒到班；過去 → 沒有到班紀錄', () => {
      const off = [blank({ status: 'on_leave' }), blank({ sessionStatus: 'cancelled' })];
      expect(arrivalLine(off, [], DAILY, false)?.text).toBe('這天不用到');
      expect(arrivalLine([blank({ derived: 'suspended' })], [], DAILY, false)?.text).toBe(
        '這天不用到',
      );
      expect(arrivalLine([blank()], [], DAILY, true)).toEqual({
        text: '還沒到班',
        missing: true,
      });
      expect(arrivalLine([blank()], [], DAILY, false)?.text).toBe('沒有到班紀錄');
    });

    it('沒刷卡、紀錄寫出席 → 有到（#3227）', () => {
      expect(arrivalLine([record({ status: 'present' })], [], DAILY, false)).toEqual({
        text: '有到',
        missing: false,
      });
      // 停課那堂的紀錄不算
      const off = record({ status: 'present', sessionStatus: 'cancelled' });
      expect(arrivalLine([off], [], DAILY, false)?.text).toBe('這天不用到');
    });

    it('兩堂只請了一堂、沒刷卡 → 不是「這天不用到」（另一堂要到）', () => {
      const half = [blank({ status: 'on_leave' }), blank({ id: 'r2' })];
      expect(arrivalLine(half, [], DAILY, false)?.text).toBe('沒有到班紀錄');
    });

    it('當天的課全在隨堂點名分校 → 不畫（就算有刷卡）；有一堂在日到班分校就畫', () => {
      const session = blank({ campusId: 'per-session' });
      expect(arrivalLine([session], [card('16:42')], DAILY, false)).toBeNull();
      expect(arrivalLine([session, blank()], [], DAILY, false)?.text).toBe('沒有到班紀錄');
      expect(arrivalLine([blank({ campusId: null })], [card('16:42')], DAILY, false)).toBeNull();
    });
  });

  // #2863 甲：跨校的孩子 —— 只算蓋得到這天日到班那校課的卡、寫是哪一校
  describe('arrivalLine —— 跨校（#2863）', () => {
    it('別校的卡不算這校到班；跨校時寫哪一校；沒指名分校的卡蓋得到', () => {
      expect(
        arrivalLine([blank()], [card('16:42', undefined, 'other', '景美')], DAILY, false)?.text,
      ).toBe('沒有到班紀錄');
      expect(
        arrivalLine([blank()], [card('16:42', undefined, 'daily', '文山')], DAILY, false, true)
          ?.text,
      ).toBe('16:42 文山到班');
      expect(
        arrivalLine([blank()], [card('16:42', undefined, null, null)], DAILY, false, true)?.text,
      ).toBe('16:42 到班');
    });
  });

  // #2863 審核 U5：跨校那天兩張卡，色面句要寫先刷的那次（卡依什麼順序回來都一樣）
  it('earliestCheckins：同一天兩張卡取早的', () => {
    const map = earliestCheckins([
      card('18:10', '2026-12-07', 'b', '景美'),
      card('15:45', '2026-12-07', 'daily', '文山'),
      card('09:00', '2026-12-06'),
    ]);
    expect(map.get('2026-12-07')?.time).toBe('15:45');
    expect(map.get('2026-12-06')?.time).toBe('09:00');
  });

  describe('modeLine（#2863 說明句依分校分寫）', () => {
    const both = [
      { id: 'a', name: '文山', mode: 'daily_checkin' as const },
      { id: 'b', name: '景美', mode: 'per_session' as const },
    ];
    it('一校照舊一句；跨校每校寫它的點名方式；全隨堂不寫', () => {
      expect(modeLine([{ id: 'a', name: '文山', mode: 'daily_checkin' }], 'teacher')).toBe(
        '日到班：刷卡一次，當天沒請假的課都算到了。',
      );
      expect(modeLine(both, 'teacher')).toBe(
        '文山日到班：刷卡一次，當天在這校沒請假的課都算到了。景美隨堂點名：每堂由老師點名。',
      );
      expect(modeLine([{ id: 'b', name: '景美', mode: 'per_session' }], 'teacher')).toBe('');
    });

    // #2924 第五輪 T6：機構「誰負責點名」是行政時，老師端寫「由行政人員點名」，家長端不能說老師會點
    it('機構由行政負責點名：隨堂分校寫「每堂由行政人員點名」', () => {
      expect(modeLine(both, 'admin')).toBe(
        '文山日到班：刷卡一次，當天在這校沒請假的課都算到了。景美隨堂點名：每堂由行政人員點名。',
      );
    });
  });

  describe('buildDays（一天一章）', () => {
    it('期間內每一天新到舊；沒課的日子 records 空、不畫到班行；當天照上課時間排', () => {
      const days = buildDays(
        [
          record({ id: 'b', eventDate: '2026-10-21', startTime: '18:00' }),
          record({ id: 'a', eventDate: '2026-10-21', startTime: '16:00' }),
        ],
        [card('15:50', '2026-10-21')],
        DAILY,
        '2026-10-20',
        '2026-10-22',
        '2026-10-22',
      );

      expect(days.map((d) => [d.date, d.md, d.weekday, d.isToday])).toEqual([
        ['2026-10-22', '10/22', '四', true],
        ['2026-10-21', '10/21', '三', false],
        ['2026-10-20', '10/20', '二', false],
      ]);
      expect(days[1]!.records.map((r) => r.id)).toEqual(['a', 'b']);
      expect(days[1]!.arrival?.text).toBe('15:50 到班');
      expect(days[0]!.arrival).toBeNull();
    });
  });

  describe('沒課的日子有打卡（#2710）', () => {
    it('無課日有打卡 → arrival 寫「HH:MM 到班」；沒打卡仍是 null；列數不變', () => {
      const days = buildDays(
        [],
        [card('14:05', '2026-10-21')],
        DAILY,
        '2026-10-20',
        '2026-10-22',
        '2026-10-22',
      );
      expect(days).toHaveLength(3);
      expect(days.find((d) => d.date === '2026-10-21')?.arrival).toEqual({
        text: '14:05 到班',
        missing: false,
      });
      expect(days.find((d) => d.date === '2026-10-22')?.arrival).toBeNull();
    });

    it('色面句：今天沒課但有刷卡 → 今天沒有課 · HH:MM 到班。', () => {
      expect(heroLine([], { time: '14:05' }, DAILY, '15:00')).toBe('今天沒有課 · 14:05 到班。');
    });
  });

  describe('heroLine（色面句，設計稿 §3）', () => {
    const session = (o: Partial<ParentSession> = {}) =>
      ({ startTime: '17:00', campusId: 'daily', attendance: null, ...o }) as ParentSession;

    it('今天沒課 → 今天沒有課。', () => {
      expect(heroLine([], undefined, DAILY, '10:00')).toBe('今天沒有課。');
    });

    it('有刷卡 → 今天 HH:mm 到班。；全請假 → 今天請假。', () => {
      expect(heroLine([session()], { time: '16:41' }, DAILY, '17:30')).toBe('今天 16:41 到班。');
      expect(
        heroLine(
          [session({ attendance: { status: 'on_leave', checkedInAt: null } })],
          undefined,
          DAILY,
          '10:00',
        ),
      ).toBe('今天請假。');
    });

    it('以紀錄為準（#3227）：全記缺席 → 點名沒到，有刷卡也一樣；沒刷卡、記了出席 → 今天有到。', () => {
      const marked = (status: 'present' | 'absent' | 'on_leave') =>
        session({ attendance: { status, checkedInAt: null } });
      const absent = '今天的課點名：沒到。';
      expect(heroLine([marked('absent')], { time: '16:41' }, DAILY, '17:30')).toBe(absent);
      // 人工標記的卡（#3213）也一樣：課記成缺席就不寫「老師確認到班」
      const byTeacher = { time: null, recordedByRole: 'teacher' } as const;
      expect(heroLine([marked('absent')], byTeacher, DAILY, '17:30')).toBe(absent);
      expect(heroLine([marked('present')], byTeacher, DAILY, '17:30')).toBe('今天 老師確認到班。');
      expect(heroLine([marked('absent')], undefined, DAILY, '17:30')).toBe(absent);
      // 請假的堂不算進「全缺席」：一堂請假、一堂缺席照樣是沒到（#3339）
      expect(heroLine([marked('on_leave'), marked('absent')], undefined, DAILY, '17:30')).toBe(
        absent,
      );
      expect(heroLine([marked('on_leave')], undefined, DAILY, '17:30')).toBe('今天請假。');
      expect(heroLine([marked('absent'), session()], { time: '16:41' }, DAILY, '17:30')).toBe(
        '今天 16:41 到班。',
      );
      expect(heroLine([marked('present')], undefined, DAILY, '17:30')).toBe('今天有到。');
    });

    it('還沒刷卡：第一堂還沒開始 → 寫幾點上課；已經開始 → 今天還沒到班。', () => {
      const two = [session({ startTime: '18:00' }), session({ startTime: '17:00' })];
      expect(heroLine(two, undefined, DAILY, '10:00')).toBe('今天還沒到，17:00 上課。');
      expect(heroLine(two, undefined, DAILY, '17:05')).toBe('今天還沒到班。');
    });

    it('今天的課都在隨堂點名分校 → null（標題退回「到班紀錄」）', () => {
      expect(
        heroLine([session({ campusId: 'per-session' })], { time: '16:41' }, DAILY, '17:30'),
      ).toBeNull();
    });
  });

  describe('ATTENDANCE_STATUS_TONE', () => {
    it('缺席比請假嚴重，請假比出席嚴重——跟 schedule.util 的 DAY_TONE_PRIORITY 同一個判準', () => {
      expect(ATTENDANCE_STATUS_TONE.absent).toBe('overdue');
      expect(ATTENDANCE_STATUS_TONE.on_leave).toBe('pending');
      expect(ATTENDANCE_STATUS_TONE.present).toBe('done');
    });

    it('沒有「遲到」——值域只有三個 key', () => {
      expect(Object.keys(ATTENDANCE_STATUS_TONE).sort()).toEqual(['absent', 'on_leave', 'present']);
    });
  });
});

describe('sessionChipLabel', () => {
  it('停課要標，正常的兩種都不標', () => {
    expect(sessionChipLabel('cancelled')).toBe('停課');
    expect(sessionChipLabel('scheduled')).toBeNull();
    expect(sessionChipLabel('completed')).toBeNull();
  });

  it('null 有自己的標籤，不落進 scheduled', () => {
    // 落進 scheduled 的話，「這不是課堂」跟「這是一堂正常的課」會長得一樣
    expect(sessionChipLabel(null)).toBe('非課堂');
    expect(sessionChipLabel(null)).not.toBe(sessionChipLabel('scheduled'));
  });

  /** #1810 設計稿 §4：停課 ＞ 紀錄 ＞ 推導 ＞ 還沒上／上課中 ＞ 未點名 */
  describe('rowStatus', () => {
    // 2026-09-01 的 09:00–10:00；now 是台北牆上時鐘（本地欄位）
    const at = (hh: number, mm = 0) => new Date(2026, 8, 1, hh, mm);
    const label = (over: Parameters<typeof record>[0], now = at(12)) =>
      rowStatus(record(over), now).label;

    it('停課優先 —— 即使上面有一筆請假（停課前請的）；A6 停課是深字粗', () => {
      expect(rowStatus(record({ sessionStatus: 'cancelled', status: 'on_leave' }), at(12))).toEqual(
        {
          label: '停課',
          tone: 'strong',
        },
      );
    });

    it.each([
      ['suspended', '停權'],
      ['unpaid', '繳費前'],
    ] as const)('%s 寫「%s」、不是紅字（#3402）', (derived, text) => {
      expect(rowStatus(record({ status: null, derived }), at(12))).toEqual({
        label: text,
        tone: 'muted',
      });
    });

    it('有紀錄照紀錄：出席／請假／缺席，缺席是紅字', () => {
      expect(label({ status: 'present' })).toBe('出席');
      expect(label({ status: 'on_leave' })).toBe('請假');
      expect(rowStatus(record({ status: 'absent' }), at(12))).toEqual({
        label: '缺席',
        tone: 'alert',
      });
    });

    // 審核席 #1819 二讀 Z9：出席是深字粗，不是淡色（A6 `.rec__s`）
    it('出席是 strong；請假、沒紀錄是 muted', () => {
      expect(rowStatus(record({ status: 'present' }), at(12)).tone).toBe('strong');
      expect(rowStatus(record({ status: 'on_leave' }), at(12)).tone).toBe('muted');
      expect(rowStatus(record({ status: null, derived: 'leave' }), at(12)).tone).toBe('muted');
    });

    it('沒紀錄的推導：假單蓋到 → 請假', () => {
      expect(label({ status: null, derived: 'leave' })).toBe('請假');
    });

    it('沒紀錄、沒推導：還沒上 → 上課中 → 未點名（永遠不寫缺席）', () => {
      expect(label({ status: null }, at(8, 30))).toBe('還沒上');
      expect(label({ status: null }, at(9, 30))).toBe('上課中');
      expect(label({ status: null }, at(12))).toBe('未點名');
      expect(rowStatus(record({ status: null }), at(12)).tone).toBe('muted');
    });

    it('試聽沒人確認：上完才寫「未確認」，淡字、不是沒到（#3230）', () => {
      const row = blank({ trial: true, derived: 'unconfirmed' });
      expect(rowStatus(row, new Date('2026-09-01T09:30:00')).label).toBe('上課中');
      expect(rowStatus(row, new Date('2026-09-01T10:30:00'))).toEqual({
        label: '未確認',
        tone: 'muted',
      });
    });

    // #2863 甲：日到班沒蓋到的卡 → 上完才「沒到」；隨堂沒點名寫「未點名」（§6）
    it('derived no_data：上完了寫「沒有刷卡資料」、不是紅字（#3281）', () => {
      expect(label({ status: null, derived: 'no_data' }, at(9, 30))).toBe('上課中');
      expect(rowStatus(record({ status: null, derived: 'no_data' }), at(12))).toEqual({
        label: '沒有刷卡資料',
        tone: 'muted',
      });
    });

    it('derived no_checkin：還沒上 → 上課中 → 沒到（紅字）', () => {
      expect(label({ status: null, derived: 'no_checkin' }, at(8, 30))).toBe('還沒上');
      expect(label({ status: null, derived: 'no_checkin' }, at(9, 30))).toBe('上課中');
      expect(rowStatus(record({ status: null, derived: 'no_checkin' }), at(12))).toEqual({
        label: '沒到',
        tone: 'alert',
      });
    });
  });

  describe('arrivalLine —— 推導的請假也算「這天不用到」', () => {
    it('沒刷卡、當天的堂全是（推導的）請假 → 這天不用到', () => {
      expect(
        arrivalLine([record({ status: null, derived: 'leave' })], [], new Set(['daily']), false),
      ).toEqual({ text: '這天不用到', missing: true });
    });
  });
});
