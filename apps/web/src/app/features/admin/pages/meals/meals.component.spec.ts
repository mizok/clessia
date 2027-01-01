import { format } from 'date-fns';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { StudentsService } from '@core/students.service';
import { signal } from '@angular/core';
import { NEVER, Subject, of, throwError, type Observable } from 'rxjs';
import { afterEach, vi } from 'vitest';

import { OverlayContainerService } from '@core/overlay-container.service';
import { SystemClockService, taipeiDateString } from '@core/system-clock.service';
import { MealsService, type MealBatchRow, type MealRosterRow } from '@core/meals.service';
import { BillingRunsService } from '@core/billing-runs.service';
import { SessionsService } from '@core/sessions.service';
import { CampusContextService } from '@core/campus-context.service';
import { ReferenceDataService } from '@core/reference-data.service';

/** 頂欄分校（K4）：分校定下來才載名單、換分校重載 */
const campusId = signal<string | null>('campus-1');
const campusUse = vi.fn();
/**
 * 分校清單：點名模式決定每日名單的排法（#3100；預設 campus-1 是隨堂點名）；
 * 網址帶學生進來時頂欄換成該生分校（#3102）
 */
const campusList = signal<
  { id: string; name?: string; attendanceMode: 'per_session' | 'daily_checkin' }[]
>([]);
const campusProviders = [
  {
    provide: CampusContextService,
    useValue: {
      id: campusId,
      use: campusUse,
      campuses: campusList,
      name: () => campusList().find((c) => c.id === campusId())?.name ?? null,
    },
  },
  { provide: ReferenceDataService, useValue: { loadCampuses: vi.fn() } },
];

import { MealsComponent } from './meals.component';
import { rosterToDraft } from './meals.util';
import {
  STUDENT_SEARCH_FAILED,
  failStudentSearch,
} from '../../../../../testing/fail-student-search';

const row = (overrides?: Partial<MealRosterRow>): MealRosterRow => ({
  studentId: 's1',
  studentName: '陳小明',
  classNames: ['三年級數學'],
  mealDate: '2026-08-30',
  mealDefault: true,
  otherCampusName: null,
  note: null,
  recordId: null,
  ordered: null,
  chargeable: null,
  unitPrice: null,
  settled: false,
  onLeave: false,
  ...overrides,
});

const roster = (rows: MealRosterRow[], defaultUnitPrice = 60) => ({
  data: rows,
  defaultUnitPrice,
  meta: {
    total: rows.length,
    chargeableCount: 0,
    totalAmount: 0,
    settledCount: 0,
    page: 1,
    pageSize: 100,
  },
});

describe('MealsComponent', () => {
  const today = signal('2026-10-14');
  let component: MealsComponent;
  let fixture: ComponentFixture<MealsComponent>;

  const meals = {
    roster: vi.fn((_date?: string) => of(roster([]))),
    range: vi.fn((_params?: unknown) => of(roster([]))),
    batch: vi.fn((_date?: string, _rows?: MealBatchRow[], _campusId?: string) =>
      of({
        updated: 0,
        lockedStudentIds: [] as string[],
        otherCampusStudentIds: [] as string[],
      }),
    ),
  };
  const billingRuns = { run: vi.fn() };
  const dialogOpen = vi.fn((_c?: unknown, _o?: unknown) => ({
    onClose: of(undefined) as Observable<unknown>,
  }));
  const sessions = {
    list: vi.fn((_p?: unknown) => of({ data: [] as { sessionDate: string }[] } as unknown)),
  };

  /** 二段式：按第 i 列目前沒選的那一段（＝切換訂／不訂） */
  const toggleOrdered = (i: number) => {
    const el = fixture.nativeElement as HTMLElement;
    const on = el.querySelectorAll<HTMLButtonElement>('[data-testid="meal-order-on"]')[i]!;
    const off = el.querySelectorAll<HTMLButtonElement>('[data-testid="meal-order-off"]')[i]!;
    (on.getAttribute('aria-pressed') === 'true' ? off : on).click();
    fixture.detectChanges();
  };
  /** 點第 i 列的列尾例外格，開單價／收費／備註面板（jsdom 沒有 popover API，替身補上） */
  const openPanel = (i: number) => {
    const el = fixture.nativeElement as HTMLElement;
    el.querySelectorAll<HTMLButtonElement>('[data-testid="meal-exception"]')[i]!.click();
    fixture.detectChanges();
  };
  const panelField = <T extends HTMLElement = HTMLInputElement>(id: string) =>
    (fixture.nativeElement as HTMLElement).querySelector(
      `[data-testid="meal-exception-panel"] [data-testid="${id}"]`,
    ) as T;

  beforeEach(async () => {
    HTMLElement.prototype.showPopover ??= function () {};
    meals.roster.mockReset().mockReturnValue(of(roster([])));
    meals.batch
      .mockReset()
      .mockReturnValue(of({ updated: 0, lockedStudentIds: [], otherCampusStudentIds: [] }));
    meals.range.mockReset().mockReturnValue(of(roster([])));
    sessions.list.mockReset().mockReturnValue(of({ data: [] }));
    dialogOpen.mockReset().mockReturnValue({ onClose: of(undefined) });
    today.set('2026-10-14');
    campusId.set('campus-1');
    campusUse.mockReset();

    await TestBed.configureTestingModule({
      imports: [MealsComponent],
      providers: [
        MessageService,
        provideRouter([]),
        { provide: MealsService, useValue: meals },
        { provide: BillingRunsService, useValue: billingRuns },
        { provide: SessionsService, useValue: sessions },
        { provide: DialogService, useValue: { open: dialogOpen } },
        { provide: OverlayContainerService, useValue: { getContainer: () => null } },
        ...campusProviders,
        { provide: SystemClockService, useValue: { todayTaipei: today } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(MealsComponent);
    fixture.componentRef.setInput('page', { label: '餐費管理' });
    component = fixture.componentInstance;
    await fixture.whenStable();
    // 進頁預設是每日名單、開在今天（#3085）
    await fixture.whenStable();
  });

  // #3298：便當算哪間分校；一位學生一天一份，別校訂了這校只能看
  describe('別的分校訂了的人', () => {
    const text = (id: string) =>
      (fixture.nativeElement as HTMLElement)
        .querySelector(`[data-testid="${id}"]`)
        ?.textContent?.replace(/\s+/g, ' ')
        .trim();
    const show = async () => {
      meals.roster.mockReturnValue(
        of(
          roster([
            row({ studentId: 's1', studentName: '甲' }),
            row({
              studentId: 's2',
              studentName: '乙',
              recordId: 'r2',
              ordered: true,
              otherCampusName: '景美分校',
            }),
          ]),
        ),
      );
      campusId.set('campus-2');
      await fixture.whenStable();
      fixture.detectChanges();
    };

    it('寫在哪一校訂了、沒有訂／不訂可按；不算進這校的份數', async () => {
      await show();
      expect(text('meal-elsewhere')).toBe('在景美分校訂了');
      expect(text('meals-other-campus')).toBe('（1 位在別的分校訂了）');
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelectorAll('[data-testid="meal-seg"]')).toHaveLength(1);
      expect(component['totals']().ordered).toBe(1);
    });

    it('全部不訂＋存檔：只送這校的人，帶頂欄分校；剛好被別校搶先的講出來', async () => {
      await show();
      const add = vi.spyOn(TestBed.inject(MessageService), 'add');
      meals.batch.mockReturnValue(
        of({ updated: 0, lockedStudentIds: [], otherCampusStudentIds: ['s1'] }),
      );
      component['setAllOrdered'](false);
      component['save']();
      const [, rows, campus] = meals.batch.mock.calls[0]!;
      expect(rows!.map((r) => [r.studentId, r.ordered])).toEqual([['s1', false]]);
      expect(campus).toBe('campus-2');
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'warn', detail: '甲 已經在別的分校訂了' }),
      );
    });
  });

  describe('月總覽', () => {
    const rec = (date: string, over: Partial<MealRosterRow> = {}) =>
      row({
        mealDate: date,
        recordId: `r-${date}-${over.studentId ?? 's1'}`,
        ordered: true,
        chargeable: true,
        unitPrice: 65,
        ...over,
      });
    const q = (id: string) =>
      fixture.nativeElement.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
    const all = (id: string) =>
      Array.from(fixture.nativeElement.querySelectorAll(`[data-testid="${id}"]`)) as HTMLElement[];
    const enter = async (records: MealRosterRow[], sessionDates: string[]) => {
      meals.range.mockReturnValue(of(roster(records)));
      sessions.list.mockReturnValue(
        of({ data: sessionDates.map((sessionDate) => ({ sessionDate })) }),
      );
      component['switchMode']('month');
      await fixture.whenStable();
      fixture.detectChanges();
    };

    it('新開頁面是每日名單、開在今天：打今天的 roster，不打整月與課表（#3085）', async () => {
      TestBed.resetTestingModule();
      meals.roster.mockClear();
      meals.range.mockClear();
      sessions.list.mockClear();
      await TestBed.configureTestingModule({
        imports: [MealsComponent],
        providers: [
          MessageService,
          provideRouter([]),
          { provide: MealsService, useValue: meals },
          { provide: BillingRunsService, useValue: billingRuns },
          { provide: SessionsService, useValue: sessions },
          { provide: DialogService, useValue: { open: dialogOpen } },
          { provide: OverlayContainerService, useValue: { getContainer: () => null } },
          ...campusProviders,
          { provide: SystemClockService, useValue: { todayTaipei: today } },
        ],
      }).compileComponents();
      const f = TestBed.createComponent(MealsComponent);
      f.componentRef.setInput('page', { label: '餐費管理' });
      await f.whenStable();
      f.detectChanges();

      expect(meals.roster).toHaveBeenCalledWith('2026-10-14', 'campus-1');
      expect(meals.range).not.toHaveBeenCalled();
      expect(sessions.list).not.toHaveBeenCalled();
      const el = f.nativeElement as HTMLElement;
      expect(el.querySelector('[data-testid="mode-day"]')!.getAttribute('aria-current')).toBe(
        'page',
      );
      expect(el.querySelector('[data-testid="day-title"]')!.textContent).toContain(
        '今天 10/14（三）',
      );
    });

    it('進月總覽：打整月區間與課表（頂欄分校、scheduled+completed）；標題帶年', async () => {
      meals.range.mockClear();
      sessions.list.mockClear();
      await enter([], []);
      expect(meals.range.mock.calls.map((c) => c[0])).toContainEqual(
        expect.objectContaining({
          dateFrom: '2026-10-01',
          dateTo: '2026-10-31',
          campusId: 'campus-1',
          pageSize: 100,
        }),
      );
      expect(sessions.list.mock.calls[0]![0]).toMatchObject({
        from: '2026-10-01',
        to: '2026-10-31',
        campusIds: ['campus-1'],
        statuses: ['scheduled', 'completed'],
      });
      expect(q('month-title')!.textContent!.trim()).toBe('2026 年 10 月');
    });

    it('一天一列：日期｜一個狀態｜小計（#3085）；不收費的份數寫進狀態，已開帳單是 tag，今天有標記', async () => {
      await enter(
        [
          rec('2026-10-12'),
          rec('2026-10-12', { studentId: 's2', chargeable: false }),
          rec('2026-10-13', { settled: true }),
        ],
        ['2026-10-12', '2026-10-13', '2026-10-14', '2026-10-15'],
      );

      const rows = all('month-day');
      expect(rows.map((r) => r.getAttribute('data-date'))).toEqual([
        '2026-10-12',
        '2026-10-13',
        '2026-10-14',
        '2026-10-15',
      ]);
      const states = all('month-day-state').map((e) => e.textContent!.trim());
      expect(states.map((t) => t.replace(/\s+/g, ' '))).toEqual([
        '2 份（1 份不收費）',
        '1 份 已開帳單',
        '還沒處理',
        '還沒處理',
      ]);
      expect(states.join()).not.toContain('部分');
      expect(all('month-day-billed')).toHaveLength(1);
      expect(rows[1]!.contains(q('month-day-billed'))).toBe(true);
      expect(all('month-day-amount').map((e) => e.textContent!.trim())).toEqual([
        'NT$ 65',
        'NT$ 65',
        '',
        '',
      ]);
      expect(all('month-today')).toHaveLength(1);
      expect(rows[2]!.contains(q('month-today'))).toBe(true);
    });

    it('還沒處理的列只留「還沒處理」，不印 NT$ 0；到今天為止的才是待辦色，之後的日子灰字', async () => {
      await enter([rec('2026-10-12')], ['2026-10-12', '2026-10-13', '2026-10-20']);

      const [handled, past, future] = all('month-day');
      expect(handled!.textContent).toContain('NT$ 65');
      for (const r of [past!, future!]) {
        expect(r.querySelector('[data-testid="month-day-state"]')!.textContent).toContain(
          '還沒處理',
        );
        expect(r.textContent).not.toContain('NT$');
      }
      const state = (r: HTMLElement) =>
        r.querySelector('[data-testid="month-day-state"]') as HTMLElement;
      expect(state(past!).classList).toContain('text-accent-700');
      expect(state(future!).classList).not.toContain('text-accent-700');
    });

    it('色面只講待辦：「這個月 N 份便當，還有 K 天沒處理。」只數到今天；都存過了「都處理了。」', async () => {
      await enter([rec('2026-10-12')], ['2026-10-12', '2026-10-13', '2026-10-20']);
      const band = () =>
        (fixture.nativeElement.querySelector('app-page-open') as HTMLElement).textContent!.replace(
          /\s+/g,
          ' ',
        );
      expect(band()).toContain('還有 1 天沒處理。');
      expect(band()).not.toContain('NT$');
      // 已在月總覽：重抓同一個月
      sessions.list.mockReturnValue(
        of({ data: ['2026-10-12', '2026-10-20'].map((sessionDate) => ({ sessionDate })) }),
      );
      component['load']();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(band()).toContain('都處理了。');
    });

    // 切月連按：慢回來的舊月份不能蓋掉新月份
    it('切月連按：先發的 10 月晚回來，不蓋掉已經在看的 11 月', async () => {
      await enter([], []);
      const late = new Subject<ReturnType<typeof roster>>();
      meals.range.mockImplementation((params?: unknown) => {
        const q = params as { dateFrom: string; pageSize: number };
        if (q.pageSize === 100 && q.dateFrom === '2026-10-01') return late;
        return of(roster(q.pageSize === 100 ? [rec('2026-11-05')] : []));
      });
      sessions.list.mockReturnValue(of({ data: [] }));

      component['load']();
      await Promise.resolve();
      (q('month-next') as HTMLButtonElement).click();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(all('month-day').map((r) => r.getAttribute('data-date'))).toEqual(['2026-11-05']);

      late.next(roster([rec('2026-10-09')]));
      late.complete();
      await new Promise((r) => setTimeout(r)); // 讓舊請求的後續 await 全部跑完
      await fixture.whenStable();
      fixture.detectChanges();
      expect(q('month-title')!.textContent).toContain('11 月');
      expect(all('month-day').map((r) => r.getAttribute('data-date'))).toEqual(['2026-11-05']);
    });

    // 一個月的記錄超過一頁：要逐頁撈完，數字算到全部
    it('整月記錄超過一頁（150 筆）：撈第 2 頁，總覽訂份數算到 150', async () => {
      const mk = (from: number, n: number) =>
        Array.from({ length: n }, (_, i) => rec('2026-10-12', { studentId: `s${from + i}` }));
      meals.range.mockImplementation((params?: unknown) => {
        const q = params as { page: number; pageSize: number };
        if (q.pageSize !== 100) return of(roster([]));
        const rows = q.page === 1 ? mk(0, 100) : mk(100, 50);
        return of({ ...roster(rows), meta: { ...roster(rows).meta, total: 150, page: q.page } });
      });
      sessions.list.mockReturnValue(of({ data: [] }));
      const before = meals.range.mock.calls.length;
      component['switchMode']('month');
      await fixture.whenStable();
      fixture.detectChanges();

      const pages = meals.range.mock.calls
        .slice(before)
        .map((c) => c[0] as { page: number; pageSize: number })
        .filter((c) => c.pageSize === 100)
        .map((c) => c.page);
      expect(pages).toEqual([1, 2]);
      expect(q('month-day-state')!.textContent!.trim()).toBe('150 份');
    });

    // 在總覽切到別的月，日曆要停在正在看的那個月
    it('總覽切到 11 月再開日曆：月曆停在 11 月（不是上次點的那天所在的月）', async () => {
      await enter([], ['2026-10-12']);
      (q('month-next') as HTMLButtonElement).click();
      await fixture.whenStable();
      fixture.detectChanges();

      (q('open-calendar') as HTMLButtonElement).click();

      expect(dialogOpen.mock.calls.at(-1)![1]).toMatchObject({ data: { date: '2026-11-01' } });
    });

    // 課表一個月超過 500 堂：要翻頁，不漏掉後面的日子
    it('課表超過一頁（600 堂）：撈第 2 頁，後面的日子也列出來', async () => {
      const day = (n: number) => `2026-10-${String(n).padStart(2, '0')}`;
      const full = Array.from({ length: 500 }, () => ({ sessionDate: day(1) }));
      sessions.list.mockImplementation((params?: unknown) => {
        const page = (params as { page: number }).page;
        const data =
          page === 1 ? full : Array.from({ length: 100 }, () => ({ sessionDate: day(20) }));
        return of({ data, meta: { total: 600 } } as never);
      });
      component['switchMode']('month');
      await fixture.whenStable();
      fixture.detectChanges();

      expect(
        sessions.list.mock.calls.map((c) => (c[0] as { page: number }).page).slice(-2),
      ).toEqual([1, 2]);
      expect(all('month-day').map((r) => r.getAttribute('data-date'))).toEqual([day(1), day(20)]);
    });

    it('換月：上一個月／下一個月重打那個月；標題跟著變', async () => {
      await enter([], []);
      meals.range.mockClear();
      (q('month-prev') as HTMLButtonElement).click();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(q('month-title')!.textContent).toContain('9 月');
      expect(meals.range.mock.calls[0]![0]).toMatchObject({
        dateFrom: '2026-09-01',
        dateTo: '2026-09-30',
      });

      (q('month-next') as HTMLButtonElement).click();
      (q('month-next') as HTMLButtonElement).click();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(q('month-title')!.textContent).toContain('11 月');
    });

    it('點一列＝切到每日名單那天（分頁跟著切、沒有「回總覽」）；點月總覽分頁又回來', async () => {
      await enter([rec('2026-10-12')], ['2026-10-12']);
      meals.roster.mockClear();

      (q('month-day') as HTMLButtonElement).click();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(meals.roster).toHaveBeenCalledWith('2026-10-12', 'campus-1');
      expect(q('month-days')).toBeNull();
      expect(q('mode-day')!.getAttribute('aria-current')).toBe('page');
      expect(q('day-title')!.textContent!.trim()).toBe('10/12（一）');
      expect(q('back-to-month')).toBeNull();

      (q('mode-month') as HTMLButtonElement).click();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(q('month-days')).not.toBeNull();
    });

    // #2924 A6：回月總覽、或從區間查詢切回，色面講的是這個月，不是留著上一個畫面的那天
    const monthMeta = (ordered: number, amount: number) => ({
      ...roster([]),
      meta: { ...roster([]).meta, total: ordered, orderedCount: ordered, totalAmount: amount },
    });
    const hero = () =>
      (fixture.nativeElement.querySelector('app-page-open') as HTMLElement)
        .textContent!.replace(/\s+/g, ' ')
        .trim();

    it('每日名單 → 月總覽：色面換成這個月的份數與金額，不留那天的字', async () => {
      meals.roster.mockReturnValue(of(roster([row({ mealDate: '2026-10-14' })])));
      component['openDay']('2026-10-14');
      await fixture.whenStable();
      fixture.detectChanges();
      expect(hero()).toContain('今天 1 位有課');
      meals.range.mockReturnValue(of(monthMeta(24, 1680)));
      component['switchMode']('month');
      await fixture.whenStable();
      fixture.detectChanges();
      expect(hero()).toContain('2026 年 10 月 24 份便當，');
      expect(hero()).not.toContain('NT$');
      expect(hero()).not.toContain('今天');
      expect(hero()).not.toContain('還沒確認');
    });

    it('區間查詢 → 切回月總覽：色面是月的字，不是「日期＋區間份數」混在一起', async () => {
      meals.range.mockReturnValue(of({ ...roster([row()]), meta: { ...monthMeta(4, 280).meta } }));
      component['switchMode']('range');
      await fixture.whenStable();
      fixture.detectChanges();
      meals.range.mockReturnValue(of(monthMeta(24, 1680)));
      component['switchMode']('month');
      await fixture.whenStable();
      fixture.detectChanges();
      expect(hero()).toContain('2026 年 10 月 24 份便當，');
      expect(hero()).not.toMatch(/\d+\/\d+/);
    });

    it('切月：新月摘要回來之前，色面不講上個月的份數（退回頁名）', async () => {
      meals.range.mockReturnValue(of(monthMeta(24, 1680)));
      component['switchMode']('month');
      await fixture.whenStable();
      fixture.detectChanges();
      expect(hero()).toContain('10 月 24 份便當，');
      meals.range.mockReturnValue(NEVER as never);
      (q('month-next') as HTMLButtonElement).click();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(component['headline']()).toBeNull();
      expect(hero()).not.toContain('24 份便當');
      expect(hero()).toContain('餐費管理');
    });

    it('日曆鈕開對話框（帶有記錄的日子），選了日期就進那天的名單', async () => {
      await enter([rec('2026-10-12')], ['2026-10-12', '2026-10-20']);
      dialogOpen.mockReturnValue({ onClose: of('2026-10-20') });
      meals.roster.mockClear();

      (q('open-calendar') as HTMLButtonElement).click();

      expect(dialogOpen).toHaveBeenCalledTimes(1);
      expect(dialogOpen.mock.calls[0]![1]).toMatchObject({ data: { markedDates: ['2026-10-12'] } });
      expect(meals.roster).toHaveBeenCalledWith('2026-10-20', 'campus-1');
    });

    it('日曆對話框取消：留在總覽，不打 roster', async () => {
      await enter([], ['2026-10-12']);
      meals.roster.mockClear();
      (q('open-calendar') as HTMLButtonElement).click();
      expect(meals.roster).not.toHaveBeenCalled();
      expect(q('month-days')).not.toBeNull();
    });

    it('讀不到：顯示載入失敗，不是空月份', async () => {
      meals.range.mockReturnValue(throwError(() => new Error('x')));
      component['switchMode']('month');
      await fixture.whenStable();
      fixture.detectChanges();
      expect(fixture.nativeElement.textContent).toContain('載入失敗');
    });
  });

  describe('區間匯出 CSV（#1314 ME3）', () => {
    const page = (n: number, count: number, total: number) => ({
      ...roster(
        Array.from({ length: count }, (_, i) =>
          row({ studentId: `s${n}-${i}`, recordId: `m${n}-${i}`, ordered: true }),
        ),
      ),
      meta: { total, chargeableCount: 0, totalAmount: 0, settledCount: 0, page: n, pageSize: 100 },
    });
    const popover = () => ({ hidePopover: vi.fn() }) as unknown as HTMLElement;
    let created: Blob[];
    beforeEach(() => {
      created = [];
      vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
        created.push(b as Blob);
        return 'blob:x';
      });
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    });
    afterEach(() => vi.restoreAllMocks());

    it('有記錄時出「匯出 CSV」；150 筆分兩頁撈（每頁 100），撈完一次下載 150 列', async () => {
      meals.range.mockReturnValue(of(page(1, 1, 1)));
      component['switchMode']('range');
      await fixture.whenStable();
      fixture.detectChanges();
      expect(
        (fixture.nativeElement as HTMLElement).querySelector('[data-testid="meals-export"]')
          ?.textContent,
      ).toContain('匯出 CSV');

      meals.range.mockReset();
      meals.range
        .mockReturnValueOnce(of(page(1, 100, 150)))
        .mockReturnValueOnce(of(page(2, 50, 150)));
      const pop = popover();
      await component['exportCsv'](pop);

      const calls = meals.range.mock.calls.map((c) => c[0] as { page: number; pageSize: number });
      expect(calls.map((c) => [c.page, c.pageSize])).toEqual([
        [1, 100],
        [2, 100],
      ]);
      expect(created).toHaveLength(1);
      // jsdom 的 Blob 沒有 text()
      const text = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.readAsText(created[0]!);
      });
      // 標題＋150 列＋最後一列註明（R34，#3371）
      expect(text.split('\r\n')).toHaveLength(152);
      expect(pop.hidePopover).toHaveBeenCalled();
    });

    // 匯出的是「目前篩選」：每一頁都要帶頂欄分校，不只第一頁；區間查詢沒有找學生了（#3118）
    it('有頂欄分校：每一頁的 range 參數都帶 campusId 與同一個區間、不帶 studentId', async () => {
      meals.range.mockReturnValue(of(page(1, 1, 1)));
      component['switchMode']('range');
      await fixture.whenStable();
      campusId.set('campus-9');
      const range = component['queriedRange']()!;

      meals.range.mockReset();
      meals.range
        .mockReturnValueOnce(of(page(1, 100, 150)))
        .mockReturnValueOnce(of(page(2, 50, 150)));
      await component['exportCsv'](popover());

      const calls = meals.range.mock.calls.map((c) => c[0]);
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call).toMatchObject({
          dateFrom: range.dateFrom,
          dateTo: range.dateTo,
          campusId: 'campus-9',
          pageSize: 100,
        });
        expect(call).not.toHaveProperty('studentId');
      }
    });

    it('撈到一半失敗：不下載半份、出錯誤提示、面板留著', async () => {
      meals.range.mockReturnValue(of(page(1, 1, 1)));
      component['switchMode']('range');
      await fixture.whenStable();
      const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
      meals.range.mockReset();
      meals.range
        .mockReturnValueOnce(of(page(1, 100, 150)))
        .mockReturnValueOnce(throwError(() => new Error('boom')));
      const pop = popover();
      await component['exportCsv'](pop);

      expect(created).toHaveLength(0);
      expect(pop.hidePopover).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }));
      expect(component['exporting']()).toBe(false);
    });
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  // #3114：色面寫這頁在看哪個分校（一個出口 app-campus-scope-line）
  it('#3114：色面副行寫「只顯示 文山旗艦校 的訂餐 · 切換分校」', () => {
    campusList.set([
      { id: 'campus-1', name: '文山旗艦校', attendanceMode: 'per_session' },
      { id: 'campus-2', name: '景美分校', attendanceMode: 'per_session' },
    ]);
    fixture.detectChanges();
    const line = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="campus-scope-line"]',
    )!;
    expect(line.textContent!.replace(/\s+/g, ' ').trim()).toBe(
      '只顯示 文山旗艦校 的訂餐 · 切換分校',
    );
    campusList.set([]);
  });

  it('進頁就取今天的名單', () => {
    expect(meals.roster).toHaveBeenCalledWith('2026-10-14', 'campus-1');
  });

  it('換日期會重新取名單', () => {
    meals.roster.mockClear();

    component['openDay']('2026-08-20');

    expect(meals.roster).toHaveBeenCalledWith('2026-08-20', 'campus-1');
  });

  describe('候選名單的預設值', () => {
    it('沒有記錄時照學生的 opt-in 預設勾選', async () => {
      meals.roster.mockReturnValue(
        of(
          roster([
            row({ studentId: 's1', mealDefault: true }),
            row({ studentId: 's2', mealDefault: false }),
          ]),
        ),
      );
      component['load']();
      await fixture.whenStable();

      expect(component['rows']()[0].ordered).toBe(true);
      expect(component['rows']()[1].ordered).toBe(false);
    });

    it('單價帶 org 的預設值', async () => {
      meals.roster.mockReturnValue(of(roster([row()], 75)));
      component['load']();
      await fixture.whenStable();

      expect(component['rows']()[0].unitPrice).toBe(75);
    });
  });

  describe('確認名單', () => {
    beforeEach(async () => {
      meals.roster.mockReturnValue(
        of(roster([row({ studentId: 's1' }), row({ studentId: 's2', mealDefault: false })])),
      );
      component['load']();
      await fixture.whenStable();
    });

    it('送出訂了的與沒訂的，沒訂的不是略過', () => {
      component['save']();

      const rows = meals.batch.mock.calls[0][1]!;
      expect(rows).toHaveLength(2);
      expect(rows.map((r) => r.ordered)).toEqual([true, false]);
    });

    it('寫入後重新取數，不自己猜 settled 與 recordId', async () => {
      meals.roster.mockClear();

      component['save']();
      await fixture.whenStable();

      expect(meals.roster).toHaveBeenCalled();
    });

    it('寫入失敗不會卡在 saving', async () => {
      meals.batch.mockReturnValue(throwError(() => new Error('boom')));

      component['save']();
      await fixture.whenStable();

      expect(component['saving']()).toBe(false);
    });

    /**
     * P0-1（Tester 抓到）：確認名單 100% 失敗，toast 顯示 `[object Object]`。
     * 後端某些錯誤的 `error` 欄位不是字串（例如驗證錯誤是物件），直接塞進
     * toast 的 detail 會被轉成 "[object Object]"，比沒有訊息更誤導。
     */
    it('後端回的 error 不是字串時，不顯示 [object Object]', async () => {
      meals.batch.mockReturnValue(
        throwError(() => ({ error: { error: { issues: ['unitPrice required'] } } })),
      );
      const addSpy = vi.spyOn(component['messageService'], 'add');

      component['save']();
      await fixture.whenStable();

      const call = addSpy.mock.calls.find((c) => c[0].severity === 'error');
      expect(call?.[0].detail).not.toContain('[object Object]');
      expect(typeof call?.[0].detail).toBe('string');
    });

    // 失敗訊息不能幾秒後自己消失——使用者要有時間看到、決定要不要重試
    it('失敗訊息不會自動消失', async () => {
      meals.batch.mockReturnValue(throwError(() => ({ error: { error: '寫入失敗' } })));
      const addSpy = vi.spyOn(component['messageService'], 'add');

      component['save']();
      await fixture.whenStable();

      const call = addSpy.mock.calls.find((c) => c[0].severity === 'error');
      expect(call?.[0].sticky).toBe(true);
    });

    /**
     * P1-7（Tester 抓到）：黏在底部的確認鈕跟表格同一片白，行政會把它讀成
     * 「表格的最後一列」，以為看到按鈕就是名單到底，漏勾沒捲到的學生直接訂錯份數。
     * 明寫總數是第二層防線——就算視覺分不開，文字也要講出邊界在哪。
     */
    it('儲存鈕旁明寫這天幾份、多少錢（錢只在儲存列出現一次，#3085）', () => {
      fixture.detectChanges();

      const count = fixture.nativeElement.querySelector('.meals__actions-count');
      expect(count?.textContent?.trim()).toBe('今天 1 份、NT$ 60');
    });
  });

  // 已結算的後端會擋並回 lockedStudentIds —— 前端不送，也要把擋下來的講出來
  describe('已結算的鎖', () => {
    beforeEach(async () => {
      meals.roster.mockReturnValue(
        of(
          roster([
            row({ studentId: 's1' }),
            row({ studentId: 's2', recordId: 'r2', ordered: true, settled: true }),
          ]),
        ),
      );
      component['load']();
      await fixture.whenStable();
    });

    it('已結算的不送出', () => {
      component['save']();

      const rows = meals.batch.mock.calls[0][1]!;
      expect(rows.map((r) => r.studentId)).toEqual(['s1']);
    });

    it('數得出這天有幾筆鎖住', () => {
      expect(component['settledCount']()).toBe(1);
    });

    it('全部勾選時跳過已結算的', () => {
      component['setAllOrdered'](false);

      const settled = component['rows']().find((r) => r.studentId === 's2');
      expect(settled?.ordered).toBe(true);
    });
  });

  describe('#1314 ME2/ME3 分章與已結算連帳單', () => {
    it('當日名單依班分章，章頭寫班名與位數', async () => {
      meals.roster.mockReturnValue(
        of(
          roster([
            row({ studentId: 's1', classNames: ['數學'] }),
            row({ studentId: 's2', classNames: ['數學'] }),
            row({ studentId: 's3', classNames: ['英文'] }),
          ]),
        ),
      );
      component['load']();
      await fixture.whenStable();
      fixture.detectChanges();

      const sections = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('section[data-chapter]'),
      );
      expect(sections.map((s) => s.getAttribute('aria-label')).sort()).toEqual(['數學', '英文']);
      // 章頭「N 位有課 · 訂 M」：兩位都平常訂 → 2 位有課 · 訂 2
      expect(
        sections
          .find((s) => s.getAttribute('aria-label') === '數學')
          ?.querySelector('[data-testid="chapter-head"]')
          ?.textContent?.replace(/\s+/g, ''),
      ).toBe('數學2位有課·訂2');
    });

    it('已開帳單的列：列尾是「已開帳單」灰 tag，沒有例外格可點', async () => {
      meals.roster.mockReturnValue(
        of(roster([row({ studentId: 's2', recordId: 'r2', ordered: true, settled: true })])),
      );
      component['load']();
      await fixture.whenStable();
      fixture.detectChanges();

      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('[data-testid="meal-state"]')!.textContent!.trim()).toBe('已開帳單');
      expect(el.querySelector('[data-testid="meal-exception"]')).toBeNull();
    });
  });

  // 靜靜截斷會讓後面的學生沒有記錄而且沒有徵兆。
  // **不經過 fixture.whenStable()**：渲染 301 列的 PrimeNG 輸入元件會爆堆疊，
  // 而這裡要驗的是擋不擋得住，不是畫得出來。
  it('超過後端一次的上限就擋住不送', () => {
    const many = Array.from({ length: 301 }, (_, i) =>
      row({ studentId: `s${i}`, studentName: `學生${i}` }),
    );
    component['rows'].set(rosterToDraft(many, 60));
    meals.batch.mockClear();

    expect(component['overBatchLimit']()).toBe(true);

    component['save']();

    expect(meals.batch).not.toHaveBeenCalled();
  });

  it('取數失敗時顯示失敗狀態而不是空名單', async () => {
    meals.roster.mockReturnValue(throwError(() => new Error('boom')));
    component['load']();
    await fixture.whenStable();

    expect(component['failed']()).toBe(true);
    expect(component['loading']()).toBe(false);
  });

  describe('合計', () => {
    it('訂了但不收費的算份數不算金額', async () => {
      meals.roster.mockReturnValue(
        of(
          roster([
            row({
              studentId: 's1',
              recordId: 'r1',
              ordered: true,
              chargeable: true,
              unitPrice: 60,
            }),
            row({
              studentId: 's2',
              recordId: 'r2',
              ordered: true,
              chargeable: false,
              unitPrice: 60,
            }),
          ]),
        ),
      );
      component['load']();
      await fixture.whenStable();

      expect(component['totals']()).toEqual({ ordered: 2, chargeable: 1, amount: 60 });
    });
  });

  describe('M1 頭部（A6）：色面句、分頁連結、日期欄、摘要列', () => {
    const q = (id: string) =>
      (fixture.nativeElement as HTMLElement).querySelector(`[data-testid="${id}"]`) as HTMLElement;
    /** n 位：前 ordered 位訂了、其中 handled 位已有記錄（recordId）；其餘沒處理 */
    const load = async (rows: MealRosterRow[]) => {
      meals.roster.mockReturnValue(of(roster(rows)));
      component['load']();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const person = (id: string, over: Partial<MealRosterRow> = {}) =>
      row({ studentId: id, studentName: id, mealDate: '2026-10-14', ...over });
    const handled = (id: string, ordered: boolean) =>
      person(id, { recordId: `r-${id}`, ordered, chargeable: true, unitPrice: 65 });

    it('每日色面句兩段：今天 N 位有課，／M 位訂便當，K 位還沒確認。；<br> 一個', async () => {
      await load([
        person('a'), // 沒存過，平常訂（建議）
        handled('b', true),
        handled('c', false),
      ]);

      expect(component['headline']()).toEqual({
        first: '今天 3 位有課，',
        second: '2 位訂便當，1 位還沒確認。',
      });
      expect(fixture.nativeElement.querySelectorAll('app-page-open br')).toHaveLength(1);
    });

    it('還沒確認 0／1／2 位（門檻 ±1）：0 位寫「都確認了」；按了沒存仍算還沒確認', async () => {
      await load([handled('a', true), handled('b', true)]);
      expect(component['headline']()!.second).toBe('2 位訂便當，都確認了。');
      await load([person('a'), handled('b', true)]);
      expect(component['headline']()!.second).toBe('2 位訂便當，1 位還沒確認。');
      await load([person('a'), person('b'), handled('c', true)]);
      expect(component['headline']()!.second).toBe('3 位訂便當，2 位還沒確認。');
      // 還沒確認＝還沒存過（#3085 D）：按一下變實心，但存之前人數不變
      toggleOrdered(0);
      expect(component['headline']()!.second).toBe('2 位訂便當，2 位還沒確認。');
    });

    it('章頭「N 位有課 · 訂 M」：M 是這班訂了幾位，不是總數（0／部分／全部）', async () => {
      await load([
        person('a', { classNames: ['數學'], recordId: 'r1', ordered: true }),
        person('b', { classNames: ['數學'], recordId: 'r2', ordered: false }),
        person('c', { classNames: ['英文'], recordId: 'r3', ordered: false }),
        person('d', { classNames: ['國文'], recordId: 'r4', ordered: true }),
        person('e', { classNames: ['國文'], recordId: 'r5', ordered: true }),
      ]);
      const heads = Object.fromEntries(
        Array.from(
          (fixture.nativeElement as HTMLElement).querySelectorAll('section[data-chapter]'),
        ).map((sec) => [
          sec.getAttribute('aria-label'),
          sec.querySelector('[data-testid="chapter-head"]')!.textContent!.replace(/\s+/g, ''),
        ]),
      );
      expect(heads).toEqual({
        數學: '數學2位有課·訂1',
        英文: '英文1位有課·訂0',
        國文: '國文2位有課·訂2',
      });
    });

    // #3100（擁有者 12-18）：日到班的分校看的是「今天到班的人」，不按班分章
    describe('日到班分校：一張按姓名的名單', () => {
      const sections = () =>
        Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('section')).filter(
          (sec) => sec.querySelector('[data-testid="meal-row"]'),
        );
      const names = () =>
        Array.from(
          (fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid="meal-row"] a'),
        ).map((a) => a.textContent!.trim());
      const roster = [
        person('陳宥安', { classNames: ['英文', '數學'], recordId: 'r1', ordered: true }),
        person('王柏翰', { classNames: ['數學'], recordId: 'r2', ordered: false }),
        person('林子晴', { classNames: ['英文'], recordId: 'r3', ordered: true }),
        person('張允澤', { classNames: [], recordId: 'r4', ordered: true }),
      ];
      afterEach(() => campusList.set([]));

      it('不出班章：有課的人一張名單、依姓名排；頂上一句「N 位有課 · 訂 M」；沒課但有訂照舊一章在最後', async () => {
        campusList.set([{ id: 'campus-1', attendanceMode: 'daily_checkin' }]);
        await load(roster);
        const chapters = (fixture.nativeElement as HTMLElement).querySelectorAll(
          'section[data-chapter]',
        );
        expect(Array.from(chapters).map((c) => c.getAttribute('aria-label'))).toEqual([
          '沒課但有訂',
        ]);
        expect(sections()).toHaveLength(2);
        expect(sections()[0]!.querySelector('h2')).toBeNull();
        // 送進來是 陳、王、林；照姓名（zh-Hant 筆畫）排成 王、林、陳
        expect(names().slice(0, 3)).toEqual(['王柏翰', '林子晴', '陳宥安']);
        expect(names().at(-1)).toBe('張允澤');
        expect(
          sections()[0]!.querySelector('[data-testid="roster-head"]')!.textContent!.trim(),
        ).toBe('3 位有課 · 訂 2');
      });

      it('班名當副行：每人都寫（多班用「、」接），不只寫跟章名不同的', async () => {
        campusList.set([{ id: 'campus-1', attendanceMode: 'daily_checkin' }]);
        await load(roster);
        const rowText = (name: string) =>
          Array.from(
            (fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid="meal-row"]'),
          )
            .find((r) => r.querySelector('a')!.textContent!.trim() === name)!
            .textContent!.replace(/\s+/g, '');
        expect(rowText('陳宥安')).toContain('英文、數學');
        expect(rowText('王柏翰')).toContain('數學');
        expect(rowText('林子晴')).toContain('英文');
      });

      it('換到隨堂點名的分校：排法跟著換回按班分章', async () => {
        campusList.set([
          { id: 'campus-1', attendanceMode: 'daily_checkin' },
          { id: 'campus-2', attendanceMode: 'per_session' },
        ]);
        await load(roster);
        expect(
          (fixture.nativeElement as HTMLElement).querySelector('[data-testid="roster-head"]'),
        ).not.toBeNull();
        campusId.set('campus-2');
        TestBed.tick();
        await fixture.whenStable();
        fixture.detectChanges();
        const labels = Array.from(
          (fixture.nativeElement as HTMLElement).querySelectorAll('section[data-chapter]'),
        ).map((c) => c.getAttribute('aria-label'));
        expect(labels).toEqual(['英文', '數學', '沒課但有訂']);
        expect(
          (fixture.nativeElement as HTMLElement).querySelector('[data-testid="roster-head"]'),
        ).toBeNull();
        campusId.set('campus-1');
      });
    });

    // #2924 A5：當天沒課但有訂餐紀錄的學生排在最後一章「沒課但有訂」，可以改、可以取消
    it('沒課但有訂：最後一章「沒課但有訂」，帶著他的記錄、勾選可改', async () => {
      await load([
        person('a', { classNames: ['數學'], recordId: 'r1', ordered: true }),
        person('張允澤', { classNames: [], recordId: 'r2', ordered: true, chargeable: true }),
      ]);
      const sections = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('section[data-chapter]'),
      );
      expect(sections.map((sec) => sec.getAttribute('aria-label'))).toEqual(['數學', '沒課但有訂']);
      expect(sections.at(-1)!.textContent).toContain('張允澤');
      expect(sections.at(-1)!.querySelector('h2')!.textContent!.trim()).toBe('沒課但有訂');
      expect(
        sections.at(-1)!.querySelector('[data-testid="chapter-head"] p')!.textContent!.trim(),
      ).toBe('1 位');
      // 「有課」不算沒課的那位；訂便當算
      expect(component['headline']()).toEqual({
        first: '今天 1 位有課，',
        second: '2 位訂便當，都確認了。',
      });
      const extra = component['rows']().find((r) => r.studentId === '張允澤')!;
      extra.ordered = false;
      component['rows'].set([...component['rows']()]);
      expect(component['changed']()).toBe(1);
    });

    it('不是今天就把「今天」換成 M/D（週）；時鐘跨過午夜時跟著變；不是今年帶年', async () => {
      await load([person('a')]);
      expect(component['headline']()!.first).toBe('今天 1 位有課，');
      today.set('2026-10-15'); // 台北過了午夜，頁面上的 10/14 就不是今天了
      expect(component['headline']()!.first).toBe('10/14（三） 1 位有課，');
      fixture.detectChanges();
      expect(q('day-title').textContent!.trim()).toBe('10/14（三）');
      component['openDay']('2026-10-15');
      await fixture.whenStable();
      expect(component['headline']()!.first).toBe('今天 1 位有課，');
      today.set('2027-01-02'); // 跨年：去年的日子帶年
      fixture.detectChanges();
      expect(component['headline']()!.first).toBe('2026/10/15（四） 1 位有課，');
      expect(q('day-title').textContent!.trim()).toBe('2026/10/15（四）');
    });

    it('載入中、失敗、空名單：色面退回頁名，不宣稱數字', async () => {
      expect(component['headline']()).toBeNull(); // 預設空名單
      expect(fixture.nativeElement.querySelector('app-page-open')!.textContent).toContain(
        '餐費管理',
      );
      meals.roster.mockReturnValue(throwError(() => new Error('boom')));
      component['load']();
      await fixture.whenStable();
      expect(component['headline']()).toBeNull();
    });

    it('區間色面句：起訖帶年（同年只在起日寫年）／N 份便當，NT$ X。數字取後端 meta', async () => {
      meals.range.mockReturnValue(
        of({
          ...roster([person('a')]),
          meta: {
            total: 2473,
            chargeableCount: 2400,
            totalAmount: 148190,
            settledCount: 0,
            page: 1,
            pageSize: 50,
          },
        }),
      );
      component['switchMode']('range');
      await fixture.whenStable();
      fixture.detectChanges();

      expect(component['headline']()).toEqual({
        first: '2026/10/1–10/14',
        second: '2473 份便當，NT$ 148,190。',
      });
    });

    it('四個分頁是文字連結：每日名單／月總覽／區間查詢／查學生（#3118），目前這個 aria-current＝page', async () => {
      await load([person('a')]);
      const tabs = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll(
          'nav[aria-label="餐費"] button[data-testid^="mode-"]',
        ),
      ).map((b) => b.textContent!.trim());
      expect(tabs).toEqual(['每日名單', '月總覽', '區間查詢', '查學生']);
      expect(q('mode-day').getAttribute('aria-current')).toBe('page');
      expect(q('mode-month').getAttribute('aria-current')).toBeNull();
      // 底線是整排共用的一條（#3773），每顆自己不畫
      const nav = fixture.nativeElement.querySelector('nav[aria-label="餐費"]') as HTMLElement;
      expect(nav.classList).toContain('selected-indicator--tab');
      expect(q('mode-day').classList).toContain('border-transparent');
      expect(q('mode-range').classList).toContain('border-transparent');
      expect(fixture.nativeElement.querySelector('p-selectbutton')).toBeNull();

      q('mode-range').click();
      fixture.detectChanges();
      expect(meals.range).toHaveBeenCalled();
      expect(q('mode-range').getAttribute('aria-current')).toBe('page');
      expect(q('mode-day').getAttribute('aria-current')).toBeNull();
    });

    describe('每日名單的單日 chip：‹ 今天 10/14（三）▾ ›（沒有原生日期欄、沒有回總覽）', () => {
      it('沒有原生日期欄、沒有「回 N 月總覽」；chip 寫「今天 10/14（三）」', () => {
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('input[type="date"]')).toBeNull();
        expect(q('back-to-month')).toBeNull();
        expect(q('day-title').textContent!.trim()).toBe('今天 10/14（三）');
      });

      it('前一天／後一天各打那天的 roster，chip 跟著變（跨月 ±1 天）', async () => {
        meals.roster.mockClear();
        component['openDay']('2026-10-01');
        await fixture.whenStable();
        q('day-prev').click();
        await fixture.whenStable();
        fixture.detectChanges();
        expect(meals.roster).toHaveBeenLastCalledWith('2026-09-30', 'campus-1');
        expect(q('day-title').textContent!.trim()).toBe('9/30（三）');
        q('day-next').click();
        q('day-next').click();
        await fixture.whenStable();
        fixture.detectChanges();
        expect(meals.roster).toHaveBeenLastCalledWith('2026-10-02', 'campus-1');
        expect(q('mode-day').getAttribute('aria-current')).toBe('page');
      });

      it('點 chip 開日曆（停在名單那天），選了日期就換那天', async () => {
        dialogOpen.mockReturnValue({ onClose: of('2026-10-20') });
        fixture.detectChanges();
        q('day-title').click();
        await fixture.whenStable();
        fixture.detectChanges();
        expect(dialogOpen.mock.calls.at(-1)![1]).toMatchObject({ data: { date: '2026-10-14' } });
        expect(meals.roster).toHaveBeenLastCalledWith('2026-10-20', 'campus-1');
      });
    });

    it('預設日期取台北日界線：月底 15:59Z 還是 10/31、16:00Z 已是 11/1', async () => {
      // 替身用真正的台北日算法算「現在」，不靠固定字串 —— 這樣才測得到元件有沒有拿它當初值
      const taipei = (iso: string) => taipeiDateString(Date.parse(iso));
      for (const [now, expected] of [
        ['2026-10-31T15:59:00Z', '10/31（六）'],
        ['2026-10-31T16:00:00Z', '11/1（日）'],
      ] as const) {
        TestBed.resetTestingModule();
        meals.range.mockReset().mockReturnValue(of(roster([])));
        await TestBed.configureTestingModule({
          imports: [MealsComponent],
          providers: [
            MessageService,
            provideRouter([]),
            { provide: MealsService, useValue: meals },
            { provide: BillingRunsService, useValue: billingRuns },
            { provide: SessionsService, useValue: sessions },
            { provide: DialogService, useValue: { open: dialogOpen } },
            { provide: OverlayContainerService, useValue: { getContainer: () => null } },
            ...campusProviders,
            { provide: SystemClockService, useValue: { todayTaipei: () => taipei(now) } },
          ],
        }).compileComponents();
        const f = TestBed.createComponent(MealsComponent);
        f.componentRef.setInput('page', { label: '餐費管理' });
        await f.whenStable();
        f.detectChanges();
        expect(
          (f.nativeElement as HTMLElement).querySelector('[data-testid="day-title"]')!.textContent,
        ).toContain(expected);
      }
    });

    it('總結列：N 訂・M 不訂（含建議），不寫錢、不寫還沒確認；已開帳單才多一段', async () => {
      await load([
        handled('a', true),
        person('b', { recordId: 'r-b', ordered: true, chargeable: false, unitPrice: 65 }),
        handled('c', false),
        person('d', { mealDefault: false }), // 沒存過、平常不訂（建議）
      ]);
      const text = q('meals-summary').textContent!.replace(/\s+/g, ' ');
      expect(text).toContain('2 訂');
      expect(text).toContain('2 不訂');
      expect(text).not.toContain('NT$');
      expect(text).not.toContain('還沒確認');
      expect(text).not.toContain('已開帳單');

      await load([
        handled('a', true),
        person('s', { recordId: 'r-s', ordered: true, settled: true }),
      ]);
      expect(q('meals-summary').textContent).toContain('（1 位已開帳單，鎖住不能改）');
    });

    it('「全部訂／全部不訂」在摘要列，不在工具列；已結算的不動', async () => {
      await load([
        handled('a', true),
        handled('b', true),
        person('s', { recordId: 'r-s', ordered: true, settled: true }),
      ]);
      expect(q('bulk-all-on').closest('[data-testid="meals-summary"]')).not.toBeNull();
      q('bulk-all-off').click();
      fixture.detectChanges();
      expect(component['totals']().ordered).toBe(1); // 只剩已結算的那位
      q('bulk-all-on').click();
      fixture.detectChanges();
      expect(component['totals']().ordered).toBe(3);
    });

    it('「收不收費由你判斷」只在例外面板裡一句，頁面上沒有灰底說明框、儲存列也沒有', async () => {
      await load([person('a')]);
      expect(q('meals-note')).toBeNull();
      const bar = fixture.nativeElement.querySelector('[data-testid="save-bar"]') as HTMLElement;
      expect(bar.textContent).not.toContain('判斷');
      openPanel(0);
      expect(panelField('meals-note').textContent).toContain('收不收費由你判斷');
    });

    // ME1（A6 meals.html：名字下的請假提示＋說明框後半句，只在今天）。字寫「今天有請假」不寫「今天請假」：
    // 按日判斷，半天假的學生可能照樣來吃飯 —— 是提醒不是結論（計畫席 11-02，R5）
    it('今天：有請假的列名字下寫「今天有請假」；沒請假、讀不到（null）的不寫', async () => {
      await load([
        person('a', { onLeave: true }),
        person('b', { onLeave: true }),
        person('c', { onLeave: false }),
        person('d', { onLeave: null }),
      ]);
      const tags = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid="meal-on-leave"]'),
      );
      expect(tags.map((t) => t.textContent?.trim())).toEqual(['今天有請假', '今天有請假']);
      // 只是提醒（規則 4）：不改訂不訂
      expect(component['rows']().map((r) => r.ordered)).toEqual([true, true, true, true]);
    });

    it('不是今天：不顯示請假提示（「今天有請假」只對今天說得通）', async () => {
      component['dateStr'].set('2026-10-13');
      await load([person('a', { onLeave: true, mealDate: '2026-10-13' })]);
      expect(q('meal-on-leave')).toBeNull();
    });

    it('區間模式的摘要列不放批次鈕與說明', async () => {
      meals.range.mockReturnValue(of(roster([person('a')])));
      component['switchMode']('range');
      await fixture.whenStable();
      fixture.detectChanges();
      expect(q('bulk-all-on')).toBeNull();
      expect(q('meals-note')).toBeNull();
      expect(q('meals-summary').textContent).toContain('筆');
    });
  });

  describe('區間查詢', () => {
    it('點進一天走 roster；整頁名單不走 range', () => {
      meals.roster.mockClear();
      meals.range.mockClear();
      component['openDay']('2026-10-15');
      expect(meals.roster).toHaveBeenCalled();
      // 每日名單不打 range（月摘要只屬於月總覽，#3085）
      expect(meals.range).not.toHaveBeenCalled();
    });

    it('切到區間模式改打 range', () => {
      meals.roster.mockClear();

      component['switchMode']('range');

      expect(meals.range).toHaveBeenCalled();
      expect(meals.roster).not.toHaveBeenCalled();
    });

    // 不帶區間後端會回 400
    it('切到區間時自動給一個預設區間', () => {
      component['switchMode']('range');

      const params = meals.range.mock.calls[0][0] as { dateFrom: string; dateTo: string };
      expect(params.dateFrom).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(params.dateTo).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('從區間切回月總覽：打整月的區間 API（逐頁）與課表，不打 roster', async () => {
      component['switchMode']('range');
      meals.range.mockClear();
      meals.roster.mockClear();
      sessions.list.mockClear();

      component['switchMode']('month');
      await fixture.whenStable();

      expect(meals.roster).not.toHaveBeenCalled();
      expect(sessions.list).toHaveBeenCalledTimes(1);
      expect(meals.range).toHaveBeenCalled();
    });

    it('同一個模式再切一次不重打', () => {
      component['switchMode']('range');
      meals.range.mockClear();

      component['switchMode']('range');

      expect(meals.range).not.toHaveBeenCalled();
    });

    // 區間的數字要取後端的 meta —— 前端手上只有當頁
    it('分頁總數取後端的 meta.total 不是當頁長度', async () => {
      meals.range.mockReturnValue(
        of({
          data: [row({ recordId: 'r1', ordered: true })],
          defaultUnitPrice: 60,
          meta: {
            total: 412,
            chargeableCount: 380,
            totalAmount: 22800,
            settledCount: 300,
            page: 1,
            pageSize: 50,
          },
        }),
      );
      component['switchMode']('range');
      await fixture.whenStable();

      expect(component['pagination']().totalRecords).toBe(412);
      expect(component['summary']()?.totalAmount).toBe(22800);
    });

    it('取數失敗時把統計清掉，不留上一次的數字', async () => {
      meals.range.mockReturnValue(throwError(() => new Error('boom')));
      component['switchMode']('range');
      await fixture.whenStable();

      expect(component['summary']()).toBeNull();
      expect(component['failed']()).toBe(true);
    });
  });

  describe('備註', () => {
    it('沒有備註時是空字串，不是字面上的 null', async () => {
      meals.roster.mockReturnValue(
        of(roster([row({ recordId: 'r1', ordered: true, note: null })])),
      );
      component['load']();
      await fixture.whenStable();

      expect(component['rows']()[0].note).toBe('');
    });

    it('備註跟著送出', async () => {
      meals.roster.mockReturnValue(
        of(roster([row({ recordId: 'r1', ordered: true, note: '素食' })])),
      );
      component['load']();
      await fixture.whenStable();

      component['save']();

      expect(meals.batch.mock.calls[0][1]![0].note).toBe('素食');
    });
  });

  /**
   * #710：切到「區間查詢」而區間內沒有餐記錄時，空狀態講的是**當日模式**的字
   * （「這天沒有候選名單 / 候選名單來自當天有課的班級」）。
   *
   * **而摘要句包在 `rows().length > 0` 裡面，空清單時不印** ——
   * 於是整個畫面上**沒有任何東西說明剛才查的是哪一段期間**，
   * 使用者能得到的結論是「這天沒排課」，實際情況是「這段期間沒有人被登記過餐」。
   * **兩件事。**
   */
  describe('#710 區間查詢的空狀態', () => {
    /** 走篩選列的「期間：自訂」＋日期區間（#3085）：兩端都選了才查 */
    const day = (iso: string) => new Date(`${iso}T00:00:00`);
    const setRange = (from: string, to: string) => {
      component['onRangeFieldChange']({ key: 'period', value: 'custom' });
      component['onCustomRange']([day(from), day(to)]);
      fixture.detectChanges();
    };
    const emptyStateText = () =>
      (fixture.nativeElement.querySelector('app-empty-state')?.textContent ?? '').replace(
        /\s+/g,
        ' ',
      );

    it('區間模式的空狀態不得講「這天」', async () => {
      component['switchMode']('range');
      setRange('2026-09-01', '2026-09-12');
      await fixture.whenStable();
      fixture.detectChanges();

      const text = emptyStateText();
      expect(text).not.toContain('這天');
      expect(text).not.toContain('候選名單');
    });

    it('空狀態要寫出實際查詢的區間 —— 那是畫面上唯一能說明「查了什麼」的地方', async () => {
      component['switchMode']('range');
      setRange('2026-09-01', '2026-09-12');
      await fixture.whenStable();
      fixture.detectChanges();

      const text = emptyStateText();
      expect(text).toContain('2026-09-01');
      expect(text).toContain('2026-09-12');
    });

    /** 自訂區間只點了第一下（迄日 null）：不查，空狀態仍講上一次實際查的區間 */
    it('自訂區間只選了起日：不查，空狀態仍講上一次實際查的區間', async () => {
      component['switchMode']('range');
      setRange('2026-09-01', '2026-09-12');
      await fixture.whenStable();
      fixture.detectChanges();

      meals.range.mockClear();
      component['onCustomRange']([day('2026-08-03'), null]);
      await fixture.whenStable();
      fixture.detectChanges();

      expect(meals.range).not.toHaveBeenCalled();
      expect(component['queriedRange']()).toEqual({
        dateFrom: '2026-09-01',
        dateTo: '2026-09-12',
      });
      const text = emptyStateText();
      expect(text).toContain('2026-09-01');
      expect(text).toContain('2026-09-12');
    });

    /**
     * **反向對照**：當日模式的空狀態不能被改掉。
     * 它那兩句話是對的 —— 當日名單確實來自「當天有課的班級」。
     */
    it('每日名單的空狀態講「這天」與來源（有課的班級）', async () => {
      await fixture.whenStable();
      fixture.detectChanges();

      const text = emptyStateText();
      expect(text).toContain('這天沒有名單');
      expect(
        (fixture.nativeElement as HTMLElement)
          .querySelector('[data-testid="empty-state-illustration"]')
          ?.getAttribute('src'),
      ).toBe('/illustrations/empty/quiet-day-256.png');
      expect(text).toContain('名單來自當天有課的班級');
      expect(text).not.toContain('候選');
    });
  });

  describe('M2 列版型（A6）：自訂列、有修改才出現的確認列、區間依日分章', () => {
    const q = (id: string) =>
      (fixture.nativeElement as HTMLElement).querySelector(`[data-testid="${id}"]`) as HTMLElement;
    const all = (id: string) =>
      Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll(`[data-testid="${id}"]`),
      ) as HTMLInputElement[];
    const settle = async () => {
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const loadDay = async (rows: MealRosterRow[]) => {
      meals.roster.mockReturnValue(of(roster(rows)));
      component['load']();
      await settle();
    };
    const person = (id: string, over: Partial<MealRosterRow> = {}) =>
      row({ studentId: id, studentName: id, mealDate: '2026-10-14', ...over });
    const handled = (id: string, over: Partial<MealRosterRow> = {}) =>
      person(id, { recordId: `r-${id}`, ordered: true, chargeable: true, unitPrice: 65, ...over });
    const fire = (el: HTMLInputElement, value: string) => {
      el.value = value;
      el.dispatchEvent(
        new Event(el.type === 'text' && el.inputMode === 'numeric' ? 'change' : 'input'),
      );
    };
    const lastBatch = () => meals.batch.mock.calls.at(-1)![1]!;

    describe('當日列', () => {
      it('一位學生一列，不再是 responsive-table', async () => {
        await loadDay([handled('a'), handled('b'), handled('c')]);
        expect(all('meal-row')).toHaveLength(3);
        expect(fixture.nativeElement.querySelector('app-responsive-table, table')).toBeNull();
      });

      it('二段式 → 寫入 payload：訂餐／收費／單價／備註一個字不變；沒有訂餐勾選框', async () => {
        await loadDay([handled('a', { note: '素食' })]);
        expect(fixture.nativeElement.querySelector('input[type="checkbox"]')).toBeNull();
        component['save']();
        expect(lastBatch()).toEqual([
          { studentId: 'a', ordered: true, chargeable: true, unitPrice: 65, note: '素食' },
        ]);

        all('meal-order-off')[0].click();
        fixture.detectChanges();
        component['save']();
        expect(lastBatch()).toEqual([
          { studentId: 'a', ordered: false, chargeable: true, unitPrice: 65, note: '素食' },
        ]);
      });

      // #3085 D（計畫席 12-17）：沒存過的列照平常預帶一段、畫成建議；按一下才實心；存檔照舊送全部列
      it('沒存過的列：照平常預帶訂／不訂（建議，旁邊寫「平常」），兩段永遠有一段被選', async () => {
        await loadDay([person('u1'), person('u2', { mealDefault: false }), handled('h')]);
        const pressed = (id: string) => all(id).map((b) => b.getAttribute('aria-pressed'));
        expect(pressed('meal-order-on')).toEqual(['true', 'false', 'true']);
        expect(pressed('meal-order-off')).toEqual(['false', 'true', 'false']);
        // 「平常」只出現在還沒確認的兩列
        const rows = all('meal-row');
        expect(rows.map((r) => !!r.querySelector('[data-testid="meal-suggested"]'))).toEqual([
          true,
          true,
          false,
        ]);
        expect(component['rows']().map((r) => r.confirmed)).toEqual([false, false, true]);
      });

      it('按跟建議一樣的那段也算確認（實心、「平常」消失），但不算改動', async () => {
        await loadDay([person('u1')]);
        all('meal-order-on')[0].click();
        fixture.detectChanges();
        expect(q('meal-suggested')).toBeNull();
        expect(component['rows']()[0].confirmed).toBe(true);
        expect(component['changed']()).toBe(0);
      });

      it('還沒確認的列存檔照現行送（平常訂送 true、平常不訂送 false）——payload 不變', async () => {
        await loadDay([person('u1'), person('u2', { mealDefault: false })]);
        component['save']();
        expect(lastBatch()).toEqual([
          { studentId: 'u1', ordered: true, chargeable: true, unitPrice: 60, note: null },
          { studentId: 'u2', ordered: false, chargeable: true, unitPrice: 60, note: null },
        ]);
      });

      it('列尾例外格：平常只寫單價；不收費、有備註才外露 tag；不訂寫「—」', async () => {
        await loadDay([
          handled('a'),
          handled('b', { chargeable: false, note: '素食' }),
          handled('c', { ordered: false }),
        ]);
        const cells = all('meal-exception').map((c) => c.textContent!.replace(/\s+/g, ' ').trim());
        expect(cells).toEqual(['65 元', '65 元不收費素食', '—']);
        expect(all('meal-tag').map((t) => t.textContent!.trim())).toEqual(['不收費', '素食']);
      });

      it('點例外格開面板改那一列；沒訂 → 單價與收費停用，備註可改；按訂 → 啟用', async () => {
        await loadDay([handled('a', { ordered: false }), handled('b')]);
        expect(panelField('meal-price')).toBeNull(); // 面板沒開不畫欄位
        openPanel(0);
        expect(
          (fixture.nativeElement as HTMLElement)
            .querySelector('#meal-exception-title')!
            .textContent!.trim(),
        ).toBe('a');
        expect(panelField('meal-price').disabled).toBe(true);
        expect(panelField('meal-chargeable').disabled).toBe(true);
        expect(panelField('meal-note').disabled).toBe(false);

        all('meal-order-on')[0].click();
        fixture.detectChanges();
        expect(panelField('meal-price').disabled).toBe(false);
        expect(panelField('meal-chargeable').disabled).toBe(false);

        openPanel(1);
        expect(
          (fixture.nativeElement as HTMLElement)
            .querySelector('#meal-exception-title')!
            .textContent!.trim(),
        ).toBe('b');
      });

      it('已開帳單整列鎖住：二段式停用、沒有例外格', async () => {
        await loadDay([handled('a', { settled: true })]);
        expect(all('meal-order-on')[0].disabled).toBe(true);
        expect(all('meal-order-off')[0].disabled).toBe(true);
        expect(q('meal-exception')).toBeNull();
        expect(q('meal-suggested')).toBeNull();
        expect(q('meal-state').textContent!.trim()).toBe('已開帳單');
      });

      it('學生名是連到學生檔案的連結', async () => {
        await loadDay([handled('stu-9')]);
        expect(q('meal-row').querySelector('a[href="/admin/students/stu-9"]')).not.toBeNull();
      });

      it.each([
        ['70', 70],
        ['0', 0],
        ['1', 1],
        ['65元', 65],
      ])('單價輸入 %s → 送出 %s', async (typed, price) => {
        await loadDay([handled('a')]);
        openPanel(0);
        fire(panelField('meal-price'), typed);
        fixture.detectChanges();
        component['save']();
        expect(lastBatch()[0].unitPrice).toBe(price);
      });

      it.each(['', '元', '  '])(
        '單價清空或沒有數字（%j）→ 還原成目前單價、不改資料',
        async (typed) => {
          await loadDay([handled('a')]);
          openPanel(0);
          const input = panelField('meal-price');
          fire(input, typed);
          expect(input.value).toBe('65');
          component['save']();
          expect(lastBatch()[0].unitPrice).toBe(65);
        },
      );

      it('備註跟著送出；清空送 null（不是空字串）', async () => {
        await loadDay([handled('a', { note: '素食' })]);
        openPanel(0);
        fire(panelField('meal-note'), '');
        fixture.detectChanges();
        component['save']();
        expect(lastBatch()[0].note).toBeNull();
      });
    });

    describe('確認列：有改動或還有人沒處理才出現', () => {
      // 句子是 p 自己的字，小字（共 N 位…）在同一個 p 裡（A6 `.savebar p`）
      const lead = () => (q('save-bar-lead').firstChild as Text).textContent!.trim();

      it('全部處理過、沒動 → 不出現', async () => {
        await loadDay([handled('a'), handled('b')]);
        expect(q('save-bar')).toBeNull();
      });

      it.each([1, 2])('%s 位還沒確認 → 出現，寫「N 位還沒確認」（門檻 ±1）', async (n) => {
        await loadDay([handled('h'), ...Array.from({ length: n }, (_, i) => person(`u${i}`))]);
        expect(lead()).toBe(`${n} 位還沒確認`);
      });

      it('改 1 位 → 出現「改了 1 位」；改 2 位 → 「改了 2 位」', async () => {
        await loadDay([handled('a'), handled('b'), handled('c')]);
        toggleOrdered(0);
        expect(lead()).toBe('改了 1 位');
        toggleOrdered(1);
        expect(lead()).toBe('改了 2 位');
      });

      it('改了又改回原值 → 確認列收起來', async () => {
        await loadDay([handled('a')]);
        toggleOrdered(0);
        expect(q('save-bar')).not.toBeNull();
        toggleOrdered(0);
        expect(q('save-bar')).toBeNull();
      });

      it('同一列改了三個欄位也只算一位', async () => {
        await loadDay([handled('a')]);
        openPanel(0);
        fire(panelField('meal-price'), '70');
        fire(panelField('meal-note'), '素食');
        panelField('meal-chargeable').click();
        fixture.detectChanges();
        expect(lead()).toBe('改了 1 位');
      });

      it('改了 1 位、另有 2 位還沒確認 → 大字「2 位還沒確認」，小字接「改了 1 位」', async () => {
        await loadDay([handled('a'), person('u1'), person('u2')]);
        toggleOrdered(0);
        expect(lead()).toBe('2 位還沒確認');
        expect(q('save-bar').textContent).toContain('改了 1 位 · 今天 2 份、NT$ 120');
      });

      it('「全部不訂」造成的改動也算；已結算的不算', async () => {
        await loadDay([handled('a'), handled('b'), handled('s', { settled: true })]);
        q('bulk-all-off').click();
        fixture.detectChanges();
        expect(lead()).toBe('改了 2 位');
      });

      it('只有已結算的未處理列 → 不出現（鎖住的不用確認）', async () => {
        await loadDay([person('s', { settled: true, recordId: null })]);
        expect(q('save-bar')).toBeNull();
      });

      it('小字寫這天幾份、要收費多少（錢只在這裡）；別天寫 M/D', async () => {
        await loadDay([handled('a'), handled('b', { chargeable: false }), person('u')]);
        const small = () => q('save-bar').querySelector('small')!.textContent!.trim();
        expect(small()).toBe('今天 3 份、NT$ 125');
        component['openDay']('2026-10-13');
        await settle();
        expect(small()).toBe('10/13 3 份、NT$ 125');
      });

      it('確認成功重載後，快照換成新資料 → 確認列收起來', async () => {
        await loadDay([handled('a')]);
        toggleOrdered(0);
        meals.batch.mockReturnValue(
          of({ updated: 1, lockedStudentIds: [], otherCampusStudentIds: [] }),
        );
        meals.roster.mockReturnValue(of(roster([handled('a', { ordered: false })])));
        component['save']();
        await settle();
        expect(q('save-bar')).toBeNull();
      });

      it('確認鈕在確認列裡，按下去走 save（payload 同舊版）', async () => {
        await loadDay([person('u')]);
        meals.batch.mockClear();
        (q('save-bar').querySelector('button') as HTMLButtonElement).click();
        expect(meals.batch).toHaveBeenCalledWith(
          '2026-10-14',
          [{ studentId: 'u', ordered: true, chargeable: true, unitPrice: 60, note: null }],
          'campus-1',
        );
      });

      it('區間模式沒有確認列', async () => {
        await loadDay([person('u')]);
        meals.range.mockReturnValue(of(roster([])));
        component['switchMode']('range');
        await settle();
        expect(q('save-bar')).toBeNull();
      });
    });

    describe('區間查詢：原生起訖欄、依日分章的唯讀列', () => {
      const rangeRow = (id: string, date: string, over: Partial<MealRosterRow> = {}) =>
        handled(id, { mealDate: date, classNames: [], mealDefault: false, ...over });
      const rangeRes = (rows: MealRosterRow[], total = rows.length) => ({
        ...roster(rows),
        meta: { ...roster(rows).meta, total },
      });
      const goRange = async (rows: MealRosterRow[], total?: number) => {
        meals.range.mockReturnValue(of(rangeRes(rows, total)));
        component['switchMode']('range');
        await settle();
      };
      const lastRange = () => meals.range.mock.calls.at(-1)![0] as Record<string, unknown>;

      it('工具列是共用篩選列（#3085）：只有期間一欄（預設這個月＝1 日～今天）、沒有找學生（#3118 搬去查學生）；沒有「查詢條件」對話框', async () => {
        await goRange([]);
        expect(q('meals-from')).toBeNull();
        expect(fixture.nativeElement.querySelector('app-filter-bar')).not.toBeNull();
        expect(fixture.nativeElement.querySelector('app-student-autocomplete')).toBeNull();
        const fields = component['rangeFields']();
        expect(fields.map((f) => f.key)).toEqual(['period']);
        expect(fields[0]!.options.map((o) => o.label)).toEqual([
          '這個月',
          '上個月',
          '這學期',
          '最近 7 天',
          '最近 30 天',
          '自訂',
        ]);
        expect(fields[0]!.value).toBe('month');
        expect(lastRange()).toMatchObject({ dateFrom: '2026-10-01', dateTo: '2026-10-14' });
        expect(dialogOpen).not.toHaveBeenCalled();
        expect(q('range-custom')).toBeNull();
      });

      it.each([
        ['last-month', '2026-09-01', '2026-09-30'],
        // 固定校曆：上學期 8/1–1/31（#3102）
        ['semester', '2026-08-01', '2027-01-31'],
        ['7', '2026-10-08', '2026-10-14'],
        ['30', '2026-09-15', '2026-10-14'],
        ['month', '2026-10-01', '2026-10-14'],
      ])('期間 %s → 查 %s～%s、回第 1 頁', async (value, from, to) => {
        await goRange([]);
        component['currentPage'].set(3);
        component['onRangeFieldChange']({ key: 'period', value });
        expect(lastRange()).toMatchObject({ dateFrom: from, dateTo: to, page: 1 });
      });

      it('期間選自訂：先不查、多一個日期區間欄；兩端選完才用字串查', async () => {
        await goRange([]);
        meals.range.mockClear();
        component['onRangeFieldChange']({ key: 'period', value: 'custom' });
        fixture.detectChanges();
        expect(meals.range).not.toHaveBeenCalled();
        expect(q('range-custom')).not.toBeNull();
        // 日期欄先帶目前查的起訖（這個月 10/1～10/14），不是空的
        expect(
          component['customRange']()!.map((d) => (d ? format(d, 'yyyy-MM-dd') : null)),
        ).toEqual(['2026-10-01', '2026-10-14']);
        component['onCustomRange']([new Date(2026, 8, 30), new Date(2026, 9, 5)]);
        expect(lastRange()).toMatchObject({
          dateFrom: '2026-09-30',
          dateTo: '2026-10-05',
          page: 1,
        });
      });

      it('依日期分章，新的在上；章頭寫 M/D、份數與週幾', async () => {
        await goRange([
          rangeRow('a', '2026-10-11'),
          rangeRow('b', '2026-10-14'),
          rangeRow('c', '2026-10-14'),
          rangeRow('d', '2026-10-12'),
        ]);
        const heads = all('chapter-head').map((h) => h.textContent!.replace(/\s+/g, ' ').trim());
        expect(heads).toEqual(['10/14 2 份 · 三', '10/12 1 份 · 一', '10/11 1 份 · 日']);
      });

      it('章頭份數只算有訂的，沒訂的那列照樣列出', async () => {
        await goRange([
          rangeRow('a', '2026-10-14'),
          rangeRow('b', '2026-10-14', { ordered: false }),
        ]);
        expect(q('chapter-head').textContent!.replace(/\s+/g, ' ')).toContain('1 份');
        expect(all('range-row')).toHaveLength(2);
      });

      it('列是唯讀的：沒有任何輸入控制項', async () => {
        await goRange([rangeRow('a', '2026-10-14')]);
        expect(q('range-row').querySelector('input, select, textarea, p-checkbox')).toBeNull();
      });

      it('金額欄：NT$ 單價／沒訂（不收費照寫單價，另出 tag）', async () => {
        await goRange([
          rangeRow('a', '2026-10-14'),
          rangeRow('b', '2026-10-14', { chargeable: false }),
          rangeRow('c', '2026-10-14', { ordered: false }),
        ]);
        expect(all('range-amount').map((e) => e.textContent!.trim())).toEqual([
          'NT$ 65',
          'NT$ 65',
          '沒訂',
        ]);
      });

      it('不寫「已存」：只在有差時出 tag（不收費、已開帳單）', async () => {
        await goRange([
          rangeRow('a', '2026-10-14', { settled: true }),
          rangeRow('b', '2026-10-14'),
          rangeRow('c', '2026-10-14', { chargeable: false, settled: true }),
          rangeRow('d', '2026-10-14', { chargeable: false }),
        ]);
        const tags = all('range-row').map((r) =>
          [...r.querySelectorAll('[data-testid="range-tag"]')].map((t) => t.textContent!.trim()),
        );
        // d：訂了但不收費、還沒開帳單——也要出 tag（只看已開帳單會漏掉它）
        expect(tags).toEqual([['已開帳單'], [], ['不收費', '已開帳單'], ['不收費']]);
        expect(
          all('range-row')
            .map((r) => r.textContent)
            .join(),
        ).not.toContain('已存');
      });

      it('學生名連到學生檔案；有備註才多一段字', async () => {
        await goRange([
          rangeRow('stu-1', '2026-10-14', { note: '素食' }),
          rangeRow('b', '2026-10-14'),
        ]);
        const rows = all('range-row');
        expect(rows[0].querySelector('a[href="/admin/students/stu-1"]')).not.toBeNull();
        expect(rows[0].textContent).toContain('素食');
        expect(rows[1].textContent).not.toContain('素食');
      });

      describe('分頁（每頁 50）', () => {
        it.each([
          [50, false],
          [51, true],
        ])('總數 %s 筆 → 分頁列出現：%s（門檻 ±1）', async (total, shown) => {
          await goRange([rangeRow('a', '2026-10-14')], total);
          expect(q('pager') !== null).toBe(shown);
        });

        it('第 1／3 頁：上一頁停用；下一頁 → 查第 2 頁；最後一頁下一頁停用', async () => {
          await goRange([rangeRow('a', '2026-10-14')], 120);
          expect(q('pager').textContent).toContain('第 1／3 頁');
          expect((q('pager-prev') as HTMLButtonElement).disabled).toBe(true);

          q('pager-next').click();
          expect(lastRange()).toMatchObject({ page: 2 });
          fixture.detectChanges();
          q('pager-next').click();
          expect(lastRange()).toMatchObject({ page: 3 });
          fixture.detectChanges();
          expect((q('pager-next') as HTMLButtonElement).disabled).toBe(true);
        });

        it('最後一頁再往後翻不查', async () => {
          await goRange([rangeRow('a', '2026-10-14')], 120);
          component['goPage'](1);
          component['goPage'](1);
          meals.range.mockClear();
          component['goPage'](1);
          expect(meals.range).not.toHaveBeenCalled();
          expect(component['currentPage']()).toBe(3);
        });

        it('越界的翻頁不查', async () => {
          await goRange([rangeRow('a', '2026-10-14')], 120);
          meals.range.mockClear();
          component['goPage'](-1);
          expect(meals.range).not.toHaveBeenCalled();
        });
      });
    });

    describe('載入防亂序（switchMap）', () => {
      it('先查 9/1、再查 9/2，9/1 的回應晚到也不能蓋掉 9/2', async () => {
        const slow = new Subject<ReturnType<typeof roster>>();
        const fast = new Subject<ReturnType<typeof roster>>();
        meals.roster.mockReset().mockReturnValueOnce(slow).mockReturnValueOnce(fast);

        component['openDay']('2026-09-01');
        component['openDay']('2026-09-02');
        fast.next(roster([person('new')]));
        slow.next(roster([person('old1'), person('old2')]));

        expect(component['rows']().map((r) => r.studentId)).toEqual(['new']);
        expect(component['loading']()).toBe(false);
      });

      it('舊請求晚到的失敗也不能把新名單換成失敗畫面', async () => {
        const slow = new Subject<ReturnType<typeof roster>>();
        const fast = new Subject<ReturnType<typeof roster>>();
        meals.roster.mockReset().mockReturnValueOnce(slow).mockReturnValueOnce(fast);

        component['openDay']('2026-09-01');
        component['openDay']('2026-09-02');
        fast.next(roster([person('new')]));
        slow.error(new Error('late'));

        expect(component['failed']()).toBe(false);
        expect(component['rows']().map((r) => r.studentId)).toEqual(['new']);
      });
    });
  });

  // 開帳入口搬家②（12-07）：月結鈕拿掉，頂上一行月摘要帶去帳務頁開帳單；狀態詞說人話
  describe('月摘要與開帳入口', () => {
    const monthMeta = (over: Record<string, number> = {}) => ({
      ...roster([]),
      meta: {
        total: 200,
        orderedCount: 180,
        chargeableCount: 150,
        totalAmount: 9750,
        settledCount: 120,
        page: 1,
        pageSize: 1,
        ...over,
      },
    });
    const host = () => fixture.nativeElement as HTMLElement;
    const month = () => host().querySelector('[data-testid="meals-month"]');
    async function reload(res: ReturnType<typeof monthMeta> | 'fail') {
      meals.range
        .mockReset()
        .mockReturnValue(res === 'fail' ? throwError(() => new Error('x')) : of(res));
      component['mode'].set('month');
      component['load']();
      await fixture.whenStable();
      fixture.detectChanges();
    }

    it('沒有月結鈕；色面沒有說明副行（#3078）', () => {
      fixture.detectChanges();
      const buttons = [...host().querySelectorAll('button')].map((b) => b.textContent?.trim());
      expect(buttons).not.toContain('月結');
      expect(host().textContent).not.toContain('月結');
      expect(host().textContent).not.toContain('每天勾誰要訂便當');
      expect(host().querySelector('app-page-open h1 + p')!.textContent!.trim()).toBe('');
    });

    it('月總覽讀那個月整月的 meta（帶頂欄分校）', async () => {
      await reload(monthMeta());
      expect(meals.range).toHaveBeenCalledWith(
        expect.objectContaining({
          dateFrom: '2026-10-01',
          dateTo: '2026-10-31',
          campusId: 'campus-1',
        }),
      );
    });

    it('清單底下的合計列（#3085）：「2026 年 10 月合計 N 份 NT$ X 已開帳單 K 份」＋去帳務頁開帳單（預選那個月）', async () => {
      await reload(monthMeta());
      expect(month()?.textContent?.replace(/\s+/g, '')).toBe(
        '2026年10月合計180份NT$9,750已開帳單120份去帳務頁開帳單→',
      );
      expect(host().querySelector('[data-testid="meals-month-link"]')?.getAttribute('href')).toBe(
        '/admin/payments?billingRun=month&month=2026-10',
      );
    });

    it('全部開進帳單了：不接「去帳務頁開帳單」；一份都沒開：不寫「已開帳單 0 份」；整月一筆都沒有：不畫', async () => {
      await reload(monthMeta({ settledCount: 150 }));
      expect(host().querySelector('[data-testid="meals-month-link"]')).toBeNull();
      await reload(monthMeta({ settledCount: 0 }));
      expect(month()?.textContent).not.toContain('已開帳單');
      expect(host().querySelector('[data-testid="meals-month-link"]')).not.toBeNull();
      await reload(monthMeta({ total: 0, orderedCount: 0, chargeableCount: 0, settledCount: 0 }));
      expect(month()).toBeNull();
    });

    it('月摘要只屬於月總覽：切到區間或每日名單都不畫（每日名單的錢只在儲存列，#3085）', async () => {
      await reload(monthMeta());
      expect(month()).not.toBeNull();
      component['switchMode']('range');
      await fixture.whenStable();
      fixture.detectChanges();
      expect(month()).toBeNull();
      expect(host().querySelector('[data-testid="meals-month-link"]')).toBeNull();
      component['switchMode']('day');
      await fixture.whenStable();
      fixture.detectChanges();
      expect(month()).toBeNull();
    });

    it('月摘要讀不到：不畫那一行（名單照常）', async () => {
      await reload('fail');
      expect(month()).toBeNull();
    });

    // #2962 第 4 列：換月份／換分校，新月摘要回來前不能露出上個月／別間的數字
    describe('換範圍時新回應回來前不畫舊數字', () => {
      let pending: Subject<ReturnType<typeof monthMeta>>;
      beforeEach(async () => {
        await reload(monthMeta());
        pending = new Subject();
        meals.range.mockReset().mockReturnValue(pending);
      });

      it('換到別的月份：舊月份的行先收掉，新回應回來才畫新月份', async () => {
        component['shiftMonth'](1);
        await fixture.whenStable();
        fixture.detectChanges();
        expect(month()).toBeNull();
        pending.next(monthMeta({ orderedCount: 7 }));
        fixture.detectChanges();
        expect(month()?.textContent?.replace(/\s+/g, ' ')).toContain('2026 年 11 月合計 7 份');
      });

      it('換分校：別間的數字先收掉', async () => {
        campusId.set('campus-2');
        TestBed.tick();
        fixture.detectChanges();
        expect(month()).toBeNull();
        pending.next(monthMeta({ orderedCount: 9 }));
        fixture.detectChanges();
        expect(month()?.textContent?.replace(/\s+/g, ' ')).toContain('2026 年 10 月合計 9 份');
      });

      it('同月同分校重抓（例如存檔後）：舊數字留著不閃', async () => {
        component['load']();
        await fixture.whenStable();
        fixture.detectChanges();
        expect(month()?.textContent?.replace(/\s+/g, ' ')).toContain('2026 年 10 月合計 180 份');
      });
    });

    it('存檔鈕：今天「存今天的名單」，別天「存 M/D 的名單」', async () => {
      meals.roster.mockReturnValue(of(roster([row()])));
      component['load']();
      await fixture.whenStable();
      fixture.detectChanges();
      const bar = () =>
        host().querySelector('[data-testid="save-bar"] button')?.textContent?.trim();
      expect(bar()).toBe('存今天的名單');
      component['openDay']('2026-10-12');
      await fixture.whenStable();
      fixture.detectChanges();
      expect(bar()).toBe('存 10/12 的名單');
    });
  });

  // K4（#1314 盤點）：餐費接頂欄分校。API 收 campusId（只能縮小範圍）
  describe('頂欄分校', () => {
    it('接上頂欄（use）；單日名單帶目前的分校', () => {
      expect(campusUse).toHaveBeenCalled();
      expect(meals.roster).toHaveBeenLastCalledWith('2026-10-14', 'campus-1');
    });

    it('頂欄換分校就重查；區間模式也帶分校', () => {
      meals.roster.mockClear();
      campusId.set('campus-2');
      TestBed.tick();
      expect(meals.roster).toHaveBeenLastCalledWith('2026-10-14', 'campus-2');

      (component as unknown as { switchMode: (m: 'day' | 'range') => void }).switchMode('range');
      expect(meals.range).toHaveBeenLastCalledWith(
        expect.objectContaining({ campusId: 'campus-2' }),
      );
    });
  });

  // #3118（擁有者 12-18）：餐費頁第四個分頁「查學生」—— 先選人，這段期間按月一列，點開逐日
  describe('查學生', () => {
    const host = () => fixture.nativeElement as HTMLElement;
    const q = (id: string) => host().querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
    const all = (id: string) =>
      Array.from(host().querySelectorAll<HTMLElement>(`[data-testid="${id}"]`));
    const text = (el: Element | null) => el!.textContent!.replace(/\s+/g, ' ').trim();
    const title = () => text(host().querySelector('h1'));
    /** 一列的每一格（直接子元素）各自的字，用「 | 」接起來 —— 比的是每格寫什麼，不是排版 */
    const cells = (el: Element) => Array.from(el.children).map(text).join(' | ');
    const settle = async () => {
      await fixture.whenStable();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const rec = (date: string, over: Partial<MealRosterRow> = {}) =>
      row({
        studentId: 'stu-7',
        studentName: '陳宥安',
        classNames: [],
        mealDefault: false,
        otherCampusName: null,
        mealDate: date,
        recordId: `r-${date}`,
        ordered: true,
        chargeable: true,
        unitPrice: 75,
        ...over,
      });
    const records = [
      rec('2026-09-02', { settled: true }),
      rec('2026-10-05', { settled: true, note: '素食' }),
      rec('2026-10-06', { chargeable: false }),
      rec('2026-10-07', { ordered: false, chargeable: null, unitPrice: null }),
      rec('2026-10-12', { unitPrice: 60 }),
    ];
    const res = (rows: MealRosterRow[]) => ({
      data: rows,
      defaultUnitPrice: 75,
      meta: { ...roster(rows).meta, total: rows.length },
    });
    const pick = async (rows = records) => {
      meals.range.mockReturnValue(of(res(rows)));
      component['pickStudent']({ id: 'stu-7', name: '陳宥安' });
      await settle();
    };
    const goStudent = async () => {
      component['switchMode']('student');
      await settle();
    };

    beforeEach(() => localStorage.clear());
    afterEach(() => localStorage.clear());

    it('第四個分頁叫「查學生」；進去還沒選人：色面「查一位學生的餐費。」、搜尋在內容區、沒有條件列、不查', async () => {
      expect(all('mode-student').map(text)).toEqual(['查學生']);
      meals.range.mockClear();
      await goStudent();
      expect(title()).toBe('查一位學生的餐費。');
      expect(q('student-picker')!.querySelector('app-student-autocomplete')).not.toBeNull();
      expect(text(q('student-picker'))).toContain('選一位學生，看這學期訂了幾份、該收多少。');
      expect(q('student-filter')).toBeNull();
      expect(q('student-recent')).toBeNull();
      expect(meals.range).not.toHaveBeenCalled();
    });

    it('最近看過：選過的人記在本機，新的在前、最多三位；點名字＝查他', async () => {
      await goStudent();
      for (const [id, name] of [
        ['a', '王柏翰'],
        ['b', '李思妤'],
        ['c', '林子晴'],
        ['d', '張允澤'],
      ]) {
        component['pickStudent']({ id, name });
      }
      component['onStudentChange'](null);
      await settle();
      expect(all('student-recent-item').map(text)).toEqual(['張允澤', '林子晴', '李思妤']);
      meals.range.mockClear();
      all('student-recent-item')[1]!.click();
      await settle();
      expect(meals.range.mock.calls.at(-1)![0]).toMatchObject({ studentId: 'c' });
      expect(q('student-picker')).toBeNull();
    });

    it('選了人：期間預設這學期、帶 studentId 不帶頂欄分校；色面一句、副行只放區間與開帳份數', async () => {
      await goStudent();
      await pick();
      const call = meals.range.mock.calls.at(-1)![0] as Record<string, unknown>;
      expect(call).toMatchObject({
        dateFrom: '2026-08-01',
        dateTo: '2027-01-31',
        studentId: 'stu-7',
        pageSize: 100,
      });
      expect(call).not.toHaveProperty('campusId');
      expect(component['studentFields']()[0]!.options.map((o) => o.label)).toEqual([
        '這學期',
        '這個月',
        '上個月',
        '最近 30 天',
        '自訂',
      ]);
      expect(title()).toBe('陳宥安 這學期訂了 4 份， NT$ 210。');
      expect(text(q('student-sub'))).toBe('2026/8/1–2027/1/31 · 已開帳單 2 份 · 還有 1 份沒開');
      expect(q('student-filter')).not.toBeNull();
    });

    it.each([
      ['還沒選人', false],
      ['選了人，在工具列改找別人', true],
    ])('搜尋學生沒搜成（%s）：欄位下方寫出原因（#3734）', async (_name, picked) => {
      await goStudent();
      if (picked) await pick();
      expect(await failStudentSearch(fixture)).toBe(STUDENT_SEARCH_FAILED);
    });

    it('查學生是跨分校看一個人：色面不寫「只顯示 X 的訂餐」（沒選人、選了人都一樣）；回其他分頁照舊寫', async () => {
      campusList.set([
        { id: 'campus-1', name: '文山旗艦校', attendanceMode: 'per_session' },
        { id: 'campus-2', name: '景美分校', attendanceMode: 'per_session' },
      ]);
      const band = () => text(host().querySelector('app-page-open'));
      await settle();
      expect(band()).toContain('只顯示 文山旗艦校 的訂餐');
      await goStudent();
      expect(band()).not.toContain('只顯示');
      await pick();
      expect(band()).not.toContain('只顯示');
      expect(band()).toContain('陳宥安 這學期訂了 4 份');
      component['switchMode']('day');
      await settle();
      expect(band()).toContain('只顯示 文山旗艦校 的訂餐');
      campusList.set([]);
    });

    it('自訂期間：主句寫起訖（帶年）', async () => {
      await goStudent();
      await pick();
      component['onStudentFieldChange']({ key: 'period', value: 'custom' });
      component['onStudentCustom']([new Date(2026, 8, 3), new Date(2026, 9, 12)]);
      await settle();
      expect(meals.range.mock.calls.at(-1)![0]).toMatchObject({
        dateFrom: '2026-09-03',
        dateTo: '2026-10-12',
      });
      expect(title()).toBe('陳宥安 2026/9/3–10/12 訂了 4 份， NT$ 210。');
    });

    it('按月一列一個數：期間內每個月都列（帶年）；不收費有差才括號；整月開了＝已開帳單、有沒開的寫幾份；沒資料寫還沒有', async () => {
      await goStudent();
      await pick();
      expect(text(q('student-months-count'))).toBe('6 個月 · 4 份');
      expect(all('student-month').map(cells)).toEqual([
        '2026 年 8 月 | 還沒有 | —',
        '2026 年 9 月 | 1 份 已開帳單 | NT$ 75',
        '2026 年 10 月 | 3 份（1 份不收費） · 1 份還沒開帳單 | NT$ 135',
        '2026 年 11 月 | 還沒有 | —',
        '2026 年 12 月 | 還沒有 | —',
        '2027 年 1 月 | 還沒有 | —',
      ]);
      expect(all('student-month-billed')).toHaveLength(1);
    });

    it('點月份展開逐日（一次只開一個月）：訂／不訂、單價、例外 tag、開帳狀態；點日期跳到每日名單那天', async () => {
      await goStudent();
      await pick();
      const month = (i: number) => all('student-month')[i]!;
      expect(q('student-days')).toBeNull();
      month(2).click();
      await settle();
      expect(month(2).getAttribute('aria-expanded')).toBe('true');
      expect(all('student-day').map(cells)).toEqual([
        '10/5（一） | 訂 · 75 元 素食 | 已開帳單',
        '10/6（二） | 訂 · 75 元 不收費 | ',
        '10/7（三） | 不訂 | ',
        '10/12（一） | 訂 · 60 元 改價 | 還沒開',
      ]);
      month(1).click();
      await settle();
      expect(all('student-day').map(cells)).toEqual(['9/2（三） | 訂 · 75 元 | 已開帳單']);
      month(1).click();
      await settle();
      expect(q('student-days')).toBeNull();

      month(2).click();
      await settle();
      meals.roster.mockClear();
      all('student-day')[3]!.querySelector('button')!.click();
      await settle();
      expect(component['mode']()).toBe('day');
      expect(meals.roster).toHaveBeenCalledWith('2026-10-12', 'campus-1');
    });

    it('頁尾：這學期合計、已開／還沒開，有沒開的才接去帳務頁（帶最後一個還有沒開的月）', async () => {
      await goStudent();
      await pick();
      expect(cells(q('student-foot')!)).toBe(
        '這學期合計 4 份 | NT$ 210 | 已開帳單 2 份 · 還沒開 1 份 | 去帳務頁開帳單 →',
      );
      const href = q('student-foot-link')!.getAttribute('href')!;
      expect(href).toBe('/admin/payments?billingRun=month&month=2026-10');
      await pick([rec('2026-09-02', { settled: true })]);
      expect(q('student-foot-link')).toBeNull();
    });

    it('讀不到：載入失敗可重試，色面退回頁名', async () => {
      await goStudent();
      meals.range.mockReturnValue(throwError(() => new Error('x')));
      component['pickStudent']({ id: 'stu-7', name: '陳宥安' });
      await settle();
      expect(host().textContent).toContain('沒有讀到這位學生的餐費');
      expect(title()).toBe('餐費管理');
    });

    it('匯出：用手上整段的餐記錄組檔，不再打 API', async () => {
      await goStudent();
      await pick();
      const created: Blob[] = [];
      vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
        created.push(b as Blob);
        return 'blob:x';
      });
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
      meals.range.mockClear();
      const pop = { hidePopover: vi.fn() } as unknown as HTMLElement;
      await component['exportCsv'](pop);
      expect(meals.range).not.toHaveBeenCalled();
      expect(created).toHaveLength(1);
    });

    it('兩個月都有沒開的：「去帳務頁開帳單」連後面那個月（C1）', async () => {
      await goStudent();
      await pick([...records, rec('2026-12-01')]);
      expect(q('student-foot-link')!.getAttribute('href')).toBe(
        '/admin/payments?billingRun=month&month=2026-12',
      );
    });

    it('先選 A 再選 B：A 的回應晚到也不蓋掉 B（C5）', async () => {
      await goStudent();
      const lateA = new Subject<ReturnType<typeof res>>();
      meals.range
        .mockReturnValueOnce(lateA)
        .mockReturnValueOnce(
          of(res([rec('2026-09-02', { studentId: 'b', studentName: '李思妤' })])),
        );
      component['pickStudent']({ id: 'a', name: '王柏翰' });
      component['pickStudent']({ id: 'b', name: '李思妤' });
      await settle();
      lateA.next(res(records));
      lateA.complete();
      await settle();
      expect(component['studentRecords']().map((r) => r.studentId)).toEqual(['b']);
      expect(title()).toBe('李思妤 這學期訂了 1 份， NT$ 75。');
    });

    it('換期間就用新的起訖重查（這學期 → 上個月，C8）', async () => {
      await goStudent();
      await pick();
      meals.range.mockClear();
      component['onStudentFieldChange']({ key: 'period', value: 'last-month' });
      await settle();
      expect(meals.range.mock.calls.at(-1)![0]).toMatchObject({
        studentId: 'stu-7',
        dateFrom: '2026-09-01',
        dateTo: '2026-09-30',
      });
      // 替身回的是整份，期間外的不算：上個月（9 月）只有 9/2 那份
      expect(title()).toBe('陳宥安 上個月訂了 1 份， NT$ 75。');
    });

    it('匯出的檔名帶學生名與起訖（C12）', async () => {
      await goStudent();
      await pick();
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
      const names: string[] = [];
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
        this: HTMLAnchorElement,
      ) {
        names.push(this.download);
      });
      await component['exportCsv']({ hidePopover: vi.fn() } as unknown as HTMLElement);
      expect(names).toEqual(['餐費-陳宥安-2026-08-01_2027-01-31.csv']);
    });

    describe('用網址帶學生進來（學生檔案帳務章「看明細 →」）', () => {
      const students = { get: vi.fn(), list: vi.fn() };
      async function enterWith(params: Record<string, string>) {
        TestBed.resetTestingModule();
        meals.range.mockReset().mockReturnValue(of(res(records)));
        meals.roster.mockClear();
        await TestBed.configureTestingModule({
          imports: [MealsComponent],
          providers: [
            MessageService,
            provideRouter([]),
            {
              provide: ActivatedRoute,
              useValue: { snapshot: { queryParamMap: convertToParamMap(params) } },
            },
            { provide: StudentsService, useValue: students },
            { provide: MealsService, useValue: meals },
            { provide: BillingRunsService, useValue: billingRuns },
            { provide: SessionsService, useValue: sessions },
            { provide: DialogService, useValue: { open: dialogOpen } },
            { provide: OverlayContainerService, useValue: { getContainer: () => null } },
            ...campusProviders,
            { provide: SystemClockService, useValue: { todayTaipei: today } },
          ],
        }).compileComponents();
        const f = TestBed.createComponent(MealsComponent);
        f.componentRef.setInput('page', { label: '餐費管理' });
        await f.whenStable();
        f.detectChanges();
        await f.whenStable();
        f.detectChanges();
        return f;
      }
      beforeEach(() =>
        students.get.mockReset().mockReturnValue(of({ data: { id: 'stu-7', name: '陳宥安' } })),
      );

      it('mode=student＋studentId：直接查那位學生這學期、名字補上；沒帶 mode=student 照常開每日名單', async () => {
        let f = await enterWith({ mode: 'student', studentId: 'stu-7' });
        const c = f.componentInstance as unknown as Record<string, () => unknown>;
        expect(c['mode']()).toBe('student');
        expect(meals.roster).not.toHaveBeenCalled();
        expect(meals.range.mock.calls.at(-1)![0]).toMatchObject({
          studentId: 'stu-7',
          dateFrom: '2026-08-01',
          dateTo: '2027-01-31',
        });
        expect(
          (f.nativeElement as HTMLElement).querySelector('h1')!.textContent!.replace(/\s+/g, ' '),
        ).toContain('陳宥安 這學期訂了 4 份');
        f = await enterWith({ studentId: 'stu-7' });
        expect((f.componentInstance as unknown as Record<string, () => unknown>)['mode']()).toBe(
          'day',
        );
      });

      it('學生資料回來前已改選別人：回應到了不蓋回去', async () => {
        const late = new Subject<{ data: unknown }>();
        students.get.mockReturnValue(late);
        const f = await enterWith({ mode: 'student', studentId: 'stu-7' });
        const c = f.componentInstance as unknown as Record<string, (v?: unknown) => unknown>;
        c['pickStudent']({ id: 'stu-9', name: '林子晴' });
        late.next({ data: { id: 'stu-7', name: '陳宥安' } });
        expect((c['pickedStudent']() as { name: string }).name).toBe('林子晴');
      });
    });
  });

  // #3157 手機減法（盤點表）：月總覽／區間查詢／查學生、全部訂／全部不訂、匯出 CSV 手機折進分頁列的 ⋯；
  // 每列訂不訂、存名單、換日期照留。桌機各在原位
  describe('手機減法（#3157）', () => {
    const host = () => fixture.nativeElement as HTMLElement;
    const q = (id: string) => host().querySelector(`[data-testid="${id}"]`) as HTMLElement;
    const person = (id: string, over: Partial<MealRosterRow> = {}) =>
      row({ studentId: id, studentName: id, mealDate: '2026-10-14', ...over });
    const load = async (rows: MealRosterRow[]) => {
      meals.roster.mockReturnValue(of(roster(rows)));
      component['load']();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const items = () =>
      component['mobileMenuItems']() as {
        label?: string;
        separator?: boolean;
        command?: () => void;
      }[];
    const labels = () => items().map((i) => (i.separator ? '—' : i.label));

    it('桌機：四個分頁都攤著、全部訂／全部不訂在摘要列、⋯ 只在手機', async () => {
      await load([person('a')]);
      for (const m of ['day', 'month', 'range', 'student']) {
        expect(q(`mode-${m}`).className).not.toMatch(/(^|\s)hidden/);
      }
      expect(q('bulk-all-on').textContent?.trim()).toBe('全部訂');
      expect(q('bulk-all-on').parentElement!.classList).toContain('wide:ml-auto');
      expect(q('meals-page-menu-mobile').classList).toContain('wide:hidden');
    });

    it('手機：每日名單只攤「每日名單」，其餘三個分頁與全部訂、全部不訂收進 ⋯；每列訂不訂、存名單照留', async () => {
      await load([person('a'), person('b')]);
      for (const m of ['month', 'range', 'student']) {
        expect(q(`mode-${m}`).classList).toContain('max-wide:hidden');
      }
      expect(q('mode-day').classList).not.toContain('max-wide:hidden');
      expect(q('bulk-all-on').parentElement!.classList).toContain('max-wide:hidden');
      expect(q('meals-page-menu-mobile').getAttribute('aria-label')).toBe('更多動作');
      expect(labels()).toEqual(['月總覽', '區間查詢', '查學生', '—', '全部訂', '全部不訂']);
      expect(host().querySelectorAll('[data-testid="meal-order-on"]')).toHaveLength(2);

      items().find((i) => i.label === '全部不訂')!.command!();
      expect(component['totals']().ordered).toBe(0);
      items().find((i) => i.label === '全部訂')!.command!();
      expect(component['totals']().ordered).toBe(2);
    });

    it('手機：整天都開了帳單就沒有全部訂；名單是空的 ⋯ 只剩分頁', async () => {
      await load([person('s', { recordId: 'r-s', ordered: true, settled: true })]);
      expect(labels()).toEqual(['月總覽', '區間查詢', '查學生']);
      await load([]);
      expect(labels()).toEqual(['月總覽', '區間查詢', '查學生']);
    });

    it('手機：從 ⋯ 切到月總覽，分頁列攤每日名單＋月總覽，⋯ 剩區間查詢、查學生', async () => {
      await load([person('a')]);
      items().find((i) => i.label === '月總覽')!.command!();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(component['mode']()).toBe('month');
      expect(q('mode-month').classList).not.toContain('max-wide:hidden');
      expect(q('mode-month').getAttribute('aria-current')).toBe('page');
      expect(q('mode-range').classList).toContain('max-wide:hidden');
      expect(labels()).toEqual(['區間查詢', '查學生']);
    });

    it('手機：區間有記錄時 ⋯ 有匯出 CSV（摘要列那顆手機藏），按了開匯出面板', async () => {
      meals.range.mockReturnValue(of(roster([person('a')])));
      component['switchMode']('range');
      await fixture.whenStable();
      fixture.detectChanges();
      expect(q('meals-export').parentElement!.classList).toContain('max-wide:hidden');
      expect(labels()).toEqual(['月總覽', '查學生', '—', '匯出 CSV']);
      const show = vi.fn();
      (q('meals-export').ownerDocument.getElementById('meals-export') as HTMLElement).showPopover =
        show;
      items().find((i) => i.label === '匯出 CSV')!.command!();
      expect(show).toHaveBeenCalled();
    });

    it('手機：查學生選了人才有匯出 CSV（工具列那顆手機藏）', () => {
      component['mode'].set('student');
      expect(labels()).toEqual(['月總覽', '區間查詢']);
      component['pickedStudent'].set({ id: 'stu-7', name: '陳宥安' });
      expect(labels()).toEqual(['月總覽', '區間查詢', '—', '匯出 CSV']);
    });
  });
});
