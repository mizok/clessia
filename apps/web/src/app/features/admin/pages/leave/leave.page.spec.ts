import { AuthService } from '@core/auth.service';
import { NEVER, Subject, of, throwError } from 'rxjs';
import { provideRouter } from '@angular/router';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { MessageService } from 'primeng/api';
import {
  ConfirmDialogComponent,
  type ConfirmDialogData,
} from '@shared/components/confirm-dialog/confirm-dialog.component';
import { DialogService } from 'primeng/dynamicdialog';
import type { Campus } from '@core/campuses.service';
import type { LeaveListItem, LeaveRequest } from '@core/leave.service';
import { LeaveService } from '@core/leave.service';
import { CampusContextService } from '@core/campus-context.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { StudentsService } from '@core/students.service';
import { CoursesService } from '@core/courses.service';
import { ClassesService } from '@core/classes.service';
import { SystemClockService } from '@core/system-clock.service';
import { LeavePage, impactLine } from './leave.page';
import { LeaveBatchDialogComponent } from './leave-batch-dialog/leave-batch-dialog.component';
import {
  LEAVE_DIALOG_CONTENT_STYLE,
  LeaveFormDialogComponent,
} from '@shared/components/leave-form-dialog/leave-form-dialog.component';
import { AuditLogDialogComponent } from '@shared/components/audit-log-dialog/audit-log-dialog.component';
import { accessibleName, studentInput } from '../../../../../testing/accessible-name';
import {
  STUDENT_SEARCH_FAILED,
  failStudentSearch,
} from '../../../../../testing/fail-student-search';

type LeavePageResponse = {
  data: LeaveRequest[];
  meta: { total: number; page: number; pageSize: number; totalPages: number };
};

describe('LeavePage', () => {
  let permissions: string[];
  const leaveServiceMock = {
    list: vi.fn((_params?: unknown) =>
      of({
        data: [] as LeaveRequest[],
        meta: { total: 0, page: 1, pageSize: 20, totalPages: 0 },
      }),
    ),
    delete: vi.fn(() => of(void 0)),
    // #1100 #33：取消前的影響預覽
    impact: vi.fn((_id?: string, _mode?: string) =>
      of({ data: { clearCount: 2, restoreCount: 1, presentCount: 0 } }),
    ),
  };
  const studentsServiceMock = { list: vi.fn() };
  // #1100 #31：課程／開課班篩選的選項
  const coursesServiceMock = {
    list: vi.fn(() => of({ data: [{ id: 'course-1', name: '國中數學' }], meta: {} })),
  };
  const classesServiceMock = {
    list: vi.fn((_params?: unknown) =>
      of({ data: [{ id: 'class-1', name: '數學 A 班' }], meta: {} }),
    ),
  };
  const referenceDataServiceMock = {
    campuses: signal<Campus[]>([]),
    loadCampuses: vi.fn(),
  };
  const messageService = new MessageService();
  const dialogServiceMock = {
    open: vi.fn(),
  };
  /** 確認對話框（ConfirmDialog）各開一次的 header／data，與「按下」：true 主鈕、false 次要鈕、undefined ✕ */
  let confirms: Array<{ header: string; data: ConfirmDialogData; close: (r?: boolean) => void }>;
  const message = (i = 0) => confirms[i]!.data.message;

  let component: LeavePage;
  let fixture: ComponentFixture<LeavePage>;

  const activeRecord: LeaveListItem = {
    id: 'leave-1',
    orgId: 'org-1',
    studentId: 'student-1',
    studentName: '劉靖雯',
    startDate: '2000-01-01',
    endDate: '2999-12-31',
    startTime: null,
    endTime: null,
    reason: null,
    submittedBy: 'user-1',
    submittedByRole: 'admin',
    submittedByName: '管理員',
    createdAt: '2026-04-02T00:00:00Z',
    studentGrade: null,
    coveredSessions: [],
  };

  beforeEach(async () => {
    // 頂欄分校記在 localStorage —— 不清的話上一條選的分校會漏到下一條
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
    vi.useFakeTimers();
    leaveServiceMock.list.mockClear();
    leaveServiceMock.delete.mockClear();
    referenceDataServiceMock.loadCampuses.mockClear();
    vi.restoreAllMocks();
    dialogServiceMock.open.mockReset();
    confirms = [];
    dialogServiceMock.open.mockImplementation(
      (cmp: unknown, cfg: { header: string; data: ConfirmDialogData }) => {
        if (cmp !== ConfirmDialogComponent) return undefined;
        const onClose = new Subject<boolean | undefined>();
        confirms.push({ ...cfg, close: (r) => onClose.next(r) });
        return { onClose };
      },
    );

    permissions = ['view_reports'];
    await TestBed.configureTestingModule({
      imports: [LeavePage],
      providers: [
        // 真的 AuthService 一建構就讀登入狀態，假時鐘下 whenStable 等不到
        {
          provide: AuthService,
          useValue: { hasPermission: (p: string) => permissions.includes(p) },
        },
        provideRouter([]),
        { provide: StudentsService, useValue: studentsServiceMock },
        { provide: CoursesService, useValue: coursesServiceMock },
        { provide: ClassesService, useValue: classesServiceMock },
        { provide: LeaveService, useValue: leaveServiceMock },
        { provide: ReferenceDataService, useValue: referenceDataServiceMock },
        // **這個替身不是為了控制日期，是為了不要把真的 setInterval 拉進來。**
        // `SystemClockService` 的 constructor 會起兩個 interval（每秒 tick、
        // 每 5 分鐘 resync），而這個檔案用 `vi.useFakeTimers()` + `runAllTimers()` ——
        // 真的服務進來的話 `runAllTimers()` 會永遠有下一個 timer 可跑，
        // 測試以「Aborting after running 10000 timers」失敗。
        // 固定日期同時讓 `leaveState` 的斷言不依賴牆上時鐘。
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-04-10' } },
      ],
    })
      .overrideComponent(LeavePage, {
        set: {
          providers: [
            { provide: MessageService, useValue: messageService },
            { provide: DialogService, useValue: dialogServiceMock },
          ],
        },
      })
      .compileComponents();

    fixture = TestBed.createComponent(LeavePage);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('page', { label: '學生請假紀錄' });
    vi.spyOn(messageService, 'add');
    fixture.detectChanges();
    await fixture.whenStable();
  });

  // #2468：學生欄的可及名稱要落在真正的 input 上（placeholder 不算名稱）
  it('#2468：學生搜尋念得出名稱（全部分頁）', () => {
    component['setTab']('all');
    fixture.detectChanges();
    expect(accessibleName(studentInput(fixture.nativeElement))).toBe('篩選學生');
  });

  it('搜尋學生沒搜成：欄位下方寫出原因（#3734）', async () => {
    component['setTab']('all');
    fixture.detectChanges();
    expect(await failStudentSearch(fixture)).toBe(STUDENT_SEARCH_FAILED);
    // 清除篩選：打的字沒了，原因也要跟著收
    fixture.componentInstance['clearFilters']();
    fixture.detectChanges();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-part="student-search-error"]'),
    ).toBeNull();
  });

  it('日常頁：頂欄沒有「全部分校」（#1607）', () => {
    const ctx = TestBed.inject(CampusContextService);
    expect(ctx.inUse()).toBe(true);
    expect(ctx.allowAll()).toBe(false);
  });

  // #3114：色面寫這頁在看哪個分校（一個出口 app-campus-scope-line）
  it('#3114：色面副行寫「只顯示 景美分校 的請假 · 切換分校」', () => {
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
    expect(scopeLine()).toBe('只顯示 景美分校 的請假 · 切換分校');
    // c3114-cleanup：分校清單與頂欄選擇不漏到下一條（localStorage 跨測試留著）
    TestBed.inject(ReferenceDataService).campuses.set([] as never);
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
  });

  it('分校跟頂欄走：頂欄換分校回第一頁、帶 campusId 重查（#1138）', () => {
    leaveServiceMock.list.mockClear();

    TestBed.inject(CampusContextService).select('campus-1');
    fixture.detectChanges();

    const calls = (leaveServiceMock.list.mock.calls as unknown as [Record<string, unknown>][])
      .map(([q]) => q)
      .filter((q) => q['page'] !== undefined);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(expect.objectContaining({ campusId: 'campus-1', page: 1 }));
  });

  it('#2692 頂欄換分校：色面句的今天幾位跟清單同一個分校（不停在換之前的範圍）', () => {
    const today = (campusId: unknown): LeaveRequest[] =>
      (campusId === 'campus-1' ? ['s1', 's2'] : ['s1', 's2', 's3']).map(
        (studentId) => ({ studentId }) as LeaveRequest,
      );
    vi.spyOn(leaveServiceMock, 'list').mockImplementation((params?: unknown) => {
      const q = (params ?? {}) as Record<string, unknown>;
      const data = q['coverDate'] ? today(q['campusId']) : [];
      return of({ data, meta: { total: data.length, page: 1, pageSize: 20, totalPages: 1 } });
    });
    component.ngOnInit();
    expect(component['headline']()?.today).toBe('今天 3 位請假，');

    TestBed.inject(CampusContextService).select('campus-1');
    fixture.detectChanges();

    expect(component['headline']()?.today).toBe('今天 2 位請假，');
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  // #1100 #32：工具列的「批次請假」
  it('批次請假：開對話框帶頂欄分校；建了幾張就重抓並提示，沒建就不動', () => {
    const add = vi.spyOn(messageService, 'add');
    dialogServiceMock.open.mockReturnValueOnce({ onClose: of({ created: 3 }) });
    leaveServiceMock.list.mockClear();
    component['openBatchDialog']();
    expect(dialogServiceMock.open).toHaveBeenCalledWith(
      LeaveBatchDialogComponent,
      expect.objectContaining({ data: { campusId: null } }),
    );
    expect(leaveServiceMock.list).toHaveBeenCalled();
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ detail: '已幫 3 位學生請假' }));

    dialogServiceMock.open.mockReturnValueOnce({ onClose: of(null) });
    leaveServiceMock.list.mockClear();
    component['openBatchDialog']();
    expect(leaveServiceMock.list).not.toHaveBeenCalled();
  });

  // #1100 #31 二讀
  it('初次載入就抓課程與開課班的選項', () => {
    // 停用的課程也列、標出來：底下的班可能還在上（#3463）
    expect(coursesServiceMock.list).toHaveBeenCalledWith({ pageSize: 0 });
    component['courses'].set([
      { id: 'c1', name: '國中數學', isActive: true },
      { id: 'c2', name: '國中理化', isActive: false },
    ] as never);
    expect(component['courseOptions']().map((o) => o.label)).toEqual([
      '全部課程',
      '國中數學',
      '國中理化（停用）',
    ]);
    expect(classesServiceMock.list).toHaveBeenCalledWith(
      expect.objectContaining({ isActive: true }),
    );
  });

  it('頂欄換分校：已選的班清掉、班清單帶新分校重抓', () => {
    component['tab'].set('all');
    component['onClassChange']('class-1');
    classesServiceMock.list.mockClear();
    leaveServiceMock.list.mockClear();

    TestBed.inject(CampusContextService).select('campus-1');
    fixture.detectChanges();

    expect(component['classId']()).toBeNull();
    expect(classesServiceMock.list).toHaveBeenCalledWith(
      expect.objectContaining({ campusId: 'campus-1' }),
    );
    const calls = leaveServiceMock.list.mock.calls as unknown as [Record<string, unknown>][];
    expect(calls.at(-1)![0]['classId']).toBeUndefined();
  });

  /**
   * 基準日固定成 `2026-04-10`（來自上面的 `SystemClockService` 替身）——
   * **在這之前 `leaveState` 讀的是牆上時鐘，所以它只在某些日子是綠的**，
   * 而且沒有任何一條測試蓋到它的三個分支。
   */
  describe('leaveState 的三個分支（基準日 2026-04-10）', () => {
    const state = (startDate: string, endDate: string) =>
      (
        component as unknown as {
          leaveState: (r: { startDate: string; endDate: string }) => string;
        }
      ).leaveState({ startDate, endDate });

    it('開始日在今天之後 → future', () => {
      expect(state('2026-04-11', '2026-04-12')).toBe('future');
    });

    it('今天開始的假是 active，不是 future —— 邊界用 > 不是 >=', () => {
      expect(state('2026-04-10', '2026-04-12')).toBe('active');
    });

    it('今天結束的假還算 active —— 當天請假當天仍然有效', () => {
      expect(state('2026-04-08', '2026-04-10')).toBe('active');
    });

    it('昨天結束的假是 past', () => {
      expect(state('2026-04-08', '2026-04-09')).toBe('past');
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('進行中假期按次要鈕「完全刪除」才開第二窗；✕ 關掉什麼都不做', () => {
    component['confirmDelete'](activeRecord);
    expect(confirms).toHaveLength(1);
    expect(confirms[0]!.header).toBe('取消進行中假期');

    confirms[0]!.close(undefined);
    expect(confirms).toHaveLength(1);
    expect(leaveServiceMock.delete).not.toHaveBeenCalled();

    component['confirmDelete'](activeRecord);
    confirms[1]!.close(false);
    expect(confirms).toHaveLength(3);
    expect(confirms[2]!.header).toBe('完全刪除請假紀錄');
    expect(confirms[2]!.data.acceptLabel).toBe('確認完全刪除');
    expect(leaveServiceMock.delete).not.toHaveBeenCalled();
  });

  it('進行中假期按主鈕：以 truncate 呼叫刪除 API', () => {
    component['confirmDelete'](activeRecord);
    confirms[0]!.close(true);
    expect(leaveServiceMock.delete).toHaveBeenCalledWith(activeRecord.id, 'truncate');
  });

  // R11（擁有者 12-24）：刪的人自己有財務權限時 API 才帶 brokenStreaks
  it('刪假拆掉了已處理的連續請假段：成功提示之外再當場提示一則 warn', () => {
    const add = vi.spyOn(messageService, 'add');
    leaveServiceMock.delete.mockReturnValueOnce(
      of({ brokenStreaks: [{ firstDay: '2026-12-28', lastDay: '2026-12-30' }] }) as never,
    );
    component['confirmDelete'](activeRecord);
    confirms[0]!.close(true);
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ severity: 'warn', summary: '連續請假不成立了' }),
    );
    add.mockRestore();
  });

  it('刪假沒有拆掉段：不出 warn', () => {
    const add = vi.spyOn(messageService, 'add');
    component['confirmDelete'](activeRecord);
    confirms[0]!.close(true);
    expect(add).not.toHaveBeenCalledWith(expect.objectContaining({ severity: 'warn' }));
    add.mockRestore();
  });

  it('確認完全刪除後會以 full 模式呼叫刪除 API', () => {
    component['confirmDelete'](activeRecord);
    confirms[0]!.close(false);
    confirms[1]!.close(true);

    expect(leaveServiceMock.delete).toHaveBeenCalledWith(activeRecord.id, 'full');
  });

  it('opens audit log dialog for leave records', () => {
    component['openAuditLog']();

    // 同 attendance.page.spec：`showHeader: false` 讓 `header` 永遠不渲染（#448）
    expect(dialogServiceMock.open).toHaveBeenCalledWith(AuditLogDialogComponent, {
      width: '520px',
      modal: true,
      showHeader: false,
      appendTo: 'body',
      data: {
        resourceTypes: ['leave'],
      },
    });
  });

  it('#1005 編輯：以該筆資料開表單；儲存後提示並重新載入列表', () => {
    const onClose = { subscribe: (fn: (v: unknown) => void) => fn({ ...activeRecord }) };
    dialogServiceMock.open.mockReturnValue({ onClose });
    const listCalls = leaveServiceMock.list.mock.calls.length;

    (component as any).openEditDialog(activeRecord);

    expect(dialogServiceMock.open).toHaveBeenCalledWith(
      LeaveFormDialogComponent,
      expect.objectContaining({ data: { leave: activeRecord, pickSessions: true } }),
    );
    // 重載列表一支＋重取兩個分頁張數與今天進行中的假三支
    expect(leaveServiceMock.list.mock.calls.length).toBe(listCalls + 4);
  });

  // 動作列 sticky 會扣掉 .p-dialog-content 的底部 padding（浮在離底 20px、底下露內容）：
  // 管理端兩個入口都要把 padding 交給動作列（#1768）
  it('新增／編輯請假的彈窗都帶 LEAVE_DIALOG_CONTENT_STYLE', () => {
    dialogServiceMock.open.mockReturnValue({ onClose: { subscribe: () => undefined } });
    (component as any).openCreateDialog();
    (component as any).openEditDialog(activeRecord);
    for (const call of dialogServiceMock.open.mock.calls.filter(
      (c: unknown[]) => c[0] === LeaveFormDialogComponent,
    )) {
      expect(call[1].contentStyle).toBe(LEAVE_DIALOG_CONTENT_STYLE);
      expect(call[1].appendTo).toBeDefined(); // 掛 overlay 容器，max-height 才吃得到
    }
    expect(dialogServiceMock.open).toHaveBeenCalledTimes(2);
  });

  describe('A6 版（#1314 LV1／LV3）', () => {
    const rec = (over: Partial<LeaveListItem>): LeaveListItem => ({
      ...activeRecord,
      id: 'r-' + Math.random().toString(36).slice(2, 7),
      startDate: '2026-04-10',
      endDate: '2026-04-10',
      ...over,
    });
    const respond = (data: LeaveListItem[], total = data.length) =>
      leaveServiceMock.list.mockReturnValue(
        of({ data, meta: { total, page: 1, pageSize: 20, totalPages: Math.ceil(total / 20) } }),
      );
    const calls = () => leaveServiceMock.list.mock.calls as unknown as [Record<string, unknown>][];
    const q = (id: string) =>
      (fixture.nativeElement as HTMLElement).querySelector(
        `[data-testid="${id}"]`,
      ) as HTMLElement | null;
    const qa = (id: string) => [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
        `[data-testid="${id}"]`,
      ),
    ];

    it('預設是待處理：endFrom＝台北今天、依開始日由早到晚', () => {
      leaveServiceMock.list.mockClear();
      component['loadRecords']();

      expect(calls()[0][0]).toEqual(
        expect.objectContaining({ endFrom: '2026-04-10', order: 'start_asc', pageSize: 20 }),
      );
    });

    it('載入時另取三個數字：待處理張數、全部張數、今天進行中的假', async () => {
      leaveServiceMock.list.mockClear();
      component.ngOnInit();

      const params = calls().map((c) => c[0]);
      expect(params).toContainEqual(
        expect.objectContaining({ endFrom: '2026-04-10', pageSize: 1 }),
      );
      expect(params.some((p) => p['pageSize'] === 1 && p['endFrom'] === undefined)).toBe(true);
      expect(params).toContainEqual(expect.objectContaining({ coverDate: '2026-04-10' }));
    });

    // #2962 第 8 列：「全部 N」跟清單「共 N 筆」同一組篩選、同一次回應
    describe('「全部 N」吃篩選', () => {
      const tabAll = () => q('tab-all')!.textContent!.replace(/\s+/g, ' ').trim();

      it('全部分頁選了課程：分頁數字＝清單回應的 total；另取的張數也帶同一組篩選', async () => {
        component['setTab']('all');
        vi.runAllTimers();
        respond([rec({ id: 'a' }), rec({ id: 'b' })], 2);
        leaveServiceMock.list.mockClear();
        component['courseId'].set('course-1');
        component['onFilterChange']();
        vi.runAllTimers();
        fixture.detectChanges();
        expect(tabAll()).toBe('全部 2');

        leaveServiceMock.list.mockClear();
        component['loadCounts']();
        const countCall = calls()
          .map((c) => c[0])
          .find((p) => p['pageSize'] === 1 && p['endFrom'] === undefined);
        expect(countCall).toEqual(expect.objectContaining({ courseId: 'course-1' }));
      });

      it('待處理分頁的清單 total 跟計數不同：「全部 N」仍是計數值，不被待處理的 total 蓋掉', () => {
        respond([], 9);
        component['loadCounts']();
        fixture.detectChanges();
        expect(tabAll()).toBe('全部 9');

        respond([rec({ id: 'a' })], 3);
        component['loadRecords']();
        vi.runAllTimers();
        fixture.detectChanges();
        expect(tabAll()).toBe('全部 9');
      });

      it('篩選換了、新回應回來前：不顯示舊的數字', () => {
        component['setTab']('all');
        vi.runAllTimers();
        respond([rec({ id: 'a' })], 7);
        component['onFilterChange']();
        vi.runAllTimers();
        fixture.detectChanges();
        expect(tabAll()).toBe('全部 7');

        leaveServiceMock.list.mockReturnValue(NEVER);
        component['classId'].set('class-1');
        component['onFilterChange']();
        vi.runAllTimers();
        fixture.detectChanges();
        expect(tabAll()).toBe('全部');
      });
    });

    it('切到「全部」：不帶 endFrom，依開始日由新到舊，並回到第一頁', () => {
      component['currentPage'].set(3);
      leaveServiceMock.list.mockClear();

      component['setTab']('all');

      expect(calls()[0][0]).toEqual(expect.objectContaining({ order: 'start_desc', page: 1 }));
      expect(calls()[0][0]['endFrom']).toBeUndefined();
    });

    it('待處理依今天／明天／之後分章；進行中的跨日假歸今天', () => {
      respond([
        rec({ id: 'a', startDate: '2026-04-08', endDate: '2026-04-12' }),
        rec({ id: 'b', startDate: '2026-04-10' }),
        rec({ id: 'c', startDate: '2026-04-11', endDate: '2026-04-11' }),
        rec({ id: 'd', startDate: '2026-04-15', endDate: '2026-04-15' }),
      ]);
      component['loadRecords']();
      fixture.detectChanges();

      const chapters = component['chapters']();
      expect(chapters.map((g) => g.name)).toEqual(['今天', '明天', '4/15']);
      expect(chapters[0].rows.map((r) => r.id)).toEqual(['a', 'b']);
      expect(qa('chapter')).toHaveLength(3);
    });

    // #1698：A6 leave.html 在 ≤860 覆寫 `.chap`＝橫排、章名 28px（listRow）
    it('章頭用 listRow：手機章名 28px', () => {
      respond([rec({ id: 'a', startDate: '2026-04-10' })]);
      component['loadRecords']();
      fixture.detectChanges();

      const name = (fixture.nativeElement as HTMLElement).querySelector('.chapter-head__name');
      expect(name?.classList).toContain('text-3xl');
      // #1715：A6 `.chap` 手機上內距 24px；#1314 11-05 起內距放在章本身（稿的 .chap 自己帶 padding），每章都有下框
      const chapter = name!.closest('[data-testid="chapter"]')!;
      expect(chapter.classList).toContain('pt-6');
      expect(chapter.classList).toContain('wide:py-8');
      expect(chapter.classList).not.toContain('last:border-b-0');
    });

    it('全部分頁依開始日分章，不把進行中的歸到今天', () => {
      component['tab'].set('all');
      respond([rec({ id: 'a', startDate: '2026-04-08', endDate: '2026-04-12' })]);
      component['loadRecords']();

      expect(component['chapters']().map((g) => g.name)).toEqual(['4/8']);
    });

    it('補請：建立日（台北）晚於開始日才標', () => {
      const late = rec({ startDate: '2026-04-08', createdAt: '2026-04-09T02:00:00Z' });
      const onTime = rec({ startDate: '2026-04-10', createdAt: '2026-04-09T02:00:00Z' });
      // UTC 16:30 已是台北隔天 00:30：開始日 4/9、建立在台北 4/10 → 補請
      const taipeiNext = rec({ startDate: '2026-04-09', createdAt: '2026-04-09T16:30:00Z' });

      expect(component['isLate'](late)).toBe(true);
      expect(component['isLate'](onTime)).toBe(false);
      expect(component['isLate'](taipeiNext)).toBe(true);
    });

    it('列：沒寫原因就寫「沒寫原因」；跨日寫天數；補請標記出現', () => {
      respond([
        rec({
          reason: null,
          startDate: '2026-04-10',
          endDate: '2026-04-12',
          createdAt: '2026-04-11T02:00:00Z',
        }),
      ]);
      component['loadRecords']();
      fixture.detectChanges();

      expect(q('reason')!.textContent).toContain('沒寫原因');
      expect(q('days')!.textContent).toContain('3 天');
      expect(q('range')!.textContent).toContain('4/10–4/12');
      expect(q('late')).not.toBeNull();
    });

    it('LV2：年級寫在名字後；蓋到的堂一堂一行取代日期範圍；展開那句寫幾堂', () => {
      respond([
        rec({
          studentGrade: 'J2',
          startDate: '2026-04-10',
          endDate: '2026-04-12',
          coveredSessions: [
            {
              id: 's1',
              date: '2026-04-10',
              startTime: '14:00',
              endTime: '15:00',
              className: '國二數學',
            },
            {
              id: 's2',
              date: '2026-04-11',
              startTime: '09:00',
              endTime: '10:00',
              className: '國二英文',
            },
          ],
        }),
        rec({ id: 'none', startDate: '2026-04-10', endDate: '2026-04-10' }),
      ]);
      component['loadRecords']();
      fixture.detectChanges();

      expect(q('grade')!.textContent!.trim()).toBe('國二');
      expect(q('sessions')!.textContent).toContain('4/10 14:00 國二數學');
      expect(q('sessions')!.textContent).toContain('4/11 09:00 國二英文');
      expect(qa('note').map((n) => n.textContent!.trim())).toEqual([
        '4/10–4/12 · 2 堂課標成請假',
        '4/10（五） · 這段時間沒有他的課',
      ]);
      // 一堂都沒蓋到：退回日期範圍（A6 沒畫，R5）；沒有年級就不寫
      expect(qa('range').map((n) => n.textContent!.trim())).toEqual(['4/10']);
      expect(qa('grade')).toHaveLength(1);
    });

    it('展開後才有「編輯」「取消請假」：編輯開表單、取消走確認', () => {
      const record = rec({ startDate: '2026-04-20', endDate: '2026-04-20' });
      respond([record]);
      component['loadRecords']();
      fixture.detectChanges();
      dialogServiceMock.open.mockReturnValueOnce({ onClose: NEVER });

      q('edit')!.click();
      expect(dialogServiceMock.open).toHaveBeenCalledWith(
        LeaveFormDialogComponent,
        expect.objectContaining({ data: { leave: record, pickSessions: true } }),
      );

      q('cancel')!.click();
      expect(confirms).toHaveLength(1);
    });

    // #3157 手機減法：列上「編輯」手機收進列尾 ⋯（要重挑堂次）；取消請假兩種寬度都留在列上
    it('桌機：列上「編輯」「取消請假」兩顆；列尾 ⋯ 只在手機', () => {
      respond([rec({ startDate: '2026-04-20', endDate: '2026-04-20' })]);
      component['loadRecords']();
      fixture.detectChanges();
      expect(q('edit')!.classList).toContain('max-[640.02px]:hidden');
      expect(q('cancel')!.className).not.toContain('hidden');
      expect(q('row-menu')!.classList).toContain('min-[640.02px]:hidden');
    });

    it('手機：列尾 ⋯ 念得出是誰的、裡面只有「編輯」，按了開編輯表單', () => {
      const record = rec({ startDate: '2026-04-20', endDate: '2026-04-20' });
      respond([record]);
      component['loadRecords']();
      fixture.detectChanges();
      const menu = q('row-menu')!;
      expect(menu.getAttribute('aria-label')).toBe(`${record.studentName} 的其他動作`);
      menu.click();
      const items = component['rowMenuItems']() as { label: string; command: () => void }[];
      expect(items.map((i) => i.label)).toEqual(['編輯']);
      dialogServiceMock.open.mockReturnValueOnce({ onClose: NEVER });
      items[0]!.command();
      expect(dialogServiceMock.open).toHaveBeenCalledWith(
        LeaveFormDialogComponent,
        expect.objectContaining({ data: { leave: record, pickSessions: true } }),
      );
    });

    it('色面句：今天幾位（不重複學生）、之後還有幾筆', () => {
      component['pendingCount'].set(5);
      component['todayLeaves'].set([
        rec({ studentId: 's1' }),
        rec({ studentId: 's1' }),
        rec({ studentId: 's2' }),
      ]);

      expect(component['headline']()).toEqual({
        today: '今天 2 位請假，',
        later: '之後還有 2 筆。',
      });
    });

    it('色面兩行（A6）：逗號後 <br />；兩個數字都還沒到就不寫、退回頁名（不寫 0）', () => {
      const h1 = () => (fixture.nativeElement as HTMLElement).querySelector('h1')!;
      component['pendingCount'].set(null);
      component['todayLeaves'].set(null);
      fixture.detectChanges();
      expect(h1().querySelector('br')).toBeNull(); // 兩個數字都還沒到

      component['pendingCount'].set(3);
      fixture.detectChanges();
      expect(component['headline']()).toBeNull(); // 只有一個數字也不算
      expect(h1().querySelector('br')).toBeNull();

      component['todayLeaves'].set([rec({ studentId: 's1' })]);
      fixture.detectChanges();
      expect(h1().querySelector('br')).not.toBeNull();
      expect(h1().textContent!.replace(/\s+/g, '')).toBe('今天1位請假，之後還有2筆。');
    });

    it('章名下小字（A6）：今天／明天寫「4/10（五）」，其他日期寫「週二」；昨天以前的進行中假歸今天', () => {
      respond([
        rec({ id: 'y', startDate: '2026-04-09', endDate: '2026-04-11' }), // 昨天開始、進行中 → 今天章
        rec({ id: 't', startDate: '2026-04-10', endDate: '2026-04-10' }),
        rec({ id: 'm', startDate: '2026-04-11', endDate: '2026-04-11' }), // 明天（今天＋1）
        rec({ id: 'a', startDate: '2026-04-12', endDate: '2026-04-12' }), // 後天（門檻＋1）
      ]);
      component['loadRecords']();
      fixture.detectChanges();

      expect(component['chapters']().map((c) => [c.name, c.meta, c.rows.length])).toEqual([
        ['今天', '4/10（五）', 2],
        ['明天', '4/11（六）', 1],
        ['4/12', '週日', 1],
      ]);
      expect(qa('chapter-sub').map((e) => e.textContent!.trim())).toEqual([
        '4/10（五）',
        '4/11（六）',
        '週日',
      ]);
    });

    // #2006：全站入口統一成時鐘圖示鈕（A6 請假頁原本畫的是文字鈕，A6 課程／價目表是圖示鈕）
    it('操作紀錄：全站共用的時鐘圖示鈕、白底框，點了開紀錄對話框', () => {
      fixture.detectChanges();
      const btn = q('audit-log-button')!;
      expect(btn.getAttribute('aria-label')).toBe('操作紀錄');
      for (const c of ['bg-white', 'border-zinc-300', 'text-zinc-900']) {
        expect(btn.classList.contains(c)).toBe(true);
      }
      expect(btn.querySelector('.pi-clock')).not.toBeNull();

      dialogServiceMock.open.mockClear();
      btn.click();
      expect(dialogServiceMock.open).toHaveBeenCalledTimes(1);
    });

    it('登記請假帶「＋」圖示：桌機標頭與手機托盤兩處都有', () => {
      fixture.detectChanges();
      const root = fixture.nativeElement as HTMLElement;
      expect(root.querySelector('.page-actions__header-primary .pi-plus')).not.toBeNull();
      expect(root.querySelector('.page-actions__dock .pi-plus')).not.toBeNull();
    });

    // #3157 手機減法：批次請假（一次改很多人）手機折進工具列 ⋯；桌機標頭照有
    it('桌機：標頭有「批次請假」；工具列 ⋯ 只在手機', () => {
      fixture.detectChanges();
      const root = fixture.nativeElement as HTMLElement;
      expect(root.querySelector('.page-actions__header-secondary')?.textContent).toContain(
        '批次請假',
      );
      expect(q('leave-page-menu-mobile')!.classList).toContain('min-[640.02px]:hidden');
    });

    it('手機：貼底欄只剩「登記請假」；工具列 ⋯ 裡是「批次請假」「操作紀錄」，按了開批次對話框', () => {
      fixture.detectChanges();
      const root = fixture.nativeElement as HTMLElement;
      const dock = root.querySelector('.page-actions__dock')!;
      expect(dock.textContent).toContain('登記請假');
      expect(dock.textContent).not.toContain('批次請假');
      expect(q('leave-page-menu-mobile')!.getAttribute('aria-label')).toBe('更多動作');
      const items = component['mobilePageMenuItems'] as { label: string; command: () => void }[];
      expect(items.map((i) => i.label)).toEqual(['批次請假', '操作紀錄']);
      // #3204：操作紀錄手機收進 ⋯，工具列那顆只在桌機
      expect(root.querySelector('app-audit-log-button')!.classList).toContain(
        'max-[640.02px]:[&_button]:hidden',
      );
      dialogServiceMock.open.mockReturnValueOnce({ onClose: NEVER });
      items[0]!.command();
      expect(dialogServiceMock.open).toHaveBeenCalledWith(
        LeaveBatchDialogComponent,
        expect.anything(),
      );
    });

    it('篩選列（#3598）：只在「全部」分頁；學生是搜尋，課程、開課班、期間是下拉', () => {
      fixture.detectChanges();
      expect(q('filters')).toBeNull(); // 待處理沒有

      component['tab'].set('all');
      fixture.detectChanges();
      expect(q('student-filter')).not.toBeNull();
      expect(component['filterFields']().map((f) => f.label)).toEqual(['課程', '開課班', '期間']);
      for (const key of ['course', 'class', 'period'])
        expect(q(`filter-bar-${key}`), key).not.toBeNull();
      expect(q('filter-bar-count')).toBeNull(); // 都沒篩
    });

    describe('期間（#3598，照聯絡簿）', () => {
      const pick = (value: string) => {
        component['onBarChange']({ key: 'period', value });
        fixture.detectChanges();
      };
      const dates = () => {
        const p = calls().at(-1)![0];
        return [p['dateFrom'], p['dateTo']];
      };
      beforeEach(() => {
        component['tab'].set('all');
        fixture.detectChanges();
      });

      it('預設不限；最近 7 天含今天，並算進「篩選 1」、出現「清除篩選」', () => {
        component['loadRecords']();
        expect(dates()).toEqual([undefined, undefined]);
        expect(q('clear-filters')).toBeNull();

        pick('7');
        expect(dates()).toEqual(['2026-04-04', '2026-04-10']);
        expect(q('filter-bar-count')!.textContent!.trim()).toBe('1');
        expect(q('clear-filters')).not.toBeNull();
        expect(q('date-filter')).toBeNull(); // 沒選自訂就沒有日期欄
      });

      it('自訂區間：選了才出日期欄；只挑開始日不查，挑完才查，日期寫在鈕上', () => {
        pick('30');
        pick('custom');
        expect(q('date-filter')).not.toBeNull();
        expect(dates()).toEqual([undefined, undefined]); // 上一個期間不能留著

        leaveServiceMock.list.mockClear();
        component['onCustomRange']([new Date(2026, 3, 1)]);
        expect(leaveServiceMock.list).not.toHaveBeenCalled();
        component['onCustomRange']([new Date(2026, 3, 1), new Date(2026, 3, 8)]);
        fixture.detectChanges();
        expect(dates()).toEqual(['2026-04-01', '2026-04-08']);
        expect(q('filter-chip-period')!.textContent).toContain('自訂（4/1–4/8）');

        // 換到別的期間再選自訂：從空的開始挑，不拿上次的日期去查
        pick('7');
        pick('custom');
        expect(dates()).toEqual([undefined, undefined]);
      });

      it('清除篩選：期間回到不限、日期欄收掉', () => {
        pick('custom');
        component['onCustomRange']([new Date(2026, 3, 1), new Date(2026, 3, 8)]);
        fixture.detectChanges();
        q('clear-filters')!.click();
        fixture.detectChanges();
        expect(dates()).toEqual([undefined, undefined]);
        expect(q('date-filter')).toBeNull();
        expect(q('filter-bar-count')).toBeNull();
      });
    });

    it('連著換條件：慢回來的舊條件不蓋掉新的', () => {
      component['tab'].set('all');
      const slow = new Subject<LeavePageResponse>();
      const page = (id: string) => ({
        data: [rec({ id })],
        meta: { total: 1, page: 1, pageSize: 20, totalPages: 1 },
      });
      leaveServiceMock.list.mockReturnValueOnce(slow).mockReturnValueOnce(of(page('new')));
      component['onPeriodChange']('30');
      component['onPeriodChange']('7');
      vi.runAllTimers();
      slow.next(page('old'));
      vi.runAllTimers();
      expect(component['records']().map((r) => r.id)).toEqual(['new']);
    });

    it('手機一次換課程又選了舊課程的班：班不在新課程裡就清掉再查', () => {
      component['tab'].set('all');
      component['classId'].set('class-other');
      component['loadClasses']();
      expect(component['classId']()).toBeNull();
      expect(calls().at(-1)![0]['classId']).toBeUndefined();
    });

    it('篩選列的課程、開課班各接到自己的條件；選的班還在清單裡就留著', () => {
      component['tab'].set('all');
      component['onBarChange']({ key: 'course', value: 'course-1' });
      expect(component['courseId']()).toBe('course-1');
      expect(component['classId']()).toBeNull();
      component['onBarChange']({ key: 'class', value: 'class-1' });
      component['loadClasses']();
      expect(component['classId']()).toBe('class-1');
      expect(calls().at(-1)![0]).toEqual(
        expect.objectContaining({ courseId: 'course-1', classId: 'class-1' }),
      );
    });

    it('選學生帶 studentId（只在全部分頁），清除篩選全清', () => {
      component['tab'].set('all');
      leaveServiceMock.list.mockClear();

      component['onStudentChange']({ id: 'stu-9', name: '王小明' } as never);
      expect(calls()[0][0]).toEqual(expect.objectContaining({ studentId: 'stu-9', page: 1 }));
      expect(component['hasFilter']()).toBe(true);

      leaveServiceMock.list.mockClear();
      component['clearFilters']();
      expect(calls()[0][0]['studentId']).toBeUndefined();
      expect(component['hasFilter']()).toBe(false);
    });

    // #1100 #31：課程／開課班篩選
    it('選課程帶 courseId、開課班只列那門課的班、已選的班清掉', () => {
      component['tab'].set('all');

      component['onClassChange']('class-1');
      expect(calls().at(-1)![0]).toEqual(expect.objectContaining({ classId: 'class-1' }));

      leaveServiceMock.list.mockClear();
      classesServiceMock.list.mockClear();
      component['onCourseChange']('course-1');
      expect(classesServiceMock.list).toHaveBeenCalledWith(
        expect.objectContaining({ courseId: 'course-1', isActive: true }),
      );
      expect(calls()[0][0]).toEqual(expect.objectContaining({ courseId: 'course-1', page: 1 }));
      expect(calls()[0][0]['classId']).toBeUndefined();
      expect(component['hasFilter']()).toBe(true);

      component['onClassChange']('class-1');
      leaveServiceMock.list.mockClear();
      classesServiceMock.list.mockClear();
      component['clearFilters']();
      expect(calls()[0][0]['courseId']).toBeUndefined();
      expect(calls()[0][0]['classId']).toBeUndefined();
      // 清掉課程後班清單要回到全部課程的班
      expect(classesServiceMock.list).toHaveBeenCalledWith(
        expect.not.objectContaining({ courseId: 'course-1' }),
      );
      expect(component['hasFilter']()).toBe(false);
    });

    it('只選了班也算有篩選（「清除篩選」要出現）', () => {
      component['tab'].set('all');
      component['onClassChange']('class-1');
      expect(component['hasFilter']()).toBe(true);
    });

    it('待處理分頁不帶課程／開課班', () => {
      component['tab'].set('all');
      component['onClassChange']('class-1');
      leaveServiceMock.list.mockClear();
      component['setTab']('pending');
      vi.runAllTimers();
      expect(calls().at(-1)![0]['classId']).toBeUndefined();
    });

    describe('取消請假的確認文案寫清出缺席影響（rules §6–7）', () => {
      it('還沒開始：不影響任何出缺席', () => {
        component['confirmDelete'](rec({ startDate: '2026-04-20', endDate: '2026-04-21' }));
        expect(message()).toContain('還沒開始');
        expect(message()).toContain('不影響任何出缺席');
      });

      it('已結束：請假前有出缺席的恢復原樣、其他的回到還沒點名', () => {
        component['confirmDelete'](rec({ startDate: '2026-04-01', endDate: '2026-04-02' }));
        expect(message()).toContain('請假前已經有出缺席的課會恢復原樣');
        expect(message()).toContain('當天刷過卡的課記成出席，其他的課回到「還沒點名」');
      });

      it('進行中：兩個選項各自寫清楚，截斷寫出保留到哪一天', () => {
        component['confirmDelete'](rec({ startDate: '2026-04-08', endDate: '2026-04-12' }));
        expect(message()).toContain('取消剩餘假期：保留到 2026-04-09');
        expect(message()).toContain('完全刪除');
        expect(message()).toContain('請假前已經有出缺席的課會恢復原樣');
      });

      // #1100 #33：開窗前先問後端會動到幾堂
      it('已結束：問 full 的影響，數字接在文案後面', () => {
        leaveServiceMock.impact.mockClear();
        component['confirmDelete'](
          rec({ id: 'lv-past', startDate: '2026-04-01', endDate: '2026-04-02' }),
        );
        expect(leaveServiceMock.impact).toHaveBeenCalledWith('lv-past', 'full');
        expect(message()).toContain(
          '實際會動到：1 堂會恢復成請假前的出缺席、2 堂會回到「還沒點名」。',
        );
      });

      it('進行中：第一窗問 truncate；選完全刪除後第二窗問 full', () => {
        leaveServiceMock.impact.mockClear();
        leaveServiceMock.impact
          .mockReturnValueOnce(of({ data: { clearCount: 1, restoreCount: 0, presentCount: 0 } }))
          .mockReturnValueOnce(of({ data: { clearCount: 3, restoreCount: 2, presentCount: 0 } }));
        component['confirmDelete'](
          rec({ id: 'lv-now', startDate: '2026-04-08', endDate: '2026-04-12' }),
        );
        expect(leaveServiceMock.impact).toHaveBeenNthCalledWith(1, 'lv-now', 'truncate');
        expect(message()).toContain('取消剩餘假期：1 堂會回到「還沒點名」。');

        confirms[0]!.close(false);
        expect(leaveServiceMock.impact).toHaveBeenNthCalledWith(2, 'lv-now', 'full');
        expect(message(1)).toContain(
          '實際會動到：2 堂會恢復成請假前的出缺席、3 堂會回到「還沒點名」。',
        );
      });

      it('預覽讀不到：照原本的文案開窗，不擋取消', () => {
        leaveServiceMock.impact.mockReturnValueOnce(throwError(() => new Error('x')) as never);
        component['confirmDelete'](rec({ startDate: '2026-04-01', endDate: '2026-04-02' }));
        expect(message()).toContain('請假前已經有出缺席的課會恢復原樣');
        expect(message()).not.toContain('實際會動到');
      });
    });

    it('impactLine：兩個都 0 也要說「沒有任何紀錄會動」；只有一種就只寫那一種', () => {
      expect(impactLine({ clearCount: 0, restoreCount: 0, presentCount: 0 })).toBe(
        '目前沒有任何出缺席紀錄會被改動。',
      );
      expect(impactLine({ clearCount: 0, restoreCount: 4, presentCount: 0 })).toBe(
        '實際會動到：4 堂會恢復成請假前的出缺席。',
      );
      expect(impactLine({ clearCount: 1, restoreCount: 0, presentCount: 2 })).toBe(
        '實際會動到：2 堂當天有刷卡，會記成出席、1 堂會回到「還沒點名」。',
      );
      expect(impactLine({ clearCount: 2, restoreCount: 0, presentCount: 0 })).toBe(
        '實際會動到：2 堂會回到「還沒點名」。',
      );
    });

    it('分頁：第 x／y 頁，下一頁帶 page+1', () => {
      respond([rec({})], 45);
      component['loadRecords']();
      fixture.detectChanges();
      expect(q('page-indicator')!.textContent).toContain('第 1／3 頁');

      leaveServiceMock.list.mockClear();
      q('next-page')!.click();
      expect(calls()[0][0]['page']).toBe(2);
    });
  });

  // #1641 5b（使用者 10-16 裁定第 1 點）：完整刪除是樂觀的；截斷那一列不會消失，等伺服器回來
  describe('刪除的動態（#1641 5b）', () => {
    const other = { ...activeRecord, id: 'leave-0' };
    const ids = () => component['records']().map((r: LeaveRequest) => r.id);

    it('完整刪除失敗：那一列放回原位，並跳錯誤 toast', () => {
      const add = vi.spyOn(messageService, 'add');
      component['records'].set([other, activeRecord]);
      leaveServiceMock.delete.mockReturnValueOnce(throwError(() => new Error('x')) as never);
      component['executeDelete'](activeRecord, 'full', '已刪除', '');
      expect(ids()).toEqual(['leave-0', 'leave-1']);
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }));
    });

    it('完整刪除成功：維持拿掉，背景重抓不變淡', () => {
      component['records'].set([other, activeRecord]);
      component['loading'].set(false);
      leaveServiceMock.list.mockReturnValueOnce(NEVER as never);
      component['executeDelete'](activeRecord, 'full', '已刪除', '');
      expect(ids()).toEqual(['leave-0']);
      expect(component['loading']()).toBe(false);
    });

    it('截斷：伺服器還沒回時那一列不動', () => {
      component['records'].set([other, activeRecord]);
      leaveServiceMock.delete.mockReturnValueOnce(new Subject() as never);
      component['executeDelete'](activeRecord, 'truncate', '已結束', '');
      expect(ids()).toEqual(['leave-0', 'leave-1']);
    });
  });

  it('沒有權限看操作紀錄：工具列沒有那顆鈕，⋯ 裡也沒有（#3394）', () => {
    permissions = [];
    const f = TestBed.createComponent(LeavePage);
    f.componentRef.setInput('page', { label: 'Test', relativePath: '', absolutePath: '' });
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
