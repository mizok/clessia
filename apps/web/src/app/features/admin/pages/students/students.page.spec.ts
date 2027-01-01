import { signal, type WritableSignal } from '@angular/core';
import { Router } from '@angular/router';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { Subject, of, throwError } from 'rxjs';
import { afterEach, beforeEach as viBeforeEach, vi } from 'vitest';

import { ListReturnService } from '@core/list-return.service';
import { StudentsService, type GradeLevel, type StudentListResponse } from '@core/students.service';
import { AuthService } from '@core/auth.service';
import { OrgSettingsService } from '@core/org-settings.service';
import { CampusContextService, type CampusCounts } from '@core/campus-context.service';
import { ReferenceDataService } from '@core/reference-data.service';

import { CheckinCardsService } from '@core/checkin-cards.service';
import { HttpErrorResponse } from '@angular/common/http';

import { StudentsPage } from './students.page';
import { stubViewTransition } from '../../../../../testing/stub-view-transition';
import { PrintCardsDialogComponent } from './print-cards-dialog/print-cards-dialog.component';

/** 到班卡（#1100 #42）：basic_operations 或 manage_students 任一；既有測試不看這個，預設給 */
let permissions = ['manage_students', 'view_reports'];
const checkinCardsMock = { print: vi.fn() };

describe('StudentsPage', () => {
  let component: StudentsPage;
  let fixture: ComponentFixture<StudentsPage>;

  const emptyRes = (names: string[]): StudentListResponse =>
    ({
      // `campusNames` 不能省 —— 模板有 `student.campusNames.length`，
      // 少了它會在測試輸出裡噴 TypeError 而**不讓任何一條測試紅**。
      data: names.map((name, i) => ({
        id: `s${i}`,
        name,
        grade: 'J3',
        isActive: true,
        campusNames: [],
        parentNames: [],
      })),
      meta: { total: names.length, page: 1, pageSize: 20, totalPages: 1 },
      summary: {
        total: names.length,
        activeCount: names.length,
        byGrade: [{ grade: 'J3', count: names.length }],
        today: null,
        campusCounts: null,
      },
    }) as unknown as StudentListResponse;

  /** 每次呼叫都記下 search 參數，並回一個我們自己控制何時完成的 Subject */
  const pending: Array<{
    search: string | undefined;
    params: {
      search?: string;
      campusIds?: readonly string[];
      includeUnassigned?: boolean;
      page?: number;
    };
    subject: Subject<StudentListResponse>;
  }> = [];
  const studentsServiceMock = {
    list: vi.fn((params: (typeof pending)[number]['params']) => {
      const subject = new Subject<StudentListResponse>();
      pending.push({ search: params.search, params, subject });
      return subject.asObservable();
    }),
    // #876：這兩支要分得出來 —— 這個 bug 的形狀就是「畫面上是兩件事、網路上是同一支 API」
    update: vi.fn(() => of({ data: {} as never })),
    delete: vi.fn(() => of({ success: true })),
  };

  const refDataMock = {
    campuses: signal<Array<{ id: string; name: string }>>([]),
    loadCampuses: vi.fn(),
  };

  viBeforeEach(() => {
    // 這個 app 是 zoneless（Angular 21 + signals），沒有 `fakeAsync` ——
    // 時間用 vitest 的假計時器控制。`debounceTime` 走 asyncScheduler 的 setTimeout。
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(async () => {
    // 頂欄分校記在 localStorage —— 不清的話上一條選的分校會漏到下一條
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
    pending.length = 0;
    studentsServiceMock.list.mockClear();
    studentsServiceMock.update.mockClear();
    studentsServiceMock.delete.mockClear();

    await TestBed.configureTestingModule({
      imports: [StudentsPage],
      providers: [
        provideRouter([]),
        // 原本這支 spec **沒有任何 service mock**，於是元件打真的 HTTP ——
        // `whenStable()` 等到 hook timeout 為止（本機那支卡住的 API 讓它每次 10 秒）。
        { provide: StudentsService, useValue: studentsServiceMock },
        { provide: ReferenceDataService, useValue: refDataMock },
        { provide: MessageService, useValue: { add: vi.fn() } },
        { provide: DialogService, useValue: { open: vi.fn(() => ({ onClose: of(null) })) } },
        {
          provide: AuthService,
          useValue: { hasPermission: (p: string) => permissions.includes(p) },
        },
        { provide: CheckinCardsService, useValue: checkinCardsMock },
        {
          provide: OrgSettingsService,
          useValue: {
            settings: () => ({ name: '示範補習班' }),
            status: () => 'ready',
            load: vi.fn(),
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(StudentsPage);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('page', {
      label: 'Test',
      relativePath: '',
      absolutePath: '',
      role: undefined,
      icon: '',
      showInMenu: true,
    });
    fixture.detectChanges();
  });

  const READY = [
    ['loading', false],
    ['loadFailed', false],
  ] as const;
  // #3551：按返回回到名單，資料畫好才捲回離開時的位置
  it.each([
    ['loading', true],
    ['loadFailed', true],
  ] as const)('接回原位：%s 是 %s 時還不捲，等它好了才捲', (flag, notReady) => {
    const page = component as unknown as Record<string, WritableSignal<boolean>>;
    for (const [name, value] of READY) page[name].set(value);
    page[flag].set(notReady);
    const lists = TestBed.inject(ListReturnService);
    lists.apply(document.createElement('main'), 400);
    fixture.detectChanges();
    expect(lists.pending()).not.toBeNull();
    page[flag].set(!notReady);
    fixture.detectChanges();
    expect(lists.pending()).toBeNull();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  // #3108 擁有者 12-18（取代 12-05 的頁內分校 chip）：分校跟頂欄走，頂欄可選「全部分校」＝不篩
  describe('分校跟頂欄走', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const ctx = () => TestBed.inject(CampusContextService);
    const pickCampus = (id: string | null) => {
      ctx().select(id);
      TestBed.tick();
      fixture.detectChanges();
    };
    const line = () => el().querySelector('[data-testid="campus-line"]')?.textContent?.trim();
    const answer = (
      campusCounts: CampusCounts | null,
      names: string[] = ['王小明'],
      byGrade: { grade: GradeLevel; count: number }[] = [{ grade: 'J3', count: names.length }],
    ) => {
      const r = emptyRes(names);
      pending.at(-1)!.subject.next({ ...r, summary: { ...r.summary, campusCounts, byGrade } });
      fixture.detectChanges();
    };
    const open = { total: 30, unassigned: 2, byCampus: { 'campus-1': 18, 'campus-2': 12 } };

    it('切分校、新數字還沒回來：色面下那行先空，不拿上一間的人數配新分校名（#3220）', () => {
      pickCampus('campus-1');
      answer(null, ['王小明']);
      expect(line()).toContain('東區分校 · 國三 1');
      pickCampus('campus-2');
      expect(line()).toBeUndefined();
      answer(null, ['李小華', '陳小美']);
      expect(line()).toContain('西區分校 · 國三 2');
    });

    viBeforeEach(() => {
      refDataMock.campuses.set([
        { id: 'campus-1', name: '東區分校' },
        { id: 'campus-2', name: '西區分校' },
      ]);
    });
    afterEach(() => refDataMock.campuses.set([]));

    it('接上頂欄、可選全部分校；頁內沒有分校 chip 列', () => {
      expect(ctx().inUse()).toBe(true);
      expect(ctx().allowAll()).toBe(true);
      answer(open);
      expect(el().querySelector('[data-testid="campus-chips"]')).toBeNull();
    });

    // #3192 底部列分頁常駐：離開時被收進快取、不銷毀
    it('分頁常駐：pause 放掉分校計數（別頁的「全部分校」不被算錯）；resume 拿回並安靜重抓（不變淡）', () => {
      answer(open);
      const calls = studentsServiceMock.list.mock.calls.length;
      component.onTabPause();
      expect(ctx().inUse()).toBe(false);
      component.onTabResume();
      fixture.detectChanges();
      expect(ctx().allowAll()).toBe(true);
      expect(studentsServiceMock.list.mock.calls.length).toBe(calls + 1);
      expect(component.loading()).toBe(false);
      expect(line()).toBe('全部分校 · 東區分校 18、西區分校 12，2 位還沒報名。');
    });

    it('分頁常駐：離開期間頂欄分校被別頁換成單一間又換回全部——回來只安靜重抓那一次', () => {
      answer(open);
      component.onTabPause();
      ctx().select('campus-1');
      ctx().id(); // 殼的頂欄一直在讀，這裡替它讀一下
      ctx().select(null);
      const calls = studentsServiceMock.list.mock.calls.length;
      component.onTabResume();
      TestBed.tick();
      fixture.detectChanges();
      expect(studentsServiceMock.list.mock.calls.length).toBe(calls + 1);
    });

    // #3196 二讀：真實導航時 detach 與 attach 之間會跑變更偵測，分校訂閱看得到中間值
    it('全部分校下離開期間不打請求', () => {
      answer(open);
      const before = studentsServiceMock.list.mock.calls.length;
      component.onTabPause();
      TestBed.tick();
      fixture.detectChanges();
      expect(studentsServiceMock.list.mock.calls.length).toBe(before);
    });

    it('全部分校下離開→回來（中間跑過變更偵測）：只安靜重抓一次、不變淡', () => {
      answer(open);
      component.onTabPause();
      TestBed.tick();
      fixture.detectChanges();
      const calls = studentsServiceMock.list.mock.calls.length;
      component.onTabResume();
      TestBed.tick();
      fixture.detectChanges();
      expect(studentsServiceMock.list.mock.calls.length).toBe(calls + 1);
      expect(component.loading()).toBe(false);
    });

    // #3408：VT 期間點擊會被吞，切回來那次是系統自己重抓，不能包
    it('分頁常駐：回來的安靜重抓直接換上資料、不跑 view transition；自己按篩選照跑', () => {
      answer(open);
      const vt = stubViewTransition();
      try {
        component.onTabPause();
        component.onTabResume();
        answer(open, ['李小華']);
        expect(component.students().map((s) => s.name)).toEqual(['李小華']);
        expect(vt.start).not.toHaveBeenCalled();

        component['onGradeChange']('J3');
        answer(open, ['王小明']);
        expect(vt.start).toHaveBeenCalledTimes(1);
      } finally {
        vt.restore();
      }
    });

    // #3416：安靜重抓名單有增減 —— 不跳位：留下的列滑過去、新列淡入（FLIP，不跑 VT）
    it('分頁常駐：回來名單多一位，留下的列從舊位置滑過去、新列淡入，不跑 view transition', async () => {
      answer(open, ['王小明', '李小華']);
      const vt = stubViewTransition();
      // 新名單（三位）換上後，新列擠進來，李小華往下 48px
      const top = (id: string) =>
        id === 's1' ? (component.students().length === 3 ? 96 : 48) : id === 's2' ? 48 : 0;
      const rect = vi
        .spyOn(Element.prototype, 'getBoundingClientRect')
        .mockImplementation(function (this: Element) {
          return { top: top((this as HTMLElement).dataset?.['studentId'] ?? '') } as DOMRect;
        });
      const animate = vi.fn();
      const originalAnimate = Element.prototype.animate;
      Element.prototype.animate = animate as never;
      try {
        component.onTabPause();
        component.onTabResume();
        answer(open, ['王小明', '李小華', '陳小美']);
        await fixture.whenStable();
        expect(vt.start).not.toHaveBeenCalled();
        const calls = animate.mock.calls.map(([frames], i) => ({
          id: (animate.mock.contexts[i] as HTMLElement).dataset['studentId'],
          frames,
        }));
        expect(calls).toEqual([
          { id: 's1', frames: [{ transform: 'translateY(-48px)' }, { transform: 'none' }] },
          { id: 's2', frames: [{ opacity: 0 }, { opacity: 1 }] },
        ]);
      } finally {
        Element.prototype.animate = originalAnimate;
        rect.mockRestore();
        vt.restore();
      }
    });

    it('離開期間頂欄真的換成西區：回來帶西區查一次（換分校那條）', () => {
      answer(open);
      component.onTabPause();
      TestBed.tick();
      fixture.detectChanges();
      ctx().select('campus-2');
      TestBed.tick();
      fixture.detectChanges();
      const calls = studentsServiceMock.list.mock.calls.length;
      component.onTabResume();
      TestBed.tick();
      fixture.detectChanges();
      expect(studentsServiceMock.list.mock.calls.length).toBe(calls + 1);
      expect(pending.at(-1)?.params.campusIds).toEqual(['campus-2']);
      pickCampus(null);
    });

    it('頂欄全部分校：不帶分校查（含還沒報名的）；色面寫各校人數與沒報名的人數', () => {
      expect(pending[0].params.campusIds).toEqual([]);
      expect(pending[0].params.includeUnassigned).toBeUndefined();
      answer(open);
      expect(line()).toBe('全部分校 · 東區分校 18、西區分校 12，2 位還沒報名。');
    });

    it('頂欄換成西區：帶西區重查；色面寫那間的各年級人數（沒人的年級不寫）', () => {
      answer(open);
      pickCampus('campus-2');
      expect(pending.at(-1)?.params).toEqual(
        expect.objectContaining({ campusIds: ['campus-2'], page: 1 }),
      );
      answer(
        open,
        ['王小明', '李小華', '陳小美'],
        [
          { grade: 'J3', count: 2 },
          { grade: 'J2', count: 1 },
          { grade: 'J1', count: 0 },
        ],
      );
      expect(line()).toBe('西區分校 · 國三 2、國二 1。');
      pickCampus(null);
      expect(pending.at(-1)?.params.campusIds).toEqual([]);
    });

    it('受限只有一間（API 不給未指派）：色面寫「只顯示 X 的學生」', () => {
      refDataMock.campuses.set([{ id: 'campus-1', name: '東區分校' }]);
      answer({ total: 18, unassigned: null, byCampus: { 'campus-1': 18 } });
      expect(line()).toBe('只顯示 東區分校 的學生');
    });

    it('亂序：頂欄連換兩間，前一間晚到的回應不能蓋掉新的', () => {
      answer(open);
      pickCampus('campus-1');
      pickCampus('campus-2');
      const [first, second] = pending.slice(-2);

      second.subject.next(emptyRes(['B 分校的人']));
      first.subject.next(emptyRes(['A 分校的人']));
      fixture.detectChanges();

      const text = el().textContent ?? '';
      expect(text).toContain('B 分校的人');
      expect(text).not.toContain('A 分校的人');
    });
  });

  /**
   * **#788：取數失敗時畫面不能渲染成「還沒有學生」。**
   *
   * `catchError` 回 `EMPTY` 之後（那是 #689 的修法，不能拆），`students()` 維持初始的
   * `[]` —— 於是「失敗」與「成功但沒有資料」在狀態上完全相同，畫面走空狀態分支，
   * 還附一顆「新增學生」邀請使用者建出重複資料。而唯一的錯誤訊號是**會自己消失的 toast**。
   *
   * 這裡斷言**畫面主體**，不是斷言某個 signal —— 使用者看到的是畫面。
   */
  it('取數失敗時渲染「載入失敗」而不是「還沒有學生」', () => {
    pending[0].subject.error(new Error('boom'));
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('載入失敗');
    expect(text).not.toContain('還沒有學生');
  });

  describe('空狀態的第一個動作依權限（interaction-conventions 四-3）', () => {
    afterEach(() => {
      permissions = ['manage_students', 'view_reports'];
    });
    const emptyFor = (perms: string[]) => {
      permissions = perms;
      const f = TestBed.createComponent(StudentsPage);
      f.componentRef.setInput('page', {
        label: 'Test',
        relativePath: '',
        absolutePath: '',
        role: undefined,
        icon: '',
        showInMenu: true,
      });
      f.detectChanges();
      pending.at(-1)!.subject.next(emptyRes([]));
      f.detectChanges();
      return { f, empty: (f.nativeElement as HTMLElement).querySelector('app-empty-state')! };
    };

    it('有「學生管理」：〔新增學生〕開的是同一個新增（主鈕是匯入，見下）', () => {
      const { f, empty } = emptyFor(['manage_students']);
      const open = vi.spyOn(f.componentInstance, 'openCreateDialog').mockImplementation(() => {});
      [...empty.querySelectorAll('button')]
        .find((b) => b.textContent!.trim() === '新增學生')!
        .click();
      expect(open).toHaveBeenCalledTimes(1);
      expect(empty.querySelector('[data-testid="empty-who"]')).toBeNull();
    });

    it('只有日常行政：不放鈕，寫誰可以做', () => {
      const { empty } = emptyFor(['basic_operations']);
      expect(empty.querySelector('button')).toBeNull();
      expect(empty.querySelector('[data-testid="empty-who"]')!.textContent).toContain(
        '要加學生，請找有高級權限的人幫忙。',
      );
    });
  });

  it('完全沒有學生：空狀態有圖（#2701 b1）', () => {
    const before = permissions;
    permissions = [...before, 'manage_courses']; // 「上一步：開班」進得去課程頁的人才有（#3705）
    const page = fixture.componentRef.instance['page']();
    fixture = TestBed.createComponent(StudentsPage);
    permissions = before;
    fixture.componentRef.setInput('page', page);
    fixture.detectChanges();
    pending.at(-1)!.subject.next(emptyRes([]));
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('還沒有學生');
    expect(
      (el as HTMLElement)
        .querySelector('[data-testid="empty-state-illustration"]')
        ?.getAttribute('src'),
    ).toBe('/illustrations/empty/no-students-256.png');
    expect(el.textContent).toContain('報名前要先開好班和費用方案');
    expect(el.querySelector('[data-testid="empty-prev"]')?.getAttribute('href')).toBe(
      '/admin/courses',
    );
    expect(
      el.querySelector('[data-testid="empty-state-illustration"]')?.getAttribute('src'),
    ).toContain('no-students');
  });

  // 易用性策略 A：匯入學生與家長掛在學生頁（家長頁同一個對話框）
  it('完全沒有學生：空狀態第一個動作是〔匯入學生與家長〕，按了開匯入對話框', () => {
    pending[0].subject.next(emptyRes([]));
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const empty = el.querySelector('app-empty-state')!;
    expect([...empty.querySelectorAll('button')].map((b) => b.textContent!.trim())).toEqual([
      '匯入學生與家長',
      '新增學生',
    ]);
    const open = vi
      .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
      .mockReturnValue(null as never);
    empty.querySelector<HTMLButtonElement>('[data-testid="empty-import"] button')!.click();
    const cfg = open.mock.calls.at(-1)![1] as { header: string; data: { onImported: () => void } };
    expect(cfg.header).toBe('匯入學生與家長');
    // 匯入成功當下就重抓學生
    const calls = studentsServiceMock.list.mock.calls.length;
    cfg.data.onImported();
    expect(studentsServiceMock.list.mock.calls.length).toBe(calls + 1);
  });

  // #3108 擁有者 12-18：發卡、匯入、操作紀錄收進灰帶最右的「⋯」，灰帶只留「新增學生」一顆主要的
  describe('頁面「⋯」', () => {
    const labels = (page: StudentsPage) =>
      ((page as any).pageMenuItems() as Array<{ label?: string }>).map((i) => i.label);
    const answer = (rows: Array<Record<string, unknown>>) => {
      const r = emptyRes(rows.map((x) => x['name'] as string));
      pending.at(-1)!.subject.next({ ...r, data: rows as never });
      fixture.detectChanges();
    };
    const createWith = (perms: string[]) => {
      permissions = perms;
      const other = TestBed.createComponent(StudentsPage);
      other.componentRef.setInput('page', fixture.componentRef.instance['page']());
      other.detectChanges();
      return other;
    };
    afterEach(() => (permissions = ['manage_students', 'view_reports']));

    it('普通管理員（#3705）：沒有新增學生，寫改資料要找誰；手機沒有可做的就不放「⋯」', () => {
      const f = createWith(['basic_operations']);
      const el = f.nativeElement as HTMLElement;
      expect(el.querySelector('.page-actions__header-primary')).toBeNull();
      expect(el.querySelector('[data-testid="students-page-menu-mobile"]')).toBeNull();
      expect(el.querySelector('[data-testid="ask-advanced"]')!.textContent!.trim()).toBe(
        '要調課、停課，或是改學生資料，請找有高級權限的人幫忙。',
      );
      expect(
        (fixture.nativeElement as HTMLElement).querySelector('[data-testid="ask-advanced"]'),
      ).toBeNull();
    });

    it('工具列只有「⋯」一顆（念得出「更多動作」），發卡、匯入不再各佔一顆鈕', () => {
      answer([{ id: 's0', name: '王小明', grade: 'J3', isActive: true, parentNames: [] }]);
      const el = fixture.nativeElement as HTMLElement;
      const more = el.querySelector('[data-testid="students-page-menu"]')!;
      expect(more.querySelector('button')!.getAttribute('aria-label')).toBe('更多動作');
      // 手機（<640）的入口在搜尋那一行，開的是同一份選單
      const mobile = el.querySelector<HTMLElement>('[data-testid="students-page-menu-mobile"]')!;
      expect(mobile.getAttribute('aria-label')).toBe('更多動作');
      expect(mobile.closest('.filter-bar__search')).not.toBeNull();
      expect(el.querySelector('[data-testid="import-students"]')).toBeNull();
      expect(el.querySelector('[data-testid="card-action"]')).toBeNull();
    });

    it('有學生管理：（手機才有的）新增學生、列印／發卡（寫人數）、匯入學生與家長、操作紀錄；沒有學生時沒有印卡那項', () => {
      expect(labels(component)).toEqual(['新增學生', '匯入學生與家長', '操作紀錄']);
      answer([
        { id: 's0', name: '王小明', grade: 'J3', isActive: true, parentNames: [] },
        {
          id: 's1',
          name: '李小華',
          grade: 'J3',
          isActive: true,
          parentNames: [],
          hasActiveCard: false,
        },
      ]);
      expect(labels(component)).toEqual([
        '新增學生',
        '發卡並列印 · 2 位',
        '匯入學生與家長',
        '操作紀錄',
      ]);
    });

    // #3155 手機減法：新增學生手機折進 ⋯（沒有底部欄）；發卡並列印手機砍（桌機照留）；匯入、操作紀錄兩種寬度都在
    it('手機／桌機：新增學生只在手機、發卡並列印只在桌機；底部欄手機不出', () => {
      answer([
        {
          id: 's1',
          name: '李小華',
          grade: 'J3',
          isActive: true,
          parentNames: [],
          hasActiveCard: false,
        },
      ]);
      const items = (component as any).pageMenuItems() as Array<{
        label?: string;
        styleClass?: string;
      }>;
      const cls = (label: string) => items.find((i) => i.label?.startsWith(label))?.styleClass;
      expect(cls('新增學生')).toBe('min-[640.02px]:hidden');
      expect(cls('發卡並列印')).toBe('max-[640.02px]:hidden');
      expect(cls('匯入學生與家長')).toBeUndefined();
      expect(cls('操作紀錄')).toBeUndefined();
      const root = fixture.nativeElement as HTMLElement;
      // 桌機標頭照有「新增學生」；手機貼底欄不渲染
      expect(root.querySelector('.page-actions__header-primary')?.textContent).toContain(
        '新增學生',
      );
      expect(root.querySelector('.page-actions__dock')).toBeNull();
    });

    it('沒有權限看操作紀錄：⋯ 裡沒有它；一項都不剩時兩個寬度都不放「⋯」（#3394）', () => {
      const other = createWith(['manage_students']);
      expect(labels(other.componentInstance)).toEqual(['新增學生', '匯入學生與家長']);
      const el = other.nativeElement as HTMLElement;
      expect(el.querySelector('[data-testid="students-page-menu"]')).not.toBeNull();
      expect(el.querySelector('[data-testid="students-page-menu-mobile"]')).not.toBeNull();
      const none = createWith([]).nativeElement as HTMLElement;
      expect(none.querySelector('[data-testid="students-page-menu"]')).toBeNull();
      expect(none.querySelector('[data-testid="students-page-menu-mobile"]')).toBeNull();
    });

    it('只有日常行政＋看報表：重印到班卡、操作紀錄；不能新增、匯入', () => {
      const other = createWith(['basic_operations', 'view_reports']);
      pending.at(-1)!.subject.next(emptyRes(['王小明']));
      other.detectChanges();
      expect(labels(other.componentInstance)).toEqual(['列印到班卡 · 1 位', '操作紀錄']);
    });

    it('操作紀錄開的是學生的紀錄', () => {
      const open = vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue(null as never);
      const items = (component as any).pageMenuItems() as Array<{
        label?: string;
        command?: () => void;
      }>;
      items.find((i) => i.label === '操作紀錄')!.command!();
      expect(open.mock.calls.at(-1)![1]).toEqual(
        expect.objectContaining({ data: { resourceTypes: ['student'] } }),
      );
    });
  });

  it('取數失敗時給得出重試 —— 按下去要重新打一次', () => {
    const callsBefore = studentsServiceMock.list.mock.calls.length;
    pending[0].subject.error(new Error('boom'));
    fixture.detectChanges();

    const retry = (fixture.nativeElement as HTMLElement).querySelector(
      'app-load-failed button',
    ) as HTMLButtonElement | null;
    expect(retry, '失敗狀態要有重試鈕').toBeTruthy();

    retry!.click();
    vi.advanceTimersByTime(500);
    expect(studentsServiceMock.list.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  const type = (text: string) =>
    (component as unknown as { onSearchChange: (v: string) => void }).onSearchChange(text);

  /**
   * #659：每一次按鍵都直接呼叫 `loadStudents()`，沒有 debounce。
   * 打「陳小華」送出 3 支請求，而畫面顯示的是最後一個到達的那支的結果 ——
   * 使用者看到的是「陳」的結果配「陳小華」的輸入框。
   */
  it('連續打字只送出一次請求（最後那個字）', () => {
    studentsServiceMock.list.mockClear();
    pending.length = 0;

    type('陳');
    type('陳小');
    type('陳小華');
    vi.advanceTimersByTime(300);

    expect(studentsServiceMock.list).toHaveBeenCalledTimes(1);
    expect(pending.at(-1)?.search).toBe('陳小華');
  });

  /**
   * **debounce 只解一半。** 打字慢的人（每次間隔超過 debounce）仍然會送出多支請求，
   * 而它們回來的順序不保證 —— 先發的後到就會蓋掉畫面。
   *
   * 這條**故意讓兩支請求都真的送出**（中間 tick 過 debounce），
   * 然後讓**先發的後回**。有 `switchMap` 的話先發的那支已經被取消，
   * 它的結果不該出現在畫面上。
   */
  it('先發的請求後回時不會蓋掉畫面（switchMap 取消）', () => {
    studentsServiceMock.list.mockClear();
    pending.length = 0;

    type('陳');
    vi.advanceTimersByTime(300);
    type('陳小華');
    vi.advanceTimersByTime(300);

    expect(studentsServiceMock.list).toHaveBeenCalledTimes(2);

    // 後發的先回 —— 畫面應該是「陳小華」的結果
    pending[1].subject.next(emptyRes(['陳小華']));
    pending[1].subject.complete();

    // 先發的那支現在才回。它已經被取消，這一筆不該被採用。
    pending[0].subject.next(emptyRes(['陳一', '陳二', '陳三']));
    pending[0].subject.complete();

    const names = (component as unknown as { students: () => Array<{ name: string }> })
      .students()
      .map((s) => s.name);
    expect(names).toEqual(['陳小華']);
  });

  /** 對照組：同樣的字不重複送（否則上面那兩條在「每次都送」的實作下也會過） */
  it('同樣的關鍵字不重複送出請求', () => {
    studentsServiceMock.list.mockClear();
    pending.length = 0;

    type('陳小華');
    vi.advanceTimersByTime(300);
    type('陳小華');
    vi.advanceTimersByTime(300);

    expect(studentsServiceMock.list).toHaveBeenCalledTimes(1);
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
    studentsServiceMock.list.mockClear();
    pending.length = 0;

    type('陳');
    vi.advanceTimersByTime(300);
    expect(studentsServiceMock.list).toHaveBeenCalledTimes(1);

    pending[0].subject.error(new Error('boom'));

    type('林');
    vi.advanceTimersByTime(300);

    expect(studentsServiceMock.list).toHaveBeenCalledTimes(2);

    pending[1].subject.next(emptyRes(['林大明']));
    pending[1].subject.complete();

    const names = (component as unknown as { students: () => Array<{ name: string }> })
      .students()
      .map((s) => s.name);
    expect(names).toEqual(['林大明']);
  });

  /**
   * **#876：「停用」按下去是 `DELETE`，學生從 DB 消失。**
   *
   * 這個 bug 藏得住的原因是 **toast 文字從頭到尾都是對的** ——
   * 畫面說「已停用」、確認文案說「不會出現在預設篩選結果中」，而網路上送的是
   * `DELETE /api/students/{id}`，跟「刪除學生」同一支。**兩個方法在畫面上不同、在網路上相同。**
   *
   * 所以這兩條斷言的是**呼叫了哪一支 API**，不是 toast 文字。
   * 同族：#800 的 `expect(track.hidden).toBe(true)` 綠了一週而東西在畫面上看得見 ——
   * **斷言落在意圖上而不是落在結果上**，只是這一次意圖寫在 toast 裡。
   */
  describe('停用（#876）', () => {
    const student = { id: 's0', name: '陳小明', hasEnrollments: false } as never;

    /**
     * ⚠️ `StudentsPage` 自己 `providers: [MessageService, DialogService]`（`:97`），
     * **所以 TestBed 那一層的 `DialogService` 假物件被元件層遮掉了，設了也沒用**
     * —— 第一版就是這樣，兩條測試都停在「0 次呼叫」，看起來像修法沒生效。
     * 要換的是**元件自己的注入器**拿到的那一個。
     */
    const acceptConfirm = (result: unknown) => {
      const dialogService = fixture.debugElement.injector.get(DialogService);
      vi.spyOn(dialogService, 'open').mockReturnValue({ onClose: of(result) } as never);
    };

    it('確認之後呼叫 update({ isActive: false })，不是 delete', () => {
      acceptConfirm(true);

      component.confirmDeactivate(student);

      expect(studentsServiceMock.update).toHaveBeenCalledWith('s0', { isActive: false });
      expect(studentsServiceMock.delete).not.toHaveBeenCalled();
    });

    it('取消的話兩支都不呼叫', () => {
      acceptConfirm(null);

      component.confirmDeactivate(student);

      expect(studentsServiceMock.update).not.toHaveBeenCalled();
      expect(studentsServiceMock.delete).not.toHaveBeenCalled();
    });

    // 「刪除」那條路**不能被這次修改動到** —— 它本來就該是 DELETE。
    it('「刪除」仍然呼叫 delete', () => {
      acceptConfirm(true);

      component.confirmDelete(student);

      expect(studentsServiceMock.delete).toHaveBeenCalledWith('s0');
      expect(studentsServiceMock.update).not.toHaveBeenCalled();
    });
  });

  /** #1127 B：到班卡。#1100 #42：重印 basic_operations、新開 manage_students（後端判），入口兩者任一 */
  describe('到班卡', () => {
    const student = { id: 's1', name: '王小明', isActive: true, hasEnrollments: false } as never;
    const menuLabels = (page: StudentsPage) => {
      (page as any).selectedStudent.set(student);
      return ((page as any).actionMenuItems() as Array<{ label?: string }>).map((i) => i.label);
    };

    afterEach(() => {
      permissions = ['manage_students'];
      vi.restoreAllMocks();
    });
    const createWith = (perms: string[]) => {
      permissions = perms;
      const other = TestBed.createComponent(StudentsPage);
      other.componentRef.setInput('page', {
        label: 'Test',
        relativePath: '',
        absolutePath: '',
        role: undefined,
        icon: '',
        showInMenu: true,
      });
      return other.componentInstance;
    };

    it('普通管理員（#3705）：⋯ 只剩聯絡、詳情、重印；沒有卡的連重印也不列', () => {
      const page = createWith(['basic_operations']);
      const menu = (hasActiveCard: boolean) => {
        (page as any).selectedStudent.set({ ...(student as object), hasActiveCard });
        return ((page as any).actionMenuItems() as Array<{ label?: string; separator?: boolean }>)
          .map((i) => (i.separator ? '—' : i.label))
          .filter((l) => !l?.startsWith('打給家長'));
      };
      expect(menu(true)).toEqual(['學生詳情', '—', '列印到班卡']);
      expect(menu(false)).toEqual(['學生詳情']);
    });

    it('卡片篩選三個選項（全部／還沒換新卡／今天發的卡）只給有卡片權限的人（#2267）', () => {
      const labels = (page: StudentsPage) =>
        ((page as any).cardFilterOptions() as Array<{ label: string }>).map((o) => o.label);
      const all = ['全部', '還沒換新卡', '今天發的卡'];
      expect(labels(createWith(['manage_students']))).toEqual(all);
      // 還沒換新卡的下一步是發新卡，普通管理員不能發
      expect(labels(createWith(['basic_operations']))).toEqual(['全部', '今天發的卡']);
      expect(labels(createWith(['view_reports']))).toEqual([]);
    });

    it('刪除學生上危險色（#1360）', () => {
      (component as any).selectedStudent.set(student);
      const items = (component as any).actionMenuItems() as Array<{
        label?: string;
        danger?: boolean;
      }>;
      expect(items.find((i) => i.label === '刪除學生')?.danger).toBe(true);
    });

    it('列 ⋯ 第一項打給家長：只撥號、不寫任何聯絡紀錄；沒電話不出現（#2621 C-12）', () => {
      const dial = vi.spyOn(component as any, 'dial').mockImplementation(() => {});
      (component as any).selectedStudent.set({
        ...(student as object),
        primaryParentPhone: '0912345678',
      });
      const items = (component as any).actionMenuItems() as Array<{
        label?: string;
        command?: () => void;
      }>;
      expect(items[0].label).toBe('打給家長 0912345678');
      items[0].command!();
      expect(dial).toHaveBeenCalledWith('0912345678');
      expect(studentsServiceMock.update).not.toHaveBeenCalled();
      expect(menuLabels(component).some((l) => l?.startsWith('打給家長'))).toBe(false);
    });

    it('有 manage_students：選單有「列印到班卡」——桌機才有，手機砍（#3155 盤點表：要列印）', () => {
      expect(menuLabels(component)).toContain('列印到班卡');
      (component as any).selectedStudent.set(student);
      const items = (component as any).actionMenuItems() as Array<{
        label?: string;
        styleClass?: string;
      }>;
      expect(items.find((i) => i.label === '列印到班卡')?.styleClass).toBe('max-[640.02px]:hidden');
      // 其餘列 ⋯ 項目兩種寬度都在
      expect(items.find((i) => i.label === '編輯')?.styleClass).toBeUndefined();
    });

    it('只有 basic_operations：也有（重印；第一次發卡後端會擋並說明）', () => {
      expect(menuLabels(createWith(['basic_operations']))).toContain('列印到班卡');
    });

    it('兩個都沒有：選單沒有', () => {
      expect(menuLabels(createWith(['view_reports']))).not.toContain('列印到班卡');
    });

    it('純隨堂學生：列印反灰、原因寫在旁邊；要卡的人照常（#3241）', () => {
      const cardItem = (over: object) => {
        (component as any).selectedStudent.set({ ...(student as object), ...over });
        const items = (component as any).actionMenuItems() as Array<{
          label?: string;
          disabled?: boolean;
        }>;
        return items.find((i) => i.label?.startsWith('列印到班卡'));
      };
      expect(cardItem({ cardBlockedReason: 'PER_SESSION_ONLY' })).toMatchObject({
        label: '列印到班卡（這間分校採隨堂點名，不用到班卡）',
        disabled: true,
      });
      expect(cardItem({ cardBlockedReason: 'TRIAL_ONLY' })).toMatchObject({
        label: '列印到班卡（試聽生不發卡，報名後再發）',
        disabled: true,
      });
      expect(cardItem({ cardBlockedReason: null })).toMatchObject({
        label: '列印到班卡',
        disabled: false,
      });
    });

    it('代碼由後端發：送學生 id 去 print，卡面印回來的代碼', async () => {
      const doc = document.implementation.createHTMLDocument('');
      const win = { document: doc, setTimeout: vi.fn(), close: vi.fn() };
      vi.spyOn(window, 'open').mockReturnValue(win as never);
      checkinCardsMock.print.mockReturnValue(
        of({ data: [{ studentId: 's1', studentName: '王小明', code: 'CK1-0123456789ABCDEF' }] }),
      );

      (component as any).printCards([student]);
      await vi.waitFor(() => expect(doc.body.textContent).toContain('CK1-0123-4567-89AB-CDEF'));
      expect(checkinCardsMock.print).toHaveBeenCalledWith(['s1']);
    });

    it.each([[['s1']], [['s1', 's2']]])(
      '%j 要第一次發卡而沒有權限：關掉空視窗，說幾位、要誰來印',
      async (studentIds) => {
        const win = { document: document.implementation.createHTMLDocument(''), close: vi.fn() };
        vi.spyOn(window, 'open').mockReturnValue(win as never);
        const add = vi.spyOn(fixture.debugElement.injector.get(MessageService), 'add');
        checkinCardsMock.print.mockReturnValue(
          throwError(
            () =>
              new HttpErrorResponse({
                status: 403,
                error: { code: 'NEEDS_MANAGE_STUDENTS', studentIds },
              }),
          ),
        );

        (component as any).printCards([student]);
        await vi.waitFor(() =>
          expect(add).toHaveBeenCalledWith(
            expect.objectContaining({
              summary: `有 ${studentIds.length} 位學生還沒有到班卡`,
              detail: '第一次發卡，請找有高級權限的人來印。已經有卡的，您可以重印。',
            }),
          ),
        );
        expect(win.close).toHaveBeenCalled();
      },
    );

    it('印卡回 409 不用到班卡：關掉空視窗，說這位學生不用發卡與原因，不是「印卡失敗」（#3241）', async () => {
      const win = { document: document.implementation.createHTMLDocument(''), close: vi.fn() };
      vi.spyOn(window, 'open').mockReturnValue(win as never);
      const add = vi.spyOn(fixture.debugElement.injector.get(MessageService), 'add');
      checkinCardsMock.print.mockReturnValue(
        throwError(
          () => new HttpErrorResponse({ status: 409, error: { code: 'PER_SESSION_ONLY' } }),
        ),
      );

      (component as any).printCards([student]);
      await vi.waitFor(() =>
        expect(add).toHaveBeenCalledWith(
          expect.objectContaining({
            summary: '這位學生不用發卡',
            detail: '這間分校採隨堂點名，不用到班卡',
          }),
        ),
      );
      expect(win.close).toHaveBeenCalled();
    });

    it('點下去當下就開視窗；被擋時提示允許彈出視窗', async () => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      const messages = fixture.debugElement.injector.get(MessageService);
      const add = vi.spyOn(messages, 'add');

      (component as any).printCards([student]);
      expect(open).toHaveBeenCalledTimes(1); // 同步開，不等 QR 產生（不然會被擋）
      await Promise.resolve();
      await Promise.resolve();

      expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '無法開啟列印視窗' }));
    });

    /** #2053 批次發卡：本頁有沒卡的學生 */
    describe('批次發卡（#2053）', () => {
      const has = { id: 's1', name: '有卡', isActive: true, hasActiveCard: true } as never;
      const lack = { id: 's2', name: '沒卡', isActive: true, hasActiveCard: false } as never;
      const printSpy = () => vi.spyOn(component as any, 'printCards').mockImplementation(() => {});
      /** 確認框：頁面自帶 DialogService（真的那個），攔它的 `openConfirmDialog`；`accept` 決定按確定或取消 */
      const confirm = (page: unknown, accept: boolean) => {
        const seen: Array<{ message: string }> = [];
        const spy = vi
          .spyOn(page as any, 'openConfirmDialog')
          .mockImplementation((...args: unknown[]) => {
            seen.push(args[1] as { message: string });
            if (accept) (args[2] as () => void)();
          });
        return { seen, spy };
      };

      it('有 manage_students：先確認（新卡幾位），按確定才印全部', () => {
        const print = printSpy();
        const { seen } = confirm(component, true);

        (component as any).requestPrintCards([has, lack]);

        expect(seen[0]!.message).toContain('1 位會發新卡');
        // 舊卡（QR＝學生 id）早已停用（#2053），發新卡不再「讓舊卡失效」，不講這句
        expect(seen[0]!.message).not.toContain('舊卡');
        expect(print).toHaveBeenCalledWith([has, lack]);
      });

      it('確認框按取消：不印', () => {
        const print = printSpy();
        confirm(component, false);
        (component as any).requestPrintCards([lack]);
        expect(print).not.toHaveBeenCalled();
      });

      it('全部都有卡：不必確認，直接重印', () => {
        const print = printSpy();
        const { spy } = confirm(component, true);
        (component as any).requestPrintCards([has]);
        expect(spy).not.toHaveBeenCalled();
        expect(print).toHaveBeenCalledWith([has]);
      });

      it('只有 basic_operations：略過沒卡的、印有卡的，並說明略過幾位', () => {
        const other = createWith(['basic_operations']) as any;
        const print = vi.spyOn(other, 'printCards').mockImplementation(() => {});
        const add = vi.spyOn(TestBed.inject(MessageService), 'add');

        other.requestPrintCards([has, lack]);

        expect(print).toHaveBeenCalledWith([has]);
        expect(add).toHaveBeenCalledWith(
          expect.objectContaining({ summary: '這位學生還沒有到班卡' }),
        );
      });

      it('到班卡鈕的範圍是符合篩選的全部，看得出要不要發新卡（#2621 C-10）', () => {
        (component as any).students.set([has, lack]);
        (component as any).total.set(32);
        expect((component as any).cardAction().label).toBe('發卡並列印（全部 32 位）');
        (component as any).searchQuery.set('王');
        expect((component as any).cardAction().label).toBe('發卡並列印（符合篩選的 32 位）');
        (component as any).students.set([has]);
        expect((component as any).cardAction().label).toBe('列印到班卡（符合篩選的 32 位）');
        const other = createWith(['basic_operations']) as any;
        other.students.set([has, lack]);
        other.total.set(2);
        expect(other.cardAction().label).toBe('列印到班卡（全部 2 位）');
      });

      it('沒卡的只有純隨堂學生：不算要發卡，寫「列印到班卡」；多一位真的缺卡的才寫「發卡並列印」（#3241）', () => {
        const perSession = {
          id: 's3',
          name: '純隨堂',
          isActive: true,
          hasActiveCard: false,
          cardBlockedReason: 'PER_SESSION_ONLY',
        } as never;
        (component as any).total.set(2);
        (component as any).students.set([has, perSession]);
        expect((component as any).cardAction().label).toBe('列印到班卡（全部 2 位）');
        (component as any).students.set([lack, perSession]);
        expect((component as any).cardAction().label).toBe('發卡並列印（全部 2 位）');
      });

      it('抓齊名單：同一組篩選、每頁 100 一頁一頁抓到 total（#2621 C-10）', async () => {
        (component as any).searchQuery.set('王');
        pending.length = 0;
        const done = (component as any).fetchAllFiltered() as Promise<unknown[]>;
        const page = (n: number, count: number) =>
          Array.from({ length: count }, (_, i) => ({ id: `p${n}-${i}` }));
        await vi.waitFor(() => expect(pending).toHaveLength(1));
        expect(pending[0].params).toEqual(
          expect.objectContaining({ search: '王', page: 1, pageSize: 100 }),
        );
        pending[0].subject.next({ data: page(1, 100), meta: { total: 125 } } as never);
        pending[0].subject.complete();
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        expect(pending[1].params).toEqual(expect.objectContaining({ page: 2 }));
        pending[1].subject.next({ data: page(2, 25), meta: { total: 125 } } as never);
        pending[1].subject.complete();
        expect(await done).toHaveLength(125);
      });

      it('確認框回傳名單才印；按取消不印（#2621 C-10）', () => {
        const print = printSpy();
        const close = new Subject<unknown>();
        const open = vi
          .spyOn((component as any).dialogService, 'open')
          .mockReturnValue({ onClose: close } as never);
        (component as any).requestPrintFiltered();
        expect(open).toHaveBeenCalledWith(
          PrintCardsDialogComponent,
          expect.objectContaining({ data: expect.objectContaining({ canIssue: true }) }),
        );
        close.next(undefined);
        expect(print).not.toHaveBeenCalled();
        close.next([has, lack]);
        expect(print).toHaveBeenCalledWith([has, lack]);
      });
    });
  });
  /** #1314 SL：依年級分章、名字右邊只用字、篩選面板 */
  describe('A6 名冊（#1314 SL）', () => {
    type Row = Record<string, unknown>;
    const row = (id: string, name: string, grade: string, extra: Row = {}) => ({
      id,
      name,
      grade,
      isActive: true,
      campusNames: [],
      parentNames: [],
      ...extra,
    });
    const respond = (data: Row[], summary: Row = {}, page = 1, total = data.length) => {
      const subject = pending.at(-1)!.subject;
      subject.next({
        data,
        meta: { total, page, pageSize: 20, totalPages: Math.ceil(total / 20) },
        summary: {
          total: data.length,
          activeCount: 120,
          byGrade: [
            { grade: 'P5', count: 1 },
            { grade: 'J3', count: 48 },
          ],
          today: { any: 3, arrived: 1, not_yet: 1, missing: 1, on_leave: 0 },
          ...summary,
        },
      } as unknown as StudentListResponse);
      subject.complete();
      fixture.detectChanges();
    };
    const root = () => fixture.nativeElement as HTMLElement;
    const lastCall = () =>
      studentsServiceMock.list.mock.calls.at(-1)![0] as Record<string, unknown>;

    // #3082（擁有者 12-17）：舊「篩選：全部」浮層＋已套用 chip 換成共用 app-filter-bar
    const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const norm = (t: string | null | undefined) => (t ?? '').replace(/\s+/g, ' ').trim();
    const chipTexts = () =>
      [...document.querySelectorAll('[data-testid^="filter-chip-"]')].map((b) =>
        (b.textContent ?? '').replace(/\s+/g, ''),
      );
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

    it('工具列是共用 app-filter-bar（舊的篩選鈕、浮層、已套用 chip 都不在）；手機整條吸頂（#2621 C-48）', () => {
      respond([row('a', '王一', 'J3')]);
      expect(
        root().querySelector('app-filter-bar [data-testid="filter-bar-toggle"]'),
      ).not.toBeNull();
      expect(
        root().querySelector('app-filter-toggle, app-filter-panel, app-active-filters'),
      ).toBeNull();
      expect(root().querySelector('app-filter-bar input[aria-label="搜尋學生"]')).not.toBeNull();
      const bar = root().querySelector('app-filter-bar')!.parentElement!;
      expect(bar.classList).toContain('max-wide:sticky');
      expect(bar.classList).toContain('max-wide:top-0');
    });

    // #3108 擁有者 12-18：桌機灰帶只攤年級、狀態；卡片、學制收進「更多篩選」
    it('桌機灰帶：年級、狀態兩顆加「更多篩選」；學制有在篩時寫「更多篩選 1」', () => {
      respond([row('a', '王一', 'J3')]);
      expect(q('filter-bar-grade')).not.toBeNull();
      expect(q('filter-bar-status')).not.toBeNull();
      expect(q('filter-bar-card')).toBeNull();
      expect(q('filter-bar-school')).toBeNull();
      expect(norm(q('filter-bar-more')!.textContent)).toBe('更多篩選');
      (component as any).onFilterChange({ key: 'school', value: true });
      respond([row('a', '王一', 'J3')]);
      expect(norm(q('filter-bar-more')!.textContent)).toBe('更多篩選 1');
    });

    it('篩選 sheet 四組：年級帶人數、狀態、卡片、學制；沒有「今天」那列（不顯示出席）', () => {
      respond([row('a', '王一', 'J3')]);
      openSheet();
      const groups = [...document.querySelectorAll('[data-testid^="filter-sheet-"] legend')].map(
        (l) => norm(l.textContent),
      );
      expect(groups).toEqual(['年級', '狀態', '卡片', '學制']);
      const grades = [...q('filter-sheet-grade')!.querySelectorAll('button')].map((b) =>
        norm(b.textContent),
      );
      // 「全部」的人數＝各年級加總（byGrade 1＋48），不是這一頁的列數
      expect(grades).toEqual(['全部 49', '小五 1', '國三 48']);
      expect(norm(document.querySelector('.filter-bar__sheet')?.textContent)).not.toMatch(
        /今天有課|還沒到|該到沒到/,
      );
    });

    // 卡片欄是從舊浮層搬來的權限分支：沒有印卡權限（basic_operations／manage_students）就沒有這一欄
    it('沒有印卡權限：工具列與 sheet 都沒有「卡片」欄', () => {
      permissions = ['view_revenue'];
      const other = TestBed.createComponent(StudentsPage);
      other.componentRef.setInput('page', fixture.componentRef.instance['page']());
      other.detectChanges();
      const el = other.nativeElement as HTMLElement;
      expect(el.querySelector('[data-testid="filter-bar-grade"]')).not.toBeNull();
      expect(el.querySelector('[data-testid="filter-bar-card"]')).toBeNull();
      el.querySelector<HTMLElement>('[data-testid="filter-bar-toggle"]')!.click();
      other.detectChanges();
      expect(
        [...document.querySelectorAll('[data-testid^="filter-sheet-"] legend')].map((l) =>
          norm(l.textContent),
        ),
      ).toEqual(['年級', '狀態', '學制']);
      permissions = ['manage_students'];
    });

    it('依年級分章，章名張數讀 byGrade（不是這一頁的列數）', () => {
      respond([row('a', '王一', 'P5'), row('b', '李二', 'J3'), row('c', '陳三', 'J3')]);

      const chapters = [...root().querySelectorAll('[data-chapter]')];
      expect(chapters.map((c) => c.getAttribute('data-chapter'))).toEqual(['P5', 'J3']);
      expect(chapters[1].textContent).toContain('48');
      expect(chapters[1].querySelectorAll('li').length).toBe(2);
      // A6 `.chap`：內距畫在章上（手機 24px、桌機 32px），最後一章也有底線
      expect(chapters[0].classList).toContain('py-6');
      expect(chapters[0].classList).toContain('wide:py-8');
      expect(chapters[1].classList).not.toContain('last:border-b-0');
    });

    it('預設只列在籍（isActive=true）', () => {
      expect(lastCall()['isActive']).toBe(true);
    });

    // 擁有者 12-05（偏離 A6）：學生名冊不顯示出席 —— API 就算回了今天狀態，列上也不寫
    it('列上不寫到班：到班時間、該到沒到、請假都不出現', () => {
      respond([
        row('a', '王一', 'J3', {
          todayStatus: { state: 'arrived', dueAt: null, arrivedAt: '2026-10-10T08:41:00Z' },
        }),
        row('b', '李二', 'J3', { todayStatus: { state: 'missing', dueAt: null, arrivedAt: null } }),
        row('c', '陳三', 'J3', {
          todayStatus: { state: 'on_leave', dueAt: null, arrivedAt: null },
        }),
      ]);

      const text = root().querySelector('[data-chapter="J3"]')!.textContent!;
      expect(text).not.toContain('16:41');
      expect(text).not.toContain('該到沒到');
      expect(text).not.toContain('請假');
    });

    it('待繳費／停權中／退班是名字旁小標，停權與退班整格淡化', () => {
      respond([
        row('a', '王一', 'J3', { enrollmentState: 'pending_payment' }),
        row('b', '李二', 'J3', { enrollmentState: 'suspended' }),
        row('c', '陳三', 'J3', { enrollmentState: 'withdrawal' }),
      ]);

      const items = [...root().querySelectorAll('[data-chapter="J3"] li')];
      expect(items[0].textContent).toContain('待繳費');
      expect(items[0].classList.contains('opacity-70')).toBe(false);
      expect(items[1].textContent).toContain('停權中');
      expect(items[1].classList.contains('opacity-70')).toBe(true);
      expect(items[2].textContent).toContain('退班');
    });

    it('學生有自己的帳號：名字旁標「有帳號」（跟狀態小標並存）；沒有就不標', () => {
      respond([
        row('a', '王一', 'J3', { hasAccount: true, enrollmentState: 'pending_payment' }),
        row('b', '李二', 'J3', { hasAccount: false }),
      ]);
      const items = [...root().querySelectorAll('[data-chapter="J3"] li')];
      expect(items[0].querySelector('[data-testid="student-has-account"]')?.textContent).toBe(
        '有帳號',
      );
      expect(items[0].textContent).toContain('待繳費');
      expect(items[1].querySelector('[data-testid="student-has-account"]')).toBeNull();
    });

    // #3653：姓名＋標籤那行要能換行，姓名自己一塊——放不下時標籤換到下面，不是把姓名壓成一字一行
    it('姓名那行可換行、姓名自成一塊；兩個標籤時也一樣（#3653）', () => {
      respond([
        row('a', '歐陽語晴', 'J3', { hasAccount: true, enrollmentState: 'pending_payment' }),
      ]);
      const line = root().querySelector('[data-chapter="J3"] [data-testid="student-name-line"]')!;
      expect(line.classList).toContain('flex-wrap');
      const name = line.querySelector('[data-testid="student-name"]')!;
      expect(name.textContent?.trim()).toBe('歐陽語晴');
      expect(name.classList).toContain('wrap-anywhere');
      expect(line.textContent).toContain('待繳費');
      expect(line.textContent).toContain('有帳號');
    });

    // 擁有者 12-05：色面只講「N 位學生。」＋分校句，不寫今天幾位有課、沒有該到沒到連結
    describe('色面標題（擁有者 12-05）', () => {
      // 不刪空白：中文句子中間不能冒出排版斷行造成的空格
      const title = () =>
        root().querySelector('app-page-open h1')!.textContent!.replace(/\s+/g, ' ').trim();

      it('今天有人有課、有人該到沒到：色面也只寫總數，沒有今天的句子與連結', () => {
        respond([row('a', '王一', 'J3')], {
          today: { any: 3, arrived: 1, not_yet: 1, missing: 1, on_leave: 0 },
        });
        expect(title()).toBe('1 位學生。');
        const band = root().querySelector('app-page-open')!.textContent!;
        expect(band).not.toContain('今天');
        expect(band).not.toContain('該到沒到');
        expect(root().querySelector('[data-testid="band-missing"]')).toBeNull();
      });

      it('清單不算今日到班：請求帶 withToday=false、不帶 today', () => {
        expect(lastCall()['withToday']).toBe(false);
        expect(lastCall()['today']).toBeUndefined();
      });

      it('搜尋中改「符合篩選的 N 位」', () => {
        respond([row('a', '王一', 'J3')]);
        type('王');
        vi.advanceTimersByTime(300);
        respond([row('a', '王一', 'J3')]);
        expect(title()).toBe('符合篩選的 1 位學生。');
      });
    });

    // #2651 N-6：補習班規模數十到一兩百位，名冊一次載完；沒有分頁器、章不會被切斷
    it('名冊一次載完：每頁 100 抓到 total，全部畫出來；沒有分頁器、沒有「下一頁」', () => {
      const j3 = (n: number, from: number) =>
        Array.from({ length: n }, (_, i) => row(`j${from + i}`, `學生${from + i}`, 'J3'));
      expect(pending.at(-1)!.params).toEqual(expect.objectContaining({ page: 1, pageSize: 100 }));
      const first = pending.at(-1)!;
      first.subject.next({
        data: j3(100, 0),
        meta: { total: 230, page: 1, pageSize: 100, totalPages: 3 },
        summary: {
          total: 230,
          activeCount: 230,
          byGrade: [{ grade: 'J3', count: 230 }],
          today: null,
        },
      } as unknown as StudentListResponse);
      fixture.detectChanges();
      const rest = pending.slice(-2);
      expect(rest.map((c) => c.params.page)).toEqual([2, 3]);
      expect(root().querySelectorAll('[data-chapter="J3"] li')).toHaveLength(0);
      rest[0].subject.next({ data: j3(100, 100), meta: { total: 230 } } as never);
      rest[1].subject.next({ data: j3(30, 200), meta: { total: 230 } } as never);
      fixture.detectChanges();

      expect(root().querySelectorAll('[data-chapter="J3"] li')).toHaveLength(230);
      expect(root().querySelector('app-pager')).toBeNull();
      expect(root().textContent).not.toContain('下一頁');
      expect(root().textContent).not.toContain('本頁');
    });

    it('一頁就裝得下：只打一次', () => {
      const calls = studentsServiceMock.list.mock.calls.length;
      respond([row('a', '王一', 'J3')]);
      expect(studentsServiceMock.list.mock.calls.length).toBe(calls);
    });

    it('條件 chip：狀態預設寫「在籍」不寫「全部」；sheet 選年級與停用後各自變黑框，再把年級改回全部只拿掉年級', () => {
      respond([row('a', '王一', 'J3')]);
      // 全是預設值：手機整排 chip 不畫；桌機鈕上狀態寫預設值本身「在籍」
      expect(q('filter-bar-conditions')).toBeNull();
      expect(
        norm(root().querySelector('[data-testid="filter-bar-status"]')!.textContent),
      ).toContain('在籍');

      openSheet();
      sheetPick('grade', '國三');
      sheetPick('status', '已停用');
      apply();
      respond([row('a', '王一', 'J3')]);
      expect(lastCall()).toMatchObject({ grade: 'J3', isActive: false });
      // #3108：只畫改過的那兩顆，卡片、學制還是預設＝不佔位
      expect(chipTexts()).toEqual(['年級：國三', '狀態：已停用']);
      expect(
        [...document.querySelectorAll('[data-testid^="filter-chip-"][data-on]')].map((b) =>
          b.getAttribute('data-testid'),
        ),
      ).toEqual(['filter-chip-grade', 'filter-chip-status']);
      expect(norm(q('filter-bar-count')!.textContent)).toBe('2');

      q('filter-chip-grade')!.click();
      fixture.detectChanges();
      sheetPick('grade', '全部');
      apply();
      expect((component as any).selectedGrade()).toBeNull();
      expect((component as any).statusFilter()).toBe('inactive');
      expect(lastCall()['grade']).toBeUndefined();
    });

    it('清除篩選：搜尋、年級、今天、狀態一起清，只重查一次，清完同一個字還送得出去', () => {
      respond([row('a', '王一', 'J3')]);
      type('王');
      vi.advanceTimersByTime(300);
      respond([row('a', '王一', 'J3')]);
      (component as any).onGradeChange('J3');
      respond([row('a', '王一', 'J3')]);
      const calls = studentsServiceMock.list.mock.calls.length;

      (component as any).clearFilters();
      vi.advanceTimersByTime(500);

      expect(studentsServiceMock.list.mock.calls.length).toBe(calls + 1);
      expect(lastCall()).toMatchObject({ search: undefined, grade: undefined, isActive: true });
      respond([row('a', '王一', 'J3')]);

      type('王');
      vi.advanceTimersByTime(300);
      expect(lastCall()['search']).toBe('王');
    });

    // 計畫席 11-03 裁定（#2206 ①b）：搜尋框在 sheet 外，sheet 的「清除」不能無聲清掉它
    it('sheet 的「清除」只清篩選條件，搜尋框留著', () => {
      respond([row('a', '王一', 'J3')]);
      type('王');
      vi.advanceTimersByTime(300);
      respond([row('a', '王一', 'J3')]);
      (component as any).onGradeChange('J3');
      respond([row('a', '王一', 'J3')]);

      openSheet();
      q('filter-sheet-clear')!.click();
      apply();
      vi.advanceTimersByTime(500);

      expect((component as any).searchQuery()).toBe('王');
      expect((component as any).selectedGrade()).toBeNull();
      expect(lastCall()).toMatchObject({ search: '王', grade: undefined, isActive: true });
    });

    it('年級跟學制對不上（#1820）：送 schoolMismatch、chip 寫出來，清除篩選一併清', () => {
      respond([row('a', '王一', 'J3')]);

      (component as any).onFilterChange({ key: 'school', value: true });
      expect(lastCall()['schoolMismatch']).toBe(true);
      expect((component as any).hasFilter()).toBe(true);
      respond([row('a', '王一', 'J3')]);
      expect(chipTexts()).toContain('年級跟學制對不上');

      (component as any).clearFilters();
      vi.advanceTimersByTime(500);
      expect(lastCall()['schoolMismatch']).toBeUndefined();
    });

    it('還沒換新卡（#2053）：送 withoutCard、chip 寫出來，清除篩選一併清', () => {
      respond([row('a', '王一', 'J3')]);

      (component as any).onFilterChange({ key: 'card', value: 'without' });
      expect(lastCall()['withoutCard']).toBe(true);
      respond([row('a', '王一', 'J3')]);
      expect(chipTexts()).toContain('卡片：還沒換新卡');

      (component as any).clearFilters();
      vi.advanceTimersByTime(500);
      expect(lastCall()['withoutCard']).toBeUndefined();
    });

    // #2267：發卡 COMMIT 後列印被關掉／印失敗，那批人已不在「還沒換新卡」裡 —— 用這個找回來重印
    it('今天發的卡（#2267）：送 cardIssuedToday、跟還沒換新卡互斥；chip 寫出來；改回全部一併清', () => {
      respond([row('a', '王一', 'J3')]);

      (component as any).onFilterChange({ key: 'card', value: 'today' });
      expect(lastCall()['cardIssuedToday']).toBe(true);
      expect(lastCall()['withoutCard']).toBeUndefined();
      respond([row('a', '王一', 'J3')]);
      expect(chipTexts()).toContain('卡片：今天發的卡');

      (component as any).onFilterChange({ key: 'card', value: 'without' });
      expect(lastCall()['withoutCard']).toBe(true);
      expect(lastCall()['cardIssuedToday']).toBeUndefined();
      respond([row('a', '王一', 'J3')]);

      (component as any).onFilterChange({ key: 'card', value: null });
      expect(lastCall()['withoutCard']).toBeUndefined();
      expect(lastCall()['cardIssuedToday']).toBeUndefined();
    });

    it('沒有符合：寫出搜尋字並給清除篩選', () => {
      type('周');
      vi.advanceTimersByTime(300);
      respond([]);

      expect(root().textContent).toContain('沒有符合「周」的學生');
      expect(
        [...root().querySelectorAll('button')].some((b) => b.textContent!.includes('清除篩選')),
      ).toBe(true);
    });

    it('到班卡（在「⋯」裡）：有列才出現；篩「還沒換新卡」時那行多「為這 N 位發卡並列印」（#2621 C-11）', () => {
      const menu = () =>
        ((component as any).pageMenuItems() as Array<{ label?: string }>).map((i) => i.label);
      expect(menu()).not.toContain('列印到班卡 · 1 位');
      respond([row('a', '王一', 'J3')]);
      // #2651 H10：字寫出動作與人數
      expect(menu()[1]).toBe('列印到班卡 · 1 位');
      expect(root().querySelector('[data-testid="issue-filtered"]')).toBeNull();

      (component as any).onCardFilterChange('without');
      respond([row('a', '王一', 'J3', { hasActiveCard: false })]);
      expect(root().querySelector('[data-testid="issue-filtered"]')?.textContent?.trim()).toBe(
        '為這 1 位發卡並列印',
      );
      // #3155：發卡要列印，手機砍
      expect(root().querySelector('[data-testid="issue-filtered"]')!.classList).toContain(
        'max-[640.02px]:hidden',
      );
    });

    it('名字下平常寫學校（#2651）；搜尋或篩選時再帶家長，搜數字再帶電話（#2621 C-13）', () => {
      const extra = {
        school: { id: 'x', name: '臺北市立建國國民中學', shortName: '建國國中' },
        parentNames: ['陳媽媽', '陳爸爸'],
        primaryParentPhone: '0912345678',
      };
      respond([row('a', '王一', 'J3', extra), row('b', '王二', 'J3')]);
      const subs = () =>
        [...root().querySelectorAll('[data-testid="student-sub"]')].map((e) =>
          e.textContent!.replace(/\s+/g, ' ').trim(),
        );
      // #2735 R4-4：平常也帶主要家長（第一位），手機按電話鈕前就知道打給誰；桌機的在號碼鈕上
      expect(subs()).toEqual(['建國國中 · 陳媽媽']);
      expect(root().querySelector('[data-testid="student-sub-parent"]')?.classList).toContain(
        'wide:hidden',
      );

      type('王');
      vi.advanceTimersByTime(300);
      respond([row('a', '王一', 'J3', extra)]);
      expect(root().querySelector('[data-testid="student-sub"]')?.textContent?.trim()).toBe(
        '建國國中 · 陳媽媽、陳爸爸',
      );

      type('0912');
      vi.advanceTimersByTime(300);
      respond([row('a', '王一', 'J3', extra)]);
      expect(root().querySelector('[data-testid="student-sub"]')?.textContent?.trim()).toBe(
        '建國國中 · 陳媽媽、陳爸爸 · 0912345678',
      );
    });

    // #2651 N-7：櫃台離座用手機最常做的是找人、打電話
    it('有主要家長電話的列有電話鈕（tel:、念得出打給誰）；沒電話不畫；⋯ 常駐不靠 hover', () => {
      respond([
        row('a', '王一', 'J3', { primaryParentPhone: '0912345678' }),
        row('b', '王二', 'J3'),
      ]);
      const calls = [...root().querySelectorAll<HTMLAnchorElement>('[data-testid="student-call"]')];
      expect(calls).toHaveLength(1);
      expect(calls[0].getAttribute('href')).toBe('tel:0912345678');
      expect(calls[0].getAttribute('aria-label')).toBe('打給 王一 的家長 0912345678');
      // 手機才是撥號（桌機換複製鈕，#2735 R4-4）
      expect(calls[0].classList).toContain('wide:hidden');
      const more = [...root().querySelectorAll('[data-testid="student-more"]')];
      expect(more).toHaveLength(2);
      expect(more.every((m) => !/opacity-0/.test(m.className))).toBe(true);
    });

    // #2735 R4-4：櫃台用桌機＋桌上電話，tel: 在桌機沒用；號碼要看得到、一鍵複製
    it('桌機電話鈕看得到號碼、點了複製並說複製了誰的電話；沒電話不畫', async () => {
      const writeText = vi.fn(() => Promise.resolve());
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      const add = vi.spyOn(TestBed.inject(MessageService), 'add');
      respond([
        row('a', '王一', 'J3', { primaryParentPhone: '0912345678', parentNames: ['陳媽媽'] }),
        row('b', '王二', 'J3'),
      ]);
      const copies = [
        ...root().querySelectorAll<HTMLButtonElement>('[data-testid="student-copy-phone"]'),
      ];
      expect(copies).toHaveLength(1);
      // 桌機看得到打給誰與號碼（副行的家長名在桌機收起來，擠在這裡）
      expect(
        [...copies[0].querySelectorAll('span span')].map((e) => e.textContent?.trim()),
      ).toEqual(['陳媽媽', '0912345678']);
      expect(copies[0].classList).toContain('wide:inline-flex');
      expect(copies[0].getAttribute('aria-label')).toBe('複製 王一 的家長 陳媽媽 電話 0912345678');
      copies[0].click();
      await Promise.resolve();
      await Promise.resolve();
      expect(writeText).toHaveBeenCalledWith('0912345678');
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '已複製陳媽媽的電話' }));
      Reflect.deleteProperty(navigator, 'clipboard');
    });

    it('輸入框外按「/」跳到搜尋；在輸入框裡按「/」照打字', () => {
      respond([row('a', '王一', 'J3')]);
      const box = root().querySelector<HTMLInputElement>('input[type="search"]')!;
      const slash = (target: EventTarget) => {
        const e = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
        target.dispatchEvent(e);
        return e;
      };
      const name = root().querySelector<HTMLAnchorElement>('li a')!;
      name.focus();
      expect(slash(name).defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(box);

      const other = document.createElement('input');
      document.body.appendChild(other);
      other.focus();
      expect(slash(other).defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(other);
      other.remove();
    });

    it('分頁常駐離開期間（別頁）按「/」：不吞掉（#3196 二讀）', () => {
      respond([row('a', '王一', 'J3')]);
      component.onTabPause();
      const e = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
      document.body.dispatchEvent(e);
      expect(e.defaultPrevented).toBe(false);
      component.onTabResume();
    });
  });

  // #1641 5b：學生刪除是悲觀的 —— 帳單、成績都是 FK RESTRICT，等伺服器確認才淡出
  describe('悲觀刪除（#1641 5b）', () => {
    type Page = {
      students: { set: (v: unknown[]) => void; (): { id: string }[] };
      loading: { set: (v: boolean) => void; (): boolean };
      deleteStudent: (s: unknown) => void;
    };
    const page = () => component as any as Page;
    const ids = () =>
      page()
        .students()
        .map((s) => s.id);
    const rows = () => [
      { id: 'a', name: '甲' },
      { id: 'b', name: '乙' },
    ];

    it('伺服器還沒回：那一列不動', () => {
      page().students.set(rows());
      studentsServiceMock.delete.mockReturnValueOnce(new Subject() as never);
      page().deleteStudent({ id: 'b', name: '乙' });
      expect(ids()).toEqual(['a', 'b']);
    });

    it('成功：拿掉那一列，背景重抓不變淡', () => {
      page().students.set(rows());
      page().loading.set(false);
      page().deleteStudent({ id: 'b', name: '乙' });
      expect(ids()).toEqual(['a']);
      expect(page().loading()).toBe(false);
    });

    it('失敗：那一列一直都在，並跳錯誤 toast', () => {
      const add = vi.spyOn(fixture.debugElement.injector.get(MessageService), 'add');
      page().students.set(rows());
      studentsServiceMock.delete.mockReturnValueOnce(
        throwError(() => ({ error: { error: '這位學生有帳單紀錄' } })) as never,
      );
      page().deleteStudent({ id: 'b', name: '乙' });
      expect(ids()).toEqual(['a', 'b']);
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }));
    });
  });

  describe('#2396 L4：學生表單手機整頁', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('手機：新增、編輯導到整頁路由，不開對話框', () => {
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: true, media: q }));
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      const open = vi.spyOn(fixture.debugElement.injector.get(DialogService), 'open');
      component.openCreateDialog();
      component.openEditDialog({ id: 'stu-9' } as never);
      expect(navigate.mock.calls).toEqual([
        [['/admin/students/new']],
        [['/admin/students', 'stu-9', 'edit']],
      ]);
      expect(open).not.toHaveBeenCalled();
    });

    it('離開再回來：篩選還原', async () => {
      (component as any).searchQuery.set('林');
      (component as any).selectedGrade.set('junior_2');
      fixture.destroy();
      fixture = TestBed.createComponent(StudentsPage);
      component = fixture.componentInstance;
      fixture.componentRef.setInput('page', {
        label: 'Test',
        relativePath: '',
        absolutePath: '',
        role: undefined,
        icon: '',
        showInMenu: true,
      });
      fixture.detectChanges();
      await fixture.whenStable();
      expect((component as any).searchQuery()).toBe('林');
      expect((component as any).selectedGrade()).toBe('junior_2');
    });
  });
});
