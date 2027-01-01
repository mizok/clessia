import { AuthService } from '@core/auth.service';
import { convertToParamMap, provideRouter, Router, type ParamMap } from '@angular/router';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NEVER, Observable, Subject, of, throwError } from 'rxjs';
import { OverlayContainerService } from '@core/overlay-container.service';
import { CampusesService } from '@core/campuses.service';
import { CampusContextService } from '@core/campus-context.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { LEVEL_PERMISSIONS, StaffService } from '@core/staff.service';
import { SubjectsService } from '@core/subjects.service';
import type { Staff } from '@core/staff.service';
import { By } from '@angular/platform-browser';
import { FilterBarComponent } from '@shared/components/filter-bar/filter-bar.component';
import { vi } from 'vitest';

import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { LoginLinkDialogComponent } from '@shared/components/login-link-dialog/login-link-dialog.component';

import { StaffPage } from './staff.page';
import { KioskFormDialogComponent } from './kiosk-form-dialog/kiosk-form-dialog.component';
import { StaffFormDialogComponent } from './staff-form-dialog.component';

describe('StaffPage', () => {
  let component: StaffPage;
  let fixture: ComponentFixture<StaffPage>;
  const buildStaffResponse = (
    overrides?: Partial<{
      data: Staff[];
      meta: { total: number; page: number; pageSize: number; totalPages: number };
      summary: {
        total: number;
        adminCount: number;
        teacherCount: number;
        activeCount: number;
        inactiveCount: number;
        archivedCount: number;
        multiRoleCount: number;
        neverLoggedInCount: number;
        byRole: { admin: number; teacher: number; kiosk: number; inactiveOrArchived: number };
      };
    }>,
  ) => ({
    data: [],
    meta: { total: 0, page: 1, pageSize: 20, totalPages: 1 },
    summary: {
      total: 0,
      adminCount: 0,
      teacherCount: 0,
      activeCount: 0,
      inactiveCount: 0,
      archivedCount: 0,
      multiRoleCount: 0,
      neverLoggedInCount: 0,
      byRole: { admin: 0, teacher: 0, kiosk: 0, inactiveOrArchived: 0 },
    },
    ...overrides,
  });
  const staffServiceMock = {
    list: vi.fn(() => of(buildStaffResponse())),
    createLoginLink: vi.fn(() => of({ url: 'https://x/verify?token=t', expiresInSeconds: 86400 })),
    archive: vi.fn(),
  };
  const dialogServiceMock = { open: vi.fn(() => ({ onClose: of(undefined) })) };
  const refDataMock = {
    campuses: signal<unknown[]>([]),
    loadCampuses: vi.fn(),
    invalidate: vi.fn(),
  };

  beforeEach(async () => {
    // 頂欄分校記在 localStorage —— 不清的話上一條選的分校會漏到下一條
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
    staffServiceMock.list.mockReset();
    staffServiceMock.list.mockReturnValue(of(buildStaffResponse()));
    staffServiceMock.createLoginLink.mockClear();
    staffServiceMock.archive.mockReset();
    dialogServiceMock.open.mockClear();

    await TestBed.configureTestingModule({
      imports: [StaffPage],
      providers: [
        provideRouter([]),
        {
          provide: StaffService,
          useValue: staffServiceMock,
        },
        {
          provide: CampusesService,
          useValue: {
            list: () => of({ data: [] }),
          },
        },
        { provide: ReferenceDataService, useValue: refDataMock },
        {
          provide: SubjectsService,
          useValue: {
            list: () => of({ data: [] }),
          },
        },
        {
          provide: DialogService,
          useValue: dialogServiceMock,
        },
        {
          provide: OverlayContainerService,
          useValue: {
            getContainer: () => null,
          },
        },
      ],
    })
      // StaffPage 在 @Component 的 providers 裡自己給 DialogService，
      // 元件層級的 provider 會蓋過 TestBed 的 —— 必須用 overrideComponent 才換得掉
      .overrideComponent(StaffPage, {
        // set 會整個取代 providers 陣列 —— MessageService 必須一起帶上，否則元件建不起來
        set: {
          providers: [MessageService, { provide: DialogService, useValue: dialogServiceMock }],
        },
      })
      .compileComponents();

    TestBed.inject(AuthService)['_permissions'].set(['*']); // 擁有者：每一列都動得了
    fixture = TestBed.createComponent(StaffPage);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  describe('空狀態的第一個動作', () => {
    const make = async (perms: string[]) => {
      vi.spyOn(TestBed.inject(AuthService), 'hasPermission').mockImplementation(
        (p) => perms.includes(p) || perms.includes('*'),
      );
      const f = TestBed.createComponent(StaffPage);
      await f.whenStable();
      f.detectChanges();
      return { f, empty: (f.nativeElement as HTMLElement).querySelector('app-empty-state')! };
    };
    afterEach(() => vi.restoreAllMocks());

    it('擁有者：主鈕〔新增人員〕開的是同一個新增', async () => {
      const { f, empty } = await make(['*']);
      expect(empty.textContent).toContain('還沒有人員');
      expect(
        (empty as HTMLElement)
          .querySelector('[data-testid="empty-state-illustration"]')
          ?.getAttribute('src'),
      ).toBe('/illustrations/empty/no-people-256.png');
      const open = vi.spyOn(f.componentInstance, 'openCreateDialog').mockImplementation(() => {});
      empty.querySelector('button')!.click();
      expect(open).toHaveBeenCalledTimes(1);
    });

    it('不是擁有者只開得了老師：鈕寫「新增老師」（#3705）', async () => {
      const { empty } = await make(['manage_staff']);
      expect(empty.querySelector('button')!.textContent).toContain('新增老師');
    });
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  // #3108 擁有者 12-18（取代 12-05 的頁內分校 chip）：分校跟頂欄走，頂欄可選「全部分校」＝不篩
  describe('分校跟頂欄走', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const ctx = () => TestBed.inject(CampusContextService);
    const line = () => el().querySelector('[data-testid="campus-line"]')?.textContent?.trim();
    const lastQuery = () =>
      (staffServiceMock.list.mock.calls as unknown as [Record<string, unknown>][]).at(-1)![0];

    function load(campusCounts: unknown, campuses: Array<{ id: string; name: string }>) {
      refDataMock.campuses.set(campuses);
      staffServiceMock.list.mockReturnValue(
        of({
          ...buildStaffResponse(),
          summary: { ...buildStaffResponse().summary, campusCounts },
        }),
      );
      (component as unknown as { loadStaff: () => void }).loadStaff();
      fixture.detectChanges();
    }
    const pickCampus = (id: string | null) => {
      ctx().select(id);
      TestBed.tick();
      fixture.detectChanges();
    };
    const three = [
      { id: 'campus-1', name: '文山旗艦校' },
      { id: 'campus-2', name: '景美分校' },
      { id: 'campus-3', name: '新店分校' },
    ];
    const open = {
      total: 23,
      unassigned: 2,
      byCampus: { 'campus-1': 11, 'campus-2': 9, 'campus-3': 5 },
    };

    afterEach(() => refDataMock.campuses.set([]));

    it('接上頂欄、可選全部分校；頁內沒有分校 chip 列', () => {
      expect(ctx().inUse()).toBe(true);
      expect(ctx().allowAll()).toBe(true);
      load(open, three);
      expect(el().querySelector('[data-testid="campus-chips"]')).toBeNull();
    });

    it('頂欄全部分校：不帶分校查；色面寫各校人數與未指派', () => {
      load(open, three);
      expect(line()).toBe('全部分校 · 文山旗艦校 11、景美分校 9、新店分校 5，2 位還沒指派分校。');
      expect(lastQuery()).toEqual(expect.objectContaining({ campusIds: [] }));
      expect(lastQuery()).not.toHaveProperty('includeUnassigned');
    });

    it('頂欄換成景美：帶景美重查；色面寫「只顯示 景美分校 的人員 · 切換分校」，換回全部就不帶', () => {
      load(open, three);
      staffServiceMock.list.mockClear();
      pickCampus('campus-2');
      expect(staffServiceMock.list).toHaveBeenCalledTimes(1);
      expect(lastQuery()).toEqual(expect.objectContaining({ campusIds: ['campus-2'] }));
      // 選了一間：同課程頁的「只顯示 X 的… · 切換分校」（#3108 計畫席 12-18），各校人數那行不出
      expect(el().querySelector('[data-testid="campus-line"]')).toBeNull();
      // 頂欄講的是一間，副行不能還寫各校（模板有擋，computed 本身也要是 null，審核席 P4／S4／A4）
      expect((component as unknown as { campusLine: () => string | null }).campusLine()).toBeNull();
      expect(el().textContent).not.toContain('全部分校 ·');
      const scope = el().querySelector('[data-testid="campus-scope-line"]')!;
      expect(scope.textContent!.replace(/\s+/g, ' ').trim()).toBe(
        '只顯示 景美分校 的人員 · 切換分校',
      );
      expect(scope.querySelector('button')!.getAttribute('popovertarget')).toBe('shell-campus');
      pickCampus(null);
      expect(lastQuery()).toEqual(expect.objectContaining({ campusIds: [] }));
    });

    it('受限（兩間）：色面寫「只顯示 X、Y 的人員」', () => {
      load(
        { total: 14, unassigned: null, byCampus: { 'campus-1': 11, 'campus-2': 4 } },
        three.slice(0, 2),
      );
      expect(line()).toBe('只顯示 文山旗艦校、景美分校 的人員');
    });

    it('清除篩選不動頂欄分校', () => {
      load(open, three);
      pickCampus('campus-2');
      component.clearFilters();
      fixture.detectChanges();
      expect(ctx().id()).toBe('campus-2');
      expect(lastQuery()).toEqual(expect.objectContaining({ campusIds: ['campus-2'] }));
    });
  });

  it('一次拿全部（pageSize 0），不分頁', () => {
    const calls = staffServiceMock.list.mock.calls as unknown as [Record<string, unknown>][];
    expect(calls.at(-1)![0]).toEqual(expect.objectContaining({ pageSize: 0 }));
    expect(calls.at(-1)![0]).not.toHaveProperty('page');
  });

  // #2920：家長那邊的「也是人員」連過來帶 ?open=<id>：直接打開那一位，打開後把參數拿掉
  it('?open=：查那一位、打開他的編輯，網址拿掉 open；查不到只停在列表', async () => {
    const router = TestBed.inject(Router);
    const nav = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const get = vi.fn((id: string) =>
      id === 'staff-9'
        ? of({ data: { id: 'staff-9', displayName: '王老師', roles: ['teacher'] } })
        : throwError(() => new Error('404')),
    );
    const page = component as unknown as {
      staffService: { get: typeof get };
      route: { snapshot: { queryParamMap: ParamMap } };
      openFromLink: (ready?: Observable<unknown>) => void;
    };
    page.staffService.get = get;
    page.route = { snapshot: { queryParamMap: convertToParamMap({ open: 'staff-9' }) } };
    dialogServiceMock.open.mockClear();
    // 分校、科目選項還沒回來就先不開（表單的選單是開的那一刻帶進去的）
    const ready = new Subject<null>();
    page.openFromLink(ready);
    expect(get).toHaveBeenCalledWith('staff-9');
    expect(dialogServiceMock.open).not.toHaveBeenCalled();
    ready.next(null);
    ready.complete();
    expect(nav).toHaveBeenCalledWith([], { queryParams: { open: null }, replaceUrl: true });
    expect(dialogServiceMock.open).toHaveBeenCalledWith(
      StaffFormDialogComponent,
      expect.objectContaining({
        data: expect.objectContaining({ staff: expect.objectContaining({ id: 'staff-9' }) }),
      }),
    );

    dialogServiceMock.open.mockClear();
    page.route = { snapshot: { queryParamMap: convertToParamMap({ open: 'gone' }) } };
    page.openFromLink();
    expect(dialogServiceMock.open).not.toHaveBeenCalled();
  });

  describe('依角色分章（#1314 ST1）', () => {
    const person = (id: string, over: Partial<Staff>): Staff => ({
      id,
      userId: `u-${id}`,
      orgId: 'org-1',
      displayName: id,
      phone: null,
      email: `${id}@example.com`,
      birthday: null,
      notes: null,
      subjectIds: [],
      subjectNames: [],
      status: 'active',
      createdAt: '2026-03-11T00:00:00.000Z',
      updatedAt: '2026-03-11T00:00:00.000Z',
      campusIds: [],
      roles: ['teacher'],
      permissions: [],
      isOwner: false,
      campusUnassigned: false,
      ...over,
    });

    function show(
      staff: Staff[],
      byRole: Record<string, number>,
      over: Record<string, number> = {},
    ) {
      staffServiceMock.list.mockReturnValue(
        of(
          buildStaffResponse({
            data: staff,
            summary: {
              total: staff.length,
              adminCount: 0,
              teacherCount: 0,
              multiRoleCount: 0,
              activeCount: 0,
              inactiveCount: 0,
              archivedCount: 0,
              neverLoggedInCount: 0,
              byRole: { admin: 0, teacher: 0, kiosk: 0, inactiveOrArchived: 0, ...byRole },
              ...over,
            },
          }),
        ),
      );
      (component as unknown as { loadStaff: () => void }).loadStaff();
      fixture.detectChanges();
    }

    const chapterHeads = () =>
      Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('[data-chapter] app-chapter-head'),
      ).map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim());

    afterEach(() => staffServiceMock.list.mockReturnValue(of(buildStaffResponse())));

    // #3651：紅字只看 API 算好的 campusUnassigned；看得到全部分校的人沒分校寫灰字「全部分校」，有分校的列分校名
    it('未指派分校紅字照 campusUnassigned；看得到全部分校、沒分校的寫灰字「全部分校」；有分校的都不標', () => {
      show(
        [
          person('沒分校的老師', { campusIds: [], campusUnassigned: true }),
          person('擁有者', { roles: ['admin'], campusIds: [], campusUnassigned: false }),
          person('有分校的老師', { campusIds: ['campus-1'] }),
        ],
        { teacher: 2, admin: 1 },
      );
      const rows = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('[data-staff]'),
      );
      const with_ = (sel: string) =>
        rows.filter((row) => row.querySelector(sel)).map((row) => row.getAttribute('data-staff'));
      expect(with_('[data-testid="staff-unassigned-campus"]')).toEqual(['沒分校的老師']);
      expect(with_('[data-testid="staff-all-campuses"]')).toEqual(['擁有者']);
      expect(
        (fixture.nativeElement as HTMLElement).querySelector(
          '[data-testid="staff-unassigned-campus"]',
        )?.textContent,
      ).toContain('未指派分校');
      expect(
        (fixture.nativeElement as HTMLElement)
          .querySelector('[data-testid="staff-all-campuses"]')
          ?.textContent?.trim(),
      ).toBe('全部分校');
    });

    // #3651 手機（jsdom 量不到排版，守的是手機那幾個 class）：沒科目不寫「—」、狀態跟電話隔 8px、
    // 權限級別與電話、分校連結的 44px 點擊範圍不撐高那一行
    it('手機排版：沒科目只在電腦版寫「—」；狀態與電話隔開；點擊範圍不撐高行距（#3651）', () => {
      show(
        [
          person('沒科目', { roles: ['admin'], phone: '0912-000-111', campusIds: ['campus-1'] }),
          person('教數學', { subjectNames: ['數學'] }),
        ],
        { admin: 1, teacher: 1 },
      );
      const row = (id: string) =>
        (fixture.nativeElement as HTMLElement).querySelector(`[data-staff="${id}"]`)!;
      const dash = row('沒科目').querySelector('[data-testid="staff-no-subject"]')!;
      expect(dash.textContent?.trim()).toBe('—');
      expect(dash.classList).toContain('hidden');
      expect(dash.classList).toContain('wide:inline');
      expect(row('教數學').querySelector('[data-testid="staff-no-subject"]')).toBeNull();
      expect(row('教數學').textContent).toContain('數學');

      const phone = row('沒科目').querySelector('[data-testid="staff-phone"]')!;
      expect(phone.textContent?.trim()).toBe('0912-000-111');
      expect(phone.parentElement!.classList).toContain('max-wide:gap-x-2');
      for (const el of [
        phone,
        row('沒科目').querySelector('[data-testid^="staff-level-"]')!,
        row('沒科目').querySelector('a[href*="settings/campuses"], a[ng-reflect-router-link]') ??
          row('沒科目').querySelector('small a')!,
      ]) {
        expect(el.classList).toContain('min-h-11');
        expect(el.classList).toContain('max-wide:-my-[11px]');
      }
    });

    // #1100 #38：同家長列表 —— 只標啟用中、還沒登入過的人；機台不標
    it('「還沒登入過」只標啟用中的人，停用的、機台、登入過的不標', () => {
      (
        component as unknown as { staffStatusFilter: { set: (v: string) => void } }
      ).staffStatusFilter.set('all');
      show(
        [
          person('新老師', { hasLoggedIn: false }),
          person('老鳥', { hasLoggedIn: true }),
          person('停用的', { hasLoggedIn: false, status: 'inactive' }),
          person('門口平板', { hasLoggedIn: false, roles: ['kiosk'] }),
        ],
        { teacher: 2, kiosk: 1, inactiveOrArchived: 1 },
      );
      const tagged = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('[data-staff]'),
      )
        .filter((row) => row.textContent?.includes('還沒登入過'))
        .map((row) => row.getAttribute('data-staff'));
      expect(tagged).toEqual(['新老師']);
    });

    // #2920：也是家長。看得到那位家長才連（連過去直接打開他），看不到只標字；不是家長不標
    it('「也是家長」：看得到就連到家長頁並打開他，看不到只標字，不是家長不標', () => {
      show(
        [
          person('連得到', { parentId: 'p-1', parentInScope: true }),
          person('看不到', { parentId: 'p-2', parentInScope: false }),
          person('只是老師', { parentId: null, parentInScope: false }),
        ],
        { teacher: 3 },
      );
      const chipOf = (name: string) =>
        (fixture.nativeElement as HTMLElement).querySelector(
          `[data-staff="${name}"] [data-testid="identity-chip"]`,
        );
      expect(chipOf('連得到')?.textContent?.trim()).toBe('也是家長');
      expect(chipOf('連得到')?.getAttribute('href')).toBe('/admin/parents?open=p-1');
      expect(chipOf('看不到')?.textContent?.trim()).toBe('也是家長');
      expect(chipOf('看不到')?.getAttribute('href')).toBeNull();
      expect(chipOf('只是老師')).toBeNull();
    });

    it('四桶互斥：兼任歸管理員章、停用與封存同一章；章名張數讀 byRole', () => {
      // 預設狀態（啟用中＋已停用）不含封存；要看封存要選「全部」
      (
        component as unknown as { staffStatusFilter: { set: (v: string) => void } }
      ).staffStatusFilter.set('all');
      show(
        [
          person('a', { roles: ['admin'] }),
          person('both', { roles: ['admin', 'teacher'] }),
          person('t', {}),
          person('old', { status: 'archived' }),
        ],
        { admin: 2, teacher: 1, inactiveOrArchived: 1 },
      );
      expect(chapterHeads()).toEqual(['管理員 2 位', '老師 1 位', '停用與封存 1 位']);
    });

    // #1698：A6 staff.html 在 ≤860 覆寫 `.chap`＝橫排、章名 28px（listRow），不是共用的 26px
    it('章頭用 listRow：手機章名 28px', () => {
      show([person('a', { roles: ['admin'] })], { admin: 1, teacher: 0, inactiveOrArchived: 0 });
      const name = (fixture.nativeElement as HTMLElement).querySelector(
        '[data-chapter] .chapter-head__name',
      );
      expect(name?.classList).toContain('text-3xl');
      // #1715：A6 `.chap` 手機上內距 24px —— 現在 padding 在章（section）本身，同稿
      expect(name!.closest('[data-chapter]')!.classList).toContain('pt-6');
    });

    it('沒有人的章不顯示（kiosk 章只在有機台時出現）；沒有封存叫「已停用」', () => {
      show(
        [person('t', {}), person('off', { status: 'inactive' })],
        { teacher: 1, inactiveOrArchived: 1 },
        { inactiveCount: 1 },
      );
      expect(chapterHeads()).toEqual(['老師 1 位', '已停用 1 位']);

      show([person('k', { roles: ['kiosk'] })], { kiosk: 1 });
      expect(chapterHeads()).toEqual(['到班機台 1 位']);
    });

    it('開場副行：N 位管理員 · N 位老師（N 位身兼兩者），0 位身兼時不寫括號', () => {
      show(
        [person('t', {})],
        { teacher: 1 },
        { adminCount: 7, teacherCount: 121, multiRoleCount: 2 },
      );
      const sub = () => (fixture.nativeElement as HTMLElement).textContent!;
      expect(sub()).toContain('7 位管理員 · 121 位老師（2 位身兼兩者）');

      show(
        [person('t', {})],
        { teacher: 1 },
        { adminCount: 7, teacherCount: 121, multiRoleCount: 0 },
      );
      expect(sub()).toContain('7 位管理員 · 121 位老師');
      expect(sub()).not.toContain('身兼兩者');
    });

    // ST6（A6 staff.html：`inv ? ' · N 位還沒登入過' : ''`）
    it('開場副行：有人還沒登入過時接「 · N 位還沒登入過」，0 位不寫', () => {
      const sub = () => (fixture.nativeElement as HTMLElement).textContent!;
      show(
        [person('t', {})],
        { teacher: 1 },
        { adminCount: 7, teacherCount: 121, multiRoleCount: 2, neverLoggedInCount: 3 },
      );
      expect(sub()).toContain('7 位管理員 · 121 位老師（2 位身兼兩者） · 3 位還沒登入過');

      show(
        [person('t', {})],
        { teacher: 1 },
        { adminCount: 7, teacherCount: 121, multiRoleCount: 0, neverLoggedInCount: 0 },
      );
      expect(sub()).not.toContain('位還沒登入過');
    });
  });

  // 這個系統沒有密碼 —— 一次性登入連結是員工唯一的進門方式。
  // PR #24 的後端回傳了 loginUrl，但前端型別把它丟掉、頁面也沒有任何入口，
  // 新建的員工因此完全無法登入。
  describe('StaffPage 的登入連結', () => {
    const staff = {
      id: 's1',
      userId: 'u1',
      displayName: '王老師',
      status: 'active',
      roles: ['teacher'],
    } as Staff;
    it('產生連結會開 LoginLinkDialog 並帶入網址', () => {
      (component as unknown as { issueLoginLink: (s: Staff) => void }).issueLoginLink(staff);
      expect(staffServiceMock.createLoginLink).toHaveBeenCalledWith('u1');
      expect(dialogServiceMock.open).toHaveBeenCalled();
      const lastCall = dialogServiceMock.open.mock.calls.at(-1) as unknown as [
        unknown,
        { data: { loginUrl: string; personName: string } },
      ];
      const [dialogComponent, config] = lastCall;
      expect(dialogComponent).toBe(LoginLinkDialogComponent);
      expect(config.data.loginUrl).toContain('token=t');
      expect(config.data.personName).toBe('王老師');
    });
    /**
     * #666 之二：**這條接線不接上，對話框那半就是死碼。**
     *
     * `LoginLinkDialogComponent` 的 `audience` 預設是 `'parent'`
     * （家長那條路刻意一字不動），所以**職員版只有在這裡明式傳了才會出現**。
     * 少了這一行，對話框裡的兩套措辭永遠只會用到一套，而且沒有任何東西會報錯。
     */
    it('開的時候要標明對象是職員 —— 否則對話框會用家長的措辭', () => {
      (component as unknown as { issueLoginLink: (s: Staff) => void }).issueLoginLink(staff);

      const lastCall = dialogServiceMock.open.mock.calls.at(-1) as unknown as [
        unknown,
        { data: { audience?: string } },
      ];

      expect(lastCall[1].data.audience).toBe('staff');
    });

    // 還沒有登入帳號的人產生不出連結 —— 要說清楚，不要靜靜地什麼都沒發生
    // #1028：loginUrl 為 null（後端 mint 失敗）也要說出來，並且照常刷新列表
    describe('新增人員後 loginUrl 為 null', () => {
      const created = (loginUrl: string | null) => {
        dialogServiceMock.open.mockReturnValueOnce({
          onClose: of({ data: staff, loginUrl }),
        } as never);
        const add = vi.spyOn(fixture.debugElement.injector.get(MessageService), 'add');
        const listCalls = staffServiceMock.list.mock.calls.length;
        component.openCreateDialog();
        return { add, listCalls };
      };

      it('null → warn toast，不開 QR 對話框，仍重抓列表', () => {
        const { add, listCalls } = created(null);

        expect(add).toHaveBeenCalledWith(
          expect.objectContaining({ severity: 'warn', summary: '人員已建立' }),
        );
        expect(dialogServiceMock.open).toHaveBeenCalledTimes(1); // 只有建立表單那次
        expect(staffServiceMock.list.mock.calls.length).toBe(listCalls + 1);
      });

      it('有 loginUrl → 開 QR 對話框，不出 warn', () => {
        const { add } = created('https://x/verify?token=t');

        expect(add).not.toHaveBeenCalled();
        expect(dialogServiceMock.open).toHaveBeenCalledTimes(2);
      });
    });

    it('沒有 userId 時不呼叫 API', () => {
      (component as unknown as { issueLoginLink: (s: Staff) => void }).issueLoginLink({
        ...staff,
        userId: '',
      } as Staff);
      expect(staffServiceMock.createLoginLink).not.toHaveBeenCalled();
    });
  });

  // #1127：分校門口的到班機台。建立／編輯走自己的 dialog（不是人員表單），QR 給平板掃
  describe('到班機台', () => {
    const kiosk = {
      id: 'k1',
      userId: 'uk',
      displayName: '本校門口',
      status: 'active',
      roles: ['kiosk'],
      campusIds: ['c1'],
    } as Staff;
    type MenuHarness = {
      selectedStaff: { set: (s: Staff) => void };
      actionMenuItems: () => Array<{ label?: string; command?: () => void }>;
    };
    const menuFor = (s: Staff) => {
      const h = component as unknown as MenuHarness;
      h.selectedStaff.set(s);
      return h.actionMenuItems();
    };
    const lastDialog = () =>
      dialogServiceMock.open.mock.calls.at(-1) as unknown as [
        unknown,
        { data: Record<string, unknown> },
      ];

    it('不是擁有者（#3705）：管理員那列只剩授課紀錄，老師、機台照舊全有；擁有者都有', () => {
      const labels = (s: Staff) =>
        (menuFor(s) as Array<{ label?: string }>).map((i) => i.label).filter(Boolean);
      const admin = { ...kiosk, id: 'a1', roles: ['admin'], permissions: [] } as unknown as Staff;
      const teacher = { ...admin, roles: ['teacher'] } as unknown as Staff;
      const all = ['編輯', '授課紀錄', '產生登入連結', '停用帳號', '封存帳號'];
      expect(labels(admin)).toEqual(all);

      TestBed.inject(AuthService)['_permissions'].set(['manage_staff']);
      component = TestBed.createComponent(StaffPage).componentInstance;
      expect(labels(admin)).toEqual(['授課紀錄']);
      expect(labels(teacher)).toEqual(all);
      expect(labels(kiosk)).toEqual(['編輯', '產生登入連結', '停用帳號', '封存帳號']);
    });

    it('機構擁有者的「⋯」：沒有停用、封存，改成一行停用的說明（12-05）', () => {
      const owner = {
        ...kiosk,
        id: 'o1',
        roles: ['admin'],
        permissions: ['*'],
        isOwner: true,
        campusUnassigned: false,
      } as unknown as Staff;
      // 只有本人動得了自己那一列；別人看到的只剩授課紀錄
      expect(menuFor(owner).map((i) => i.label)).toEqual(['授課紀錄']);
      vi.spyOn(TestBed.inject(AuthService), 'user').mockReturnValue({ id: owner.userId } as never);
      component = TestBed.createComponent(StaffPage).componentInstance;
      const items = menuFor(owner) as Array<{ label?: string; disabled?: boolean }>;
      const labels = items.map((i) => i.label);

      expect(labels).not.toContain('停用帳號');
      expect(labels).not.toContain('封存帳號');
      expect(items.find((i) => i.label === '機構擁有者不能停用或封存')?.disabled).toBe(true);
      // 一般管理員照舊
      const admin = { ...owner, isOwner: false, permissions: [] } as unknown as Staff;
      expect(menuFor(admin).map((i) => i.label)).toContain('封存帳號');
    });

    it('「新增到班機台」開機台 dialog；建好後用機台措辭開 QR', () => {
      dialogServiceMock.open.mockReturnValueOnce({
        onClose: of({ data: kiosk, loginUrl: 'https://x/link' }),
      } as never);
      // A6 沒畫「新增到班機台」：收進頁面的「⋯」選單
      (
        component as unknown as { pageMenuItems: { label: string; command: () => void }[] }
      ).pageMenuItems
        .find((i) => i.label === '新增到班機台')!
        .command();

      expect((dialogServiceMock.open.mock.calls as unknown as unknown[][])[0]?.[0]).toBe(
        KioskFormDialogComponent,
      );
      const [dialog, config] = lastDialog();
      expect(dialog).toBe(LoginLinkDialogComponent);
      expect(config.data['audience']).toBe('kiosk');
    });

    it('機台的選單：沒有授課紀錄，編輯開機台 dialog', () => {
      const items = menuFor(kiosk);
      expect(items.map((i) => i.label)).not.toContain('授課紀錄');
      items.find((i) => i.label === '編輯')?.command?.();
      const [dialog, config] = lastDialog();
      expect(dialog).toBe(KioskFormDialogComponent);
      expect(config.data['staff']).toBe(kiosk);
    });

    it('一般人員的選單不變', () => {
      const items = menuFor({ ...kiosk, roles: ['teacher'] } as Staff);
      expect(items.map((i) => i.label)).toContain('授課紀錄');
      items.find((i) => i.label === '編輯')?.command?.();
      expect(lastDialog()[0]).toBe(StaffFormDialogComponent);
    });

    it('角色標籤寫「到班機台」', () => {
      expect(component.getRoleLabel('kiosk')).toBe('到班機台');
    });
  });

  /**
   * #661：搜尋沒有 debounce 也沒有取消。
   *
   * 可用性測試席的活重現：一次打完「李語涵」四個字 → **回 4 筆**
   * （李語涵、李宇翔、李彥廷、李泓安），那是「**李**」的結果集 ——
   * 搜尋框顯示的字跟送出去查的字不一樣，而且**它不會自己追上**。
   *
   * 這個時序**實機演不到**（本機 API 太快，沒有重疊窗口），只有替身做得到：
   * 每支請求回一個我們自己控制何時完成的 `Subject`。
   */
  describe('搜尋的在途請求（#661）', () => {
    type StaffListRes = ReturnType<typeof buildStaffResponse>;
    const pending: Array<{ search: string | undefined; subject: Subject<StaffListRes> }> = [];

    // `roles` / `subjectNames` / `campusIds` 不能省 —— 模板有 `staff.roles.includes('admin')`
    // 與 `staff.subjectNames.length`，少了它們會在測試輸出裡噴 TypeError 而
    // **不讓任何一條測試紅**（渲染的例外不會傳回斷言）。
    const staffNamed = (names: string[]) =>
      buildStaffResponse({
        data: names.map(
          (displayName, i) =>
            ({
              id: `s${i}`,
              userId: `u${i}`,
              displayName,
              status: 'active',
              roles: ['teacher'],
              permissions: [],
              subjectIds: [],
              subjectNames: [],
              campusIds: [],
            }) as unknown as Staff,
        ),
        meta: { total: names.length, page: 1, pageSize: 20, totalPages: 1 },
      });

    const type = (text: string) =>
      (component as unknown as { onSearchChange: (v: string) => void }).onSearchChange(text);

    const names = () =>
      (component as unknown as { staffList: () => Array<{ displayName: string }> })
        .staffList()
        .map((s) => s.displayName);

    beforeEach(() => {
      // 這個 app 是 zoneless（Angular 21 + signals），沒有 `fakeAsync` ——
      // 時間用 vitest 的假計時器控制。`debounceTime` 走 asyncScheduler 的 setTimeout。
      vi.useFakeTimers();
      pending.length = 0;
      staffServiceMock.list.mockReset();
      staffServiceMock.list.mockImplementation((params?: { search?: string }) => {
        const subject = new Subject<StaffListRes>();
        pending.push({ search: params?.search, subject });
        return subject.asObservable();
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('連續打字只送出一次請求（最後那個字）', () => {
      type('李');
      type('李語');
      type('李語涵');
      vi.advanceTimersByTime(300);

      expect(staffServiceMock.list).toHaveBeenCalledTimes(1);
      expect(pending.at(-1)?.search).toBe('李語涵');
    });

    /**
     * **debounce 只解一半。** 打字慢的人（每次間隔超過 300ms）仍然會送出多支請求，
     * 而它們回來的順序不保證 —— 先發的後到就會蓋掉畫面。
     *
     * 這條**故意讓兩支請求都真的送出**（中間 tick 過 debounce），
     * 然後讓**先發的後回**。有 `switchMap` 的話先發的那支已經被取消，
     * 它的結果不該出現在畫面上。
     */
    it('先發的請求後回時不會蓋掉畫面（switchMap 取消）', () => {
      type('李');
      vi.advanceTimersByTime(300);
      type('李語涵');
      vi.advanceTimersByTime(300);

      expect(staffServiceMock.list).toHaveBeenCalledTimes(2);

      // 後發的先回 —— 畫面應該是「李語涵」的結果
      pending[1].subject.next(staffNamed(['李語涵']));
      pending[1].subject.complete();

      // 先發的那支現在才回（就是那 4 筆）。它已經被取消，不該被採用。
      pending[0].subject.next(staffNamed(['李語涵', '李宇翔', '李彥廷', '李泓安']));
      pending[0].subject.complete();

      expect(names()).toEqual(['李語涵']);
    });

    /** 篩選下拉也走同一條 switchMap：連切兩次角色，先發的後回不能蓋掉畫面（A6 篩選面板） */
    it('連切兩次篩選下拉，先發的後回不會蓋掉畫面', () => {
      const c = component as unknown as {
        onFilterChange: (e: { key: string; value: unknown }) => void;
      };
      pending.length = 0;
      c.onFilterChange({ key: 'role', value: 'admin' });
      c.onFilterChange({ key: 'status', value: 'inactive' });
      expect(pending).toHaveLength(2);

      pending[1].subject.next(staffNamed(['停用的老師']));
      pending[1].subject.complete();
      pending[0].subject.next(staffNamed(['管理員甲', '管理員乙']));
      pending[0].subject.complete();

      expect(names()).toEqual(['停用的老師']);
    });

    /** 對照組：同樣的字不重複送（否則上面那兩條在「每次都送」的實作下也會過） */
    it('同樣的關鍵字不重複送出請求', () => {
      type('李語涵');
      vi.advanceTimersByTime(300);
      type('李語涵');
      vi.advanceTimersByTime(300);

      expect(staffServiceMock.list).toHaveBeenCalledTimes(1);
    });

    /**
     * 去重比對的是 `searchQuery` signal，不是 `distinctUntilChanged`。
     *
     * `clearFilters()` 直接 `searchQuery.set('')`、不經過搜尋管線 ——
     * 若去重的記憶是管線自己的那一份，清完篩選再打一次同樣的字會被整個吞掉，
     * **搜尋框有字、列表卻是未篩選的全部**。那是同一族的另一種穿法。
     */
    it('清除篩選之後再打同樣的字，仍然會查', () => {
      type('李語涵');
      vi.advanceTimersByTime(300);
      expect(staffServiceMock.list).toHaveBeenCalledTimes(1);

      (component as unknown as { clearFilters: () => void }).clearFilters();
      expect(staffServiceMock.list).toHaveBeenCalledTimes(2);
      expect(pending.at(-1)?.search).toBeUndefined();

      type('李語涵');
      vi.advanceTimersByTime(300);

      expect(staffServiceMock.list).toHaveBeenCalledTimes(3);
      expect(pending.at(-1)?.search).toBe('李語涵');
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
     */
    it('一次請求失敗之後，後續的搜尋仍然會送出（管線沒有被 error 終止）', () => {
      type('李');
      vi.advanceTimersByTime(300);
      expect(staffServiceMock.list).toHaveBeenCalledTimes(1);

      pending[0].subject.error(new Error('boom'));

      type('王');
      vi.advanceTimersByTime(300);

      expect(staffServiceMock.list).toHaveBeenCalledTimes(2);

      pending[1].subject.next(staffNamed(['王大明']));
      pending[1].subject.complete();
      expect(names()).toEqual(['王大明']);
    });
  });

  /**
   * **#788：取數失敗時畫面不能渲染成「尚未有資料」。**
   * 斷言**畫面主體**而不是某個 signal —— 使用者看到的是畫面。
   */
  it('取數失敗時渲染「載入失敗」而不是「還沒有人員」', () => {
    staffServiceMock.list.mockReturnValueOnce(throwError(() => new Error('boom')));
    (component as unknown as { loadStaff: () => void }).loadStaff();
    if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('載入失敗');
    expect(text).not.toContain('還沒有人員');
  });
  describe('A6 人員列（#1314 ST）', () => {
    const person = (id: string, over: Partial<Staff>): Staff => ({
      id,
      userId: `u-${id}`,
      orgId: 'org-1',
      displayName: id,
      phone: '0912-345-678',
      email: `${id}@example.com`,
      birthday: null,
      notes: null,
      subjectIds: [],
      subjectNames: ['數學'],
      status: 'active',
      createdAt: '2026-03-11T00:00:00.000Z',
      updatedAt: '2026-03-11T00:00:00.000Z',
      campusIds: [],
      roles: ['teacher'],
      permissions: [],
      isOwner: false,
      campusUnassigned: false,
      ...over,
    });
    const lastList = () =>
      (staffServiceMock.list.mock.calls as unknown as Array<[Record<string, unknown>]>).at(-1)![0];
    const root = () => fixture.nativeElement as HTMLElement;
    const text = () => root().textContent!.replace(/\s+/g, ' ');
    const respond = (staff: Staff[], summary: Record<string, unknown> = {}) => {
      staffServiceMock.list.mockReturnValue(
        of(
          buildStaffResponse({
            data: staff,
            summary: {
              total: staff.length,
              adminCount: 1,
              teacherCount: 1,
              multiRoleCount: 0,
              activeCount: staff.filter((s) => s.status === 'active').length,
              inactiveCount: 0,
              archivedCount: 0,
              byRole: { admin: 1, teacher: 1, kiosk: 0, inactiveOrArchived: 0 },
              ...summary,
            } as never,
          }),
        ),
      );
      (component as unknown as { loadStaff: () => void }).loadStaff();
      fixture.detectChanges();
    };
    afterEach(() => staffServiceMock.list.mockReturnValue(of(buildStaffResponse())));

    it('色面數字句：N 位人員（不含封存），M 位啟用中', () => {
      respond([person('a', { roles: ['admin'] }), person('t', {})], {
        total: 5,
        archivedCount: 2,
        activeCount: 2,
      });
      const title = root().querySelector('app-page-open')!.textContent!.replace(/\s+/g, '');
      expect(title).toContain('3位人員，2位啟用中。');
    });

    it('預設不含封存：封存的人不在列上，停用章張數讀 inactiveCount（不是 byRole 那桶）', () => {
      respond(
        [
          person('t', {}),
          person('off', { status: 'inactive' }),
          person('gone', { status: 'archived' }),
        ],
        {
          inactiveCount: 1,
          archivedCount: 1,
          byRole: { admin: 0, teacher: 1, kiosk: 0, inactiveOrArchived: 2 },
        },
      );
      expect(root().querySelector('[data-staff="gone"]')).toBeNull();
      expect(root().querySelector('[data-chapter="inactive"]')!.textContent).toContain('1');
      expect(root().querySelector('[data-chapter="inactive"]')!.textContent).not.toContain('2 位');
    });

    it('明確選「已停用」時章名數列，不讀不吃狀態篩選的 byRole', () => {
      (component as any).staffStatusFilter.set('inactive');
      respond([person('off', { status: 'inactive' })], {
        inactiveCount: 1,
        byRole: { admin: 0, teacher: 0, kiosk: 0, inactiveOrArchived: 2 },
      });
      expect(root().querySelector('[data-chapter="inactive"]')!.textContent).toContain('1 位');
      expect(root().querySelector('[data-chapter="inactive"]')!.textContent).not.toContain('2 位');
    });

    it('選「全部（含已封存）」不帶 status 且封存的人出現；選「已封存」帶 status=archived', () => {
      respond([person('t', {})]);
      (component as any).onFilterChange({ key: 'status', value: 'all' });
      expect(lastList()['status']).toBeUndefined();
      (component as any).onFilterChange({ key: 'status', value: 'archived' });
      expect(lastList()['status']).toBe('archived');
    });

    it('管理員列寫普通、高級或還沒選，老師沒有；擁有者點下去開編輯（#3705）', () => {
      respond([
        person('b', { roles: ['admin'], permissions: ['basic_operations', 'all_campuses'] }),
        person('a', { roles: ['admin'], permissions: [...LEVEL_PERMISSIONS.advanced] }),
        person('x', { roles: ['admin'], permissions: ['manage_courses'] }),
        person('t', {}),
      ]);
      const level = (id: string) =>
        root().querySelector<HTMLElement>(`[data-testid="staff-level-${id}"]`);
      expect(['b', 'a', 'x'].map((id) => level(id)!.textContent!.trim())).toEqual([
        '普通',
        '高級',
        '還沒選權限',
      ]);
      expect(level('t')).toBeNull();
      level('b')!.click();
      expect((dialogServiceMock.open.mock.calls as unknown as unknown[][]).at(-1)![0]).toBe(
        StaffFormDialogComponent,
      );
    });

    it('機構擁有者那列：chip「機構擁有者」取代權限級別，不寫「全部權限」（12-05）', () => {
      respond([
        person('owner', { roles: ['admin'], permissions: ['*'], isOwner: true }),
        person('boss', { roles: ['admin'], permissions: ['manage_courses'] }),
      ]);
      const el = root();
      expect(el.querySelector('[data-testid="staff-owner-owner"]')!.textContent).toBe('機構擁有者');
      expect(el.querySelector('[data-testid="staff-level-owner"]')).toBeNull();
      expect(el.querySelector('[data-testid="staff-owner-boss"]')).toBeNull();
      expect(el.textContent).not.toContain('全部權限');
    });

    it('點姓名開編輯；機台開機台 dialog', () => {
      respond([person('t', {}), person('k', { roles: ['kiosk'] })]);
      (root().querySelector('[data-staff="t"] button') as HTMLElement).click();
      expect((dialogServiceMock.open.mock.calls as unknown as unknown[][]).at(-1)![0]).toBe(
        StaffFormDialogComponent,
      );
      (root().querySelector('[data-staff="k"] button') as HTMLElement).click();
      expect((dialogServiceMock.open.mock.calls as unknown as unknown[][]).at(-1)![0]).toBe(
        KioskFormDialogComponent,
      );
    });

    // #3111：常開三欄面板換成共用 app-filter-bar（桌機攤角色、狀態，教學科目在「更多篩選」；手機 P1）
    describe('工具列（app-filter-bar，#3111）', () => {
      const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      const norm = (t: string | null | undefined) => (t ?? '').replace(/\s+/g, ' ').trim();
      const openSheet = () => {
        q('filter-bar-toggle')!.click();
        fixture.detectChanges();
      };
      const sheetPick = (key: string, label: string) => {
        [...q(`filter-sheet-${key}`)!.querySelectorAll('button')]
          .find((b) => norm(b.textContent).startsWith(label))!
          .click();
        fixture.detectChanges();
      };
      const apply = () => {
        q('filter-sheet-apply')!.click();
        fixture.detectChanges();
      };

      it('舊的常開面板與手機摺疊列都不在；搜尋框在 app-filter-bar 裡', () => {
        respond([person('t', {})]);
        expect(root().querySelector('#staff-filters')).toBeNull();
        expect(root().querySelector('[data-testid="filter-fold"]')).toBeNull();
        expect(root().querySelector('app-filter-bar input[aria-label="搜尋人員"]')).not.toBeNull();
        expect(q('filter-bar-toggle')).not.toBeNull();
      });

      it('桌機灰帶：角色、狀態兩顆加「更多篩選」；選了科目寫「更多篩選 1」', () => {
        respond([person('t', {})]);
        expect(norm(q('filter-bar-role')!.textContent)).toContain('全部');
        expect(norm(q('filter-bar-status')!.textContent)).toContain('啟用中＋已停用');
        expect(q('filter-bar-subject')).toBeNull();
        expect(norm(q('filter-bar-more')!.textContent)).toBe('更多篩選');
        (component as any).onFilterChange({ key: 'subject', value: 'sub-1' });
        respond([person('t', {})]);
        expect(norm(q('filter-bar-more')!.textContent)).toBe('更多篩選 1');
      });

      it('手機 sheet 三組：角色、狀態、教學科目；狀態五個選項、預設「啟用中＋已停用」', () => {
        respond([person('t', {})]);
        openSheet();
        const groups = [...document.querySelectorAll('[data-testid^="filter-sheet-"] legend')].map(
          (l) => norm(l.textContent),
        );
        expect(groups).toEqual(['角色', '狀態', '教學科目']);
        expect(
          [...q('filter-sheet-status')!.querySelectorAll('button')].map((b) => norm(b.textContent)),
        ).toEqual(['啟用中＋已停用', '啟用中', '已停用', '已封存', '全部（含已封存）']);
      });

      // #3117 二讀 F8：科目清單要真的進到教學科目欄（拿掉 subjectOptions 時這條要紅）
      it('科目讀回來之後，更多篩選的教學科目欄列出那些科目（前面是「全部」）', () => {
        respond([person('t', {})]);
        (component as any).subjects.set([
          { id: 'sub-1', name: '數學' },
          { id: 'sub-2', name: '英文' },
        ]);
        fixture.detectChanges();
        q('filter-bar-more')!.click();
        fixture.detectChanges();
        expect(
          [...q('filter-more-subject')!.querySelectorAll('button')].map((b) => norm(b.textContent)),
        ).toEqual(['全部', '數學', '英文']);
      });

      it('sheet 套用角色與狀態會帶進查詢；條件 chip 只畫非預設的欄；清除篩選回預設並一起清搜尋', () => {
        respond([person('t', {})]);
        expect(q('filter-bar-conditions')).toBeNull();
        openSheet();
        sheetPick('role', '老師');
        sheetPick('status', '已停用');
        apply();
        expect(lastList()).toMatchObject({ role: 'teacher', status: 'inactive' });
        respond([person('t', {})]);
        const chips = [...document.querySelectorAll('[data-testid^="filter-chip-"]')].map((b) =>
          (b.textContent ?? '').replace(/\s+/g, ''),
        );
        expect(chips).toEqual(['角色：老師', '狀態：已停用']);
        expect(text()).toContain('位符合');

        (component as any).clearFilters();
        expect(lastList()).toMatchObject({
          role: undefined,
          subjectId: undefined,
          status: undefined,
        });
        respond([person('t', {})]);
        expect(q('filter-bar-conditions')).toBeNull();
      });

      it('手機「⋯」在搜尋那一行：新增人員（#3155 從底部欄折進來）、新增到班機台、操作紀錄；各開各的', () => {
        respond([person('t', {})]);
        const mobile = root().querySelector('[data-testid="staff-page-menu-mobile"]')!;
        expect(mobile.closest('.filter-bar__search')).not.toBeNull();
        const items = (component as any).mobilePageMenuItems as {
          label: string;
          command: () => void;
        }[];
        expect(items.map((i) => i.label)).toEqual(['新增人員', '新增到班機台', '操作紀錄']);
        const create = vi.spyOn(component, 'openCreateDialog').mockImplementation(() => undefined);
        items[0].command();
        expect(create).toHaveBeenCalled();
        const open = vi.spyOn(component, 'openAuditLog').mockImplementation(() => undefined);
        items[2].command();
        expect(open).toHaveBeenCalled();
        // 桌機 ⋯ 不變：只有新增到班機台（新增人員在標頭、操作紀錄是時鐘鈕）
        expect(
          ((component as any).pageMenuItems as { label: string }[]).map((i) => i.label),
        ).toEqual(['新增到班機台']);
      });

      it('教學科目從工具列改值會帶 subjectId，選回「全部」不帶', () => {
        respond([person('t', {})]);
        const bar = fixture.debugElement.query(By.directive(FilterBarComponent));
        bar.triggerEventHandler('changed', { key: 'subject', value: 'sub-1' });
        expect(lastList()).toMatchObject({ subjectId: 'sub-1' });
        bar.triggerEventHandler('changed', { key: 'subject', value: null });
        expect(lastList()['subjectId']).toBeUndefined();
      });
    });

    it('操作紀錄是全站共用的時鐘圖示鈕（#2006）；新增人員仍帶 + 圖示、桌機在標頭，手機沒有底部欄（#3155）；「⋯」還在', () => {
      respond([person('t', {})]);
      expect(
        root().querySelector('app-audit-log-button button[aria-label="操作紀錄"]'),
      ).not.toBeNull();
      expect(root().querySelector('.page-actions__dock')).toBeNull();
      expect(root().querySelector('.page-actions__header-primary')?.textContent).toContain(
        '新增人員',
      );
      expect((component as any).primaryAction.icon).toBe('pi pi-plus');
      expect(root().querySelector('[data-testid="staff-page-menu"]')).not.toBeNull();
      expect(root().querySelector('app-filter-toggle')).toBeNull();
    });

    it('列上：角色 chip、科目、狀態、科目是純文字、電話可撥（#3220）', () => {
      respond([person('t', {})]);
      const row = root().querySelector('[data-staff="t"]')!;
      expect(row.textContent).toContain('數學');
      expect(row.querySelector('app-status-pill')!.textContent!.trim()).toBe('啟用');
      expect(row.textContent).toContain('0912-345-678');
      expect(row.querySelector('a[href^="tel:"]')!.getAttribute('href')).toBe('tel:0912-345-678');
    });

    // #3049 二讀 P8：封存不是啟用／停用，維持「已封存」文字，不用 pill；停用的才是灰 pill
    it('封存的人寫「已封存」、沒有 pill；停用的人是「停用」pill', () => {
      (component as any).staffStatusFilter.set('all');
      respond([person('g', { status: 'archived' }), person('x', { status: 'inactive' })]);
      const row = (id: string) => root().querySelector(`[data-staff="${id}"]`)!;
      expect(row('g').textContent).toContain('已封存');
      expect(row('g').querySelector('app-status-pill')).toBeNull();
      expect(row('x').querySelector('app-status-pill')!.textContent!.trim()).toBe('停用');
    });
  });

  // #1641 5b（使用者 10-16 裁定第 1 點）：封存是樂觀的 —— 按下就淡出；失敗要放回去並說明
  describe('樂觀封存', () => {
    const person = (id: string) =>
      ({ id, displayName: `人員${id}`, status: 'active', roles: ['teacher'] }) as unknown as Staff;
    type Page = {
      staffList: { set: (v: Staff[]) => void; (): Staff[] };
      staffStatusFilter: { set: (v: string) => void };
      archiveStaff: (s: Staff) => void;
    };
    const page = () => component as unknown as Page;
    const ids = () =>
      page()
        .staffList()
        .map((s) => s.id);

    it('失敗：那一列放回原位，並跳錯誤 toast', () => {
      const add = vi.spyOn(fixture.debugElement.injector.get(MessageService), 'add');
      page().staffList.set([person('a'), person('b')]);
      staffServiceMock.archive.mockReturnValueOnce(
        throwError(() => ({ error: { error: '伺服器錯誤' } })),
      );
      page().archiveStaff(person('b'));
      expect(ids()).toEqual(['a', 'b']);
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }));
    });

    it('成功：維持拿掉、toast 帶回應的待指派堂數，背景重抓不變淡', () => {
      const add = vi.spyOn(fixture.debugElement.injector.get(MessageService), 'add');
      page().staffList.set([person('a'), person('b')]);
      staffServiceMock.archive.mockReturnValueOnce(of({ unassignedSessions: 3 }));
      staffServiceMock.list.mockReturnValue(NEVER);
      page().archiveStaff(person('b'));
      expect(ids()).toEqual(['a']);
      expect(component.loading()).toBe(false);
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'success', detail: expect.stringContaining('3 堂') }),
      );
    });

    it('篩選「全部」：封存的人只是換章，等伺服器回來才動，不先拿掉', () => {
      page().staffList.set([person('a'), person('b')]);
      page().staffStatusFilter.set('all');
      const pending = new Subject<{ unassignedSessions: number }>();
      staffServiceMock.archive.mockReturnValueOnce(pending);
      page().archiveStaff(person('b'));
      expect(ids()).toEqual(['a', 'b']);
    });
  });

  describe('#3220', () => {
    it('讀取失敗：色面不寫「0 位管理員 · 0 位老師」', () => {
      staffServiceMock.list.mockReturnValue(throwError(() => new Error('x')));
      component['loadStaff']();
      fixture.detectChanges();
      expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('位管理員');
    });

    it('人員電話是 tel: 連結', () => {
      staffServiceMock.list.mockReturnValue(
        of(
          buildStaffResponse({
            data: [
              {
                id: 't',
                userId: 'u-t',
                orgId: 'org-1',
                displayName: '王老師',
                phone: '0912-345-678',
                email: 't@example.com',
                birthday: null,
                notes: null,
                subjectIds: [],
                subjectNames: [],
                status: 'active',
                createdAt: '2026-03-11T00:00:00.000Z',
                updatedAt: '2026-03-11T00:00:00.000Z',
                campusIds: [],
                roles: ['teacher'],
                permissions: [],
                isOwner: false,
                campusUnassigned: false,
              },
            ],
          }),
        ),
      );
      component['loadStaff']();
      fixture.detectChanges();
      const link = (fixture.nativeElement as HTMLElement).querySelector('a[href^="tel:"]')!;
      expect(link.getAttribute('href')).toBe('tel:0912-345-678');
    });
  });

  it('沒有權限看操作紀錄：工具列沒有那顆鈕，⋯ 裡也沒有（#3394）', () => {
    TestBed.inject(AuthService)['_permissions'].set([]);
    const f = TestBed.createComponent(StaffPage);
    f.detectChanges();
    expect((f.nativeElement as HTMLElement).querySelector('[data-testid="audit-log-button"]')).toBe(
      null,
    );
    const items = (f.componentInstance as any).mobilePageMenuItems as { label?: string }[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.map((i) => i.label)).not.toContain('操作紀錄');
    f.destroy();
  });
});
