import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NEVER, Subject, of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { provideRouter } from '@angular/router';

import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { SessionsService, type ChangeLogEntry } from '@core/sessions.service';
import { CampusContextService } from '@core/campus-context.service';
import { AuthService } from '@core/auth.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { SystemClockService } from '@core/system-clock.service';

import { ChangesComponent } from './changes.component';

function entry(overrides: Partial<ChangeLogEntry> = {}): ChangeLogEntry {
  return {
    id: 'chg-1',
    sessionId: 'sess-1',
    changeType: 'cancellation',
    summary: '停課',
    sessionDate: '2026-08-12',
    className: '國二數學 A',
    reason: '颱風',
    createdByName: '王主任',
    createdAt: '2026-08-10T03:00:00Z',
    isBatch: false,
    batchId: null,
    ...overrides,
  };
}

const META = {
  total: 1,
  rowTotal: 1,
  page: 1,
  pageSize: 20,
  monthTotal: 1,
  monthCancelledSessions: 1,
  typeRows: { cancellation: 1 },
};

describe('ChangesComponent', () => {
  let fixture: ComponentFixture<ChangesComponent>;
  let component: ChangesComponent;

  const listChangesMock = vi.fn();
  const retryNoticeMock = vi.fn();
  const refDataMock = { campuses: signal<unknown[]>([]), loadCampuses: vi.fn() };

  // 頂欄分校記在 localStorage —— 不清的話上一條選的分校會漏到下一條
  beforeEach(() => {
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
  });

  async function setup(o: { entries?: ChangeLogEntry[]; permissions?: string[] } = {}) {
    listChangesMock.mockReset();
    retryNoticeMock.mockReset();
    listChangesMock.mockReturnValue(of({ data: o.entries ?? [entry()], meta: META }));
    const permissions = o.permissions ?? [];

    await TestBed.configureTestingModule({
      imports: [ChangesComponent],
      providers: [
        {
          provide: SessionsService,
          useValue: { listChanges: listChangesMock, retryChangeNotice: retryNoticeMock },
        },
        {
          provide: AuthService,
          useValue: { hasPermission: (p: string) => permissions.includes(p) },
        },
        { provide: ReferenceDataService, useValue: refDataMock },
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-08-15') } },
        provideRouter([]),
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(ChangesComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('page', RoutesCatalog.ADMIN_CHANGES);
    fixture.detectChanges();
  }

  // #508：載入中原本是整塊被一行文字取代（沒有骨架尺寸，資料到了會跳版）。
  // 改成骨架列表後這裡改斷言骨架元素，不是文字。
  it('色面沒有說明副行（#3078）', async () => {
    await setup();
    expect(
      (fixture.nativeElement as HTMLElement)
        .querySelector('app-page-open h1 + p')!
        .textContent!.trim(),
    ).toBe('');
  });

  it('日常頁：頂欄沒有「全部分校」（#1607）', async () => {
    await setup();
    const ctx = TestBed.inject(CampusContextService);
    expect(ctx.inUse()).toBe(true);
    expect(ctx.allowAll()).toBe(false);
  });

  // #3114：色面寫這頁在看哪個分校（一個出口 app-campus-scope-line）
  it('#3114：色面副行寫「只顯示 景美分校 的異動 · 切換分校」', async () => {
    await setup();
    TestBed.inject(ReferenceDataService).campuses.set([
      { id: 'c3114-a', name: '文山旗艦校' },
      { id: 'c3114-b', name: '景美分校' },
    ] as never);
    TestBed.inject(CampusContextService).select('c3114-b');
    fixture.detectChanges();
    const scopeLine = () =>
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-testid="campus-scope-line"]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim();
    expect(scopeLine()).toBe('只顯示 景美分校 的異動 · 切換分校');
    // c3114-cleanup：分校清單與頂欄選擇不漏到下一條（localStorage 跨測試留著）
    TestBed.inject(ReferenceDataService).campuses.set([] as never);
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
  });

  it('載入中顯示骨架列表，不是整塊被文字取代', async () => {
    listChangesMock.mockReset();
    listChangesMock.mockReturnValue(NEVER);

    await TestBed.configureTestingModule({
      imports: [ChangesComponent],
      providers: [
        { provide: SessionsService, useValue: { listChanges: listChangesMock } },
        { provide: ReferenceDataService, useValue: refDataMock },
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-08-15') } },
        provideRouter([]),
      ],
    }).compileComponents();

    const f = TestBed.createComponent(ChangesComponent);
    f.componentRef.setInput('page', RoutesCatalog.ADMIN_CHANGES);
    f.detectChanges();

    expect(f.nativeElement.querySelector('.skeleton-list')).not.toBeNull();
    expect(f.nativeElement.querySelectorAll('.skeleton-list .skeleton').length).toBeGreaterThan(0);
  });

  // #2759（審核席 C1–C3）：通知沒發出去 →〔重發〕要 manage_courses；成功後安靜重抓、鈕回到「重發」
  describe('家長通知〔重發〕（#2759）', () => {
    const failed = entry({ id: 'chg-bad', notifyError: 'boom' });
    const retryBtn = () =>
      fixture.nativeElement.querySelector(
        '[data-testid="change-notice-retry"]',
      ) as HTMLButtonElement | null;

    it('沒有 manage_courses：寫「通知沒發出去」，沒有〔重發〕', async () => {
      await setup({ entries: [failed], permissions: ['basic_operations'] });
      expect(fixture.nativeElement.textContent).toContain('通知沒發出去');
      expect(retryBtn()).toBeNull();
    });

    it('有 manage_courses：按〔重發〕→ 打那則的 id，成功後重抓清單、換成新的數，鈕回到可按', async () => {
      await setup({
        entries: [failed, entry({ id: 'chg-ok', sessionDate: '2026-08-13' })],
        permissions: ['manage_courses'],
      });
      expect(retryBtn()?.textContent?.trim()).toBe('重發');
      const result = new Subject<{ data: { notifiedCount: number; notifyError: null } }>();
      retryNoticeMock.mockReturnValue(result);
      retryBtn()!.click();
      fixture.detectChanges();
      expect(retryNoticeMock).toHaveBeenCalledWith('chg-bad');
      expect(retryBtn()?.textContent?.trim()).toBe('重發中…');
      expect(retryBtn()?.disabled).toBe(true);

      const before = listChangesMock.mock.calls.length;
      // 重抓回來仍失敗（還有人沒收到）：鈕要回到「重發」、可再按，不能停在「重發中…」
      listChangesMock.mockReturnValue(of({ data: [failed], meta: META }));
      result.next({ data: { notifiedCount: 3, notifyError: null } });
      result.complete();
      fixture.detectChanges();
      expect(listChangesMock.mock.calls.length).toBe(before + 1);
      expect(retryBtn()?.textContent?.trim()).toBe('重發');
      expect(retryBtn()?.disabled).toBe(false);
      // 重抓時不閃骨架
      expect(fixture.nativeElement.querySelector('.skeleton-list')).toBeNull();

      // 重抓到新的數 → 換成「已通知」
      listChangesMock.mockReturnValue(
        of({
          data: [entry({ id: 'chg-bad', notifiedCount: 3, readCount: 0 })],
          meta: META,
        }),
      );
      retryNoticeMock.mockReturnValue(of({ data: { notifiedCount: 3, notifyError: null } }));
      retryBtn()!.click();
      fixture.detectChanges();
      expect(fixture.nativeElement.textContent).toContain('已通知 3 人（家長與學生，已讀 0）');
      expect(retryBtn()).toBeNull();
    });

    it('重發失敗：照樣重抓（那則仍寫「通知沒發出去」），鈕回到可按', async () => {
      await setup({ entries: [failed], permissions: ['manage_courses'] });
      retryNoticeMock.mockReturnValue(throwError(() => new Error('x')));
      const before = listChangesMock.mock.calls.length;
      retryBtn()!.click();
      fixture.detectChanges();
      expect(listChangesMock.mock.calls.length).toBe(before + 1);
      expect(retryBtn()?.textContent?.trim()).toBe('重發');
    });
  });

  it('預設查當月', async () => {
    await setup();

    const call = listChangesMock.mock.calls[0][0];
    expect(call.from).toMatch(/^\d{4}-\d{2}-01$/);
    expect(call.to >= call.from).toBe(true);
  });

  it('呈現後端組好的變更摘要', async () => {
    await setup();

    expect(component['entries']()[0].summary).toBe('停課');
    expect(fixture.nativeElement.textContent).toContain('停課');
  });

  // #1314 Z 批：A6 精簡版分頁器（app-pager），不再是 PrimeNG 的 p-paginator
  it('超過一頁：精簡版分頁器，按下一頁帶 page: 2 重查', async () => {
    await setup();
    listChangesMock.mockReturnValue(
      of({ data: [entry()], meta: { total: 25, page: 1, pageSize: 20 } }),
    );
    component['onChangeTypeChange']('substitute');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('p-paginator')).toBeNull();
    expect(el.querySelector('app-pager [data-part="status"]')?.textContent?.trim()).toBe(
      `第 1／${Math.ceil(25 / component['pageSize'])} 頁`,
    );
    listChangesMock.mockClear();
    Array.from(el.querySelectorAll<HTMLButtonElement>('app-pager button'))
      .find((b) => b.textContent?.includes('下一頁'))!
      .click();
    expect(listChangesMock.mock.calls.at(-1)?.[0].page).toBe(2);
  });

  it('切換異動類型會重新查詢並回到第一頁', async () => {
    await setup();
    component['onPageChange'](3);
    listChangesMock.mockClear();

    component['onChangeTypeChange']('substitute');

    const call = listChangesMock.mock.calls[0][0];
    expect(call.changeType).toBe('substitute');
    expect(call.page).toBe(1);
  });

  // #2924 A21／A1：開場月總數原本另打兩支 summary，漏帶分校就跟清單對不上（「11 則異動」對「共 3 則」）。
  // 現在跟清單同一次回應（single-source-numbers）：換分校只打一支，開場數字換成那支回來的
  it('分校跟頂欄走：換分校回第一頁重查（只打一支），開場月總數換成同一次回應的數；清除篩選不動分校（#1138）', async () => {
    await setup();
    component['onPageChange'](3);
    listChangesMock.mockClear();
    listChangesMock.mockReturnValue(
      of({
        data: [entry()],
        meta: { ...META, total: 3, monthTotal: 3, monthCancelledSessions: 2 },
      }),
    );

    TestBed.inject(CampusContextService).select('campus-1');
    fixture.detectChanges();

    expect(listChangesMock).toHaveBeenCalledTimes(1);
    const call = listChangesMock.mock.calls[0][0];
    expect(call.campusId).toBe('campus-1');
    expect(call.page).toBe(1);
    const h1 = fixture.nativeElement.querySelector('h1').textContent.replace(/\s+/g, '');
    expect(h1).toBe('8月3則異動，停課2堂。');

    listChangesMock.mockClear();
    component['resetFilters']();
    expect(listChangesMock.mock.calls[0][0].campusId).toBe('campus-1');
    expect(fixture.nativeElement.textContent).not.toContain('全部分校');
  });

  it('搜尋「老師或班級」：帶 q 重查、回第一頁（只打一支）；清除篩選連搜尋框一起清', async () => {
    await setup();
    component['onPageChange'](3);
    listChangesMock.mockClear();

    component['onQueryChange']('王老師');
    fixture.detectChanges();

    const list = listChangesMock.mock.calls[0][0];
    expect(list.q).toBe('王老師');
    expect(list.page).toBe(1);
    expect(listChangesMock).toHaveBeenCalledTimes(1);
    expect(
      (fixture.nativeElement.querySelector('input[type=search]') as HTMLInputElement).value,
    ).toBe('王老師');

    listChangesMock.mockClear();
    component['resetFilters']();
    fixture.detectChanges();
    expect(listChangesMock.mock.calls[0][0].q).toBeUndefined();
    expect(
      (fixture.nativeElement.querySelector('input[type=search]') as HTMLInputElement).value,
    ).toBe('');
  });

  // #3598：跟其他清單頁同一條共用篩選列
  describe('工具列（#3598）', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const count = () =>
      el()
        .querySelector('[data-testid="filtered-count"]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim();

    it('月份、類型都從篩選列換，帶對參數重查', async () => {
      await setup();
      listChangesMock.mockClear();
      component['onFilterChange']({ key: 'month', value: '2026-07' });
      expect(listChangesMock.mock.calls.at(-1)![0]).toMatchObject({
        from: '2026-07-01',
        to: '2026-07-31',
      });
      component['onFilterChange']({ key: 'type', value: 'substitute' });
      expect(listChangesMock.mock.calls.at(-1)![0].changeType).toBe('substitute');
    });

    it('手機：月份小鈕一直在、寫得出是哪個月；選了類型就多一顆', async () => {
      await setup();
      const chip = (key: string) => el().querySelector(`[data-testid="filter-chip-${key}"]`);
      expect(chip('month')?.textContent).toContain('2026 年 8 月');
      expect(chip('type')).toBeNull();
      component['onFilterChange']({ key: 'type', value: 'cancellation' });
      fixture.detectChanges();
      expect(chip('type')?.textContent).toContain('停課');
    });

    it('沒篩選時不寫幾則（標題已經寫了）；有篩選才寫符合幾則', async () => {
      await setup();
      expect(count()).toBeUndefined();
      component['onFilterChange']({ key: 'type', value: 'cancellation' });
      fixture.detectChanges();
      expect(count()).toBe('符合篩選的 1 則 · 清除篩選');
      component['resetFilters']();
      fixture.detectChanges();
      expect(count()).toBeUndefined();
    });

    it('「到課表」：桌機在工具列、手機在 ⋯', async () => {
      await setup();
      expect(el().querySelector('[data-testid="to-schedule"]')?.getAttribute('href')).toBe(
        '/admin/sessions',
      );
      expect(el().querySelector('[data-testid="changes-page-menu-mobile"]')).not.toBeNull();
      expect(component['mobileMenuItems'].map((i) => i.label)).toEqual(['到課表']);
    });

    it('連著換兩個條件：舊的回應晚到也不蓋掉新的', async () => {
      await setup();
      const old = new Subject<unknown>();
      const latest = new Subject<unknown>();
      listChangesMock.mockReturnValueOnce(old).mockReturnValueOnce(latest);
      component['onFilterChange']({ key: 'month', value: '2026-07' });
      component['onFilterChange']({ key: 'type', value: 'substitute' });
      latest.next({ data: [entry({ id: 'new' })], meta: META });
      old.next({ data: [entry({ id: 'old' })], meta: META });
      expect(component['entries']().map((e) => e.id)).toEqual(['new']);
    });
  });

  it('「全部」類型不送 changeType 參數', async () => {
    await setup();
    listChangesMock.mockClear();

    component['onChangeTypeChange'](null);

    expect(listChangesMock.mock.calls[0][0].changeType).toBeUndefined();
  });

  it('批次操作要標記出來', async () => {
    listChangesMock.mockReset();
    listChangesMock.mockReturnValue(of({ data: [entry({ isBatch: true })], meta: META }));

    await TestBed.configureTestingModule({
      imports: [ChangesComponent],
      providers: [
        { provide: SessionsService, useValue: { listChanges: listChangesMock } },
        { provide: ReferenceDataService, useValue: refDataMock },
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-08-15') } },
        provideRouter([]),
      ],
    }).compileComponents();

    const f = TestBed.createComponent(ChangesComponent);
    f.componentRef.setInput('page', RoutesCatalog.ADMIN_CHANGES);
    f.detectChanges();

    expect(f.nativeElement.textContent).toContain('批次');
  });

  it('查詢失敗顯示錯誤而不是空白', async () => {
    listChangesMock.mockReset();
    listChangesMock.mockReturnValue(throwError(() => new Error('boom')));

    await TestBed.configureTestingModule({
      imports: [ChangesComponent],
      providers: [
        { provide: SessionsService, useValue: { listChanges: listChangesMock } },
        { provide: ReferenceDataService, useValue: refDataMock },
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-08-15') } },
        provideRouter([]),
      ],
    }).compileComponents();

    const f = TestBed.createComponent(ChangesComponent);
    f.componentRef.setInput('page', RoutesCatalog.ADMIN_CHANGES);
    f.detectChanges();

    expect(f.componentInstance['loadError']()).toBe(true);
    expect(f.componentInstance['loading']()).toBe(false);
  });

  it('沒有紀錄時顯示空狀態', async () => {
    listChangesMock.mockReset();
    listChangesMock.mockReturnValue(of({ data: [], meta: { total: 0, page: 1, pageSize: 20 } }));

    await TestBed.configureTestingModule({
      imports: [ChangesComponent],
      providers: [
        { provide: SessionsService, useValue: { listChanges: listChangesMock } },
        { provide: ReferenceDataService, useValue: refDataMock },
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-08-15') } },
        provideRouter([]),
      ],
    }).compileComponents();

    const f = TestBed.createComponent(ChangesComponent);
    f.componentRef.setInput('page', RoutesCatalog.ADMIN_CHANGES);
    f.detectChanges();

    expect(f.nativeElement.textContent).toContain('8 月沒有任何調課、代課或停課');
    expect(
      (f.nativeElement as HTMLElement)
        .querySelector('[data-testid="empty-state-illustration"]')
        ?.getAttribute('src'),
    ).toBe('/illustrations/empty/quiet-day-256.png');
  });

  // 分章、批次分組、日期標籤的邏輯在共用的 change-log-list（util／component 各有 spec）；
  // 這裡只確認頁面把資料交給它、而且畫出來
  it('把這一頁的資料交給共用清單：批次收成一則、依日分章', async () => {
    await setup();
    const at = '2026-08-10T03:00:00Z';
    component['entries'].set([
      entry({
        id: 'b1',
        isBatch: true,
        batchId: 'batch-1',
        createdAt: at,
        className: '國二數學 A',
      }),
      entry({
        id: 'b2',
        isBatch: true,
        batchId: 'batch-1',
        createdAt: at,
        className: '國三英文 B',
      }),
    ]);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('app-change-log-list')).not.toBeNull();
    expect(fixture.nativeElement.textContent).toContain('看是哪 2 堂');
  });

  // #1314 S3：「N 則異動」用則、「停課 N 堂」用堂。兩個數都在清單同一次回應的 meta 裡（single-source-numbers）
  it('開場標題：這個月總共幾則、停課幾堂，取自清單同一次回應；篩選後清單變少，開場不變', async () => {
    await setup();
    listChangesMock.mockReturnValue(
      of({
        data: [entry()],
        meta: { ...META, total: 6, monthTotal: 6, monthCancelledSessions: 3 },
      }),
    );
    component['onMonthChange']('2026-08');
    fixture.detectChanges();
    const h1 = () => fixture.nativeElement.querySelector('h1').textContent.replace(/\s+/g, '');
    expect(h1()).toBe('8月6則異動，停課3堂。');

    listChangesMock.mockReturnValue(
      of({
        data: [entry()],
        meta: { ...META, total: 1, monthTotal: 6, monthCancelledSessions: 3 },
      }),
    );
    component['onChangeTypeChange']('substitute');
    fixture.detectChanges();
    expect(h1()).toBe('8月6則異動，停課3堂。');
  });

  it('開場標題：換月份／換分校後新回應回來前退回頁名，回來才換新數；篩選不清', async () => {
    await setup();
    const h1 = () => fixture.nativeElement.querySelector('h1').textContent.replace(/\s+/g, '');
    const label = RoutesCatalog.ADMIN_CHANGES.label.replace(/\s+/g, '');
    listChangesMock.mockReturnValue(
      of({
        data: [entry()],
        meta: { ...META, total: 6, monthTotal: 6, monthCancelledSessions: 3 },
      }),
    );
    component['onMonthChange']('2026-07');
    fixture.detectChanges();
    expect(h1()).toBe('7月6則異動，停課3堂。');

    // 換月份：新回應還沒回來
    let pending = new Subject<unknown>();
    listChangesMock.mockReturnValue(pending);
    component['onMonthChange']('2026-08');
    fixture.detectChanges();
    expect(h1()).toBe(label);
    pending.next({
      data: [entry()],
      meta: { ...META, total: 2, monthTotal: 2, monthCancelledSessions: 1 },
    });
    pending.complete();
    fixture.detectChanges();
    expect(h1()).toBe('8月2則異動，停課1堂。');

    // 換分校：同上
    pending = new Subject<unknown>();
    listChangesMock.mockReturnValue(pending);
    TestBed.inject(CampusContextService).select('campus-1');
    fixture.detectChanges();
    expect(h1()).toBe(label);
    pending.next({
      data: [entry()],
      meta: { ...META, total: 1, monthTotal: 1, monthCancelledSessions: 0 },
    });
    pending.complete();
    fixture.detectChanges();
    expect(h1()).toBe('8月1則異動，停課0堂。');

    // 篩選：還沒回來時開場照舊（開場不隨篩選）
    listChangesMock.mockReturnValue(new Subject<unknown>());
    component['onChangeTypeChange']('substitute');
    fixture.detectChanges();
    expect(h1()).toBe('8月1則異動，停課0堂。');
  });

  // 二讀 W3：換月份／分校會先清，但篩選、翻頁不清 —— 那條路上失敗也要退回頁名，不能留「8 月 6 則異動，停課 — 堂」
  it.each([
    ['篩選', (c: ChangesComponent) => c['onChangeTypeChange']('substitute')],
    ['翻頁', (c: ChangesComponent) => c['onPageChange'](2)],
  ] as const)('開場標題：%s後讀取失敗 → 退回頁名，不留舊數字', async (_label, act) => {
    await setup();
    listChangesMock.mockReturnValue(
      of({
        data: [entry()],
        meta: { ...META, total: 6, monthTotal: 6, monthCancelledSessions: 3 },
      }),
    );
    component['onMonthChange']('2026-08');
    fixture.detectChanges();
    const h1 = () => fixture.nativeElement.querySelector('h1').textContent.replace(/\s+/g, '');
    expect(h1()).toBe('8月6則異動，停課3堂。');

    listChangesMock.mockReturnValue(throwError(() => new Error('boom')));
    act(component);
    fixture.detectChanges();
    expect(h1()).toBe(RoutesCatalog.ADMIN_CHANGES.label.replace(/\s+/g, ''));
  });

  it('開場標題：讀取失敗時退回頁名，不留上一次的數字', async () => {
    await setup();
    listChangesMock.mockReturnValue(throwError(() => new Error('boom')));
    component['onMonthChange']('2026-07');
    fixture.detectChanges();
    const h1 = fixture.nativeElement.querySelector('h1').textContent.trim();
    expect(h1).not.toMatch(/\d+ 則異動/);
    expect(h1).toBe(RoutesCatalog.ADMIN_CHANGES.label);
  });

  /**
   * `makeup` 是 2026-09-06 加進 `schedule_change_type` 的（補課）。
   * **漏標籤不會拋錯**：表格靠 `?? value` 顯示原始英文字，列照樣出現。
   *
   * 標籤完整性現在由型別守著（`Record<ScheduleChangeType, string>`，漏一個編不過），
   * 這兩條守的是型別看不到的另一半：**篩選選項該有誰、不該有誰**。
   */
  describe('補課（makeup）', () => {
    // 「表格顯示補課」那條搬到共用清單的 spec（它才是畫表格的人）

    /**
     * **後端還不收 `makeup`**（`ChangeLogQuerySchema.changeType` 的 `z.enum` 沒有它），
     * 送過去會被擋成 400。給一個必然出錯的選項比不給更糟 ——
     * 使用者會把「請求根本沒送到查詢」讀成「補課這個月沒有」。
     *
     * **等後端收了就把 `makeup` 從 `UNFILTERABLE_CHANGE_TYPES` 拿掉，並刪掉這條斷言。**
     */
    it('但篩選選項裡沒有它 —— 後端的 z.enum 還不收，給了會 400', () => {
      const values = (
        component as unknown as { changeTypeOptions: { value: string | null }[] }
      ).changeTypeOptions.map((o) => o.value);

      expect(values).not.toContain('makeup');
      expect(values).not.toContain('creation');
      // 陷阱：其餘的都還在 —— 免得有人「修好」成把整組選項砍掉
      expect(values).toEqual(
        expect.arrayContaining([
          null,
          'reschedule',
          'substitute',
          'cancellation',
          'uncancel',
          'time_change',
        ]),
      );
    });
  });
});
