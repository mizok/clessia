import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { DatePicker } from 'primeng/datepicker';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AttendanceCampus,
  AttendanceSessionRow,
  StudentAttendanceDays,
} from '@core/students.service';
import { SystemClockService } from '@core/system-clock.service';
import { StudentAttendanceComponent } from './student-attendance.component';

/** 今天 2026-12-06（週日）。擁有者 12-06：出勤章先分分校，再依點名方式呈現 */
const TODAY = '2026-12-06';

const row = (
  date: string,
  className: string,
  state: AttendanceSessionRow['state'],
  classId = className,
): AttendanceSessionRow => ({
  sessionId: `${date}-${classId}`,
  date,
  classId,
  className,
  startTime: '19:00',
  endTime: '20:30',
  state,
});

const dailyA: AttendanceCampus = {
  campusId: 'a',
  name: 'A 校',
  mode: 'daily_checkin',
  days: [
    { date: '2026-11-14', state: 'absent', dailyCheckin: true, sessions: [] },
    { date: '2026-12-01', state: 'came', dailyCheckin: true, sessions: [] },
    { date: '2026-12-08', state: 'future', dailyCheckin: true, sessions: [] },
  ],
  summary: { due: 2, came: 1, absentDates: ['2026-11-14'] },
};

const perSessionB: AttendanceCampus = {
  campusId: 'b',
  name: 'B 校',
  mode: 'per_session',
  sessions: [
    row('2026-11-19', '國中理化', 'absent'),
    row('2026-11-22', '國中英文', 'on_leave'),
    row('2026-11-26', '國中理化', 'cancelled'),
    row('2026-11-29', '國中英文', 'came'),
    row('2026-12-03', '國中理化', 'came'),
    row('2026-12-06', '國中英文', 'absent'),
    row('2026-12-10', '國中理化', 'future'),
  ],
};

const att = (campuses: AttendanceCampus[]): StudentAttendanceDays => ({
  days: [],
  summary: { due: 0, came: 0, absentDates: [] },
  today: null,
  nextSession: null,
  campuses,
});

describe('StudentAttendanceComponent（出勤章：先分分校）', () => {
  let fixture: ComponentFixture<StudentAttendanceComponent>;
  const el = () => fixture.nativeElement as HTMLElement;
  const text = (n: Element | null | undefined) => n?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const pills = () => [...el().querySelectorAll('[data-testid="att-campus"]')];
  const headline = () => text(el().querySelector('[data-testid="absent-line"]'));
  const rows = () =>
    [...el().querySelectorAll('[data-testid="att-row"]')].map((r) =>
      [...r.children].map((c) => text(c)).join('｜'),
    );
  const monthHeads = () =>
    [...el().querySelectorAll('[data-testid="att-month"]')].map(
      (m) =>
        text(m.querySelector('span')) +
        '｜' +
        text(m.querySelector('[data-testid="att-month-summary"]')),
    );
  const count = () => text(el().querySelector('[data-testid="att-count"]'));

  beforeEach(async () => {
    // 篩選面板在窄版是抽屜（p-dialog），內容只在打開時渲染
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: true,
      media: q,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    await TestBed.configureTestingModule({
      imports: [StudentAttendanceComponent],
      providers: [
        provideNoopAnimations(),
        { provide: SystemClockService, useValue: { todayTaipei: signal(TODAY) } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(StudentAttendanceComponent);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.querySelectorAll('.p-dialog-mask').forEach((n) => n.remove());
  });

  const render = (
    campuses: AttendanceCampus[],
    range = { from: '2026-09-01', to: '2026-12-27' },
  ) => {
    fixture.componentRef.setInput('attendance', att(campuses));
    fixture.componentRef.setInput('range', range);
    fixture.detectChanges();
  };

  describe('分校 pill', () => {
    it('兩校以上才出現，一校一顆寫校名與點名方式；預設選今天有課的那校', () => {
      render([dailyA, perSessionB]);
      expect(pills().map(text)).toEqual(['A 校 日到班', 'B 校 隨堂']);
      // 今天 12-06 只有 B 校有課
      expect(pills().map((p) => p.getAttribute('aria-pressed'))).toEqual(['false', 'true']);
      expect(headline()).toBe('沒到 2 堂');
      expect(rows().length).toBeGreaterThan(0);
    });

    it('今天哪校都沒課 → 選第一顆', () => {
      render([dailyA, { ...perSessionB, sessions: perSessionB.sessions.slice(0, 5) }]);
      expect(pills().map((p) => p.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
    });

    it('只有一校：沒有 pill，直接依那校的方式呈現', () => {
      render([perSessionB]);
      expect(pills()).toHaveLength(0);
      expect(rows().length).toBe(7);
      // #2991：呈現方式看分校點名方式，寫出來源
      expect(text(el().querySelector('[data-part="mode-source"]'))).toBe('依設定：隨堂點名');
    });

    it('點日到班那顆：換成到班格（一天一格、沒到寫字），章右句寫「沒到 N 天：日期」', () => {
      render([dailyA, perSessionB]);
      (pills()[0] as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(headline()).toBe('沒到 1 天：11/14');
      const cells = [...el().querySelectorAll('[role="listitem"]')].map((c) =>
        [...c.children].map(text).join(' '),
      );
      expect(cells).toEqual(['11/14 沒到', '12/1 到', '12/8']);
      expect(rows()).toHaveLength(0);
      // #2991：來源句跟著這校的點名方式
      expect(text(el().querySelector('[data-part="mode-source"]'))).toBe('依設定：日到班');
      // 日到班分頁沒有篩選工具列
      expect(el().querySelector('[data-testid="att-range"]')).toBeNull();
    });
  });

  it('試聽：到班格與隨堂清單都標「試聽」，不進「沒到」的數字，月份摘要另寫一項（#3341）', () => {
    const day = (date: string, state: 'unconfirmed' | 'absent' | 'came') => ({
      date,
      state,
      dailyCheckin: true,
      trial: true,
      sessions: [],
    });
    render([
      {
        ...dailyA,
        days: [day('2026-12-01', 'came'), day('2026-12-02', 'unconfirmed')],
        summary: { due: 0, came: 0, absentDates: [] },
      },
    ]);
    const cells = [...el().querySelectorAll('[role="listitem"]')];
    expect(cells.map((c) => [...c.children].map(text).join(' '))).toEqual([
      '12/1 試聽 到',
      '12/2 試聽 未確認',
    ]);
    expect(cells[1]!.getAttribute('title')).toContain('試聽 未確認');
    expect(monthHeads()).toEqual(['12 月｜試聽 2']);

    render([
      {
        ...perSessionB,
        sessions: [{ ...row('2026-12-03', '國中理化', 'absent'), trial: true }],
      },
    ]);
    expect(rows()).toEqual(['12/3 週四｜國中理化 試聽 19:00–20:30｜沒到']);
    expect(headline()).toBe('');
    expect(monthHeads()).toEqual(['12 月｜試聽 1']);
  });

  describe('隨堂清單', () => {
    it('一堂一列：日期＋星期、班名＋時段、結果；新的在上，未來的結果欄空白', () => {
      render([perSessionB]);
      expect(rows()).toEqual([
        '12/10 週四｜國中理化 19:00–20:30｜',
        '12/6 週日｜國中英文 19:00–20:30｜沒到',
        '12/3 週四｜國中理化 19:00–20:30｜到',
        '11/29 週日｜國中英文 19:00–20:30｜到',
        '11/26 週四｜國中理化 19:00–20:30｜停課',
        '11/22 週日｜國中英文 19:00–20:30｜請假',
        '11/19 週四｜國中理化 19:00–20:30｜沒到',
      ]);
    });

    // #3032 擁有者 12-12 手機截圖：別年的月份群標題已經寫「2027 年 1 月」，列上不能再印「2027/01/08」
    // （左欄 3.5em 塞不下、壓到班名）；列只寫「1/8 週五」
    it('別年的月份：群標題帶年，列上只寫日＋星期、不重印年', () => {
      render([{ ...perSessionB, sessions: [row('2027-01-08', '國三自然 B 班', 'future')] }], {
        from: '2026-12-01',
        to: '2027-01-31',
      });
      expect(monthHeads()).toEqual(['2027 年 1 月｜']);
      expect(rows()).toEqual(['1/8 週五｜國三自然 B 班 19:00–20:30｜']);
    });

    it('按月分組、新月份在上；摘要 0 的不寫、未來的不算', () => {
      render([perSessionB]);
      expect(monthHeads()).toEqual([
        '12 月｜到 1 · 沒到 1',
        '11 月｜到 1 · 沒到 1 · 請假 1 · 停課 1',
      ]);
      expect(count()).toBe('區間內 7 堂。');
    });

    it('都沒有沒到：章右句寫「這段期間該到的都有到」', () => {
      render([{ ...perSessionB, sessions: [row('2026-12-03', '國中理化', 'came')] }]);
      expect(headline()).toBe('這段期間該到的都有到');
    });

    it('比最近 8 週更早的月份摺成一列，點開才有列', () => {
      render([{ ...perSessionB, sessions: [row('2026-09-02', '國中理化', 'absent')] }]);
      const btn = el().querySelector<HTMLButtonElement>('[data-testid="att-month"] button')!;
      expect(btn.getAttribute('aria-expanded')).toBe('false');
      expect(rows()).toHaveLength(0);
      btn.click();
      fixture.detectChanges();
      expect(rows()).toEqual(['9/2 週三｜國中理化 19:00–20:30｜沒到']);
    });
  });

  // #3082（擁有者 12-17）：工具列改共用 app-filter-bar——期間（前導、一直有值）｜結果、班級（多選）；
  // 改條件走手機 sheet（套用才生效），條件顯示在手機 chip 列
  describe('篩選與日期區間', () => {
    const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const chipText = (key: string) => text(q(`filter-chip-${key}`));
    const open = () => {
      q('filter-bar-toggle')!.click();
      fixture.detectChanges();
    };
    const pick = (key: string, label: string) => {
      [...q(`filter-sheet-${key}`)!.querySelectorAll('button')]
        .find((b) => text(b) === label)!
        .click();
      fixture.detectChanges();
    };
    const apply = () => {
      q('filter-sheet-apply')!.click();
      fixture.detectChanges();
    };
    /** 一次套一組條件：開 sheet、逐一點、套用 */
    const choose = (...picks: [string, string][]) => {
      open();
      for (const [key, label] of picks) pick(key, label);
      apply();
    };

    it('篩「沒到」：只剩沒到的堂、沒符合的月份不出現、「篩選 1」與 chip 寫出來；再按一次拿掉', () => {
      render([perSessionB]);
      // #3108：預設值（全部）不出 chip
      expect(q('filter-chip-result')).toBeNull();
      // 分頁裡沒有搜尋框：工具列不畫搜尋那一格（放大鏡）
      expect(el().querySelector('app-filter-bar .pi-search')).toBeNull();
      choose(['result', '沒到']);

      expect(rows().map((r) => r.split('｜')[0])).toEqual(['12/6 週日', '11/19 週四']);
      expect(monthHeads()).toEqual(['12 月｜沒到 1', '11 月｜沒到 1']);
      expect(count()).toBe('區間內 7 堂，符合篩選 2 堂。');
      expect(chipText('result')).toBe('結果：沒到');
      expect(text(q('filter-bar-count'))).toBe('1');

      choose(['result', '沒到']);
      expect(rows()).toHaveLength(7);
      expect(count()).toBe('區間內 7 堂。');
      expect(q('filter-bar-count')).toBeNull();
    });

    it('結果＋班級一起篩（各自可多選），sheet 的「清除」全部拿掉', () => {
      render([perSessionB]);
      choose(['result', '到'], ['class', '國中英文']);
      expect(rows().map((r) => r.split('｜')[0])).toEqual(['11/29 週日']);
      expect(monthHeads()).toEqual(['11 月｜到 1']);
      expect(chipText('class')).toBe('班級：國中英文');
      expect(text(q('filter-bar-count'))).toBe('2');

      choose(['result', '沒到']);
      expect(chipText('result')).toBe('結果：到、沒到');

      open();
      q('filter-sheet-clear')!.click();
      apply();
      expect(rows()).toHaveLength(7);
    });

    // R8 A（#3240）：沒有紀錄 ≠ 缺席
    it('沒人點名的堂寫「未點名」、不算沒到；章右句與月摘要分開數，篩選選得到', () => {
      const sessions = [
        row('2026-12-01', '國中理化', 'came'),
        row('2026-12-03', '國中理化', 'untaken'),
        row('2026-12-04', '國中英文', 'untaken'),
      ];
      const campus = (rows: AttendanceSessionRow[]): AttendanceCampus => ({
        campusId: 'b',
        name: 'B 校',
        mode: 'per_session',
        sessions: rows,
      });
      render([campus(sessions)]);
      expect(rows().map((r) => r.split('｜')[2])).toEqual(['未點名', '未點名', '到']);
      expect(headline()).toBe('未點名 2 堂');
      expect(monthHeads()).toEqual(['12 月｜到 1 · 未點名 2']);

      choose(['result', '沒到']);
      expect(rows()).toHaveLength(0);
      choose(['result', '沒到'], ['result', '未點名']);
      expect(rows()).toHaveLength(2);

      render([campus([...sessions, row('2026-12-05', '國中英文', 'absent')])]);
      expect(headline()).toBe('沒到 1 堂 · 未點名 2 堂');
    });

    it('期間：預設「全部」（到班格那段）；選「近 30 天」套在清單與月摘要上，期間不算進篩選數', () => {
      render([perSessionB]);
      expect(chipText('range')).toBe('期間：全部');
      open();
      expect(
        [...q('filter-sheet-range')!.querySelectorAll('button')].map((b) => [
          text(b),
          b.getAttribute('aria-pressed'),
        ]),
      ).toEqual([
        ['全部', 'true'],
        ['近 30 天', 'false'],
        ['自訂區間…', 'false'],
      ]);
      pick('range', '近 30 天');
      apply();

      expect(chipText('range')).toBe('期間：近 30 天');
      expect(q('filter-chip-range')!.hasAttribute('data-on')).toBe(true);
      expect(q('filter-bar-count')).toBeNull();
      expect(rows().map((r) => r.split('｜')[0])).toEqual([
        '12/6 週日',
        '12/3 週四',
        '11/29 週日',
        '11/26 週四',
        '11/22 週日',
        '11/19 週四',
      ]);
      expect(count()).toBe('區間內 6 堂。');
    });

    // 審核席 #3101 A1：「近 30 天」含今天共 30 天——起日是今天往前 29 天（12/6 → 11/7），11/6 不算
    it('近 30 天的起日＝今天往前 29 天：11/7 那堂在、11/6 那堂不在', () => {
      render([
        {
          ...perSessionB,
          sessions: [
            row('2026-11-06', '國中理化', 'came'),
            row('2026-11-07', '國中英文', 'came'),
            row('2026-12-06', '國中英文', 'absent'),
          ],
        },
      ]);
      choose(['range', '近 30 天']);
      expect(rows().map((r) => r.split('｜')[0])).toEqual(['12/6 週日', '11/7 週六']);
    });

    it('自訂區間：選了才出起訖欄；要選完兩端才套，套了 chip 寫出日期', () => {
      render([perSessionB]);
      expect(q('att-range')).toBeNull();
      choose(['range', '自訂區間…']);
      expect(q('att-range')).not.toBeNull();
      expect(chipText('range')).toBe('期間：自訂區間…');

      const picker = fixture.debugElement.query(By.directive(DatePicker));
      picker.triggerEventHandler('ngModelChange', [new Date('2026-12-01T00:00:00'), null]);
      fixture.detectChanges();
      expect(rows()).toHaveLength(7);

      picker.triggerEventHandler('ngModelChange', [
        new Date('2026-12-01T00:00:00'),
        new Date('2026-12-06T00:00:00'),
      ]);
      fixture.detectChanges();
      expect(chipText('range')).toBe('期間：自訂（12/1 – 12/6）');
      expect(rows().map((r) => r.split('｜')[0])).toEqual(['12/6 週日', '12/3 週四']);

      choose(['range', '全部']);
      expect(q('att-range')).toBeNull();
      expect(rows()).toHaveLength(7);
    });

    it('換校就回預設：期間也回到「全部」', () => {
      render([dailyA, perSessionB]);
      choose(['range', '近 30 天']);
      expect(chipText('range')).toBe('期間：近 30 天');

      (pills()[0] as HTMLButtonElement).click();
      fixture.detectChanges();
      (pills()[1] as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(chipText('range')).toBe('期間：全部');
      expect(rows()).toHaveLength(7);
    });

    it('點已選中的那顆分校：篩選與期間都留著', () => {
      render([dailyA, perSessionB]);
      choose(['result', '沒到'], ['range', '近 30 天']);
      expect(rows().map((r) => r.split('｜')[0])).toEqual(['12/6 週日', '11/19 週四']);

      (pills()[1] as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(rows().map((r) => r.split('｜')[0])).toEqual(['12/6 週日', '11/19 週四']);
      expect(chipText('range')).toBe('期間：近 30 天');
    });

    it('換校就回預設（篩選不記住）', () => {
      render([dailyA, perSessionB]);
      choose(['result', '沒到']);
      expect(rows()).toHaveLength(2);

      (pills()[0] as HTMLButtonElement).click();
      fixture.detectChanges();
      (pills()[1] as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(rows()).toHaveLength(7);
      expect(q('filter-chip-result')).toBeNull();
    });
  });

  it('讀失敗：說沒有讀到、可重試', () => {
    fixture.componentRef.setInput('failed', true);
    fixture.detectChanges();
    expect(text(el())).toContain('沒有讀到到班資料');
  });

  it('區間內沒有任何分校的課：寫「這段期間還沒有他的課」', () => {
    render([]);
    expect(text(el())).toContain('這段期間還沒有他的課。');
  });
});
