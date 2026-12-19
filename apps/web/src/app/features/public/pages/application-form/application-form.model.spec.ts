import {
  gradeFiltered,
  classGroups,
  emptyValues,
  firstEnding,
  missingSummary,
  retryMinutes,
  toPayload,
  validate,
  type FormValues,
  type PublicCatalogClass,
} from './application-form.model';
import { dateRange, mergeSlots } from '@shared/utils/schedule-effective.util';

const TODAY = '2026-10-16';

const filled = (extra: Partial<FormValues> = {}): FormValues => ({
  ...emptyValues(),
  parentName: '王小明',
  phone: '0912-345-678',
  relation: 'father',
  studentName: '王柏翰',
  grade: 'P5',
  school: '興隆國小',
  targets: ['x'],
  consent: true,
  ...extra,
});

const cls = (extra: Partial<PublicCatalogClass> = {}): PublicCatalogClass => ({
  classId: 'c1',
  className: '國小數學 A 班',
  gradeLevels: ['P5'],
  courseId: 'co1',
  courseName: '國小數學',
  subject: '數學',
  campusName: '信義校',
  startDate: null,
  endDate: null,
  trialOpen: true,
  slots: [{ weekday: 3, startTime: '18:30', endTime: '20:00' }],
  remainingSeats: 2,
  fee: { amount: 4800, billingMode: 'monthly', sessionCount: null },
  teacherNicknames: [],
  ...extra,
});

describe('validate（照 A6 check()，跟 API 同一套規則）', () => {
  it('全部填好：沒有錯', () => {
    expect(validate('trial', filled(), TODAY)).toEqual({});
  });

  it('空表單：每個必填都有 A6 原文，順序就是「還沒填好」的順序', () => {
    const e = validate('enrollment', emptyValues(), TODAY);
    expect(e).toEqual({
      parentName: '還沒填家長姓名',
      email: 'Email 和電話至少填一個',
      phone: 'Email 和電話至少填一個',
      relation: '還沒選與學生的關係',
      studentName: '還沒填學生姓名',
      grade: '還沒選年級',
      school: '還沒填就讀學校',
      targets: '至少選一個開課班',
      consent: '要先同意個資使用聲明，補習班才能聯絡你',
    });
    expect(missingSummary('enrollment', e)).toBe(
      '還沒填好：家長姓名、Email 或電話、與學生的關係、學生姓名、年級、就讀學校、開課班、同意聲明',
    );
  });

  it('試聽也要「與學生的關係」（Q1）；試聽選班（擁有者 12-08），錯誤文案與摘要用「班」', () => {
    const e = validate('trial', filled({ relation: '', targets: [] }), TODAY);
    expect(e.relation).toBe('還沒選與學生的關係');
    expect(e.targets).toBe('至少選一個想試聽的班');
    expect(missingSummary('trial', e)).toBe('還沒填好：與學生的關係、班');
  });

  // 擁有者 12-08：電話跟 API 同一套 —— 手機、市話、+ 國際碼；分機不收
  it.each(['0912 345 678', '(02) 2345-6789', '037-123456', '+886 912 345 678', '+1 415 555 0100'])(
    '電話 %s：收',
    (phone) => {
      expect(validate('trial', filled({ phone }), TODAY)).toEqual({});
    },
  );

  it.each(['12345', '02-2345-6789#12', '02-2345-6789 轉 12', '0912-345-67'])(
    '電話 %s：不收，講人話',
    (phone) => {
      expect(validate('trial', filled({ phone }), TODAY).phone).toBe(
        '電話格式不對：手機、市話（含區碼）或 + 開頭的國際號碼，不用填分機',
      );
    },
  );

  it('Email 格式', () => {
    expect(validate('trial', filled({ email: 'a@b' }), TODAY).email).toBe(
      'Email 格式不對，例：name@example.com',
    );
  });

  it('報名的期望開始日期不能早於今天；今天可以；試聽沒有這一欄', () => {
    expect(validate('enrollment', filled({ startDate: '2026-10-15' }), TODAY).startDate).toBe(
      '開始日期不能早於今天',
    );
    expect(validate('enrollment', filled({ startDate: TODAY }), TODAY)).toEqual({});
    expect(validate('trial', filled({ startDate: '2026-10-15' }), TODAY)).toEqual({});
  });

  // 擁有者 12-08：同 API 的 INVALID_START_DATE —— 不能晚於所選班最早的結束日
  it('期望開始日晚於所選班最早的結束日：講是哪班、哪天結束；結束那天可以', () => {
    const list = [
      cls({ classId: 'a', className: '秋季衝刺班', endDate: '2026-11-30' }),
      cls({ classId: 'b', endDate: '2027-01-31' }),
      cls({ classId: 'c', endDate: null }),
    ];
    const ending = firstEnding(list, ['a', 'b', 'c']);
    expect(ending).toEqual({ name: '秋季衝刺班', endDate: '2026-11-30' });
    expect(
      validate('enrollment', filled({ startDate: '2026-12-01' }), TODAY, ending).startDate,
    ).toBe('「秋季衝刺班」11/30 就結束了，期望開始日請選在這之前');
    expect(validate('enrollment', filled({ startDate: '2026-11-30' }), TODAY, ending)).toEqual({});
    expect(firstEnding(list, ['c'])).toBeNull();
  });
});

describe('toPayload', () => {
  it('試聽：classIds＋preferredTimes；電話正規化；空的選填不帶', () => {
    expect(
      toPayload(
        'trial',
        filled({ targets: ['c1'], phone: '+886 912-345-678', preferredTimes: ' 週三晚上 ' }),
        'tok',
      ),
    ).toEqual({
      parent: { name: '王小明', email: undefined, phone: '0912345678', relation: 'father' },
      student: { name: '王柏翰', grade: 'P5', school: '興隆國小' },
      note: undefined,
      consent: true,
      website: undefined,
      captchaToken: 'tok',
      classIds: ['c1'],
      preferredTimes: '週三晚上',
    });
  });

  it('報名：classIds＋preferredStartDate；honeypot 有值就照送（API 回假成功）', () => {
    const body = toPayload(
      'enrollment',
      filled({ targets: ['c1'], startDate: '2026-11-01', website: 'http://spam' }),
      'tok',
    );
    expect(body).toMatchObject({
      classIds: ['c1'],
      preferredStartDate: '2026-11-01',
      website: 'http://spam',
    });
    expect(body).not.toHaveProperty('courseIds');
  });
});

describe('retryMinutes（429 的 Retry-After 換成分鐘）', () => {
  it('無條件進位；讀不到或不是正數回 null', () => {
    expect(retryMinutes('3600')).toBe(60);
    expect(retryMinutes('61')).toBe(2);
    expect(retryMinutes(null)).toBeNull();
    expect(retryMinutes('abc')).toBeNull();
    expect(retryMinutes('0')).toBeNull();
  });
});

describe('mergeSlots／dateRange（擁有者 12-08）', () => {
  it('同星期同時間的前後兩段合成一個：有一段已生效就不寫起；都還沒生效取最早那天', () => {
    expect(
      mergeSlots([
        { weekday: 3, startTime: '18:30', endTime: '20:00', effectiveFrom: null },
        { weekday: 3, startTime: '18:30', endTime: '20:00', effectiveFrom: '2026-11-01' },
        { weekday: 6, startTime: '09:00', endTime: '11:00', effectiveFrom: '2026-12-01' },
        { weekday: 6, startTime: '09:00', endTime: '11:00', effectiveFrom: '2026-11-15' },
      ]),
    ).toEqual([
      { weekday: 3, startTime: '18:30', endTime: '20:00', effectiveFrom: null },
      { weekday: 6, startTime: '09:00', endTime: '11:00', effectiveFrom: '2026-11-15' },
    ]);
  });

  it('起訖日：兩端都有「9/1–1/31」；只有一端寫起／止；都沒有空字串', () => {
    expect(dateRange('2026-09-01', '2027-01-31')).toBe('9/1–1/31');
    expect(dateRange('2026-09-01', null)).toBe('9/1 起');
    expect(dateRange(null, '2027-01-31')).toBe('1/31 止');
    expect(dateRange(null, null)).toBe('');
  });
});

describe('classGroups（每班一列；試聽只列開放試聽的班）', () => {
  it('試聽選班不選課程：只列 trialOpen 的班，一班一列', () => {
    const groups = classGroups('trial', [
      cls(),
      cls({ classId: 'c2', trialOpen: false }),
      cls({ classId: 'c3', subject: '英文' }),
    ]);
    expect(groups.map((g) => [g.subject, g.options.map((o) => o.id)])).toEqual([
      ['數學', ['c1']],
      ['英文', ['c3']],
    ]);
    // 報名不看開放試聽
    expect(classGroups('enrollment', [cls({ trialOpen: false })])[0]!.options).toHaveLength(1);
  });

  it('未來時段寫「M/D 起」、重複的合併；帶班的起訖日', () => {
    const [group] = classGroups('trial', [
      cls({
        startDate: '2026-09-01',
        endDate: '2027-01-31',
        slots: [
          { weekday: 3, startTime: '18:30', endTime: '20:00', effectiveFrom: null },
          { weekday: 3, startTime: '18:30', endTime: '20:00', effectiveFrom: '2026-11-01' },
          { weekday: 5, startTime: '18:30', endTime: '20:00', effectiveFrom: '2026-11-01' },
        ],
      }),
    ]);
    expect(group!.options[0]).toMatchObject({
      detail: '週三 18:30–20:00、週五 18:30–20:00（11/1 起）',
      dates: '9/1–1/31',
    });
  });

  it('時段、老師暱稱（有才寫）、學費、名額；額滿標 full', () => {
    const [group] = classGroups('enrollment', [
      cls({ teacherNicknames: ['大文老師'] }),
      cls({ classId: 'c2', remainingSeats: 0, fee: null, teacherNicknames: [] }),
    ]);
    expect(group!.options[0]).toMatchObject({
      detail: '週三 18:30–20:00 · 大文老師',
      fee: '4,800 元／月',
      full: false,
      seats: 2,
      start: '週三 18:30',
    });
    expect(group!.options[1]).toMatchObject({ detail: '週三 18:30–20:00', fee: null, full: true });
  });

  it('多分校時時段後面加分校名；堂數包寫幾堂（#2945）、期繳的單位', () => {
    const [group] = classGroups('enrollment', [
      cls({ fee: { amount: 6000, billingMode: 'session_pack', sessionCount: 12 } }),
      cls({
        classId: 'c2',
        campusName: '文山校',
        fee: { amount: 9000, billingMode: 'period', sessionCount: null },
      }),
    ]);
    expect(group!.options[0]!.detail).toBe('週三 18:30–20:00 · 信義校');
    expect(group!.options.map((o) => o.fee)).toEqual(['6,000 元／12 堂', '9,000 元／期']);
  });
});

// #2924 U3：選了年級，清單要篩、要排，不是只多一個「適合」小字
describe('classGroups／gradeFiltered —— 年級排序與篩選', () => {
  const names = (gs: { options: { name: string }[] }[]) =>
    gs.flatMap((g) => g.options.map((o) => o.name));
  const all = [
    cls({ classId: 'a', className: '國一數學', gradeLevels: ['J1'] }),
    cls({ classId: 'b', className: '國三數學 B 班', gradeLevels: ['J3'] }),
    cls({ classId: 'c', className: '國三數學 A 班', gradeLevels: ['J3'] }),
    cls({ classId: 'd', className: '國二數學', gradeLevels: ['J2'] }),
    cls({ classId: 'e', className: '國小六數學', gradeLevels: ['P6'] }),
  ];

  it('科目內照年級（小→高）、同年級照班名', () => {
    expect(names(classGroups('trial', all))).toEqual([
      '國小六數學',
      '國一數學',
      '國二數學',
      '國三數學 A 班',
      '國三數學 B 班',
    ]);
  });

  it('選了國三：只列國三的班，回報藏了幾班；已勾的別年級班照列', () => {
    const groups = classGroups('trial', all);
    expect(gradeFiltered(groups, 'J3', [])).toMatchObject({ hidden: 3 });
    expect(names(gradeFiltered(groups, 'J3', []).groups)).toEqual([
      '國三數學 A 班',
      '國三數學 B 班',
    ]);
    expect(names(gradeFiltered(groups, 'J3', ['a']).groups)).toEqual([
      '國一數學',
      '國三數學 A 班',
      '國三數學 B 班',
    ]);
  });

  it('沒選年級、或沒有任何適合的班：全列、不藏', () => {
    const groups = classGroups('trial', all);
    expect(gradeFiltered(groups, '', [])).toEqual({ groups, hidden: 0 });
    expect(gradeFiltered(groups, 'S1', [])).toEqual({ groups, hidden: 0 });
  });
});
