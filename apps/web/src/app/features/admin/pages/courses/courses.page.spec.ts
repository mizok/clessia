import { ListReturnService } from '@core/list-return.service';
import { AuthService } from '@core/auth.service';
import { SystemClockService } from '@core/system-clock.service';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter, Router } from '@angular/router';
import { signal, type WritableSignal } from '@angular/core';
import { NEVER, type Observable, Subject, of, throwError } from 'rxjs';
import { beforeAll, vi } from 'vitest';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';

import { CoursesFilterStateService } from './courses-filter-state.service';
import { CoursesPage } from './courses.page';
import { FilterBarComponent } from '@shared/components/filter-bar/filter-bar.component';
import { DeactivateCourseDialogComponent } from './deactivate-course-dialog/deactivate-course-dialog.component';
import { CampusContextService } from '@core/campus-context.service';
import { CoursesService } from '@core/courses.service';
import { ClassesService, type Class } from '@core/classes.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { SessionsService, type Session } from '@core/sessions.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { BrowserStateService } from '@core/browser-state.service';

/** app-filter-bar（#3082）：手機 sheet 掛在 body，用 testid 找；U+2060 是多選沒勾時的零寬 placeholder */
const fbq = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const fbText = (n: Element | null) => (n?.textContent ?? '').replace(/[\s\u2060]+/g, '');
const sheetButtons = (key: string) => [
  ...fbq(`filter-sheet-${key}`)!.querySelectorAll<HTMLButtonElement>('button'),
];

describe('CoursesPage', () => {
  let fixture: ComponentFixture<CoursesPage>;
  let component: CoursesPage;
  let router: Router;
  const coursesServiceMock = {
    list: vi.fn((): Observable<unknown> => of({ data: [] })),
    delete: vi.fn(),
    update: vi.fn((): Observable<unknown> => of({ data: {} })),
    deactivatePreview: vi.fn((_id: string, _choice: unknown): Observable<unknown> =>
      of({ data: { openClasses: [], classes: [], elsewhereMeals: [] } }),
    ),
  };
  const classesServiceMock = {
    list: vi.fn((): Observable<unknown> => of({ data: [] })),
    reopenPreview: vi.fn((): Observable<unknown> =>
      of({ data: { className: '班c', stage: 'ended' } }),
    ),
    batchEndPreview: vi.fn((): Observable<unknown> =>
      of({ data: { endDate: '2026-12-26', classes: [], meals: [] } }),
    ),
    endPreview: vi.fn((): Observable<unknown> =>
      of({ data: { className: '班', endDate: '2026-12-26' } }),
    ),
    delete: vi.fn(),
    batchDelete: vi.fn(),
  };
  const refDataMock = {
    // 日常頁：頂欄落在第一間（campus-1）；分校清單讀到了
    campuses: signal<unknown[]>([{ id: 'campus-1', name: '本校', isActive: true }]),
    campusesLoaded: signal(true),
    campusesFailed: signal(false),
    subjects: signal<unknown[]>([]),
    subjectsFailed: signal(false),
    teachers: signal<unknown[]>([]),
    teachersFailed: signal(false),
    invalidate: vi.fn(),
    loadCampuses: vi.fn(),
    loadSubjects: vi.fn(),
    loadTeachers: vi.fn(),
  };
  const sessionsServiceMock = {
    list: vi.fn(() =>
      of({
        data: [
          {
            id: 'session-1',
            classId: 'class-1',
            className: '數學 A 班',
            courseId: 'course-1',
            courseName: '數學',
            campusId: 'campus-1',
            campusName: '本校',
            sessionDate: '2026-02-10',
            startTime: '09:00',
            endTime: '11:00',
            teacherId: null,
            teacherName: null,
            status: 'scheduled',
            assignmentStatus: 'unassigned',
            hasChanges: false,
          },
          {
            id: 'session-2',
            classId: 'class-1',
            className: '數學 A 班',
            courseId: 'course-1',
            courseName: '數學',
            campusId: 'campus-1',
            campusName: '本校',
            sessionDate: '2026-06-18',
            startTime: '09:00',
            endTime: '11:00',
            teacherId: null,
            teacherName: null,
            status: 'scheduled',
            assignmentStatus: 'unassigned',
            hasChanges: false,
          },
        ],
      }),
    ),
  };

  /** 建 TestBed 與元件、等第一次渲染完 —— beforeEach 與暖機共用 */
  async function mount() {
    await TestBed.configureTestingModule({
      imports: [CoursesPage],
      providers: [
        provideRouter([]),
        { provide: CoursesService, useValue: coursesServiceMock },
        { provide: ClassesService, useValue: classesServiceMock },
        { provide: ReferenceDataService, useValue: refDataMock },
        { provide: SessionsService, useValue: sessionsServiceMock },
        { provide: OverlayContainerService, useValue: { getContainer: () => null } },
        { provide: BrowserStateService, useValue: { isMobile: () => false } },
        { provide: DialogService, useValue: { open: vi.fn() } },
        { provide: MessageService, useValue: { add: vi.fn() } },
      ],
    }).compileComponents();

    TestBed.inject(AuthService)['_permissions'].set(['view_reports']); // 看得到操作紀錄（#3394）
    fixture = TestBed.createComponent(CoursesPage);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('page', {
      label: '課程管理',
      relativePath: 'courses',
      absolutePath: '/admin/courses',
      role: undefined,
      icon: 'pi-users',
      showInMenu: true,
    });
    router = TestBed.inject(Router);
    await fixture.whenStable();
  }

  // 第一次渲染的固定成本（模板程式碼第一次執行、PrimeNG 第一次注入元件樣式）是之後的 3 倍左右，
  // 全算在第一條測試頭上，高負載時逼近 5s 逾時（不穩定測試盤點 B）。先在 beforeAll 渲染一次暖機：
  // hookTimeout 10s，不算進任何一條的 5s；渲染完就拆掉，不留狀態給測試
  beforeAll(async () => {
    await mount();
    fixture.destroy();
    TestBed.resetTestingModule();
  });

  beforeEach(async () => {
    // 頂欄分校記在 localStorage —— 不清的話上一條選的分校會漏到下一條
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
    sessionsServiceMock.list.mockClear();
    refDataMock.campuses.set([{ id: 'campus-1', name: '本校', isActive: true }]);
    refDataMock.campusesLoaded.set(true);
    refDataMock.campusesFailed.set(false);
    await mount();
  });

  const READY = [
    ['coursesLoaded', true],
    ['loading', false],
    ['loadFailed', false],
    ['classesLoaded', true],
    ['loadingHistorical', false],
  ] as const;
  // #3551：按返回回到名單，資料畫好才捲回離開時的位置
  it.each([
    ['coursesLoaded', false],
    ['loading', true],
    ['loadFailed', true],
    ['classesLoaded', false],
    ['loadingHistorical', true],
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

  // 全站搜尋點課程（易用性第 7 線④）帶 ?search=<課程名> 進來：搜尋框就是那個名字，蓋掉上次留下的字
  it('?search= 進來：搜尋字是帶來的課程名；沒帶就沿用上次的', () => {
    const c = TestBed.createComponent(CoursesPage);
    c.componentRef.setInput('page', { label: '課程管理' });
    c.componentRef.setInput('search', '國二數學');
    c.detectChanges();
    expect((c.componentInstance as unknown as Record<string, () => string>)['searchQuery']()).toBe(
      '國二數學',
    );
    c.destroy();
  });

  it('日常頁：頂欄沒有「全部分校」（#1607）', () => {
    const ctx = TestBed.inject(CampusContextService);
    expect(ctx.inUse()).toBe(true);
    expect(ctx.allowAll()).toBe(false);
  });

  it('搜尋沒有結果 → 搜尋無結果的圖（#2701 h1）', async () => {
    (component as unknown as { searchQuery: { set: (v: string) => void } }).searchQuery.set(
      '不存在的課',
    );
    fixture.detectChanges();
    await fixture.whenStable();

    expect(
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-testid="empty-state-illustration"]')
        ?.getAttribute('src'),
    ).toBe('/illustrations/empty/no-results-256.png');
  });

  it('navigates to sessions list with first and last session dates for the class', () => {
    const navigateSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const cls = {
      id: 'class-1',
      campusId: 'campus-1',
      courseId: 'course-1',
      name: '數學 A 班',
      maxStudents: 20,
      gradeLevels: [],
      nextClassId: null,
      isActive: true,
      usesContactBook: false,
      orgId: 'org-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as Class;

    (
      component as unknown as { navigateToSessionsList: (target: Class) => void }
    ).navigateToSessionsList(cls);

    expect(sessionsServiceMock.list).toHaveBeenCalledWith({
      classId: 'class-1',
      campusIds: ['campus-1'],
      courseIds: ['course-1'],
    });
    expect(navigateSpy).toHaveBeenCalledWith(['/admin/sessions'], {
      queryParams: {
        classId: 'class-1',
        campusId: 'campus-1',
        courseId: 'course-1',
        from: '2026-02-10',
        to: '2026-06-18',
      },
    });
  });

  it('falls back to navigation without date range when session lookup fails', () => {
    sessionsServiceMock.list.mockReturnValueOnce(throwError(() => new Error('lookup failed')));
    const navigateSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const cls = {
      id: 'class-1',
      campusId: 'campus-1',
      courseId: 'course-1',
      name: '數學 A 班',
      maxStudents: 20,
      gradeLevels: [],
      nextClassId: null,
      isActive: true,
      usesContactBook: false,
      orgId: 'org-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as Class;

    (
      component as unknown as { navigateToSessionsList: (target: Class) => void }
    ).navigateToSessionsList(cls);

    expect(navigateSpy).toHaveBeenCalledWith(['/admin/sessions'], {
      queryParams: {
        classId: 'class-1',
        campusId: 'campus-1',
        courseId: 'course-1',
      },
    });
  });

  it('navigates to unassigned sessions with first and last unassigned session dates for the class', () => {
    const unassignedSessions: Session[] = [
      {
        id: 'session-1',
        classId: 'class-1',
        className: '數學 A 班',
        courseId: 'course-1',
        courseName: '數學',
        campusId: 'campus-1',
        campusName: '本校',
        sessionDate: '2026-03-15',
        startTime: '09:00',
        endTime: '11:00',
        teacherId: null,
        teacherName: null,
        status: 'scheduled',
        assignmentStatus: 'unassigned',
        hasChanges: false,
      },
      {
        id: 'session-2',
        classId: 'class-1',
        className: '數學 A 班',
        courseId: 'course-1',
        courseName: '數學',
        campusId: 'campus-1',
        campusName: '本校',
        sessionDate: '2026-04-20',
        startTime: '09:00',
        endTime: '11:00',
        teacherId: null,
        teacherName: null,
        status: 'scheduled',
        assignmentStatus: 'unassigned',
        hasChanges: false,
      },
      {
        id: 'session-3',
        classId: 'class-1',
        className: '數學 A 班',
        courseId: 'course-1',
        courseName: '數學',
        campusId: 'campus-1',
        campusName: '本校',
        sessionDate: '2026-04-25',
        startTime: '09:00',
        endTime: '11:00',
        teacherId: 'teacher-1',
        teacherName: '王老師',
        status: 'scheduled',
        assignmentStatus: 'assigned',
        hasChanges: false,
      },
    ];
    (sessionsServiceMock.list as any).mockReturnValueOnce(
      of({
        data: unassignedSessions,
      }),
    );
    const navigateSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const cls = {
      id: 'class-1',
      campusId: 'campus-1',
      courseId: 'course-1',
      name: '數學 A 班',
      maxStudents: 20,
      gradeLevels: [],
      nextClassId: null,
      isActive: true,
      usesContactBook: false,
      orgId: 'org-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as Class;

    (
      component as unknown as { navigateToUnassignedSessions: (target: Class) => void }
    ).navigateToUnassignedSessions(cls);

    expect(navigateSpy).toHaveBeenCalledWith(['/admin/sessions'], {
      queryParams: {
        classId: 'class-1',
        campusId: 'campus-1',
        courseId: 'course-1',
        assignmentStatus: 'unassigned',
        from: '2026-03-15',
        to: '2026-04-20',
      },
    });
  });

  it('uses hasPastSessions instead of scheduleCount for delete warning copy', () => {
    const dialogService = fixture.debugElement.injector.get(DialogService);
    const openSpy = vi.spyOn(dialogService, 'open');
    const cls = {
      id: 'class-2',
      campusId: 'campus-1',
      courseId: 'course-1',
      name: '英文 B 班',
      maxStudents: 20,
      gradeLevels: [],
      nextClassId: null,
      isActive: true,
      usesContactBook: false,
      orgId: 'org-1',
      scheduleCount: 2,
      hasPastSessions: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as Class;

    (component as unknown as { confirmDeleteClass: (target: Class) => void }).confirmDeleteClass(
      cls,
    );

    expect(openSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        data: expect.objectContaining({
          message: '確定要刪除班級「英文 B 班」嗎？此操作無法復原。',
        }),
      }),
    );
  });

  // #3454：批次停用跟單班停用同一套 —— 先預覽、開視窗，不直接停
  describe('批次停用（#3454）', () => {
    const cls = (id: string, isActive = true) => ({ id, name: `班${id}`, isActive }) as Class;
    type Page = {
      classes: { set: (v: Class[]) => void };
      selectedClassIds: { set: (v: Set<string>) => void; (): Set<string> };
      batchDeactivate: () => void;
      confirmToggleActive: (cls: Class) => void;
    };
    const page = () => component as unknown as Page;
    const pick = (list: Class[]) => {
      page().classes.set(list);
      page().selectedClassIds.set(new Set(list.map((c) => c.id)));
    };
    let open: ReturnType<typeof vi.fn>;
    const closeWith = (result: unknown) =>
      (open = vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue({ onClose: of(result) } as never) as never);
    const add = () => TestBed.inject(MessageService).add as ReturnType<typeof vi.fn>;
    beforeEach(() => {
      classesServiceMock.batchEndPreview.mockClear();
      classesServiceMock.endPreview.mockClear();
      classesServiceMock.list.mockClear();
      add().mockClear();
    });

    it('兩班以上：只送開班中的去預覽，開一個視窗；做完重抓、拿掉勾選', () => {
      closeWith({ mode: 'end' });
      pick([cls('a'), cls('b'), cls('c', false)]);
      page().batchDeactivate();
      expect(classesServiceMock.batchEndPreview.mock.calls).toEqual([[['a', 'b']]]);
      expect(open).toHaveBeenCalledTimes(1);
      expect(open.mock.calls[0]![1].data).toMatchObject({ mode: 'end-many' });
      expect(classesServiceMock.list).toHaveBeenCalled();
      expect([...page().selectedClassIds()]).toEqual(['c']);
    });

    it('只有一班：開單班視窗', () => {
      closeWith({ mode: 'end' });
      pick([cls('a')]);
      page().batchDeactivate();
      expect(classesServiceMock.endPreview).toHaveBeenCalledWith('a', { deactivate: true });
      expect(classesServiceMock.batchEndPreview).not.toHaveBeenCalled();
      expect(open.mock.calls[0]![1].data).toMatchObject({ mode: 'end', via: 'deactivate' });
    });

    it('取消視窗：不重抓、勾選留著', () => {
      closeWith(undefined);
      pick([cls('a'), cls('b')]);
      page().batchDeactivate();
      expect(classesServiceMock.list).not.toHaveBeenCalled();
      expect(page().selectedClassIds().size).toBe(2);
    });

    it('有人正在處理（409）：不開視窗，寫出原因', () => {
      closeWith(undefined);
      classesServiceMock.batchEndPreview.mockReturnValueOnce(
        throwError(() => ({ error: { error: '有人正在處理這幾班，請稍後再試' } })),
      );
      pick([cls('a'), cls('b')]);
      page().batchDeactivate();
      expect(open).not.toHaveBeenCalled();
      expect(add()).toHaveBeenCalledWith(
        expect.objectContaining({ summary: '打不開', detail: '有人正在處理這幾班，請稍後再試' }),
      );
    });

    it('超過 50 班：不送，說要分幾次做', () => {
      pick(Array.from({ length: 51 }, (_, i) => cls(`k${i}`)));
      page().batchDeactivate();
      expect(classesServiceMock.batchEndPreview).not.toHaveBeenCalled();
      expect(add()).toHaveBeenCalledWith(
        expect.objectContaining({ summary: '一次最多停用 50 個班' }),
      );
    });

    it('恢復開班：先開視窗問結束日與誰回來；做完重抓，取消不重抓（#3469）', () => {
      closeWith(undefined);
      page().confirmToggleActive(cls('c', false));
      expect(classesServiceMock.reopenPreview).toHaveBeenCalledWith('c', null);
      expect(open.mock.calls[0]![1].data).toMatchObject({ classId: 'c', canGenerate: true });
      expect(classesServiceMock.list).not.toHaveBeenCalled();
      closeWith({ endDate: '2099-02-28', sessionIds: [], generate: false });
      page().confirmToggleActive(cls('c', false));
      expect(classesServiceMock.list).toHaveBeenCalled();
    });

    it('恢復開班打不開：寫出原因', () => {
      closeWith(undefined);
      classesServiceMock.reopenPreview.mockReturnValueOnce(
        throwError(() => ({ error: { error: '課程已停用，請先啟用課程' } })),
      );
      page().confirmToggleActive(cls('c', false));
      expect(open).not.toHaveBeenCalled();
      expect(add()).toHaveBeenCalledWith(
        expect.objectContaining({ summary: '打不開', detail: '課程已停用，請先啟用課程' }),
      );
    });
  });

  it('filters teacher options by the topbar campus（#1138 H2，tabs 拿掉）', () => {
    refDataMock.teachers.set([
      {
        id: 'teacher-1',
        displayName: '王老師',
        subjectNames: ['數學'],
        campusIds: ['campus-1'],
      },
      {
        id: 'teacher-2',
        displayName: '李老師',
        subjectNames: ['英文'],
        campusIds: ['campus-2'],
      },
      {
        id: 'teacher-3',
        displayName: '陳老師',
        subjectNames: ['理化'],
        campusIds: ['campus-1', 'campus-2'],
      },
    ]);

    TestBed.inject(CampusContextService).select('campus-1');
    fixture.detectChanges();

    const options = (
      component as unknown as {
        filteredStaffOptions: () => Array<{ value: string }>;
      }
    ).filteredStaffOptions();

    expect(options.map((option) => option.value)).toEqual(['teacher-1', 'teacher-3']);
  });

  it('removes selected teachers that do not belong to the topbar campus', () => {
    refDataMock.teachers.set([
      {
        id: 'teacher-1',
        displayName: '王老師',
        subjectNames: ['數學'],
        campusIds: ['campus-1'],
      },
      {
        id: 'teacher-2',
        displayName: '李老師',
        subjectNames: ['英文'],
        campusIds: ['campus-2'],
      },
      {
        id: 'teacher-3',
        displayName: '陳老師',
        subjectNames: ['理化'],
        campusIds: ['campus-1', 'campus-2'],
      },
    ]);

    (
      component as unknown as {
        selectedTeacherIds: { set: (value: string[]) => void };
      }
    ).selectedTeacherIds.set(['teacher-1', 'teacher-2', 'teacher-3']);

    // 頂欄本來就落在 campus-1；換到 campus-2 才是「換分校」
    refDataMock.campuses.set([
      { id: 'campus-1', name: '本校', isActive: true },
      { id: 'campus-2', name: '分校', isActive: true },
    ]);
    TestBed.inject(CampusContextService).select('campus-2');
    fixture.detectChanges();

    const selectedTeacherIds = (
      component as unknown as {
        selectedTeacherIds: () => string[];
      }
    ).selectedTeacherIds();

    expect(selectedTeacherIds).toEqual(['teacher-2', 'teacher-3']);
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
    const pending: Array<Subject<{ data: never[] }>> = [];

    beforeEach(() => {
      // 這個 app 是 zoneless（Angular 21 + signals），沒有 `fakeAsync` ——
      // 時間用 vitest 的假計時器控制。`debounceTime` 走 asyncScheduler 的 setTimeout。
      vi.useFakeTimers();
      pending.length = 0;
      coursesServiceMock.list.mockReset();
      coursesServiceMock.list.mockImplementation(() => {
        const subject = new Subject<{ data: never[] }>();
        pending.push(subject);
        return subject.asObservable();
      });
    });

    afterEach(() => {
      vi.useRealTimers();
      coursesServiceMock.list.mockReset();
      coursesServiceMock.list.mockImplementation(() => of({ data: [] }));
    });

    it('一次請求失敗之後，後續的搜尋仍然會送出（管線沒有被 error 終止）', () => {
      const type = (text: string) =>
        (component as unknown as { onSearchChange: (v: string) => void }).onSearchChange(text);

      type('數學');
      vi.advanceTimersByTime(300);
      expect(coursesServiceMock.list).toHaveBeenCalledTimes(1);

      pending[0].error(new Error('boom'));

      type('英文');
      vi.advanceTimersByTime(300);

      expect(coursesServiceMock.list).toHaveBeenCalledTimes(2);
    });
  });

  /**
   * **#788：取數失敗時畫面不能渲染成「尚未有資料」。**
   * 斷言**畫面主體**而不是某個 signal —— 使用者看到的是畫面。
   */
  it('取數失敗時渲染「載入失敗」而不是「尚未建立任何課程」', () => {
    coursesServiceMock.list.mockReturnValueOnce(throwError(() => new Error('boom')));
    (component as unknown as { loadCourses: () => void }).loadCourses();
    if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('載入失敗');
    expect(text).not.toContain('尚未建立任何課程');
  });

  describe('課程列尾「⋯」（#1314 ⑤）', () => {
    const course = (id: string, name: string, subjectId: string, subjectName: string) => ({
      id,
      orgId: 'o',
      campusId: 'campus-1',
      name,
      subjectId,
      subjectName,
      description: null,
      isActive: true,
      gradeLevels: [],
      createdAt: '',
      updatedAt: '',
    });
    const loadOne = () => {
      coursesServiceMock.list.mockReturnValueOnce(
        of({
          data: [course('c1', '國一國文', 's-zh', '國文')],
          meta: { total: 1, page: 1, pageSize: 20, totalPages: 1 },
          summary: { bySubject: [{ subjectId: 's-zh', subjectName: '國文', count: 1 }] },
        }),
      );
      (component as unknown as { loadCourses: () => void }).loadCourses();
      if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
      fixture.detectChanges();
    };

    it('列尾只有「新增班」與「⋯」，編輯／刪除不再並排成圖示鈕', () => {
      loadOne();
      const el = fixture.nativeElement as HTMLElement;

      expect(el.querySelectorAll('button[aria-label="國一國文 的更多動作"]').length).toBe(1);
      expect(el.querySelector('button[aria-label="編輯 國一國文"]')).toBeNull();
      expect(el.querySelector('button[aria-label="刪除 國一國文"]')).toBeNull();
      expect(el.querySelector('button[aria-label="在 國一國文 新增班"]')).not.toBeNull();
    });

    it('D15／D16 選單內容：編輯、停用、刪除；有班時刪除 disabled 且寫明原因與班數', () => {
      const toggle = vi.fn();
      const menu = { toggle } as never;
      const call = (hasClasses: boolean) => {
        (
          component as unknown as {
            openCourseMenu: (e: Event, c: unknown, h: boolean, m: unknown) => void;
          }
        ).openCourseMenu(
          new Event('click'),
          { id: 'c1', isActive: true, endedClassCount: hasClasses ? 2 : 0 },
          hasClasses,
          menu,
        );
        return (
          component as unknown as {
            courseActionMenuItems: () => { label?: string; disabled?: boolean }[];
          }
        ).courseActionMenuItems();
      };

      const empty = call(false).filter((i) => i.label);
      expect(empty.map((i) => i.label)).toEqual(['編輯課程', '停用課程', '刪除課程']);
      expect(empty[2].disabled).toBe(false);

      const used = call(true).filter((i) => i.label);
      expect(used[2].label).toBe('有 2 個班（含已結束），無法刪除');
      expect(used[2].disabled).toBe(true);
      expect(toggle).toHaveBeenCalledTimes(2);
    });

    it('刪除類項目上危險色（#1360）：刪除課程、刪除班級有 danger；啟用／停用班級沒有', () => {
      const menu = { toggle: vi.fn() } as never;
      const page = component as unknown as {
        openCourseMenu: (e: Event, c: unknown, h: boolean, m: unknown) => void;
        courseActionMenuItems: () => { label?: string; danger?: boolean }[];
        openActionMenu: (e: Event, c: unknown, m: unknown) => void;
        classActionMenuItems: () => { label?: string; danger?: boolean }[];
      };
      page.openCourseMenu(new Event('click'), { id: 'c1', isActive: true }, false, menu);
      expect(page.courseActionMenuItems().find((i) => i.label === '刪除課程')?.danger).toBe(true);

      for (const isActive of [true, false]) {
        const cls = { id: 'k1', courseId: 'c1', isActive, hasPastSessions: false };
        page.openActionMenu(new Event('click'), cls, menu);
        const items = page.classActionMenuItems();
        expect(items.find((i) => i.label === '刪除班級')?.danger).toBe(true);
        const toggle = items.find((i) => i.label === (isActive ? '停用班級' : '恢復開班'));
        expect(toggle).toBeDefined();
        expect(toggle?.danger).toBeUndefined();
      }
    });
  });

  describe('#1314 視覺對齊：標題兩行、搜尋無標籤、篩選鈕寫狀態、需介入以班為單位', () => {
    const course = (id: string, name: string) => ({
      id,
      orgId: 'o',
      campusId: 'campus-1',
      name,
      subjectId: 's-zh',
      subjectName: '國文',
      description: null,
      isActive: true,
      gradeLevels: [],
      createdAt: '',
      updatedAt: '',
    });
    const klass = (id: string, courseId: string, overrides: Record<string, unknown> = {}) =>
      ({
        id,
        courseId,
        campusId: 'campus-1',
        name: id,
        isActive: true,
        scheduleCount: 1,
        hasUpcomingSessions: true,
        upcomingCancelledCount: 0,
        upcomingUnassignedCount: 0,
        upcomingClassConflictCount: 0,
        upcomingTeacherConflictCount: 0,
        gradeLevels: [],
        ...overrides,
      }) as never;
    const el = () => fixture.nativeElement as HTMLElement;
    const norm = (e: Element | null) => (e?.textContent ?? '').replace(/\s+/g, ' ').trim();
    const setup = () => {
      coursesServiceMock.list.mockReturnValueOnce(
        of({
          data: [course('c1', '國一國文'), course('c2', '國二國文')],
          meta: { total: 2, page: 1, pageSize: 20, totalPages: 1 },
          summary: { bySubject: [{ subjectId: 's-zh', subjectName: '國文', count: 2 }] },
        }),
      );
      (component as unknown as { loadCourses: () => void }).loadCourses();
      if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
      // c1：一個沒時段的班＋一個正常班；c2：一個正常班＋一個沒有指派老師的班
      (component as unknown as { classes: { set: (v: unknown[]) => void } }).classes.set([
        klass('a', 'c1', { scheduleCount: 0 }),
        klass('b', 'c1'),
        klass('c', 'c2'),
        klass('d', 'c2', { upcomingUnassignedCount: 2 }),
      ]);
      fixture.detectChanges();
    };

    it('A1 標題是兩行（句點後換行）：N 門課程，／M 個班開班中。', () => {
      setup();
      const h1 = el().querySelector('h1') as HTMLElement;
      expect(h1.querySelector('br')).not.toBeNull();
      expect(norm(h1)).toBe('2 門課程，4 個班開班中。');
    });

    it('搜尋框沒有可見標籤，但有 aria-label', () => {
      setup();
      expect(el().querySelector('label > span.text-sm.font-semibold')).toBeNull();
      expect(el().querySelector('input[aria-label="搜尋課程"]')).not.toBeNull();
    });

    it('操作紀錄是全站共用的時鐘圖示鈕（#2006），名稱給螢幕閱讀器', () => {
      setup();
      const btn = el().querySelector('app-audit-log-button button') as HTMLElement;
      expect(btn.getAttribute('aria-label')).toBe('操作紀錄');
    });

    // 計畫席 12-18：讀不到就那欄只留「全部」，sheet 那組寫「沒有讀到…」，不另做停用狀態
    it('科目、老師清單讀不到：sheet 那兩組只有「全部」，下面寫「沒有讀到科目／老師」', () => {
      refDataMock.subjects.set([{ id: 's-zh', name: '國文' }]);
      refDataMock.subjectsFailed.set(true);
      refDataMock.teachersFailed.set(true);
      try {
        setup();
        fbq('filter-bar-toggle')!.click();
        fixture.detectChanges();
        expect(sheetButtons('subject').map(fbText)).toEqual(['全部']);
        expect(sheetButtons('teacher').map(fbText)).toEqual(['全部']);
        const note = (key: string) =>
          fbText(fbq(`filter-sheet-${key}`)!.querySelector('[data-part=sheet-note]'));
        expect(note('subject')).toBe('沒有讀到科目');
        expect(note('teacher')).toBe('沒有讀到老師');
        expect(fbq('filter-sheet-status')!.querySelector('[data-part=sheet-note]')).toBeNull();
      } finally {
        refDataMock.subjects.set([]);
        refDataMock.subjectsFailed.set(false);
        refDataMock.teachersFailed.set(false);
      }
    });

    it('B2 手機「篩選 N」：沒條件不帶數字、有條件寫幾項；桌機鈕寫值', () => {
      refDataMock.subjects.set([{ id: 's-zh', name: '國文' }]);
      setup();
      expect(fbq('filter-bar-count')).toBeNull();
      expect(fbText(fbq('filter-bar-subject'))).toBe('科目全部');

      component['selectedSubjectId'].set('s-zh');
      fixture.detectChanges();
      expect(fbText(fbq('filter-bar-count'))).toBe('1');
      expect(fbText(fbq('filter-bar-subject'))).toBe('科目國文');
      refDataMock.subjects.set([]);
    });

    it('C1 需介入以「班」計、依原因各寫一句：4 個班裡有 2 個需介入（沒時段、未指派老師）', () => {
      setup();
      expect(
        (component as unknown as { interventionCount: () => number }).interventionCount(),
      ).toBe(2);
      expect(norm(el().querySelector('[data-testid="intervention"]'))).toContain('需介入 2 個班');
      expect(norm(el().querySelector('[data-testid="intervention"]'))).toContain(
        '需介入 2 個班：1 個班還沒有上課時段；1 個班有課堂還沒排老師。',
      );
      expect(norm(el().querySelector('[data-testid="intervention"]'))).toContain('只看這幾個班');
    });

    // #3107 二讀 C8：C2 期間搜尋與篩選暫不套用——工具列帶 muted，回全部課程就拿掉
    it('C2「只看這幾個班」時工具列 muted，按「看全部課程」回來就不是', () => {
      setup();
      const bar = () =>
        fixture.debugElement.query(By.directive(FilterBarComponent))
          .componentInstance as FilterBarComponent;
      const again = () =>
        coursesServiceMock.list.mockReturnValueOnce(
          of({
            data: [course('c1', '國一國文'), course('c2', '國二國文')],
            meta: { total: 2, page: 1, pageSize: 20, totalPages: 1 },
            summary: { bySubject: [] },
          }),
        );
      expect(bar().muted()).toBe(false);
      again();
      component['onFilterIntervention']();
      if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
      fixture.detectChanges();
      expect(bar().muted()).toBe(true);

      again();
      component['exitIntervention']();
      if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
      fixture.detectChanges();
      expect(bar().muted()).toBe(false);
    });

    it('C2「只看這幾個班」：課程仍顯示、底下只留需介入的班；「看全部課程」還原', () => {
      setup();
      // 切到需介入會重新取課程；回同一批
      const again = () =>
        coursesServiceMock.list.mockReturnValueOnce(
          of({
            data: [course('c1', '國一國文'), course('c2', '國二國文')],
            meta: { total: 2, page: 1, pageSize: 20, totalPages: 1 },
            summary: { bySubject: [] },
          }),
        );
      again();
      component['onFilterIntervention']();
      if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
      fixture.detectChanges();

      const groups = (
        component as unknown as { courseGroups: () => { classes: { id: string }[] }[] }
      ).courseGroups();
      expect(groups.map((g) => g.classes.map((c) => c.id))).toEqual([['a'], ['d']]);
      expect(norm(el().querySelector('[data-testid="intervention"]'))).toContain(
        '只看需介入的 2 個班',
      );

      again();
      component['exitIntervention']();
      if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
      fixture.detectChanges();
      const all = (
        component as unknown as { courseGroups: () => { classes: unknown[] }[] }
      ).courseGroups();
      expect(all.map((g) => g.classes.length)).toEqual([2, 2]);
    });

    // #2234：計數與「只看這幾個班」的清單共用同一組班。課程重做後兩邊都只算頂欄那間分校（V1），
    // 班的分校與課程不同時，C2 只列頂欄分校的課——班在 campus-1、課在 campus-2 的那班不算（班級請求已帶 campusId）
    it('C1／C2 數到 N 個班，「只看這幾個班」就列出 N 個班（只算頂欄分校的班，#2234）', () => {
      TestBed.inject(CampusContextService).select('campus-1');
      const other = { ...course('c9', '別校的課'), campusId: 'campus-2' };
      coursesServiceMock.list.mockReturnValue(
        of({
          data: [course('c1', '國一國文'), other],
          meta: { total: 2, page: 1, pageSize: 20, totalPages: 1 },
          summary: { bySubject: [] },
        }),
      );
      (component as unknown as { loadCourses: () => void }).loadCourses();
      if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
      (component as unknown as { classes: { set: (v: unknown[]) => void } }).classes.set([
        klass('a', 'c1', { scheduleCount: 0 }),
        klass('b', 'c1'),
        klass('x', 'c9', { scheduleCount: 0, campusId: 'campus-2' }), // 別校的班
      ]);
      fixture.detectChanges();
      const count = (
        component as unknown as { interventionCount: () => number }
      ).interventionCount();

      component['onFilterIntervention']();
      if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
      fixture.detectChanges();
      const listed = (
        component as unknown as { courseGroups: () => { classes: { id: string }[] }[] }
      )
        .courseGroups()
        .flatMap((g) => g.classes.map((c) => c.id));

      expect(count).toBe(1);
      expect(listed.sort()).toEqual(['a']);
    });

    // 回歸（#1431 起就有的 bug，demo 資料幾乎全是國文所以看不出來）：每一章的右側清單
    // 原本迴圈的是**全部**課程群組，於是兩個科目就把每門課各列兩次
    it('不同科目各歸各章：每章底下只有自己科目的課程，不會每章都列全部', () => {
      coursesServiceMock.list.mockReturnValueOnce(
        of({
          data: [
            course('c1', '國一國文'),
            { ...course('c2', '國一數學'), subjectId: 's-ma', subjectName: '數學' },
          ],
          meta: { total: 2, page: 1, pageSize: 20, totalPages: 1 },
          summary: {
            bySubject: [
              { subjectId: 's-zh', subjectName: '國文', count: 1 },
              { subjectId: 's-ma', subjectName: '數學', count: 1 },
            ],
          },
        }),
      );
      (component as unknown as { loadCourses: () => void }).loadCourses();
      if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
      fixture.detectChanges();

      const perChapter = [...el().querySelectorAll('section[data-chapter]')].map((section) =>
        [...section.querySelectorAll('section[aria-label]')].map((c) =>
          c.getAttribute('aria-label'),
        ),
      );
      expect(perChapter).toEqual([['國一國文'], ['國一數學']]);
    });

    it('D1–D3 課程列「k 個班」：全開不寫尾巴、部分「，開班中 j」、都沒開「，都沒有在開」；k、j 數班級列表', () => {
      coursesServiceMock.list.mockReturnValueOnce(
        of({
          data: [
            { ...course('c1', '國一國文'), activeClassCount: 2 },
            { ...course('c2', '國二國文'), activeClassCount: 0 },
            course('c3', '國三國文'),
            { ...course('c4', '高一國文'), activeClassCount: 0 },
          ],
          meta: { total: 4, page: 1, pageSize: 20, totalPages: 1 },
          summary: { bySubject: [{ subjectId: 's-zh', subjectName: '國文', count: 4 }] },
        }),
      );
      (component as unknown as { loadCourses: () => void }).loadCourses();
      if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
      (component as unknown as { classes: { set: (v: unknown[]) => void } }).classes.set([
        klass('a', 'c1'),
        klass('b', 'c1', { isActive: false }),
        klass('c', 'c2', { isActive: false }),
        klass('d', 'c3'),
      ]);
      fixture.detectChanges();

      const row = (name: string) =>
        norm(el().querySelector(`section[aria-label="${name}"]`)).replace(/\s+/g, ' ');
      expect(row('國一國文')).toContain('2 個班，開班中 1');
      expect(row('國二國文')).toContain('1 個班，都沒有在開');
      expect(row('國三國文')).toContain('1 個班');
      expect(row('國三國文')).not.toContain('開班中');
      expect(row('國三國文')).not.toContain('都沒有在開');
      // 沒有班：不寫「都沒有在開」
      expect(row('高一國文')).toContain('0 個班');
      expect(row('高一國文')).not.toContain('都沒有在開');
    });

    it('沒有需介入的班：提醒列不出現', () => {
      setup();
      (component as unknown as { classes: { set: (v: unknown[]) => void } }).classes.set([
        klass('b', 'c1'),
        klass('c', 'c2'),
      ]);
      fixture.detectChanges();
      expect(el().textContent).not.toContain('需介入');
    });
  });

  describe('#1314 課程殘差：工具列、0 班課程、批次選取入口、手機狀態行', () => {
    const course = (id: string, name: string) => ({
      id,
      orgId: 'o',
      campusId: 'campus-1',
      name,
      subjectId: 's-zh',
      subjectName: '國文',
      description: null,
      isActive: true,
      gradeLevels: [],
      createdAt: '',
      updatedAt: '',
    });
    const klass = (id: string, courseId: string, overrides: Record<string, unknown> = {}) =>
      ({
        id,
        courseId,
        campusId: 'campus-1',
        name: id,
        isActive: true,
        scheduleCount: 1,
        hasUpcomingSessions: true,
        upcomingCancelledCount: 0,
        upcomingUnassignedCount: 0,
        upcomingClassConflictCount: 0,
        upcomingTeacherConflictCount: 0,
        gradeLevels: [],
        ...overrides,
      }) as never;
    const el = () => fixture.nativeElement as HTMLElement;
    const norm = (e: Element | null) => (e?.textContent ?? '').replace(/\s+/g, ' ').trim();
    const setup = () => {
      coursesServiceMock.list.mockReturnValueOnce(
        of({
          data: [course('c1', '國一國文'), course('c0', '空課程')],
          meta: { total: 2, page: 1, pageSize: 20, totalPages: 1 },
          summary: { bySubject: [{ subjectId: 's-zh', subjectName: '國文', count: 2 }] },
        }),
      );
      (component as unknown as { loadCourses: () => void }).loadCourses();
      if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
      (component as unknown as { classes: { set: (v: unknown[]) => void } }).classes.set([
        klass('a', 'c1'),
      ]);
      fixture.detectChanges();
    };
    const courseBtn = (name: string) =>
      Array.from(el().querySelectorAll('section[data-chapter] section button[aria-expanded]')).find(
        (b) => b.textContent?.includes(name),
      ) as HTMLButtonElement;

    it('搜尋框 placeholder 照稿；操作紀錄（時鐘）、批次處理在工具列行動格，「篩選」不在裡面', () => {
      setup();
      const input = el().querySelector('input[aria-label="搜尋課程"]') as HTMLInputElement;
      expect(input.placeholder).toBe('找課程或班級名稱');
      const actions = el().querySelector('[data-testid="filter-bar-action"] app-page-actions')!;
      expect(actions.querySelector('[data-part=batch-toggle]')).not.toBeNull();
      expect(actions.querySelector('button[title="操作紀錄"] .pi-clock')).not.toBeNull();
      expect(actions.querySelector('button[aria-haspopup="dialog"]')).toBeNull();
    });

    // #3050：hover 底線只畫在課名上，chevron 不畫
    it('課程名按鈕：hover 底線在課名 span 上，chevron（i）與按鈕本身都沒有', () => {
      setup();
      const btn = courseBtn('國一國文');
      expect(btn.className).not.toMatch(/(^|\s)hover:underline(\s|$)/);
      expect(btn.querySelector('i')!.className).not.toContain('underline');
      expect(btn.querySelector('[data-part="course-name"]')!.className).toContain(
        'group-hover/link:underline',
      );
    });

    it('0 個班的課程也有「›」、不是 disabled，展開看到「還沒有班」', () => {
      setup();
      const btn = courseBtn('空課程');
      expect(btn.disabled).toBe(false);
      expect(btn.querySelector('.pi-chevron-right')).not.toBeNull();

      btn.click();
      fixture.detectChanges();
      expect(courseBtn('空課程').querySelector('.pi-chevron-down')).not.toBeNull();
      expect(norm(el())).toContain('還沒有班。按「新增班」開第一個班。');
    });

    it('沒有黑色粗線：列首沒有、章與章之間是淺灰細線', () => {
      setup();
      expect(el().querySelector('.border-zinc-900')).toBeNull();
      expect(
        el().querySelector('section[data-chapter]')?.classList.contains('border-zinc-200'),
      ).toBe(true);
    });

    // #3061（更正 #3051 的常駐勾選框）：工具列「批次處理」進入，勾選框與動作列才出現
    describe('批次處理模式（#3061）', () => {
      const setClasses = (v: unknown[]) =>
        (component as unknown as { classes: { set: (v: unknown[]) => void } }).classes.set(v);
      const bar = () => el().querySelector('[aria-label="批次調整班級"]');
      const classBox = (id: string) =>
        el().querySelector(`app-class-row input[aria-label="勾選 ${id}"]`) as HTMLInputElement;
      const courseBox = (name: string) =>
        el().querySelector(
          `input[aria-label="勾選「${name}」的全部班"]`,
        ) as HTMLInputElement | null;
      const click = (e: HTMLElement) => {
        e.click();
        fixture.detectChanges();
      };
      const toggle = () =>
        el().querySelector('app-page-actions [data-part="batch-toggle"]') as HTMLButtonElement;
      const enter = () => click(toggle());

      it('平常：工具列有「批次處理」（手機藏起來）；沒有任何勾選框、沒有動作列', () => {
        setup();
        expect(toggle().classList).toContain('max-[640.02px]:hidden');
        expect(toggle().getAttribute('aria-label')).toBe('批次處理');
        expect(norm(toggle())).toBe('批次處理');
        expect(el().querySelectorAll('input[type="checkbox"]').length).toBe(0);
        expect(bar()).toBeNull();
      });

      it('平常點班級列不會勾起來', () => {
        setup();
        click(el().querySelector('app-class-row [data-part="schedules"]') as HTMLElement);
        expect(component['selectedClassIds']().size).toBe(0);
      });

      it('按「批次處理」：勾選框出現、動作列寫「已選 0 個班」、鈕變「結束批次處理」', () => {
        setup();
        enter();
        expect(classBox('a')).not.toBeNull();
        expect(courseBox('國一國文')).not.toBeNull();
        expect(norm(bar())).toContain('已選 0 個班');
        expect(toggle().getAttribute('aria-label')).toBe('結束批次處理');
        // 桌機全名、手機「結束批次」（同「批次處理」寬，#3061 擁有者 12-16）
        const labels = [...toggle().querySelectorAll('span')].map((x) => norm(x));
        expect(labels).toEqual(['結束批次處理', '結束批次']);

        click(classBox('a'));
        expect(norm(bar())).toContain('已選 1 個班');
        expect(norm(bar())).not.toContain('啟用');
        expect(norm(bar())).toContain('停用');
        expect(norm(bar())).toContain('刪除');
      });

      // 擁有者 12-25 R28：手機的入口在工具列「⋯」
      it('手機從「⋯」進出批次處理：跟工具列那顆同一個狀態，離開時勾選清掉', () => {
        setup();
        const pick = (label: string) => {
          component['mobileMenuItems']().find((i) => i.label === label)!.command!({});
          fixture.detectChanges();
        };
        pick('批次處理');
        expect(norm(bar())).toContain('已選 0 個班');
        expect(toggle().getAttribute('aria-label')).toBe('結束批次處理');
        click(classBox('a'));
        pick('結束批次處理');
        expect(component['selectedClassIds']().size).toBe(0);
        expect(bar()).toBeNull();
      });

      it('一個都沒勾：停用／刪除都不能按', () => {
        setup();
        enter();
        const btns = [...bar()!.querySelectorAll('button')].filter((b) =>
          ['停用', '刪除'].includes(b.textContent!.trim()),
        ) as HTMLButtonElement[];
        expect(btns.length).toBe(2);
        expect(btns.every((b) => b.disabled)).toBe(true);
      });

      it('按「結束批次處理」：勾選清掉、勾選框與動作列都收掉', () => {
        setup();
        enter();
        click(classBox('a'));
        click(toggle());
        expect(component['selectedClassIds']().size).toBe(0);
        expect(el().querySelectorAll('input[type="checkbox"]').length).toBe(0);
        expect(bar()).toBeNull();
        expect(toggle().getAttribute('aria-label')).toBe('批次處理');
      });

      it('動作列的 ✕ 也是離開：清勾選、收掉', () => {
        setup();
        enter();
        click(classBox('a'));
        click(bar()!.querySelector('button[aria-label="結束批次處理"]') as HTMLElement);
        expect(component['selectedClassIds']().size).toBe(0);
        expect(bar()).toBeNull();
        expect(classBox('a')).toBeNull();
      });

      // #3056 二讀 K4–K6：沒有可停用的班時那顆不可按
      it('勾開班中的班：〔停用〕可按；只勾停用的班不可按', () => {
        setup();
        setClasses([klass('a', 'c1'), klass('b', 'c1', { isActive: false })]);
        fixture.detectChanges();
        enter();
        const btn = (label: string) =>
          [...bar()!.querySelectorAll('button')].find(
            (b) => b.textContent!.trim() === label,
          ) as HTMLButtonElement;

        click(classBox('a'));
        expect(btn('停用').disabled).toBe(false);

        click(classBox('a'));
        click(classBox('b'));
        expect(btn('停用').disabled).toBe(true);
      });

      it('課程列勾選框＝這門課的班全選；勾一部分是半選；沒有班的課程不出框', () => {
        setup();
        setClasses([klass('a', 'c1'), klass('b', 'c1')]);
        fixture.detectChanges();
        enter();
        expect(courseBox('空課程')).toBeNull();

        click(classBox('a'));
        expect(courseBox('國一國文')!.indeterminate).toBe(true);
        expect(courseBox('國一國文')!.checked).toBe(false);

        click(courseBox('國一國文')!);
        expect(courseBox('國一國文')!.checked).toBe(true);
        expect(courseBox('國一國文')!.indeterminate).toBe(false);
        expect(norm(bar())).toContain('已選 2 個班');

        click(courseBox('國一國文')!);
        expect(norm(bar())).toContain('已選 0 個班');
      });

      it('換篩選條件：勾選清掉、仍在批次處理', () => {
        setup();
        enter();
        click(classBox('a'));
        coursesServiceMock.list.mockReturnValueOnce(
          of({
            data: [course('c1', '國一國文')],
            meta: { total: 1, page: 1, pageSize: 20, totalPages: 1 },
            summary: { bySubject: [] },
          }),
        );
        (
          component as unknown as { onStatusFilterChange: (v: boolean | null) => void }
        ).onStatusFilterChange(true);
        if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
        fixture.detectChanges();
        expect(component['selectedClassIds']().size).toBe(0);
        expect(norm(bar())).toContain('已選 0 個班');
      });

      it('課程「⋯」選單（手機、桌機）都沒有「批次處理」', () => {
        setup();
        for (const mobile of [true, false]) {
          vi.spyOn(component as unknown as { isMobile: () => boolean }, 'isMobile').mockReturnValue(
            mobile,
          );
          (
            component as unknown as {
              openCourseMenu: (e: Event, c: unknown, h: boolean, m: unknown) => void;
            }
          ).openCourseMenu(new Event('click'), course('c1', '國一國文'), true, { toggle: vi.fn() });
          const labels = (
            component as unknown as { courseActionMenuItems: () => { label?: string }[] }
          )
            .courseActionMenuItems()
            .map((i) => i.label);
          expect(labels).not.toContain('批次處理');
        }
      });
    });

    it('課程列有手機專用的「N 個班」與狀態 pill 兩行（A6）', () => {
      setup();
      const row = courseBtn('國一國文').closest('section') as HTMLElement;
      expect(row.querySelectorAll('.wide\\:hidden').length).toBeGreaterThanOrEqual(2);
    });

    // #3049：狀態是 pill（手機一顆、桌機一顆），字寫「啟用」不寫「啟用中」
    it('課程狀態是 pill：寫「啟用」', () => {
      setup();
      const row = courseBtn('國一國文').closest('section') as HTMLElement;
      const pills = [...row.querySelectorAll('app-status-pill')].map((p) => p.textContent!.trim());
      expect(pills).toEqual(['啟用', '啟用']);
    });

    it('手機：課程縮一層；班級那層有 2px 左軌與 pl-3 縮排（12-05）', () => {
      setup();
      const row = courseBtn('國一國文').closest('section') as HTMLElement;
      expect(row.classList).toContain('max-wide:pl-4');
      const classes = row.querySelector('[data-part="classes"]')!.classList;
      expect(classes).toContain('max-wide:border-l-2');
      expect(classes).toContain('max-wide:pl-3');
    });

    it('手機：展開的課程底下沒有分隔線，收合的才有（用展開狀態比）', () => {
      setup();
      const btn = courseBtn('國一國文');
      const row = btn.closest('section') as HTMLElement;
      const expanded = () => btn.getAttribute('aria-expanded') === 'true';
      if (!expanded()) {
        btn.click();
        fixture.detectChanges();
      }
      expect(expanded()).toBe(true);
      expect(row.classList.contains('max-wide:border-b-0')).toBe(true);
      btn.click();
      fixture.detectChanges();
      expect(expanded()).toBe(false);
      expect(row.classList.contains('max-wide:border-b-0')).toBe(false);
    });

    describe('已結束的班提示（endedClassCount）', () => {
      const setupEnded = (ended: number | undefined, withClass: boolean) => {
        coursesServiceMock.list.mockReturnValueOnce(
          of({
            data: [{ ...course('c1', '國一國文'), endedClassCount: ended }],
            meta: { total: 1, page: 1, pageSize: 20, totalPages: 1 },
            summary: { bySubject: [{ subjectId: 's-zh', subjectName: '國文', count: 1 }] },
          }),
        );
        (component as unknown as { loadCourses: () => void }).loadCourses();
        if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
        (component as unknown as { classes: { set: (v: unknown[]) => void } }).classes.set(
          withClass ? [klass('a', 'c1')] : [],
        );
        fixture.detectChanges();
      };

      it('有班、另有已結束的：結尾寫「另有 N 個已結束的班，打開篩選裡的「含歷史班級」看。」', () => {
        setupEnded(2, true);
        expect(norm(el())).toContain('另有 2 個已結束的班，打開篩選裡的「含歷史班級」看。');
        expect(norm(el())).not.toContain('只有已結束的班');
      });

      it('沒有未結束的班、只有已結束的：寫「只有已結束的班（N 個）」而不是「還沒有班」', () => {
        setupEnded(3, false);
        expect(norm(el())).toContain('只有已結束的班（3 個）。打開篩選裡的「含歷史班級」看。');
        expect(norm(el())).not.toContain('還沒有班。按「新增班」開第一個班。');
        // 同一門課不會同時出現兩種提示
        expect(norm(el())).not.toContain('另有 3 個已結束的班');
      });

      it('endedClassCount 是 0、或舊後端沒給：不寫提示；真的沒有班才寫「還沒有班」', () => {
        setupEnded(0, true);
        expect(norm(el())).not.toContain('已結束的班');
        setupEnded(undefined, false);
        expect(norm(el())).toContain('還沒有班。按「新增班」開第一個班。');
      });

      it('已經打開「含歷史班級」：它們都列出來了，不再提示', () => {
        component['showHistorical'].set(true);
        setupEnded(2, true);
        expect(norm(el())).not.toContain('另有 2 個已結束的班');
      });
    });

    it('E1／E2 班級時段後面接老師名（多個時段各自帶）；沒有老師寫「還沒排老師」', () => {
      const summary = (
        component as unknown as {
          getScheduleSummary: (s: unknown[]) => string;
        }
      ).getScheduleSummary.bind(component);
      vi.spyOn(component as unknown as { isMobile: () => boolean }, 'isMobile').mockReturnValue(
        false,
      );
      expect(
        summary([
          { weekday: 3, startTime: '17:00:00', endTime: '18:30:00', teacherName: '劉語涵' },
          { weekday: 5, startTime: '18:00:00', endTime: '19:00:00' },
        ]),
      ).toBe('週三 17:00–18:30 · 劉語涵、週五 18:00–19:00 · 還沒排老師');
    });

    // 計畫席 12-18：同名老師靠「教什麼科」分辨——選項名字下面一行灰字，桌機面板與 sheet 都畫
    it('老師多選：sheet 裡名字下面寫他教的科目；按了套用，照選的老師查、chip 寫名字', () => {
      refDataMock.teachers.set([
        {
          id: 't1',
          displayName: '王小明',
          campusIds: ['campus-1'],
          subjectNames: ['國文', '作文'],
        },
        { id: 't2', displayName: '王小明', campusIds: ['campus-1'], subjectNames: ['數學'] },
      ]);
      try {
        setup();
        fbq('filter-bar-toggle')!.click();
        fixture.detectChanges();
        expect(sheetButtons('teacher').map(fbText)).toEqual([
          '全部',
          '王小明國文、作文',
          '王小明數學',
        ]);
        sheetButtons('teacher')[2].click();
        fixture.detectChanges();
        fbq('filter-sheet-apply')!.click();
        fixture.detectChanges();
        expect(component['selectedTeacherIds']()).toEqual(['t2']);
        expect(fbText(fbq('filter-chip-teacher'))).toBe('老師：王小明');
      } finally {
        refDataMock.teachers.set([]);
      }
    });

    // #3108：chip 只畫改過的欄（老師沒動就沒有），開關欄的 chip 只寫它的名字
    it('手機條件 chip：科目、狀態、歷史班級各一顆；勾了含歷史班級才出結束日起訖', () => {
      setup();
      const c = component as unknown as Record<string, any>;
      refDataMock.subjects.set([{ id: 's-zh', name: '國文' }]);
      expect(el().querySelector('[data-part=historical-range]')).toBeNull();
      c['onSubjectChange']('s-zh');
      c['onStatusFilterChange'](false);
      c['onToggleHistorical'](true);
      fixture.detectChanges();
      const chip = (key: string) => fbText(fbq(`filter-chip-${key}`));
      expect(chip('subject')).toBe('科目：國文');
      expect(fbq('filter-chip-teacher')).toBeNull();
      expect(chip('status')).toBe('狀態：停用');
      expect(chip('historical')).toBe('含歷史班級');
      expect(fbText(fbq('filter-bar-count'))).toBe('3');
      expect(el().querySelectorAll('[data-part=historical-range] p-datepicker')).toHaveLength(2);
      refDataMock.subjects.set([]);
    });

    // 計畫席 11-03 裁定（#2206）：sheet 裡的清除只清條件，搜尋框在 sheet 外不動；空狀態的「清除篩選」照舊全清
    // #3107 二讀 C5／C7：從 app-filter-bar 套用科目與狀態，真的進到課程查詢
    it('從 sheet 套用科目與狀態：課程查詢帶 subjectId 與 isActive', () => {
      refDataMock.subjects.set([{ id: 's-zh', name: '國文' }]);
      try {
        setup();
        coursesServiceMock.list.mockClear();
        fbq('filter-bar-toggle')!.click();
        fixture.detectChanges();
        sheetButtons('subject')
          .find((b) => fbText(b) === '國文')!
          .click();
        sheetButtons('status')
          .find((b) => fbText(b) === '停用')!
          .click();
        fixture.detectChanges();
        fbq('filter-sheet-apply')!.click();
        fixture.detectChanges();
        // 有條件時另有一支只拿總數的請求（pageSize 1），所以看「有一支帶了條件」而不是最後一支
        expect(coursesServiceMock.list).toHaveBeenCalledWith(
          expect.objectContaining({ subjectId: 's-zh', isActive: false }),
        );
      } finally {
        refDataMock.subjects.set([]);
      }
    });

    // #3107 二讀 C6：工具列的「含歷史班級」開關真的去讀已結束的班
    // #3108 計畫席 12-18：灰帶留科目、老師；狀態與「含歷史班級」收進「更多篩選」
    it('灰帶只有科目、老師；按「更多篩選」裡的「含歷史班級」：去讀已結束的班，並出結束日起訖', () => {
      setup();
      for (const key of ['subject', 'teacher']) expect(fbq(`filter-bar-${key}`)).not.toBeNull();
      expect(fbq('filter-bar-status')).toBeNull();
      classesServiceMock.list.mockClear();
      fbq('filter-bar-more')!.click();
      fixture.detectChanges();
      fbq('filter-more-historical')!.querySelector('button')!.click();
      fixture.detectChanges();
      expect(classesServiceMock.list).toHaveBeenCalledWith(
        expect.objectContaining({ includeHistorical: true }),
      );
      expect(el().querySelectorAll('[data-part=historical-range] p-datepicker')).toHaveLength(2);
    });

    it('sheet 的清除只清條件、留著搜尋；空狀態的清除篩選連搜尋一起清', () => {
      setup();
      const c = component as unknown as Record<string, any>;
      c['searchQuery'].set('國文');
      c['onStatusFilterChange'](false);
      fixture.detectChanges();
      fbq('filter-bar-toggle')!.click();
      fixture.detectChanges();
      fbq('filter-sheet-clear')!.click();
      fbq('filter-sheet-apply')!.click();
      fixture.detectChanges();
      expect(c['statusFilter']()).toBeNull();
      expect(c['searchQuery']()).toBe('國文');

      c['onStatusFilterChange'](false);
      c['clearFilters']();
      expect(c['statusFilter']()).toBeNull();
      expect(c['searchQuery']()).toBe('');
    });
  });

  describe('依科目分章（#1314 C1）', () => {
    const course = (id: string, name: string, subjectId: string, subjectName: string) => ({
      id,
      orgId: 'o',
      campusId: 'campus-1',
      name,
      subjectId,
      subjectName,
      description: null,
      isActive: true,
      gradeLevels: [],
      createdAt: '',
      updatedAt: '',
    });
    const load = (data: unknown[], bySubject: unknown[]) => {
      coursesServiceMock.list.mockReturnValueOnce(
        of({
          data,
          meta: { total: data.length, page: 1, pageSize: 20, totalPages: 1 },
          summary: { bySubject },
        }),
      );
      (component as unknown as { loadCourses: () => void }).loadCourses();
      if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
      fixture.detectChanges();
    };
    const chapterHeads = () =>
      Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll(
          'section[data-chapter] > app-chapter-head',
        ),
      ).map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim());

    it('連續同科目歸一章，章名張數讀 summary.bySubject（全量，不是這一頁的列數）', () => {
      load(
        [
          course('c1', '國一國文', 's-zh', '國文'),
          course('c2', '國二國文', 's-zh', '國文'),
          course('c3', '國一數學', 's-ma', '數學'),
        ],
        [
          { subjectId: 's-zh', subjectName: '國文', count: 8 },
          { subjectId: 's-ma', subjectName: '數學', count: 5 },
        ],
      );
      expect(chapterHeads()).toEqual(['國文 8 門', '數學 5 門']);
    });

    // #1314 Z 批：換成 A6 自家的數字版分頁器（courses 是 A6 唯一畫了數字頁碼的頁）
    it('超過一頁：數字版分頁器，點頁碼換頁', () => {
      const many = Array.from({ length: 20 }, (_, i) => course(`c${i}`, `課${i}`, 's-zh', '國文'));
      coursesServiceMock.list.mockReturnValueOnce(
        of({
          data: many,
          meta: { total: 45, page: 1, pageSize: 20, totalPages: 3 },
          summary: { bySubject: [] },
        }),
      );
      (component as unknown as { loadCourses: () => void }).loadCourses();
      if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
      fixture.detectChanges();

      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('p-paginator')).toBeNull();
      const page2 = el.querySelector<HTMLButtonElement>(
        'app-pager button[aria-label="第 2 頁，共 3 頁"]',
      );
      expect(page2).not.toBeNull();
      page2!.click();
      expect((component as unknown as { currentPage: () => number }).currentPage()).toBe(2);
    });

    it('summary 沒有這一科的數字就只寫科目名，不編數字', () => {
      load([course('c1', '國一國文', 's-zh', '國文')], []);
      expect(chapterHeads()).toEqual(['國文']);
    });
  });

  // #1652（使用者裁定）：有帳單的班不能刪，給停用入口；用明確的「設為停用」，不是翻轉
  describe('刪除被帳單擋下 → 改為停用（#1652）', () => {
    const cls = (id: string, isActive = true, hasPastSessions = false) =>
      ({
        id,
        name: `班${id}`,
        isActive,
        hasPastSessions,
        endDate: null,
      }) as unknown as Class;
    const billed = (classIds: string[]) =>
      throwError(() => ({ error: { code: 'HAS_INVOICE_ITEMS', error: 'x', classIds } }));

    type Page = {
      openConfirmDialog: (h: string, d: { message: string }, ok: () => void) => void;
      confirmDeleteClass: (c: Class) => void;
      batchDelete: () => void;
      classes: { set: (v: Class[]) => void };
      selectedClassIds: { set: (v: Set<string>) => void };
    };
    let page: Page;
    let dialogs: string[];
    let open: ReturnType<typeof vi.fn>;
    let add: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      page = component as unknown as Page;
      dialogs = [];
      // 確認框一律按「確定」，記下訊息
      page.openConfirmDialog = (_h, d, ok) => {
        dialogs.push(d.message);
        ok();
      };
      add = TestBed.inject(MessageService).add as ReturnType<typeof vi.fn>;
      add.mockClear();
      classesServiceMock.batchEndPreview.mockClear();
      classesServiceMock.endPreview.mockClear();
      open = vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue({ onClose: of(undefined) } as never) as never;
    });

    it('單筆：409 HAS_INVOICE_ITEMS → 直接開停用視窗，首句寫為什麼不能刪', () => {
      Object.assign(classesServiceMock, { delete: vi.fn(() => billed(['a'])) });
      page.confirmDeleteClass(cls('a'));
      expect(dialogs).toHaveLength(1); // 只有刪除確認那一個，不再多問一次
      expect(classesServiceMock.endPreview).toHaveBeenCalledWith('a', { deactivate: true });
      expect(open.mock.calls[0]![1].data).toMatchObject({
        mode: 'end',
        note: '「班a」已經有帳單，不能刪除，可以改成停用。',
      });
    });

    it('單筆：上過課的班 → 不打刪除，直接開停用視窗', () => {
      const del = vi.fn();
      Object.assign(classesServiceMock, { delete: del });
      page.confirmDeleteClass(cls('a', true, true));
      expect(del).not.toHaveBeenCalled();
      expect(open.mock.calls[0]![1].data).toMatchObject({
        note: '「班a」已經上過課，不能刪除，可以改成停用。',
      });
    });

    it('單筆：班已經停用 → 只說明，不給停用按鈕', () => {
      Object.assign(classesServiceMock, { delete: vi.fn(() => billed(['a'])) });
      page.confirmDeleteClass(cls('a', false));
      expect(dialogs).toHaveLength(1); // 只有刪除確認那一個
      expect(classesServiceMock.endPreview).not.toHaveBeenCalled();
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'error', detail: '「班a」已經有帳單，不能刪除' }),
      );
    });

    it('批次：標出被擋的那幾班、說整批沒刪，只停用那幾班', () => {
      Object.assign(classesServiceMock, { batchDelete: vi.fn(() => billed(['b', 'c'])) });
      page.classes.set([cls('a'), cls('b'), cls('c')]);
      page.selectedClassIds.set(new Set(['a', 'b', 'c']));
      page.batchDelete();
      expect(classesServiceMock.batchEndPreview).toHaveBeenCalledWith(['b', 'c']);
      expect(open.mock.calls[0]![1].data).toMatchObject({
        mode: 'end-many',
        note: '「班b」、「班c」已經有帳單，不能刪除，這次一個都沒有刪，可以改成停用。',
      });
    });
  });

  // #1641 5b：刪班是悲觀的（歷史課堂、堂數包、帳單都會擋，#1652）—— 等伺服器確認才淡出
  describe('刪除班級：悲觀（#1641 5b）', () => {
    type Page = {
      classes: { set: (v: Class[]) => void; (): Class[] };
      expandedCourseIds: { set: (v: Set<string>) => void; (): Set<string> };
      confirmDeleteClass: (c: Class) => void;
    };
    const page = () => component as unknown as Page;
    const cls = (id: string) => ({ id, courseId: 'course-1', name: `班${id}` }) as Class;
    const ids = () =>
      page()
        .classes()
        .map((c) => c.id);
    const accept = () =>
      vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue({ onClose: of(true) } as never);

    it('伺服器還沒回：那一班不動', () => {
      accept();
      page().classes.set([cls('a'), cls('b')]);
      classesServiceMock.delete.mockReturnValueOnce(new Subject());
      page().confirmDeleteClass(cls('b'));
      expect(ids()).toEqual(['a', 'b']);
    });

    it('成功：拿掉那一班，背景重抓不變淡、展開的課程不收起來', () => {
      accept();
      page().classes.set([cls('a'), cls('b')]);
      page().expandedCourseIds.set(new Set(['course-1']));
      classesServiceMock.delete.mockReturnValueOnce(of(undefined));
      // 班級的背景重抓先不回來（看「刪除成功那一刻」的列）；課程的重抓照常回來 ——
      // 帶 rows 的重抓不能把展開收起來（篩選才會）
      classesServiceMock.list.mockReturnValueOnce(NEVER);
      page().confirmDeleteClass(cls('b'));
      expect(ids()).toEqual(['a']);
      expect(component['loading']()).toBe(false);
      expect(page().expandedCourseIds().has('course-1')).toBe(true);
    });

    it('失敗：那一班一直都在，並跳錯誤 toast', () => {
      accept();
      page().classes.set([cls('a'), cls('b')]);
      classesServiceMock.delete.mockReturnValueOnce(
        throwError(() => ({ error: { error: '有帳單', code: 'HAS_INVOICE_ITEMS' } })),
      );
      page().confirmDeleteClass(cls('b'));
      expect(ids()).toEqual(['a', 'b']);
      expect(TestBed.inject(MessageService).add).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'error' }),
      );
    });
  });

  // #1641 5b：刪課程（409 HAS_CLASSES 常見）與批次刪班也是悲觀的 —— 審核席 #1674 的突變：
  // 改成先拿掉 spec 照樣全綠，所以兩條路徑各補「沒回時不動」「失敗一直都在＋toast」
  describe('刪除課程、批次刪班：悲觀（#1641 5b）', () => {
    type Page = {
      courses: { set: (v: unknown[]) => void; (): { id: string }[] };
      classes: { set: (v: Class[]) => void; (): Class[] };
      selectedClassIds: { set: (v: Set<string>) => void };
      confirmDeleteCourse: (c: unknown) => void;
      batchDelete: () => void;
    };
    const page = () => component as unknown as Page;
    const course = (id: string) => ({ id, name: `課${id}` });
    const cls = (id: string) => ({ id, courseId: 'course-1', name: `班${id}` }) as Class;
    const accept = () =>
      vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue({ onClose: of(true) } as never);
    const courseIds = () =>
      page()
        .courses()
        .map((c) => c.id);
    const classIds = () =>
      page()
        .classes()
        .map((c) => c.id);
    const toastedError = () =>
      expect(TestBed.inject(MessageService).add).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'error' }),
      );

    it('刪課程，伺服器還沒回：那一門課不動', () => {
      accept();
      page().courses.set([course('a'), course('b')]);
      coursesServiceMock.delete.mockReturnValueOnce(new Subject());
      page().confirmDeleteCourse(course('b'));
      expect(courseIds()).toEqual(['a', 'b']);
    });

    it('刪課程失敗：那一門課一直都在，並跳錯誤 toast', () => {
      accept();
      page().courses.set([course('a'), course('b')]);
      coursesServiceMock.delete.mockReturnValueOnce(
        throwError(() => ({ error: { error: '伺服器錯誤' } })),
      );
      page().confirmDeleteCourse(course('b'));
      expect(courseIds()).toEqual(['a', 'b']);
      toastedError();
    });

    it('刪課程被擋（底下有班）：直接開停用課程的視窗、首句寫為什麼；已經停用的只說明（#3463）', () => {
      const open = accept();
      const blocked = () =>
        coursesServiceMock.delete.mockReturnValueOnce(
          throwError(() => ({ error: { code: 'HAS_CLASSES' } })),
        );
      blocked();
      page().confirmDeleteCourse({ ...course('b'), isActive: true });
      expect(open.mock.lastCall![0]).toBe(DeactivateCourseDialogComponent);
      expect((open.mock.lastCall![1] as { data: unknown }).data).toMatchObject({
        note: '「課b」底下還有班級，不能刪除，可以改成停用。',
      });
      open.mockClear();
      blocked();
      page().confirmDeleteCourse({ ...course('b'), isActive: false });
      expect(open).toHaveBeenCalledTimes(1); // 只有刪除確認
      toastedError();
    });

    it('批次刪班，伺服器還沒回：勾的那幾班不動', () => {
      accept();
      page().classes.set([cls('a'), cls('b'), cls('c')]);
      page().selectedClassIds.set(new Set(['b', 'c']));
      classesServiceMock.batchDelete.mockReturnValueOnce(new Subject());
      page().batchDelete();
      expect(classIds()).toEqual(['a', 'b', 'c']);
    });

    it('批次刪班失敗：勾的那幾班一直都在，並跳錯誤 toast', () => {
      accept();
      page().classes.set([cls('a'), cls('b'), cls('c')]);
      page().selectedClassIds.set(new Set(['b', 'c']));
      classesServiceMock.batchDelete.mockReturnValueOnce(
        throwError(() => ({ error: { error: '伺服器錯誤' } })),
      );
      page().batchDelete();
      expect(classIds()).toEqual(['a', 'b', 'c']);
      toastedError();
    });
  });

  describe('#2396 L4：開課班表單手機整頁', () => {
    const narrow = (matches: boolean) =>
      vi.stubGlobal('matchMedia', (q: string) => ({ matches, media: q }) as MediaQueryList);
    afterEach(() => vi.unstubAllGlobals());

    it('手機：新增班、編輯班改導到頁面路由，不開對話框', () => {
      narrow(true);
      const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
      const open = vi.spyOn(fixture.debugElement.injector.get(DialogService), 'open');
      (component as any).openCreateClassDialog('c-1');
      (component as any).openEditClassDialog({ id: 'k-1', courseId: 'c-1' });
      expect(navigate.mock.calls).toEqual([
        [['/admin/courses', 'c-1', 'classes', 'new']],
        [
          ['/admin/courses', 'c-1', 'classes', 'k-1', 'edit'],
          { state: { addSchedule: false, hasUpcomingSessions: false } },
        ],
      ]);
      expect(open).not.toHaveBeenCalled();
    });

    it('桌機：照舊開對話框', () => {
      narrow(false);
      const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
      const open = vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue(null);
      (component as any).openCreateClassDialog('c-1');
      expect(navigate).not.toHaveBeenCalled();
      expect(open).toHaveBeenCalled();
    });

    it('離開再回來：第一次載入還原展開中的課程', async () => {
      (component as any).toggleCourse('c-1');
      fixture.destroy();
      expect(TestBed.inject(CoursesFilterStateService).expandedCourseIds).toEqual(['c-1']);
      fixture = TestBed.createComponent(CoursesPage);
      component = fixture.componentInstance;
      fixture.componentRef.setInput('page', {
        label: '課程管理',
        relativePath: 'courses',
        absolutePath: '/admin/courses',
        role: undefined,
        icon: 'pi-users',
        showInMenu: true,
      });
      await fixture.whenStable();
      expect((component as any).isCourseCollapsed('c-1')).toBe(false);
      TestBed.inject(CoursesFilterStateService).expandedCourseIds = [];
    });
  });

  /** 課程管理重做（kb/wiki/specs/admin/academic/courses.md）：describe 名＝狀態 ID */
  describe('課程管理狀態（重做）', () => {
    type Page = Record<string, any>;
    const page = () => component as unknown as Page;
    const el = () => fixture.nativeElement as HTMLElement;
    const text = () => (el().textContent ?? '').replace(/\s+/g, ' ');
    const course = (id: string, o: Record<string, unknown> = {}) => ({
      id,
      orgId: 'o',
      campusId: 'campus-1',
      name: id,
      subjectId: 's-zh',
      subjectName: '國文',
      description: null,
      isActive: true,
      gradeLevels: [],
      createdAt: '',
      updatedAt: '',
      ...o,
    });
    const klass = (id: string, courseId: string, o: Record<string, unknown> = {}) =>
      ({
        id,
        courseId,
        campusId: 'campus-1',
        name: id,
        isActive: true,
        scheduleCount: 1,
        hasUpcomingSessions: true,
        upcomingCancelledCount: 0,
        upcomingUnassignedCount: 0,
        gradeLevels: [],
        ...o,
      }) as never;
    const loadCourses = (data: unknown[], total = data.length) => {
      coursesServiceMock.list.mockReturnValueOnce(
        of({ data, meta: { total, page: 1, pageSize: 20, totalPages: 1 }, summary: {} }),
      );
      page()['loadCourses']();
      if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
      fixture.detectChanges();
    };
    /** 權限在建元件之前就定（欄位初始化時讀），不能事後改欄位——那樣抓不到初始化寫錯 */
    const withPerms = async (perms: string[]) => {
      vi.spyOn(TestBed.inject(AuthService), 'hasPermission').mockImplementation((x) =>
        perms.includes(x),
      );
      fixture.destroy();
      fixture = TestBed.createComponent(CoursesPage);
      component = fixture.componentInstance;
      fixture.componentRef.setInput('page', {
        label: '課程管理',
        relativePath: 'courses',
        absolutePath: '/admin/courses',
        role: undefined,
        icon: 'pi-users',
        showInMenu: true,
      });
      await fixture.whenStable();
    };
    const lastCall = (mock: { mock: { calls: unknown[][] } }) =>
      mock.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    /** 最後一支列表請求（略過 A1 總數那支 pageSize=1） */
    const listCall = () =>
      (coursesServiceMock.list.mock.calls as unknown[][])
        .map((c) => c[0] as Record<string, unknown>)
        .filter((p) => p['pageSize'] !== 1)
        .at(-1)!;

    afterEach(() => {
      coursesServiceMock.list.mockImplementation(() => of({ data: [] }));
      classesServiceMock.list.mockImplementation(() => of({ data: [] }));
    });

    describe('K 排課接線', () => {
      const openSpy = () =>
        vi.spyOn(fixture.debugElement.injector.get(DialogService), 'open').mockReturnValue(null);
      const showClass = (o: Record<string, unknown>) => {
        loadCourses([course('c1')]);
        page()['classes'].set([klass('k', 'c1', o)]);
        page()['classesLoaded'].set(true);
        page()['expandedCourseIds'].set(new Set(['c1']));
        fixture.detectChanges();
      };
      afterEach(() => vi.unstubAllGlobals());

      it('K1 點「沒有時段 · 加時段」：開編輯班級，data.addSchedule＝true', () => {
        const open = openSpy();
        showClass({ scheduleCount: 0, schedules: [] });
        el().querySelector<HTMLButtonElement>('[data-part="add-schedule"]')!.click();
        expect(open).toHaveBeenCalledTimes(1);
        expect((open.mock.calls[0][1] as { data: { addSchedule: boolean } }).data.addSchedule).toBe(
          true,
        );
      });

      it('K1／K6 窄版：路由 state 帶 addSchedule 與 hasUpcomingSessions', () => {
        vi.stubGlobal('matchMedia', (q: string) => ({ matches: true, media: q }) as MediaQueryList);
        const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
        page()['openEditClassDialog'](klass('k', 'c1', { hasUpcomingSessions: true }), {
          addSchedule: true,
        });
        expect(navigate.mock.calls[0][1]).toEqual({
          state: { addSchedule: true, hasUpcomingSessions: true },
        });
      });

      it('K5 點「n 堂撞課」：到課表看這班', () => {
        const go = vi
          .spyOn(component as any, 'navigateToSessionsList')
          .mockImplementation(() => undefined);
        showClass({ upcomingTeacherConflictCount: 2 });
        el().querySelector<HTMLButtonElement>('[data-part="conflict"]')!.click();
        expect(go).toHaveBeenCalledWith(expect.objectContaining({ id: 'k' }));
      });

      it('K6 提醒的〔產生課堂〕打開的是重讀後那一份班級', () => {
        const open = openSpy();
        page()['openEditClassDialog'](klass('k', 'c1', { name: '舊' }));
        const data = (open.mock.calls[0][1] as { data: { onGenerate: (id: string) => void } }).data;
        page()['classes'].set([klass('k', 'c1', { name: '重讀後' })]);
        const gen = vi
          .spyOn(component as any, 'openGenerateDialog')
          .mockImplementation(() => undefined);
        data.onGenerate('k');
        expect(gen).toHaveBeenCalledWith(expect.objectContaining({ name: '重讀後' }));
      });

      it('存檔時把結束日改到過去：〔產生課堂〕不開、說已結束（#3413）', () => {
        const open = openSpy();
        const add = vi.spyOn(fixture.debugElement.injector.get(MessageService), 'add');
        page()['openGenerateDialog'](klass('k', 'c1', { endDate: '2020-01-01' }));
        expect(open).not.toHaveBeenCalled();
        expect(add).toHaveBeenCalledWith(
          expect.objectContaining({ detail: '班級已結束，不能再產生課堂' }),
        );
      });

      it('K16 課程停用：現有的班照樣開產生課堂（#3463）', () => {
        const open = openSpy();
        page()['openGenerateDialog'](klass('k', 'c1', { courseIsActive: false }));
        expect(open).toHaveBeenCalled();
      });
    });

    it('V1／V6 班級與課程請求都帶頂欄分校', () => {
      classesServiceMock.list.mockClear();
      coursesServiceMock.list.mockClear();
      page()['loadAll']();
      expect(lastCall(classesServiceMock.list)).toMatchObject({
        campusId: 'campus-1',
        pageSize: 0,
      });
      expect(listCall()).toMatchObject({ campusId: 'campus-1' });
    });

    it('V4 還沒有分校（清單沒到）：不發課程與班級請求，骨架、沒有新增課程', () => {
      refDataMock.campuses.set([]);
      refDataMock.campusesLoaded.set(false);
      classesServiceMock.list.mockClear();
      coursesServiceMock.list.mockClear();
      page()['loadAll']();
      fixture.detectChanges();
      expect(classesServiceMock.list).not.toHaveBeenCalled();
      expect(coursesServiceMock.list).not.toHaveBeenCalled();
      expect(page()['canCreateCourse']()).toBe(false);
    });

    it('V4 頂欄沒有分校：搜尋那條路（直接 loadCourses）也不發課程請求', () => {
      TestBed.inject(CampusContextService).select(null);
      refDataMock.campuses.set([]);
      coursesServiceMock.list.mockClear();
      page()['loadCourses']();
      expect(coursesServiceMock.list).not.toHaveBeenCalled();
    });

    it('已結束（isHistorical）看的是 SystemClockService 的台北今天，不是機器時鐘', () => {
      const clock = TestBed.inject(SystemClockService);
      const today = signal('2030-06-15');
      (clock as unknown as { todayTaipei: typeof today }).todayTaipei = today;
      const f = TestBed.createComponent(CoursesPage);
      const p = f.componentInstance as unknown as { isHistorical(c: unknown): boolean };
      expect(p.isHistorical({ endDate: '2030-06-14' })).toBe(true);
      expect(p.isHistorical({ endDate: '2030-06-15' })).toBe(false);
      today.set('2030-06-16');
      expect(p.isHistorical({ endDate: '2030-06-15' })).toBe(true);
      f.destroy();
    });

    it('V5 分校清單讀到、是空的（受限：沒有「跨分校」）：一句話、沒有新增課程、不說讀不到', async () => {
      await withPerms(['manage_courses']);
      refDataMock.campuses.set([]);
      fixture.detectChanges();
      expect(text()).toContain('你目前沒有可以管理的分校。請洽補習班的管理者把你加到分校。');
      expect(
        (el() as HTMLElement)
          .querySelector('[data-testid="empty-state-illustration"]')
          ?.getAttribute('src'),
      ).toBe('/illustrations/empty/no-building-256.png');
      expect(text()).not.toContain('沒有讀到分校清單');
      expect(page()['canCreateCourse']()).toBe(false);
      expect(text()).not.toContain('還沒有分校，課程要開在分校底下');
    });

    it('V5 有「跨分校」的人沒有分校＝機構還沒建：說原因、給「上一步：分校」', async () => {
      await withPerms(['manage_courses', 'all_campuses']);
      refDataMock.campuses.set([]);
      fixture.detectChanges();
      expect(text()).toContain('還沒有分校，課程要開在分校底下');
      expect(
        (el() as HTMLElement)
          .querySelector('[data-testid="empty-state-illustration"]')
          ?.getAttribute('src'),
      ).toBe('/illustrations/empty/no-building-256.png');
      expect(text()).not.toContain('請洽補習班的管理者');
      const prev = el().querySelector('[data-testid="empty-prev"]')!;
      expect(prev.textContent!.trim()).toBe('上一步：分校');
      expect(prev.getAttribute('href')).toBe('/admin/settings/campuses');
    });

    it('G4 分校清單讀不到：說讀不到、不說「沒有可以管理的分校」、沒有新增課程', () => {
      refDataMock.campuses.set([]);
      refDataMock.campusesFailed.set(true);
      fixture.detectChanges();
      expect(text()).toContain('沒有讀到分校清單，可能是連線問題');
      expect(text()).not.toContain('沒有可以管理的分校');
      expect(page()['canCreateCourse']()).toBe(false);
    });

    it('V1／V2 色面下一行「只顯示 {校} 的課程」；只有一間不寫「切換分校」', () => {
      fixture.detectChanges();
      const line = () =>
        el()
          .querySelector('[data-testid="campus-scope-line"]')
          ?.textContent?.replace(/\s+/g, ' ')
          .trim();
      expect(line()).toBe('只顯示 本校 的課程');
      refDataMock.campuses.set([
        { id: 'campus-1', name: '本校', isActive: true },
        { id: 'campus-2', name: '分校', isActive: true },
      ]);
      fixture.detectChanges();
      expect(line()).toBe('只顯示 本校 的課程 · 切換分校');
    });

    it('V4／G4 分校清單沒到或讀不到：沒有說明行', () => {
      refDataMock.campuses.set([]);
      refDataMock.campusesFailed.set(true);
      fixture.detectChanges();
      expect(el().querySelector('[data-testid="campus-scope-line"]')).toBeNull();
    });

    it('B6 分校讀到、頂欄有分校：可以新增課程', () => {
      expect(page()['canCreateCourse']()).toBe(true);
    });

    it('G1 課程讀不到：說讀不到、色面是頁名、不說「還沒有課程」', () => {
      coursesServiceMock.list.mockReturnValueOnce(throwError(() => new Error('x')));
      page()['loadCourses']();
      fixture.detectChanges();
      expect(text()).toContain('沒有讀到課程，可能是連線問題');
      expect(el().querySelector('h1')?.textContent?.trim()).toBe('課程管理');
      expect(text()).not.toContain('還沒有課程');
    });

    it('G2／A4／C4／D10 班級讀不到：一行讀不到、色面只寫課程數、不出需介入、班數空白', () => {
      loadCourses([course('c1')]);
      classesServiceMock.list.mockReturnValueOnce(throwError(() => new Error('x')));
      page()['loadClasses']();
      page()['expandedCourseIds'].set(new Set(['c1']));
      fixture.detectChanges();
      expect(text()).toContain('沒有讀到班級，可能是連線問題');
      expect(el().querySelector('h1')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('1 門課程。');
      expect(text()).not.toContain('需介入');
      expect(text()).not.toContain('個班');
      expect(text()).toContain('沒有讀到這門課的班。');
      expect(text()).not.toContain('還沒有班');
    });

    it('J1 沒有「課程管理」：不放〔新增課程〕，寫誰可以做（interaction-conventions 四-3）', async () => {
      await withPerms(['basic_operations']);
      loadCourses([]);
      // 分校已鎖定、可以建課程的情境——擋住它的只有權限
      expect(page()['canCreateCourse']()).toBe(true);
      const empty = el().querySelector('app-empty-state')!;
      expect(empty.querySelector('button')).toBeNull();
      expect(empty.querySelector('[data-testid="empty-who"]')!.textContent).toContain(
        '需要「課程管理」權限的管理員才能新增課程',
      );
    });

    it('J1 有「課程管理」：空狀態主鈕〔新增課程〕開的是同一個新增', async () => {
      await withPerms(['manage_courses']);
      loadCourses([]);
      const empty = el().querySelector('app-empty-state')!;
      expect(empty.querySelector('[data-testid="empty-who"]')).toBeNull();
      const btn = empty.querySelector('button');
      expect(btn?.textContent?.trim()).toBe('新增課程');
      const open = vi
        .spyOn(page() as { openCreateCourseDialog: () => void }, 'openCreateCourseDialog')
        .mockImplementation(() => {});
      btn!.click();
      expect(open).toHaveBeenCalledTimes(1);
    });

    it('A2／J1 這間分校沒有課程：色面「{校}還沒有課程。」、清單說原因（班開在課程底下）＋上一步', () => {
      loadCourses([]);
      expect(el().querySelector('h1')?.textContent?.trim()).toBe('本校還沒有課程。');
      expect(text()).toContain('還沒有課程，所以也還沒有班');
      expect(
        (el() as HTMLElement)
          .querySelector('[data-testid="empty-state-illustration"]')
          ?.getAttribute('src'),
      ).toBe('/illustrations/empty/no-classes-256.png');
      expect(text()).toContain('班開在課程底下');
      expect(el().querySelector('[data-testid="empty-prev"]')!.textContent!.trim()).toBe(
        '上一步：分校',
      );
      expect(text()).not.toContain('尚未建立');
    });

    it('A5／結果行 有篩選：色面照寫總數、結果行「顯示 n 門課程（共 N）」', () => {
      loadCourses([course('c1'), course('c2'), course('c3')]);
      page()['classesLoaded'].set(true);
      coursesServiceMock.list.mockReturnValueOnce(
        of({ data: [course('c1')], meta: { total: 1 }, summary: {} }),
      );
      coursesServiceMock.list.mockReturnValueOnce(of({ data: [], meta: { total: 3 } }));
      page()['selectedSubjectId'].set('s-zh');
      page()['loadCourses']();
      if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
      fixture.detectChanges();
      expect(el().querySelector('h1')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
        '3 門課程，0 個班開班中。',
      );
      expect(
        el().querySelector('[data-part="result"]')?.textContent?.replace(/\s+/g, ' '),
      ).toContain('顯示 1 門課程（共 3）');
    });

    it('B3／D6 狀態「全部」不送 isActive；停用的課照列', () => {
      coursesServiceMock.list.mockClear();
      loadCourses([course('c1'), course('c2', { isActive: false })]);
      // 服務層 undefined 就不帶 query（courses.service toListParams）
      expect(listCall()['isActive']).toBeUndefined();
      expect(
        page()
          ['courseGroups']()
          .map((g: any) => g.course.id),
      ).toEqual(['c1', 'c2']);
      page()['onStatusFilterChange'](false);
      expect(listCall()).toMatchObject({ isActive: false });
    });

    it('B3 狀態下拉沒有「需介入」', () => {
      expect(page()['statusOptions'].map((o: any) => o.label)).toEqual(['全部', '啟用', '停用']);
    });

    it('C2 只看需介入：課程請求只帶分校、不分頁；回來時原條件還在', () => {
      page()['selectedSubjectId'].set('s-zh');
      coursesServiceMock.list.mockClear();
      page()['onFilterIntervention']();
      expect(coursesServiceMock.list.mock.calls.map((c) => (c as unknown[])[0])).toContainEqual({
        campusId: 'campus-1',
        pageSize: 0,
      });
      page()['exitIntervention']();
      expect(listCall()).toMatchObject({ subjectId: 's-zh' });
    });

    it('C2 需介入的課全部展開；B1 只中班名的課展開、中課程名的不動', () => {
      coursesServiceMock.list.mockImplementation(() =>
        of({ data: [course('c1'), course('c2')], meta: { total: 2 }, summary: {} }),
      );
      page()['loadCourses']();
      page()['classes'].set([klass('a', 'c1', { scheduleCount: 0 }), klass('b', 'c2')]);
      page()['onFilterIntervention']();
      fixture.detectChanges();
      expect(page()['isCourseCollapsed']('c1')).toBe(false);

      page()['exitIntervention']();
      page()['expandedCourseIds'].set(new Set());
      page()['searchQuery'].set('b');
      fixture.detectChanges();
      expect(page()['isCourseCollapsed']('c2')).toBe(false);
      page()['searchQuery'].set('c1');
      page()['expandedCourseIds'].set(new Set());
      fixture.detectChanges();
      expect(page()['isCourseCollapsed']('c1')).toBe(true);
    });

    it('C5 C2 中最後一個處理完：自動回全部課程', () => {
      page()['classes'].set([klass('a', 'c1', { scheduleCount: 0 })]);
      page()['classesLoaded'].set(true);
      page()['onFilterIntervention']();
      fixture.detectChanges();
      expect(page()['attnOnly']()).toBe(true);
      page()['classes'].set([klass('a', 'c1')]);
      fixture.detectChanges();
      expect(page()['attnOnly']()).toBe(false);
    });

    it('D4／D10 停用的課：沒有〔新增班〕，選單有「啟用課程」、沒有新增班', () => {
      loadCourses([course('c1', { isActive: false })]);
      expect(el().querySelector('button[aria-label="在 c1 新增班"]')).toBeNull();
      vi.spyOn(page() as { isMobile: () => boolean }, 'isMobile').mockReturnValue(true);
      page()['openCourseMenu'](new Event('click'), course('c1', { isActive: false }), false, {
        toggle: vi.fn(),
      });
      const labels = page()
        ['courseActionMenuItems']()
        .map((i: any) => i.label);
      expect(labels).toContain('啟用課程');
      expect(labels).not.toContain('新增班');
    });

    // #3463：停用先抓預覽再開視窗；視窗自己送出，回 true 才重抓
    it('⋯ 停用課程：兩個選項的預覽都抓好才開視窗；回 true 重抓列表、關掉不重抓', () => {
      const closed = new Subject<unknown>();
      const open = vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue({ onClose: closed } as any);
      page()['toggleCourseActive'](course('c1'));
      expect(coursesServiceMock.deactivatePreview.mock.calls.slice(-2)).toEqual([
        ['c1', { mode: 'keep_classes', endDates: [] }],
        ['c1', { mode: 'end_classes' }],
      ]);
      expect(open.mock.calls[0][0]).toBe(DeactivateCourseDialogComponent);
      coursesServiceMock.list.mockClear();
      closed.next(undefined);
      expect(coursesServiceMock.list).not.toHaveBeenCalled();
      closed.next(true);
      expect(coursesServiceMock.list).toHaveBeenCalled();
    });

    it('⋯ 停用課程：第一個預覽沒回來之前不送第二個（兩個都要鎖同一門課，班多時會 409）', () => {
      const open = vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue({ onClose: of(undefined) } as any);
      const data = { openClasses: [], classes: [], elsewhereMeals: [] };
      const keep = new Subject<unknown>();
      coursesServiceMock.deactivatePreview.mockClear();
      coursesServiceMock.deactivatePreview.mockReturnValueOnce(keep);
      page()['toggleCourseActive'](course('c1'));
      expect(coursesServiceMock.deactivatePreview).toHaveBeenCalledTimes(1);
      expect(open).not.toHaveBeenCalled();
      keep.next({ data });
      keep.complete();
      expect(coursesServiceMock.deactivatePreview).toHaveBeenCalledTimes(2);
      expect(open).toHaveBeenCalledTimes(1);
    });

    it('⋯ 停用課程：「班也一起停用」算不出來照樣開窗，原因帶進去；名單讀不到就不開、說原因', () => {
      const open = vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue({ onClose: of(undefined) } as any);
      const add = vi.spyOn(fixture.debugElement.injector.get(MessageService), 'add');
      const fail = (error: string) => throwError(() => ({ error: { error } }));
      coursesServiceMock.deactivatePreview.mockImplementation((_id: string, choice: any) =>
        choice.mode === 'end_classes' ? fail('太多班') : of({ data: { openClasses: [] } }),
      );
      page()['toggleCourseActive'](course('c1'));
      expect((open.mock.calls[0][1] as any).data.end).toEqual({ error: '太多班' });

      open.mockClear();
      coursesServiceMock.deactivatePreview.mockImplementation(() => fail('課程已經停用了'));
      page()['toggleCourseActive'](course('c1'));
      expect(open).not.toHaveBeenCalled();
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ detail: '課程已經停用了' }));
      coursesServiceMock.deactivatePreview
        .mockReset()
        .mockReturnValue(of({ data: { openClasses: [], classes: [], elsewhereMeals: [] } }));
    });

    it('⋯ 啟用課程：不開對話框，直接打 isActive: true', () => {
      const open = vi.spyOn(fixture.debugElement.injector.get(DialogService), 'open');
      const add = vi.spyOn(fixture.debugElement.injector.get(MessageService), 'add');
      coursesServiceMock.update.mockClear();
      page()['toggleCourseActive'](course('c2', { isActive: false }));
      expect(open).not.toHaveBeenCalled();
      expect((coursesServiceMock.update.mock.calls as unknown[][]).map((c) => c[1])).toEqual([
        { isActive: true },
      ]);
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ detail: '已啟用「c2」。班的結束日與狀態沒有變' }),
      );
    });

    it('D13 已結束的班 ⋯ 只有班級詳情、課堂管理', () => {
      page()['openActionMenu'](new Event('click'), klass('a', 'c1', { endDate: '2020-01-01' }), {
        toggle: vi.fn(),
      });
      expect(
        page()
          ['classActionMenuItems']()
          .map((i: any) => i.label),
      ).toEqual(['班級詳情', '課堂管理']);
    });

    it('E 選單 產生課堂不能按的原因：班停用＞沒有時段；課程停用照樣能排（#3463）', () => {
      const reason = (o: Record<string, unknown>) => {
        page()['openActionMenu'](new Event('click'), klass('a', 'c1', o), { toggle: vi.fn() });
        const item = page()['classActionMenuItems']()[3];
        return item.disabled ? item.label : null;
      };
      expect(reason({})).toBeNull();
      expect(reason({ isActive: false })).toBe('班級沒有開班，不能產生');
      expect(reason({ scheduleCount: 0 })).toBe('還沒有上課時段，不能產生');
      expect(reason({ courseIsActive: false })).toBeNull();
    });

    it('E 選單 課程停用著：停用的班不能恢復開班、寫原因；開著的班照樣能停用（#3463）', () => {
      const item = (o: Record<string, unknown>) => {
        page()['openActionMenu'](new Event('click'), klass('a', 'c1', o), { toggle: vi.fn() });
        return page()
          ['classActionMenuItems']()
          .find((i: any) => /恢復開班|停用班級/.test(i.label ?? ''));
      };
      expect(item({ isActive: false, courseIsActive: false })).toMatchObject({
        label: '課程已停用，先啟用課程才能恢復開班',
        disabled: true,
      });
      expect(item({ isActive: false, courseIsActive: true })).toMatchObject({
        label: '恢復開班',
        disabled: false,
      });
      expect(item({ isActive: true, courseIsActive: false })).toMatchObject({
        label: '停用班級',
        disabled: false,
      });
    });

    it('F1a 新增課程：對話框拿到頂欄那一間（不是清單第一間）', () => {
      refDataMock.campuses.set([
        { id: 'campus-1', name: '本校', isActive: true },
        { id: 'campus-2', name: '分校', isActive: true },
      ]);
      TestBed.inject(CampusContextService).select('campus-2');
      // 頁面自己 provide DialogService（不是 TestBed 那個）
      const open = vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue(null as never);
      page()['openCreateCourseDialog']();
      expect((open.mock.calls[0][1] as any).data.lockedCampus).toMatchObject({ id: 'campus-2' });
    });

    it('G5 科目讀不到：新增課程表單拿到 subjectsFailed', () => {
      refDataMock.subjectsFailed.set(true);
      const open = vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue(null as never);
      page()['openCreateCourseDialog']();
      expect((open.mock.calls[0][1] as any).data.subjectsFailed).toBe(true);
      refDataMock.subjectsFailed.set(false);
    });

    it('G3 已結束的班讀不到：說讀不到、含歷史班級保持勾著', () => {
      classesServiceMock.list.mockReturnValueOnce(throwError(() => new Error('x')));
      page()['onToggleHistorical'](true);
      fixture.detectChanges();
      expect(text()).toContain('沒有讀到已結束的班，可能是連線問題');
      expect(page()['showHistorical']()).toBe(true);
    });
  });

  // #3204 手機減法：手機沒有貼底欄，動作收進 ⋯；桌機照舊
  describe('手機減法（#3204）', () => {
    it('手機沒有底部主動作，⋯ 裡是新增課程、批次處理、操作紀錄；桌機照舊', () => {
      fixture.detectChanges();
      const root = fixture.nativeElement as HTMLElement;
      expect(root.querySelector('.page-actions__dock')).toBeNull();
      const more = root.querySelector('[data-testid="courses-page-menu-mobile"]')!;
      expect(more.classList).toContain('min-[640.02px]:hidden');
      expect(more.querySelector('button')!.getAttribute('aria-label')).toBe('更多動作');
      const items = component['mobileMenuItems']() as { label: string }[];
      expect(items.map((i) => i.label)).toEqual(['新增課程', '批次處理', '操作紀錄']);
      expect(root.querySelector('.page-actions__header-primary')?.textContent).toContain(
        '新增課程',
      );
      expect(root.querySelector('app-audit-log-button')!.classList).toContain(
        'max-[640.02px]:[&_button]:hidden',
      );
    });

    // 日常頁沒有「全部分校」（頂欄退回某一間），鎖不到分校只剩這三種
    it('分校清單沒讀完、讀不到、一間都沒有：⋯ 裡不出現新增課程，其他兩項照留', () => {
      const labels = () => component['mobileMenuItems']().map((i) => i.label);
      expect(labels()).toEqual(['新增課程', '批次處理', '操作紀錄']);

      refDataMock.campusesLoaded.set(false);
      expect(labels()).toEqual(['批次處理', '操作紀錄']);
      refDataMock.campusesLoaded.set(true);

      refDataMock.campusesFailed.set(true);
      expect(labels()).toEqual(['批次處理', '操作紀錄']);
      refDataMock.campusesFailed.set(false);
      expect(labels()).toEqual(['新增課程', '批次處理', '操作紀錄']);

      refDataMock.campuses.set([]);
      expect(labels()).toEqual(['批次處理', '操作紀錄']);
    });
  });

  it('沒有權限看操作紀錄：工具列沒有那顆鈕，⋯ 裡也沒有（#3394）', () => {
    TestBed.inject(AuthService)['_permissions'].set([]);
    const f = TestBed.createComponent(CoursesPage);
    f.componentRef.setInput('page', { label: 'Test', relativePath: '', absolutePath: '' });
    f.detectChanges();
    expect((f.nativeElement as HTMLElement).querySelector('[data-testid="audit-log-button"]')).toBe(
      null,
    );
    const items = (f.componentInstance as any).mobileMenuItems() as { label?: string }[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.map((i) => i.label)).not.toContain('操作紀錄');
    f.destroy();
  });
});
