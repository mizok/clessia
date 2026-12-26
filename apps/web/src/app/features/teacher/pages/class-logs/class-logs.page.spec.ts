import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { DialogService } from 'primeng/dynamicdialog';
import { Subject, of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { AttendanceService, type EventSessionSummary } from '@core/attendance.service';
import { ClassLogsService, type ClassLog } from '@core/class-logs.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { SystemClockService } from '@core/system-clock.service';

import { ClassLogsPage } from './class-logs.page';
import { heroLines, logRows, periodRange, rangeText } from './class-logs.util';

const TODAY = '2026-12-19';

function session(over: Partial<EventSessionSummary> & { sessionId: string }): EventSessionSummary {
  return {
    eventId: `ev-${over.sessionId}`,
    status: 'completed',
    isSubstitute: false,
    examCount: 0,
    classId: 'c-2a',
    className: '國二數學 A 班',
    usesContactBook: false,
    courseName: '數學',
    teacherName: '周雅琳',
    campusId: null,
    campusName: null,
    eventDate: '2026-12-18',
    startTime: '19:00:00',
    endTime: '21:00:00',
    enrolledCount: 18,
    presentCount: 17,
    onLeaveCount: 1,
    ...over,
  } as EventSessionSummary;
}

function log(over: Partial<ClassLog> & { classId: string; logDate: string }): ClassLog {
  return {
    id: `log-${over.classId}-${over.logDate}`,
    className: null,
    teachingRecord: '二次函數',
    homework: null,
    lastEditedByName: '周雅琳',
    publishedAt: null,
    notifiedCount: null,
    ...over,
  };
}

describe('聯絡簿 util（#3122）', () => {
  it('近兩週＝今天往前 13 天到今天；上個月寫成「2026 年 11 月」；跨年帶年', () => {
    expect(periodRange('recent', TODAY)).toMatchObject({ from: '2026-12-06', to: TODAY });
    expect(periodRange('month', TODAY)).toMatchObject({ from: '2026-12-01', to: TODAY });
    expect(periodRange('last', TODAY)).toMatchObject({
      from: '2026-11-01',
      to: '2026-11-30',
      label: '2026 年 11 月',
    });
    expect(periodRange('last', '2027-01-05')).toMatchObject({
      from: '2026-12-01',
      to: '2026-12-31',
      label: '2026 年 12 月',
    });
    expect(rangeText(periodRange('recent', TODAY))).toBe('2026/12/6–12/19');
    expect(rangeText(periodRange('recent', '2027-01-05'))).toBe('2026/12/23–2027/1/5');
  });

  it('同班同天兩堂只列一次；停課、國小班、明天的課不列；狀態看那篇日誌', () => {
    const rows = logRows(
      [
        session({ sessionId: 'a', eventDate: '2026-12-18', startTime: '19:00:00' }),
        session({
          sessionId: 'a2',
          eventDate: '2026-12-18',
          startTime: '14:00:00',
          endTime: '16:00:00',
        }),
        session({
          sessionId: 'b',
          eventDate: '2026-12-17',
          classId: 'c-3a',
          className: '國三數學 A 班',
        }),
        session({
          sessionId: 'c',
          eventDate: '2026-12-16',
          classId: 'c-1a',
          className: '國一數學 A 班',
          isSubstitute: true,
        }),
        session({ sessionId: 'x', status: 'cancelled', eventDate: '2026-12-15' }),
        session({ sessionId: 'y', usesContactBook: true, classId: 'c-e', eventDate: '2026-12-15' }),
        session({ sessionId: 'z', eventDate: '2026-12-20' }),
      ],
      [
        log({ classId: 'c-3a', logDate: '2026-12-17', homework: '講義 p.42–45\n錯題訂正' }),
        log({
          classId: 'c-1a',
          logDate: '2026-12-16',
          publishedAt: '2026-12-16T13:00:00Z',
          notifiedCount: 29,
        }),
      ],
      TODAY,
    );
    expect(rows.map((r) => [r.date, r.status, r.time])).toEqual([
      ['2026-12-18', 'missing', '14:00–16:00'],
      ['2026-12-17', 'draft', '19:00–21:00'],
      ['2026-12-16', 'published', '19:00–21:00'],
    ]);
    expect(rows[1].homework).toBe('講義 p.42–45');
    expect(rows[2].note).toBe('已發布 · 通知了 29 位');
    expect(rows[2].substitute).toBe(true);
  });

  it('已發布但沒通知到人（0 或讀不到）不寫副行——「已發布」跟章名重複', () => {
    const rows = logRows(
      [session({ sessionId: 'a' }), session({ sessionId: 'b', eventDate: '2026-12-17' })],
      [
        log({ classId: 'c-2a', logDate: '2026-12-18', publishedAt: '2026-12-18T13:00:00Z' }),
        log({
          classId: 'c-2a',
          logDate: '2026-12-17',
          publishedAt: '2026-12-17T13:00:00Z',
          notifiedCount: 0,
        }),
      ],
      TODAY,
    );
    expect(rows.map((r) => r.note)).toEqual([null, null]);
  });

  // 審核席 U13：只剩草稿時不能說「都發布了」
  it('色面：0 堂沒寫、1 篇草稿時只說草稿那句', () => {
    const rows = logRows(
      [session({ sessionId: 'a' })],
      [log({ classId: 'c-2a', logDate: '2026-12-18' })],
      TODAY,
    );
    expect(heroLines(rows, '這兩週')).toEqual(['1 篇寫了還沒發布。']);
  });

  it('色面：只說非零的部分；全清時主詞跟期間走', () => {
    const rows = logRows(
      [session({ sessionId: 'a' }), session({ sessionId: 'b', eventDate: '2026-12-17' })],
      [],
      TODAY,
    );
    expect(heroLines(rows, '這兩週')).toEqual(['2 堂還沒寫聯絡簿。']);
    expect(heroLines([], '2026 年 11 月')).toEqual(['2026 年 11 月的聯絡簿都寫了，也都發布了。']);
  });
});

describe('老師端聯絡簿頁（#3122）', () => {
  let fixture: ComponentFixture<ClassLogsPage>;
  let sessions: ReturnType<typeof vi.fn>;
  let list: ReturnType<typeof vi.fn>;
  let open: ReturnType<typeof vi.fn>;
  let closed: Subject<boolean | undefined>;
  const el = () => fixture.nativeElement as HTMLElement;
  const text = () => el().textContent?.replace(/\s+/g, ' ') ?? '';
  const rows = () => [...el().querySelectorAll<HTMLElement>('[data-part="log-row"]')];

  async function render(s: EventSessionSummary[], logs: ClassLog[] = []) {
    sessions = vi.fn(() => of({ data: s, meta: { total: s.length, page: 1, pageSize: 100 } }));
    list = vi.fn(() => of({ data: logs, meta: { total: logs.length } }));
    closed = new Subject();
    open = vi.fn(() => ({ onClose: closed }));
    await TestBed.configureTestingModule({
      imports: [ClassLogsPage],
      providers: [
        provideRouter([]),
        { provide: AttendanceService, useValue: { sessions } },
        { provide: ClassLogsService, useValue: { list } },
        { provide: SystemClockService, useValue: { todayTaipei: signal(TODAY) } },
      ],
    })
      .overrideProvider(DialogService, { useValue: { open } })
      .compileComponents();
    fixture = TestBed.createComponent(ClassLogsPage);
    fixture.componentRef.setInput('page', RoutesCatalog.TEACHER_CLASS_LOGS);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('三章依序：還沒寫、寫了還沒發布、已發布；色面一句＋期間與堂數；按鈕字跟課卡同一套', async () => {
    await render(
      [
        session({ sessionId: 'a', eventDate: '2026-12-18' }),
        session({
          sessionId: 'b',
          eventDate: '2026-12-17',
          classId: 'c-3a',
          className: '國三數學 A 班',
        }),
        session({
          sessionId: 'c',
          eventDate: '2026-12-16',
          classId: 'c-1a',
          className: '國一數學 A 班',
        }),
      ],
      [
        log({ classId: 'c-3a', logDate: '2026-12-17', homework: '講義 p.42–45' }),
        log({
          classId: 'c-1a',
          logDate: '2026-12-16',
          publishedAt: '2026-12-16T13:00:00Z',
          notifiedCount: 29,
        }),
      ],
    );

    expect(sessions).toHaveBeenCalledWith(
      expect.objectContaining({
        dateFrom: '2026-12-06',
        dateTo: TODAY,
        statuses: ['scheduled', 'completed'],
      }),
    );
    expect(list).toHaveBeenCalledWith({ from: '2026-12-06', to: TODAY });
    const chapters = [...el().querySelectorAll<HTMLElement>('[data-chapter]')];
    expect(chapters.map((c) => c.dataset['chapter'])).toEqual(['missing', 'draft', 'published']);
    expect(text()).toContain('1 堂還沒寫聯絡簿，');
    expect(text()).toContain('1 篇寫了還沒發布。');
    expect(text()).toContain('2026/12/6–12/19 · 你上的 3 堂課');
    expect(
      rows().map((r) => r.querySelector('[data-part="log-action"]')?.textContent?.trim()),
    ).toEqual(['寫聯絡簿', '改聯絡簿', '改聯絡簿']);
    expect(rows()[1].querySelector('[data-part="homework"]')?.textContent).toContain(
      '作業：講義 p.42–45',
    );
    expect(rows()[2].querySelector('[data-part="note"]')?.textContent).toContain(
      '已發布 · 通知了 29 位',
    );
  });

  it('按「寫聯絡簿」開課表那個面板（那班那天）；存了就重讀', async () => {
    await render([session({ sessionId: 'a', eventDate: '2026-12-18' })]);

    rows()[0].querySelector<HTMLButtonElement>('[data-part="log-action"]')!.click();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][1].data).toEqual({
      classId: 'c-2a',
      className: '國二數學 A 班',
      logDate: '2026-12-18',
    });

    // 審核席 P2：存完是背景重讀——重讀期間列表還在、不出骨架
    const reload = new Subject<{ data: ClassLog[]; meta: { total: number } }>();
    list.mockReturnValueOnce(reload);
    closed.next(true);
    fixture.detectChanges();
    expect(list).toHaveBeenCalledTimes(2);
    expect(rows()).toHaveLength(1);
    expect(el().querySelector('app-skeleton')).toBeNull();

    reload.next({ data: [log({ classId: 'c-2a', logDate: '2026-12-18' })], meta: { total: 1 } });
    reload.complete();
    fixture.detectChanges();
    expect(el().querySelector('[data-chapter]')?.getAttribute('data-chapter')).toBe('draft');
  });

  it('沒存（取消）不重讀', async () => {
    await render([session({ sessionId: 'a' })]);
    rows()[0].querySelector<HTMLButtonElement>('[data-part="log-action"]')!.click();
    closed.next(false);
    expect(list).toHaveBeenCalledTimes(1);
  });

  // 審核席 P6：選了某班，三章只剩那班、色面數字跟著變
  it('班級篩選：只剩那班的課，色面跟著算', async () => {
    await render([
      session({ sessionId: 'a', eventDate: '2026-12-18' }),
      session({ sessionId: 'b', eventDate: '2026-12-17' }),
      session({
        sessionId: 'c',
        eventDate: '2026-12-16',
        classId: 'c-3a',
        className: '國三數學 A 班',
      }),
    ]);
    expect(text()).toContain('3 堂還沒寫聯絡簿。');

    fixture.componentInstance['onFilterChange']({ key: 'class', value: 'c-3a' });
    fixture.detectChanges();
    expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining('國三數學 A 班')]);
    expect(text()).toContain('1 堂還沒寫聯絡簿。');
    expect(text()).toContain('你上的 1 堂課');
  });

  // 審核席 P5／P4：換期間要用新區間重查；之前選的班清回「全部」
  it('換成上個月：兩支 API 都帶 11 月重查，班級篩選回到全部', async () => {
    await render([
      session({ sessionId: 'a' }),
      session({ sessionId: 'c', classId: 'c-3a', className: '國三數學 A 班' }),
    ]);
    fixture.componentInstance['onFilterChange']({ key: 'class', value: 'c-3a' });
    fixture.componentInstance['onFilterChange']({ key: 'period', value: 'last' });
    fixture.detectChanges();

    expect(sessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ dateFrom: '2026-11-01', dateTo: '2026-11-30' }),
    );
    expect(list).toHaveBeenLastCalledWith({ from: '2026-11-01', to: '2026-11-30' });
    const classField = fixture.componentInstance['filterFields']().find((f) => f.key === 'class');
    expect(classField?.value).toBeNull();
    expect(rows()).toHaveLength(2);
  });

  // 審核席 P3：超過一頁不能靜默截斷（半份清單配完整的數字句）
  it('課超過一頁：當讀不到，不說都寫了', async () => {
    await render([session({ sessionId: 'a' })]);
    sessions.mockReturnValueOnce(
      of({ data: [session({ sessionId: 'a' })], meta: { total: 150, page: 1, pageSize: 100 } }),
    );
    fixture.componentInstance['load']();
    fixture.detectChanges();
    expect(text()).toContain('沒有讀到你的課，可能是連線問題');
    expect(rows()).toHaveLength(0);
    expect(text()).not.toContain('都寫了');
  });

  it('代課那堂標「代課」', async () => {
    await render([session({ sessionId: 'a', isSubstitute: true })]);
    expect(rows()[0].querySelector('[data-part="substitute"]')?.textContent).toContain('代課');
  });

  it('全都發布了：色面說結論、內容區說沒有要補的，已發布照列', async () => {
    await render(
      [session({ sessionId: 'a' })],
      [
        log({
          classId: 'c-2a',
          logDate: '2026-12-18',
          publishedAt: '2026-12-18T13:00:00Z',
          notifiedCount: 18,
        }),
      ],
    );
    expect(text()).toContain('這兩週的聯絡簿都寫了，也都發布了。');
    expect(text()).toContain('沒有要補的。');
    expect(text()).toContain('已發布的 1 篇在下面，要改直接按。');
    expect(rows()).toHaveLength(1);
  });

  it('這段期間沒有課：色面寫頁名、內容區一句', async () => {
    await render([]);
    expect(text()).toContain('聯絡簿');
    expect(text()).toContain('這段期間沒有你的課。');
    expect(text()).not.toContain('都寫了');
  });

  it('課全在國小班（個人聯絡簿）：一句去課表', async () => {
    await render([session({ sessionId: 'a', usesContactBook: true })]);
    expect(text()).toContain('你的班用個人聯絡簿，每位學生一則，在課表那堂寫。');
    expect(el().querySelector('[data-part="to-schedule"]')?.getAttribute('href')).toBe(
      '/teacher/schedule',
    );
    expect(rows()).toHaveLength(0);
  });

  it('讀不到：顯示重試，不說「都寫了」', async () => {
    sessions = vi.fn();
    await TestBed.configureTestingModule({
      imports: [ClassLogsPage],
      providers: [
        provideRouter([]),
        {
          provide: AttendanceService,
          useValue: { sessions: () => throwError(() => new Error('x')) },
        },
        {
          provide: ClassLogsService,
          useValue: { list: () => of({ data: [], meta: { total: 0 } }) },
        },
        { provide: SystemClockService, useValue: { todayTaipei: signal(TODAY) } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(ClassLogsPage);
    fixture.componentRef.setInput('page', RoutesCatalog.TEACHER_CLASS_LOGS);
    fixture.detectChanges();
    expect(text()).toContain('沒有讀到你的課，可能是連線問題');
    expect(text()).not.toContain('都寫了');
  });
});
