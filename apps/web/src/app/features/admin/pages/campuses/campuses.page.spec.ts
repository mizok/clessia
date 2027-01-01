import { AuthService } from '@core/auth.service';
import { provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NEVER, Subject, of, throwError } from 'rxjs';
import { OverlayContainerService } from '@core/overlay-container.service';
import { CampusesService, type Campus } from '@core/campuses.service';
import { vi } from 'vitest';

import { By } from '@angular/platform-browser';
import { CampusesPage } from './campuses.page';
import { ClassroomsDialogComponent } from './classrooms-dialog.component';
import { CampusFormDialogComponent } from './campus-form-dialog.component';
import { LIST_PAGE_SIZE } from '@shared/utils/list-page-size';

describe('CampusesPage', () => {
  let component: CampusesPage;
  let fixture: ComponentFixture<CampusesPage>;
  const buildCampusResponse = (
    overrides?: Partial<{
      data: Campus[];
      meta: { total: number; page: number; pageSize: number; totalPages: number };
      summary: { total: number; activeCount: number; inactiveCount: number };
    }>,
  ) => ({
    data: [],
    meta: { total: 0, page: 1, pageSize: 20, totalPages: 1 },
    summary: { total: 0, activeCount: 0, inactiveCount: 0 },
    ...overrides,
  });
  const campusesServiceMock = {
    list: vi.fn(() => of(buildCampusResponse())),
    delete: vi.fn(() => of({})),
  };

  beforeEach(async () => {
    campusesServiceMock.list.mockReset();
    campusesServiceMock.list.mockReturnValue(of(buildCampusResponse()));

    await TestBed.configureTestingModule({
      imports: [CampusesPage],
      providers: [
        provideRouter([]),
        MessageService,
        {
          provide: CampusesService,
          useValue: campusesServiceMock,
        },
        {
          provide: OverlayContainerService,
          useValue: {
            getContainer: () => null,
          },
        },
      ],
    }).compileComponents();

    TestBed.inject(AuthService)['_permissions'].set(['view_reports', 'all_campuses']); // 操作紀錄（#3394）、新增分校
    fixture = TestBed.createComponent(CampusesPage);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  /**
   * **#812：取數失敗時畫面不能說「尚無分校」或「沒有找到符合…的分校」。**
   * 實際有 13 個。後者更糟 —— 它叫使用者換關鍵字，而換了不會有用。
   */
  it('取數失敗時渲染「載入失敗」，不說沒有分校', () => {
    campusesServiceMock.list.mockReturnValue(throwError(() => new Error('boom')));
    component.loadCampuses();
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.textContent).toContain('載入失敗');
    expect(host.textContent).not.toContain('尚無分校');
    expect(host.textContent).not.toContain('請嘗試其他關鍵字');
  });

  it('重試鈕真的重打', () => {
    campusesServiceMock.list.mockReturnValue(throwError(() => new Error('boom')));
    component.loadCampuses();
    fixture.detectChanges();
    const callsBefore = campusesServiceMock.list.mock.calls.length;

    campusesServiceMock.list.mockReturnValue(of(buildCampusResponse()));
    (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLButtonElement>('app-load-failed button')!
      .click();
    fixture.detectChanges();

    expect(campusesServiceMock.list.mock.calls.length).toBe(callsBefore + 1);
    expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('載入失敗');
  });

  it('建好第一間分校：提示下一步是科目，連到科目分頁；之後再建不提示', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const close = (c: unknown) =>
      (component as unknown as { onCampusFormClosed: (c: unknown) => void }).onCampusFormClosed(c);
    close({ id: 'c1', name: '總校' });
    fixture.detectChanges();
    const tip = el().querySelector('[data-testid="first-campus-tip"]')!;
    expect(tip.textContent).toContain('下一步是科目');
    expect(tip.querySelector('a')!.getAttribute('href')).toBe('/admin/settings/subjects');

    // 已經有分校時再建：不提示
    const other = TestBed.createComponent(CampusesPage);
    (other.componentInstance as unknown as { summary: { set: (v: unknown) => void } }).summary.set({
      total: 1,
      activeCount: 1,
      inactiveCount: 0,
    });
    (
      other.componentInstance as unknown as { onCampusFormClosed: (c: unknown) => void }
    ).onCampusFormClosed({ id: 'c2' });
    other.detectChanges();
    expect(
      (other.nativeElement as HTMLElement).querySelector('[data-testid="first-campus-tip"]'),
    ).toBeNull();
  });

  it('分校表單取消（沒有建）：不提示下一步', () => {
    (component as unknown as { onCampusFormClosed: (c: unknown) => void }).onCampusFormClosed(null);
    fixture.detectChanges();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="first-campus-tip"]'),
    ).toBeNull();
  });

  it('沒有分校：說為什麼從這裡開始、給〔新增分校〕與「看建置順序」', async () => {
    vi.spyOn(TestBed.inject(AuthService), 'hasPermission').mockReturnValue(true);
    fixture = TestBed.createComponent(CampusesPage);
    await fixture.whenStable();
    fixture.detectChanges();
    const el = (fixture.nativeElement as HTMLElement).querySelector('app-empty-state')!;
    expect(el.textContent).toContain('還沒有分校');
    expect(
      (el as HTMLElement)
        .querySelector('[data-testid="empty-state-illustration"]')
        ?.getAttribute('src'),
    ).toBe('/illustrations/empty/no-building-256.png');
    expect(el.textContent).toContain('課程、班級、學生報名都掛在分校底下');
    expect([...el.querySelectorAll('button')].map((b) => b.textContent!.trim())).toEqual([
      '新增分校',
    ]);
    expect(el.querySelector('[data-testid="empty-prev"]')!.getAttribute('href')).toBe(
      '/admin/getting-started',
    );
  });

  describe('空狀態的第一個動作依權限（interaction-conventions 四-3）', () => {
    const make = async (perms: string[]) => {
      vi.spyOn(TestBed.inject(AuthService), 'hasPermission').mockImplementation((p) =>
        perms.includes(p),
      );
      const f = TestBed.createComponent(CampusesPage);
      await f.whenStable();
      f.detectChanges();
      return { f, empty: (f.nativeElement as HTMLElement).querySelector('app-empty-state')! };
    };
    afterEach(() => vi.restoreAllMocks());

    it('有「跨分校」：主鈕〔新增分校〕開的是同一個新增', async () => {
      const { f, empty } = await make(['all_campuses']);
      const open = vi.spyOn(f.componentInstance, 'openCreateDialog').mockImplementation(() => {});
      empty.querySelector('button')!.click();
      expect(open).toHaveBeenCalledTimes(1);
      expect(empty.querySelector('[data-testid="empty-who"]')).toBeNull();
    });

    it('沒有「跨分校」：工具列與手機的 ⋯ 都沒有新增分校（#3705）', async () => {
      const { f } = await make(['manage_org_settings', 'view_reports']);
      const c = f.componentInstance as unknown as {
        primaryAction: unknown;
        mobileMenuItems: { label: string }[];
      };
      expect(c.primaryAction).toBeNull();
      expect(c.mobileMenuItems.map((i) => i.label)).toEqual(['操作紀錄']);
    });

    it('沒有「跨分校」：不放鈕，寫誰可以做', async () => {
      const { empty } = await make([]);
      expect(empty.querySelector('button')).toBeNull();
      expect(empty.querySelector('[data-testid="empty-who"]')!.textContent).toContain(
        '新增分校請找看得到全部分校的人',
      );
    });
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('用共用的整頁列表頁大小，不自己訂一個', () => {
    expect((component as unknown as { PAGE_SIZE: number }).PAGE_SIZE).toBe(LIST_PAGE_SIZE);
  });

  it('shows summary counts returned by the API', () => {
    const campuses = [
      {
        id: 'campus-1',
        orgId: 'org-1',
        name: '台北校',
        address: null,
        phone: null,
        legalName: null,
        licenseNo: null,
        businessHours: null,
        isActive: true,
        paymentInfo: null,
        attendanceMode: 'daily_checkin',
        photoUrl: null,
        createdAt: '2026-03-11T00:00:00.000Z',
        updatedAt: '2026-03-11T00:00:00.000Z',
      },
    ] satisfies Campus[];

    (component as unknown as { loading: { set: (value: boolean) => void } }).loading.set(false);
    (component as unknown as { campuses: { set: (value: Campus[]) => void } }).campuses.set(
      campuses,
    );
    (
      component as unknown as {
        summary: {
          set: (value: { total: number; activeCount: number; inactiveCount: number }) => void;
        };
      }
    ).summary.set({
      total: 38,
      activeCount: 33,
      inactiveCount: 5,
    });
    fixture.detectChanges();

    const statValues = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('[data-count] b'),
    ).map((element) => element.textContent?.trim() ?? '');

    expect(statValues).toEqual(['38', '33', '5']);
  });

  // 分校刪除是連動最廣的操作（courses CASCADE），但選單裡原本跟「編輯」同一個
  // 字重——使用者按下去之前完全感覺不到量級。這條釘住視覺升級不會被之後的改動悄悄拿掉。
  it('刪除分校在選單裡用紅字並跟其他項目分隔，不是跟編輯同一個字重', () => {
    const campus: Campus = {
      id: 'campus-1',
      orgId: 'org-1',
      name: '台北校',
      address: null,
      phone: null,
      legalName: null,
      licenseNo: null,
      businessHours: null,
      isActive: true,
      paymentInfo: null,
      attendanceMode: 'daily_checkin',
      photoUrl: null,
      createdAt: '2026-03-11T00:00:00.000Z',
      updatedAt: '2026-03-11T00:00:00.000Z',
    };
    (
      component as unknown as { selectedCampus: { set: (value: Campus) => void } }
    ).selectedCampus.set(campus);

    const items = (
      component as unknown as {
        actionMenuItems: () => { label?: string; danger?: boolean; separator?: boolean }[];
      }
    ).actionMenuItems();

    const deleteIndex = items.findIndex((item) => item.label === '刪除分校');
    expect(deleteIndex).toBeGreaterThan(0);
    expect(items[deleteIndex].danger).toBe(true);
    expect(items[deleteIndex - 1].separator).toBe(true);
  });

  /**
   * **把所有取數收進同一條 `switchMap` 會帶來一個新的失效模式：
   * 內層一 error，外層管線就終止 —— 之後這一頁永遠不會再載入任何東西。**
   *
   * 修改前每次取數是各自獨立的訂閱，錯一次只影響那一次；改成單一管線之後，
   * **一次網路錯誤會把搜尋框變成死的**，而畫面上只有一則 toast，
   * 看起來像「這次失敗了」而不是「這一頁壞了」。
   *
   * 這條釘住「錯過一次之後還能再查」。**沒有它，下一個重構的人會把
   * `catchError` 拿掉，而那個缺陷安靜到沒有人會回報。**
   *
   * 這支 spec 的其他測試用的是立即完成的 `of()` 替身，餵不出「還沒回來的請求」——
   * 所以這一區自己換上可控的 `Subject` 替身，並在收尾時換回去。
   */
  describe('搜尋管線的錯誤復原（#689）', () => {
    const pending: Array<Subject<ReturnType<typeof buildCampusResponse>>> = [];

    beforeEach(() => {
      // 這個 app 是 zoneless（Angular 21 + signals），沒有 `fakeAsync` ——
      // 時間用 vitest 的假計時器控制。`debounceTime` 走 asyncScheduler 的 setTimeout。
      vi.useFakeTimers();
      pending.length = 0;
      campusesServiceMock.list.mockReset();
      campusesServiceMock.list.mockImplementation(() => {
        const subject = new Subject<ReturnType<typeof buildCampusResponse>>();
        pending.push(subject);
        return subject.asObservable();
      });
    });

    afterEach(() => {
      vi.useRealTimers();
      campusesServiceMock.list.mockReset();
      campusesServiceMock.list.mockReturnValue(of(buildCampusResponse()));
    });

    it('一次請求失敗之後，後續的搜尋仍然會送出（管線沒有被 error 終止）', () => {
      const type = (text: string) =>
        (component as unknown as { onSearchChange: (v: string) => void }).onSearchChange(text);

      type('台北');
      vi.advanceTimersByTime(300);
      expect(campusesServiceMock.list).toHaveBeenCalledTimes(1);

      pending[0].error(new Error('boom'));

      type('新竹');
      vi.advanceTimersByTime(300);

      expect(campusesServiceMock.list).toHaveBeenCalledTimes(2);
    });
  });

  // #1641 5b（使用者 10-16 裁定第 1 點）：刪除是樂觀的 —— 按下就淡出；失敗要放回去並說明
  describe('樂觀刪除', () => {
    const campus = (id: string) => ({ id, name: `分校${id}` }) as unknown as Campus;
    type Page = {
      campuses: { set: (v: Campus[]) => void; (): Campus[] };
      deleteCampus: (c: Campus) => void;
    };
    const page = () => component as unknown as Page;

    it('失敗：那一列放回原位，並跳錯誤 toast', () => {
      const add = vi.spyOn(TestBed.inject(MessageService), 'add');
      page().campuses.set([campus('a'), campus('b')]);
      campusesServiceMock.delete.mockReturnValueOnce(
        throwError(() => ({ error: { error: '伺服器錯誤' } })),
      );
      page().deleteCampus(campus('b'));
      expect(
        page()
          .campuses()
          .map((c) => c.id),
      ).toEqual(['a', 'b']);
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }));
    });

    it('成功：維持拿掉，背景重抓不回到骨架', () => {
      page().campuses.set([campus('a'), campus('b')]);
      campusesServiceMock.list.mockReturnValue(NEVER);
      page().deleteCampus(campus('b'));
      expect(
        page()
          .campuses()
          .map((c) => c.id),
      ).toEqual(['a']);
      expect(component.loading()).toBe(false);
    });
  });

  // A6 settings.html#campuses 的列（#1314 SE 插單）
  describe('A6 列', () => {
    const c = (
      over: Partial<Campus & { classroomCount: number }>,
    ): Campus & { classroomCount: number } => ({
      id: 'cp',
      classroomCount: 0,
      orgId: 'org-1',
      name: '文山旗艦校',
      address: '台北市羅斯福路 12 號',
      phone: '02-2930-1000',
      legalName: null,
      licenseNo: null,
      businessHours: null,
      isActive: true,
      paymentInfo: null,
      attendanceMode: 'daily_checkin',
      photoUrl: null,
      createdAt: '2026-03-11T00:00:00.000Z',
      updatedAt: '2026-03-11T00:00:00.000Z',
      ...over,
    });
    const show = async (
      data: Array<Campus & { classroomCount: number }>,
      summary = { total: data.length, activeCount: data.length, inactiveCount: 0 },
    ) => {
      campusesServiceMock.list.mockReturnValue(
        of(
          buildCampusResponse({
            data,
            summary,
            meta: { total: data.length, page: 1, pageSize: 20, totalPages: 1 },
          }),
        ),
      );
      component.loadCampuses();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const row = (id: string) =>
      (fixture.nativeElement as HTMLElement).querySelector(`[data-campus="${id}"]`)!;
    const text = () => (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');

    it('名稱＋地址｜電話＋出勤模式｜⋮；沒填寫的寫「未填寫」；停用的加小字', async () => {
      await show([
        c({ id: 'a' }),
        c({ id: 'b', name: '信義分校', address: null, phone: null, isActive: false }),
      ]);
      expect(row('a').textContent).toContain('台北市羅斯福路 12 號');
      expect(row('a').textContent).toContain('02-2930-1000');
      expect(row('a').querySelector('button[aria-label="文山旗艦校 的更多動作"]')).not.toBeNull();
      expect(row('b').textContent).toContain('地址未填寫');
      expect(row('b').textContent).toContain('電話未填寫');
      expect(row('b').querySelector('app-status-pill')!.textContent!.trim()).toBe('停用');
      expect(row('a').querySelector('app-status-pill')).toBeNull();
    });

    it('教室數（#1314 SE3）：「N 間教室」／「還沒有教室」', async () => {
      await show([c({ id: 'a', classroomCount: 3 }), c({ id: 'b' })]);
      const rooms = (id: string) => row(id).querySelector('[data-rooms]')!.textContent!.trim();
      expect(rooms('a')).toBe('3 間教室');
      expect(rooms('b')).toBe('還沒有教室');
    });

    it('⋮ 有「教室」，按了打開教室對話框（帶分校）；有改過才安靜重抓教室數', async () => {
      const campus = c({ id: 'a' });
      const dialog = fixture.debugElement.query(By.directive(ClassroomsDialogComponent))
        .componentInstance as ClassroomsDialogComponent;
      const open = vi.spyOn(dialog, 'open').mockImplementation(() => undefined);
      (component as any).selectedCampus.set(campus);
      (component as any)
        .actionMenuItems()
        .find((i: { label?: string }) => i.label === '教室')
        .command();
      expect(open).toHaveBeenCalledWith(campus);

      campusesServiceMock.list.mockClear();
      dialog.closed.emit(false);
      expect(campusesServiceMock.list).not.toHaveBeenCalled();
      dialog.closed.emit(true);
      expect(campusesServiceMock.list).toHaveBeenCalledTimes(1);
      expect(component.loading()).toBe(false);
    });

    it('分校表單存成功才重抓列表（新增、編輯完列上要看到）；取消不重抓', async () => {
      const form = fixture.debugElement.query(By.directive(CampusFormDialogComponent))
        .componentInstance as CampusFormDialogComponent;
      campusesServiceMock.list.mockClear();
      form.closed.emit(null);
      expect(campusesServiceMock.list).not.toHaveBeenCalled();
      form.closed.emit(c({ id: 'a' }));
      expect(campusesServiceMock.list).toHaveBeenCalledTimes(1);
    });

    // 點名方式只有分校一層（12-05）：直接寫分校的值，沒有「沿用預設／跟預設不同」
    it('點名方式：照分校的值寫', async () => {
      await show([
        c({ id: 'd', attendanceMode: 'per_session' }),
        c({ id: 's', attendanceMode: 'daily_checkin' }),
      ]);
      const mode = (id: string) => row(id).querySelector('[data-mode]')!.textContent!.trim();
      expect(mode('d')).toBe('隨堂點名');
      expect(mode('s')).toBe('日到班');
    });

    it('停用的預設隱藏：「顯示停用的 N 個」→ 不帶 isActive 重抓；再按「隱藏停用的」', async () => {
      await show([c({ id: 'a' })], { total: 3, activeCount: 1, inactiveCount: 2 });
      expect(campusesServiceMock.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ isActive: true }),
      );
      const toggle = () =>
        [
          ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('button'),
        ].find((b) => /停用的/.test(b.textContent ?? ''))!;
      expect(toggle().textContent!.trim()).toBe('顯示停用的 2 個');
      toggle().click();
      fixture.detectChanges();
      expect(campusesServiceMock.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ isActive: undefined }),
      );
      expect(toggle().textContent!.trim()).toBe('隱藏停用的');
    });

    it('沒有停用的：不出現切換鈕', async () => {
      await show([c({ id: 'a' })]);
      expect(text()).not.toContain('顯示停用的');
    });

    it('搜尋找不到：寫怎麼找＋清除搜尋', async () => {
      (component as unknown as { searchQuery: { set: (v: string) => void } }).searchQuery.set(
        'xyz',
      );
      await show([], { total: 3, activeCount: 3, inactiveCount: 0 });
      expect(text()).toContain('找不到「xyz」。可以用分校名、路名或電話找。');
      expect(
        (fixture.nativeElement as HTMLElement)
          .querySelector('[data-testid="empty-state-illustration"]')
          ?.getAttribute('src'),
      ).toBe('/illustrations/empty/no-results-256.png');
      expect(
        [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')].some(
          (b) => b.textContent!.trim() === '清除搜尋',
        ),
      ).toBe(true);
    });

    // #2006：操作紀錄入口全站統一成工具列的時鐘圖示鈕（手機那份在 ⋯ 裡，#3204）
    it('操作紀錄入口是共用的時鐘圖示鈕，按了開操作紀錄；列上沒有多出的「⋯」', async () => {
      await show([c({ id: 'a' })]);
      const root = fixture.nativeElement as HTMLElement;
      expect(root.querySelector('button[aria-label="分校的更多動作"]')).toBeNull();
      const open = vi.spyOn(component, 'openAuditLog').mockImplementation(() => undefined);
      root.querySelector<HTMLButtonElement>('app-audit-log-button button')!.click();
      expect(open).toHaveBeenCalled();
    });

    // 審核席 C3／C4：分頁器剛好一頁不出現、多一筆才出現；#1314 Z 批換成 A6 精簡版 app-pager
    it('剛好一頁不出分頁器；多一筆才出；按下一頁打 page: 2', async () => {
      const many = (n: number) =>
        Array.from({ length: Math.min(n, LIST_PAGE_SIZE) }, (_, i) => c({ id: 'p' + i }));
      const page = async (total: number) => {
        campusesServiceMock.list.mockReturnValue(
          of(
            buildCampusResponse({
              data: many(total),
              summary: { total, activeCount: total, inactiveCount: 0 },
              meta: {
                total,
                page: 1,
                pageSize: LIST_PAGE_SIZE,
                totalPages: Math.ceil(total / LIST_PAGE_SIZE),
              },
            }),
          ),
        );
        component.loadCampuses();
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();
        return fixture.nativeElement as HTMLElement;
      };
      expect((await page(LIST_PAGE_SIZE)).querySelector('app-pager nav')).toBeNull();
      const el = await page(LIST_PAGE_SIZE + 1);
      expect(el.querySelector('p-paginator')).toBeNull();
      expect(el.querySelector('app-pager [data-part="status"]')?.textContent?.trim()).toBe(
        '第 1／2 頁',
      );
      Array.from(el.querySelectorAll<HTMLButtonElement>('app-pager button'))
        .find((b) => b.textContent?.includes('下一頁'))!
        .click();
      expect(campusesServiceMock.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ page: 2 }),
      );
    });

    // 審核席 C7：清除搜尋真的清掉關鍵字並重抓
    it('找不到時按清除搜尋：關鍵字清空、不帶 search 重抓', async () => {
      vi.useFakeTimers();
      try {
        const type = (v: string) =>
          (component as unknown as { onSearchChange: (v: string) => void }).onSearchChange(v);
        campusesServiceMock.list.mockReturnValue(
          of(buildCampusResponse({ summary: { total: 3, activeCount: 3, inactiveCount: 0 } })),
        );
        type('xyz');
        vi.advanceTimersByTime(300);
        fixture.detectChanges();
        const clear = [
          ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('button'),
        ].find((b) => b.textContent!.trim() === '清除搜尋')!;
        clear.click();
        vi.advanceTimersByTime(300);
        expect((component as unknown as { searchQuery: () => string }).searchQuery()).toBe('');
        expect(campusesServiceMock.list).toHaveBeenLastCalledWith(
          expect.objectContaining({ search: undefined }),
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // #3204 手機減法：手機沒有貼底欄，動作收進 ⋯；桌機照舊
  describe('手機減法（#3204）', () => {
    it('手機沒有底部主動作，⋯ 裡是新增分校、操作紀錄；桌機照舊', () => {
      fixture.detectChanges();
      const root = fixture.nativeElement as HTMLElement;
      expect(root.querySelector('.page-actions__dock')).toBeNull();
      const more = root.querySelector('[data-testid="campuses-page-menu-mobile"]')!;
      expect(more.classList).toContain('min-[640.02px]:hidden');
      expect(more.querySelector('button')!.getAttribute('aria-label')).toBe('更多動作');
      const items = component['mobileMenuItems'] as { label: string }[];
      expect(items.map((i) => i.label)).toEqual(['新增分校', '操作紀錄']);
      expect(root.querySelector('.page-actions__header-primary')?.textContent).toContain(
        '新增分校',
      );
      expect(root.querySelector('app-audit-log-button')!.classList).toContain(
        'max-[640.02px]:[&_button]:hidden',
      );
    });
  });

  it('沒有權限看操作紀錄：工具列沒有那顆鈕，⋯ 裡也沒有（#3394）', () => {
    TestBed.inject(AuthService)['_permissions'].set(['all_campuses']);
    const f = TestBed.createComponent(CampusesPage);
    f.detectChanges();
    expect((f.nativeElement as HTMLElement).querySelector('[data-testid="audit-log-button"]')).toBe(
      null,
    );
    const items = (f.componentInstance as any).mobileMenuItems as { label?: string }[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.map((i) => i.label)).not.toContain('操作紀錄');
    f.destroy();
  });
});
