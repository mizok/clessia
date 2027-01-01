import { signal } from '@angular/core';
import { format, subDays } from 'date-fns';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, provideRouter } from '@angular/router';
import { FeeTemplatesService } from '@core/fee-templates.service';
import { NEVER, Subject, of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { AuthService } from '@core/auth.service';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';

import { CampusContextService } from '@core/campus-context.service';
import { SystemClockService } from '@core/system-clock.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { ClassesService } from '@core/classes.service';
import {
  EnrollmentsService,
  type Enrollment,
  type EnrollmentListResponse,
} from '@core/enrollments.service';
import { StudentsService } from '@core/students.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';

import { EnrollmentsPage } from './enrollments.page';
import { WithdrawDialogComponent } from './withdraw-dialog/withdraw-dialog.component';
import { EnrollmentBillingDialogComponent } from '../courses/class-detail/enrollment-billing-dialog/enrollment-billing-dialog.component';
import { accessibleName, studentInput } from '../../../../../testing/accessible-name';
import {
  STUDENT_SEARCH_FAILED,
  failStudentSearch,
} from '../../../../../testing/fail-student-search';

function enrollment(overrides: Partial<Enrollment> = {}): Enrollment {
  return {
    id: 'enr-1',
    orgId: 'org-1',
    classId: 'class-1',
    className: '國二數學 A',
    campusId: 'campus-1',
    campusName: '本校',
    courseId: 'course-1',
    courseName: '數學',
    studentId: 'stu-1',
    studentName: '陳大同',
    studentSchool: '文山國中',
    studentGrade: 'J2',
    status: 'active',
    billingMode: null,
    feeTemplateId: null,
    agreedAmount: null,
    adjustmentNote: null,
    effectiveFrom: '2026-08-03',
    effectiveTo: null,
    notes: null,
    createdBy: null,
    createdByName: null,
    createdAt: '2026-08-03T00:00:00Z',
    updatedAt: '2026-08-03T00:00:00Z',
    attendanceCount: 0,
    classSchedule: [],
    teacherName: null,
    ...overrides,
  };
}

/** 報名入口依 manage_students 畫不畫（#2924 A3） */
let permissions = ['manage_students', 'manage_finance'];
const authStub = { hasPermission: (p: string) => permissions.includes(p) };

describe('EnrollmentsPage', () => {
  afterEach(() => {
    permissions = ['manage_students', 'manage_finance'];
  });

  let fixture: ComponentFixture<EnrollmentsPage>;
  let component: EnrollmentsPage;

  const listMock = vi.fn();
  const messageAdd = vi.fn();
  /**
   * 列的事件歸類與「已結束」看伺服器時鐘的台北今天。刻意釘在離真實日期很遠的一天：
   * 改回讀 `new Date()` 的話，下面用 TODAY 推出的日期就會分錯類。
   */
  const TODAY = '2027-03-15';
  const clockMock = { todayTaipei: signal(TODAY) };
  const ago = (days: number) => format(subDays(new Date(`${TODAY}T12:00:00`), days), 'yyyy-MM-dd');
  const COUNTS = { joined: 1, left: 0, paused: 0, voided: 0 };
  const countsMock = vi.fn();
  const refDataMock = { campuses: signal<unknown[]>([]), loadCampuses: vi.fn() };
  const navigateMock = vi.fn();
  const studentsListMock = vi.fn();
  const classesListMock = vi.fn();
  const feeTemplatesListMock = vi.fn(() => of({ data: [{ id: 'ft-1', name: '國中月繳' }] }));

  const q = (id: string) =>
    (fixture.nativeElement as HTMLElement).querySelector(
      `[data-testid="${id}"]`,
    ) as HTMLElement | null;
  const qa = (id: string) => [
    ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
      `[data-testid="${id}"]`,
    ),
  ];

  /** 總數行後面的生效篩選 chip（#3062），讀畫面上的字 */
  const chipLabels = () => {
    fixture.detectChanges();
    return qa('filter-chip-remove').map((b) => b.textContent!.trim());
  };

  async function setup(
    data: Enrollment[] = [enrollment()],
    total = data.length,
    queryParams: Record<string, string> = {},
  ) {
    listMock.mockReset();
    studentsListMock.mockReset();
    classesListMock.mockReset();
    classesListMock.mockReturnValue(
      of({
        data: [
          { id: 'class-1', name: '國二數學 A' },
          { id: 'class-2', name: '國三英文 B' },
        ],
        meta: { total: 2, page: 1, pageSize: 100, totalPages: 1 },
      }),
    );
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
    navigateMock.mockReset();
    feeTemplatesListMock.mockClear();

    listMock.mockReturnValue(of({ data, meta: { total, page: 1, pageSize: 20, totalPages: 1 } }));
    countsMock.mockReset();
    countsMock.mockReturnValue(of({ data: COUNTS }));

    await TestBed.configureTestingModule({
      imports: [EnrollmentsPage],
      providers: [
        { provide: AuthService, useValue: authStub },
        {
          provide: EnrollmentsService,
          useValue: {
            list: listMock,
            getEventCounts: countsMock,
          },
        },
        { provide: MessageService, useValue: { add: messageAdd } },
        { provide: StudentsService, useValue: { list: studentsListMock } },
        { provide: ClassesService, useValue: { list: classesListMock } },
        { provide: ReferenceDataService, useValue: refDataMock },
        { provide: SystemClockService, useValue: clockMock },
        { provide: FeeTemplatesService, useValue: { list: feeTemplatesListMock } },
        // Angular 21.2 起 RouterLink 導航失敗會丟給 ErrorHandler（#2540）；空路由表點連結就是 NG04002
        provideRouter([{ path: '**', children: [] }]),
      ],
    }).compileComponents();

    vi.spyOn(TestBed.inject(Router), 'navigate').mockImplementation(navigateMock);
    TestBed.inject(ActivatedRoute).snapshot.queryParams = queryParams;
    fixture = TestBed.createComponent(EnrollmentsPage);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('page', RoutesCatalog.ADMIN_ENROLLMENTS);
    fixture.detectChanges();
  }

  // #508：載入中原本是整塊被一行文字取代（沒有骨架尺寸，資料到了會跳版）。
  // 改成骨架列表後這裡改斷言骨架元素，不是文字。
  // #2468：學生欄的可及名稱要落在真正的 input 上（placeholder 不算名稱）
  it('#2468：學生篩選欄的名稱是旁邊的「學生」', async () => {
    await setup();
    expect(accessibleName(studentInput(fixture.nativeElement))).toBe('學生');
  });

  it('搜尋學生沒搜成：欄位下方寫出原因（#3734）', async () => {
    await setup();
    expect(await failStudentSearch(fixture)).toBe(STUDENT_SEARCH_FAILED);
    // 清除篩選：打的字沒了，原因也要跟著收
    fixture.componentInstance['clearFilters']();
    fixture.detectChanges();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-part="student-search-error"]'),
    ).toBeNull();
  });

  it('日常頁：頂欄沒有「全部分校」（#1607）', async () => {
    await setup();
    const ctx = TestBed.inject(CampusContextService);
    expect(ctx.inUse()).toBe(true);
    expect(ctx.allowAll()).toBe(false);
  });

  // #3114：色面寫這頁在看哪個分校（一個出口 app-campus-scope-line）
  it('#3114：色面副行寫「只顯示 景美分校 的報名紀錄 · 切換分校」', async () => {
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
    expect(scopeLine()).toBe('只顯示 景美分校 的報名紀錄 · 切換分校');
    // c3114-cleanup：分校清單與頂欄選擇不漏到下一條（localStorage 跨測試留著）
    TestBed.inject(ReferenceDataService).campuses.set([] as never);
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
  });

  it('載入中顯示骨架列表，不是整塊被文字取代', async () => {
    listMock.mockReset();
    studentsListMock.mockReset();
    classesListMock.mockReset();
    classesListMock.mockReturnValue(
      of({
        data: [
          { id: 'class-1', name: '國二數學 A' },
          { id: 'class-2', name: '國三英文 B' },
        ],
        meta: { total: 2, page: 1, pageSize: 100, totalPages: 1 },
      }),
    );
    localStorage.removeItem('clessia.campusContext');
    listMock.mockReturnValue(NEVER);
    countsMock.mockReturnValue(of({ data: COUNTS }));

    await TestBed.configureTestingModule({
      imports: [EnrollmentsPage],
      providers: [
        { provide: AuthService, useValue: authStub },
        { provide: EnrollmentsService, useValue: { list: listMock, getEventCounts: countsMock } },
        { provide: MessageService, useValue: { add: messageAdd } },
        { provide: StudentsService, useValue: { list: studentsListMock } },
        { provide: ClassesService, useValue: { list: classesListMock } },
        { provide: ReferenceDataService, useValue: refDataMock },
        { provide: SystemClockService, useValue: clockMock },
        // Angular 21.2 起 RouterLink 導航失敗會丟給 ErrorHandler（#2540）；空路由表點連結就是 NG04002
        provideRouter([{ path: '**', children: [] }]),
      ],
    }).compileComponents();

    const f = TestBed.createComponent(EnrollmentsPage);
    f.componentRef.setInput('page', RoutesCatalog.ADMIN_ENROLLMENTS);
    f.detectChanges();

    expect(f.nativeElement.querySelector('.skeleton-list')).not.toBeNull();
    expect(f.nativeElement.querySelectorAll('.skeleton-list .skeleton').length).toBeGreaterThan(0);
  });

  it('預設查近 30 天（今天往前 29 天到今天），並用 updatedAt 排序', async () => {
    await setup();

    const call = listMock.mock.calls[0][0];
    // 從時鐘替身的台北今天推，不是裝置日期
    expect(call.from).toBe(ago(29));
    expect(call.to).toBe(TODAY);
    expect(call.sort).toBe('updatedAt');
  });

  it('月份選項從時鐘的台北今天往回推 12 個月', async () => {
    await setup();

    const months = component['monthOptions']()
      .map((o) => o.value)
      .filter((v) => /^\d{4}-\d{2}$/.test(v));
    expect(months[0]).toBe(TODAY.slice(0, 7));
    expect(months).toHaveLength(12);
    expect(months.at(-1)).toBe('2026-04');
  });

  it('選月份就查那一整個月', async () => {
    await setup();
    listMock.mockClear();

    component['onMonthChange']('2026-08');

    const call = listMock.mock.calls[0][0];
    expect(call.from).toBe('2026-08-01');
    expect(call.to).toBe('2026-08-31');
  });

  // 期間清空 = 看全部在籍，不是看空清單
  it('選「不限期間」就不送期間參數', async () => {
    await setup();
    listMock.mockClear();

    component['onMonthChange']('');

    const call = listMock.mock.calls[0][0];
    expect(call.from).toBeUndefined();
    expect(call.to).toBeUndefined();
  });

  it('新報名與退班在同一張表，各自標記', async () => {
    await setup([
      enrollment({ id: 'a', status: 'active', effectiveFrom: '2026-08-03' }),
      enrollment({
        id: 'b',
        status: 'withdrawal',
        effectiveFrom: '2026-02-01',
        effectiveTo: '2026-08-14',
      }),
    ]);

    // #1022：統計句只能有全量的總數 —— 不能再出現只算當頁的「本頁 新報名 N／退班 M」
    const summary = fixture.nativeElement.querySelector('.enrollments__summary')?.textContent ?? '';
    expect(summary).toMatch(/共\s*\d+\s*筆/);
    expect(summary).not.toContain('本頁');
    expect(fixture.nativeElement.textContent).toContain('新報名');
    expect(fixture.nativeElement.textContent).toContain('退班');
  });

  it('退班顯示的是退班日，不是當初報名的日子', async () => {
    await setup([
      enrollment({
        status: 'withdrawal',
        effectiveFrom: '2026-02-01',
        effectiveTo: '2026-08-14',
      }),
    ]);

    expect(component['rows']()[0].event.date).toBe('2026-08-14');
    expect(fixture.nativeElement.textContent).toContain('8/14');
  });

  it('四種事件詞各自標記，原因寫在狀態下面（#1314 EN5）', async () => {
    await setup([
      enrollment({ id: 'a', status: 'active' }),
      enrollment({
        id: 'b',
        status: 'withdrawal',
        effectiveTo: '2026-08-14',
        statusReason: '搬家',
      }),
      enrollment({
        id: 'c',
        status: 'suspended',
        statusChangedAt: '2026-08-10',
        statusReason: '長期請病假',
      }),
      enrollment({ id: 'd', status: 'void', effectiveTo: '2026-08-12', statusReason: '重複報名' }),
    ]);

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    for (const word of ['新報名', '退班', '停權中', '作廢']) expect(text).toContain(word);
    expect(component['rows']().map((r) => r.event.kind)).toEqual([
      'joined',
      'left',
      'paused',
      'voided',
    ]);
    // 停權的日期是 status_changed_at（它不寫 effective_to）
    expect(text).toContain('8/10');
    for (const why of ['搬家', '長期請病假', '重複報名']) expect(text).toContain(why);
  });

  it('沒有原因就不畫那一行', async () => {
    await setup([enrollment({ status: 'active', statusReason: null })]);
    expect(q('status-reason')).toBeNull();
  });

  it('分校跟頂欄走：頂欄換分校會重新查詢並回到第一頁（#1138）', async () => {
    await setup();
    component['onPageChange'](3);
    listMock.mockClear();

    TestBed.inject(CampusContextService).select('campus-9');
    fixture.detectChanges();

    expect(listMock).toHaveBeenCalledTimes(1);
    const call = listMock.mock.calls[0][0];
    expect(call.campusId).toBe('campus-9');
    expect(call.page).toBe(1);
  });

  it('切換狀態會重新查詢', async () => {
    await setup();
    listMock.mockClear();

    component['onStatusChange']('withdrawal');

    expect(listMock.mock.calls[0][0].status).toBe('withdrawal');
  });

  // pending_payment 目前沒有任何流程會產生，放出來只會讓人以為系統壞了
  it('狀態選項不含待繳費', async () => {
    await setup();

    expect(component['statusOptions'].map((option) => option.value)).not.toContain(
      'pending_payment',
    );
  });

  it('點一列跳到該班的班級詳情頁', async () => {
    await setup();

    component['openClass'](component['rows']()[0]);

    expect(navigateMock).toHaveBeenCalledWith(['/admin/courses', 'course-1', 'classes', 'class-1']);
  });

  it('查詢失敗顯示錯誤而不是空白', async () => {
    listMock.mockReset();
    studentsListMock.mockReset();
    classesListMock.mockReset();
    classesListMock.mockReturnValue(
      of({
        data: [
          { id: 'class-1', name: '國二數學 A' },
          { id: 'class-2', name: '國三英文 B' },
        ],
        meta: { total: 2, page: 1, pageSize: 100, totalPages: 1 },
      }),
    );
    localStorage.removeItem('clessia.campusContext');
    listMock.mockReturnValue(throwError(() => new Error('boom')));
    countsMock.mockReturnValue(of({ data: COUNTS }));

    await TestBed.configureTestingModule({
      imports: [EnrollmentsPage],
      providers: [
        { provide: AuthService, useValue: authStub },
        { provide: EnrollmentsService, useValue: { list: listMock, getEventCounts: countsMock } },
        { provide: MessageService, useValue: { add: messageAdd } },
        { provide: StudentsService, useValue: { list: studentsListMock } },
        { provide: ClassesService, useValue: { list: classesListMock } },
        { provide: ReferenceDataService, useValue: refDataMock },
        { provide: SystemClockService, useValue: clockMock },
        // Angular 21.2 起 RouterLink 導航失敗會丟給 ErrorHandler（#2540）；空路由表點連結就是 NG04002
        provideRouter([{ path: '**', children: [] }]),
      ],
    }).compileComponents();

    const f = TestBed.createComponent(EnrollmentsPage);
    f.componentRef.setInput('page', RoutesCatalog.ADMIN_ENROLLMENTS);
    f.detectChanges();

    expect(f.componentInstance['loadError']()).toBe(true);
    expect(f.componentInstance['loading']()).toBe(false);
  });

  it('沒有紀錄時顯示空狀態', async () => {
    await setup([], 0);

    expect(fixture.nativeElement.textContent).toContain('近 30 天沒有報名進出');
    expect(
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-testid="empty-state-illustration"]')
        ?.getAttribute('src'),
    ).toBe('/illustrations/empty/quiet-day-256.png');
    // 三要素：報名要先有什麼、從哪裡報，並給去處
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="empty-how"]')!.textContent).toContain(
      '報名要先有班和費用方案',
    );
    const prev = el.querySelector('[data-testid="empty-prev"]')!;
    expect(prev.textContent!.trim()).toBe('去課程與班級');
    expect(prev.getAttribute('href')).toBe('/admin/courses');
  });

  // 全站其他頁面（學生管理、成績登錄）都把 J1/J2 轉成國一/國二，這頁原本沒轉（Tester #29）
  it('年級顯示中文，不是 J1/J2 代碼', async () => {
    await setup([enrollment({ studentGrade: 'J2' })]);

    expect(fixture.nativeElement.textContent).toContain('國二');
    expect(fixture.nativeElement.textContent).not.toContain('J2');
  });

  it('查不到對照表的代碼就照原樣顯示，不是空白', () => {
    expect(component['getGradeLabel']('UNKNOWN')).toBe('UNKNOWN');
  });

  describe('A6 列與篩選（#1314 EN3／EN4）', () => {
    it('班名下面寫生效期間與計費模式；沒有結束日寫「起」；沒填計費模式就不寫', async () => {
      await setup([
        enrollment({
          id: 'a',
          effectiveFrom: '2026-08-03',
          effectiveTo: '2026-12-31',
          billingMode: 'monthly',
        }),
        enrollment({
          id: 'b',
          effectiveFrom: '2026-09-01',
          effectiveTo: null,
          billingMode: 'period',
        }),
        enrollment({ id: 'c', effectiveFrom: '2026-09-02', effectiveTo: null, billingMode: null }),
        enrollment({ id: 'd', effectiveFrom: '2026-09-03', billingMode: 'session_pack' }),
        // 還沒開始就走了：不寫倒過來的日期（#3539）
        enrollment({
          id: 'e',
          status: 'withdrawal',
          effectiveFrom: '2026-10-10',
          effectiveTo: '2026-09-26',
          billingMode: 'monthly',
        }),
      ]);

      expect(qa('period-text').map((e) => e.textContent?.trim())).toEqual([
        '8/3–12/31 · 月繳',
        '9/1 起 · 期繳',
        '9/2 起',
        '9/3 起 · 堂數制',
        '原定 10/10 開始，沒上過課 · 月繳',
      ]);
    });

    it('經手時間固定寫台灣時間（R34，#3371）', async () => {
      await setup([enrollment({ effectiveFrom: '2026-12-31', createdAt: '2026-12-31T16:30:00Z' })]);
      expect(qa('handler-text')[0].textContent).toContain('1/1 00:30');
    });

    it('日期不補零（A6：9/29）：月、日各自一位／兩位數的四種組合都對', async () => {
      const pick = (id: string, from: string) =>
        enrollment({ id, effectiveFrom: from, createdAt: `${from}T12:00:00Z` });
      await setup([
        pick('a', '2026-09-05'), // 月一位、日一位
        pick('b', '2026-10-05'), // 月兩位、日一位
        pick('c', '2026-09-10'), // 月一位、日兩位
        pick('d', '2026-12-31'), // 月兩位、日兩位
      ]);

      expect(qa('period-text').map((e) => e.textContent?.trim())).toEqual([
        '9/5 起',
        '10/5 起',
        '9/10 起',
        '12/31 起',
      ]);
      // 右側「日期 · 分校」與「經手人 日期 時間」同一個格式
      expect(qa('event-meta').map((e) => e.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
        expect.stringMatching(/^9\/5 · 本校 9\/5 \d{2}:\d{2}$/),
        expect.stringMatching(/^10\/5 · 本校 10\/5 \d{2}:\d{2}$/),
        expect.stringMatching(/^9\/10 · 本校 9\/10 \d{2}:\d{2}$/),
        expect.stringMatching(/^12\/31 · 本校 12\/31 \d{2}:\d{2}$/),
      ]);
    });

    describe('工具列（#3062，共用 app-filter-bar）', () => {
      const root = () => fixture.nativeElement as HTMLElement;
      const bar = () => root().querySelector('[role="search"][aria-label="篩選報名紀錄"]')!;

      // #3108 計畫席 12-18：灰帶留期間（前導）、開課班、事件；狀態收進「更多篩選」
      it('一條灰帶：期間、學生、開課班、事件在帶上，狀態在「更多篩選」裡；沒有分校欄', async () => {
        await setup();
        expect(bar().contains(q('student-filter'))).toBe(true);
        for (const key of ['month', 'class', 'event'])
          expect(bar().querySelector(`[data-testid="filter-bar-${key}"]`)).not.toBeNull();
        expect(bar().querySelector('[data-testid="filter-bar-status"]')).toBeNull();
        const more = bar().querySelector<HTMLElement>('[data-testid="filter-bar-more"]')!;
        expect(more.textContent!.replace(/\s+/g, ' ').trim()).toBe('更多篩選');
        more.click();
        fixture.detectChanges();
        const status = document.querySelector('[data-testid="filter-more-status"]')!;
        expect(status.querySelector('legend')!.textContent!.trim()).toBe('狀態');
        expect(root().textContent).not.toContain('分校範圍');
      });

      it('下拉鈕寫「標籤＋值」：沒篩寫全部，期間寫目前期間', async () => {
        await setup();
        const text = (key: string) =>
          q(`filter-bar-${key}`)!
            .querySelector('.p-select-label')!
            .textContent!.replace(/\s+/g, '');
        // ngModel 寫進 p-select 要等一拍
        await fixture.whenStable();
        fixture.detectChanges();
        expect(text('month')).toBe('期間近30天');
        expect(text('class')).toBe('開課班全部');
        expect(text('event')).toBe('事件全部');

        component['onEventChange']('left');
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();
        expect(text('event')).toBe('事件退班');
      });

      it('總數行的 chip 寫全名，按 ✕ 只清那一個並重查', async () => {
        await setup();
        component['onClassChange']('class-2');
        component['onStatusChange']('withdrawal');
        expect(chipLabels()).toEqual(['開課班：國三英文 B', '狀態：退班']);

        listMock.mockClear();
        qa('filter-chip-remove')[0].click();
        expect(chipLabels()).toEqual(['狀態：退班']);
        expect(listMock.mock.calls.at(-1)![0].classId).toBeUndefined();
        expect(listMock.mock.calls.at(-1)![0].status).toBe('withdrawal');
      });

      it('手機 sheet 的期間：「近 30 天」「不限期間」排最前兩格，其餘月份照新到舊', async () => {
        await setup();
        q('filter-bar-toggle')!.click();
        fixture.detectChanges();
        const labels = [
          ...document.querySelectorAll('[data-testid="filter-sheet-month"] button'),
        ].map((b) => b.textContent!.trim());
        expect(labels.slice(0, 3)).toEqual(['近 30 天', '不限期間', '2027 年 3 月']);
        expect(labels).toHaveLength(14);
      });

      it('手機「篩選」鈕寫生效數（期間不算）', async () => {
        await setup();
        expect(q('filter-bar-count')).toBeNull();
        component['onMonthChange']('2026-08');
        fixture.detectChanges();
        expect(q('filter-bar-count')).toBeNull();
        component['onEventChange']('left');
        component['onStatusChange']('void');
        fixture.detectChanges();
        expect(q('filter-bar-count')!.textContent!.trim()).toBe('2');
      });
    });

    it('事件 pill：新報名黑框、退班紅、停權與作廢灰', async () => {
      await setup([
        enrollment({ id: 'a', status: 'active' }),
        enrollment({ id: 'b', status: 'withdrawal', effectiveTo: '2026-08-14' }),
        enrollment({ id: 'c', status: 'suspended', statusChangedAt: '2026-08-10' }),
        enrollment({ id: 'd', status: 'void', effectiveTo: '2026-08-12' }),
      ]);

      const [joined, left, paused, voided] = qa('event-pill');
      expect(joined.classList).toContain('ring-zinc-900');
      expect(left.classList).toContain('text-error-700');
      expect(paused.classList).toContain('ring-zinc-300');
      expect(voided.classList).toContain('ring-zinc-300');
    });

    it('經手人只在新報名列顯示，退班不編造', async () => {
      await setup([
        enrollment({ id: 'a', status: 'active', createdByName: '林主任' }),
        enrollment({
          id: 'b',
          status: 'withdrawal',
          effectiveTo: '2026-08-14',
          createdByName: '林主任',
        }),
      ]);

      const [joined, left] = qa('handler-text');
      expect(joined.textContent).toContain('林主任');
      expect(left.textContent).not.toContain('林主任');
    });

    it('選學生會帶 studentId 重查並回到第一頁；清空就不帶', async () => {
      await setup();
      component['onPageChange'](3);
      listMock.mockClear();

      component['onStudentChange']({ id: 'stu-9', name: '王小明' } as never);
      expect(listMock.mock.calls[0][0].studentId).toBe('stu-9');
      expect(listMock.mock.calls[0][0].page).toBe(1);

      // 打字中（字串）不算選到人
      listMock.mockClear();
      component['onStudentChange']('王');
      expect(listMock.mock.calls[0][0].studentId).toBeUndefined();
    });

    it('#1100 #30 打字沒選人：等 300ms 用部分姓名查（一次多位）；選到人就改帶 id、不帶名字', async () => {
      await setup();
      vi.useFakeTimers();
      try {
        listMock.mockClear();
        component['onStudentChange']('王');
        component['onStudentChange']('王小');
        expect(listMock).not.toHaveBeenCalled();
        vi.advanceTimersByTime(300);
        expect(listMock).toHaveBeenCalledTimes(1);
        expect(listMock.mock.calls[0][0]).toMatchObject({ studentName: '王小', page: 1 });
        expect(component['hasFilter']()).toBe(true);

        listMock.mockClear();
        component['onStudentChange']({ id: 'stu-9', name: '王小明' } as never);
        vi.advanceTimersByTime(300);
        expect(listMock).toHaveBeenCalledTimes(1);
        expect(listMock.mock.calls[0][0].studentId).toBe('stu-9');
        expect(listMock.mock.calls[0][0].studentName).toBeUndefined();

        // 清空：只有空白也算清空
        listMock.mockClear();
        component['onStudentChange']('  ');
        vi.advanceTimersByTime(300);
        expect(listMock.mock.calls.at(-1)![0].studentId).toBeUndefined();
        expect(listMock.mock.calls.at(-1)![0].studentName).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('打字查學生走學生搜尋，不是前端濾', async () => {
      await setup();
      studentsListMock.mockReturnValue(
        of({ data: [{ id: 'stu-9', name: '王小明' }], meta: { total: 1 } }),
      );

      component['studentSearch'].search('王');

      expect(studentsListMock).toHaveBeenCalledWith({ search: '王', pageSize: 10 });
      expect(component['studentSearch'].suggestions()).toHaveLength(1);
    });

    it('選開課班會帶 classId 重查；班級選項來自班級清單', async () => {
      await setup();
      listMock.mockClear();

      expect(component['classOptions']().map((o) => o.label)).toEqual([
        '全部班級',
        '國二數學 A',
        '國三英文 B',
      ]);
      component['onClassChange']('class-2');

      expect(listMock.mock.calls[0][0].classId).toBe('class-2');
      expect(chipLabels()).toEqual(['開課班：國三英文 B']);
    });

    it('班級清單讀不到只是少一個選項，列表照常', async () => {
      classesListMock.mockReset();
      await setup();
      // setup 內已 mockReturnValue；這裡模擬失敗後的狀態：只剩「全部班級」
      component['classOptions'].set([{ label: '全部班級', value: null, endDate: null }]);
      expect(component['classOptions']()).toHaveLength(1);
      expect(component['rows']()).toHaveLength(1);
    });

    it('清除篩選：學生、班級、狀態一起清掉並重查，期間不動', async () => {
      await setup();
      component['onClassChange']('class-1');
      component['onStatusChange']('withdrawal');
      component['onMonthChange']('2026-08');
      listMock.mockClear();

      component['clearFilters']();

      const call = listMock.mock.calls[0][0];
      expect(call.classId).toBeUndefined();
      expect(call.status).toBeUndefined();
      expect(call.studentId).toBeUndefined();
      expect(call.from).toBe('2026-08-01');
      expect(component['hasFilter']()).toBe(false);
    });

    it('有篩選時摘要出現「清除篩選」，空狀態也有', async () => {
      await setup();
      expect(q('clear-filters')).toBeNull();

      component['onStatusChange']('withdrawal');
      listMock.mockReturnValue(
        of({ data: [], meta: { total: 0, page: 1, pageSize: 20, totalPages: 0 } }),
      );
      component['onStatusChange']('suspended');
      fixture.detectChanges();

      expect(q('empty')).not.toBeNull();
      expect(q('clear-filters')).not.toBeNull();
      // 篩選造成的空：給清除篩選，不教人去報名
      expect(q('empty-prev')).toBeNull();
    });

    it('點學生名只進學生檔案，不會同時開班級', async () => {
      await setup();

      const link = q('student-link') as HTMLAnchorElement;
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(event);

      expect(navigateMock).not.toHaveBeenCalled();
      expect(link.getAttribute('href')).toBe('/admin/students/stu-1');
    });

    it('班名是連到班級詳情的連結（A6 .ev__cls），點它不會再觸發整列導頁', async () => {
      await setup();

      const link = q('class-link') as HTMLAnchorElement;
      expect(link.textContent?.trim()).toBe('國二數學 A');
      expect(link.getAttribute('href')).toBe('/admin/courses/course-1/classes/class-1');
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      expect(navigateMock).not.toHaveBeenCalled();
    });

    it('分頁：上一頁／下一頁與「第 x／y 頁」；第一頁沒有上一頁', async () => {
      await setup([enrollment()], 45);

      expect(q('page-indicator')!.textContent).toContain('第 1／3 頁');
      expect((q('prev-page') as HTMLButtonElement).disabled).toBe(true);

      listMock.mockClear();
      (q('next-page') as HTMLButtonElement).click();
      expect(listMock.mock.calls[0][0].page).toBe(2);
    });

    it('只有一頁就不畫分頁', async () => {
      await setup();
      expect(q('page-indicator')).toBeNull();
    });
  });

  describe('Hero 數字句、事件計數與事件篩選（#1507）', () => {
    const hero = () => q('hero-title')!.textContent!.replace(/\s+/g, '');

    it('照期間寫「新報名 N 筆，退班 M 筆。」', async () => {
      await setup();
      countsMock.mockReturnValue(of({ data: { joined: 12, left: 3, paused: 1, voided: 0 } }));
      component['onMonthChange']('last30');
      fixture.detectChanges();
      expect(hero()).toBe('近30天新報名12筆，退班3筆。');

      component['onMonthChange']('2026-08');
      fixture.detectChanges();
      expect(hero()).toBe('8月新報名12筆，退班3筆。');

      component['onMonthChange']('');
      fixture.detectChanges();
      expect(hero()).toBe('這段期間新報名12筆，退班3筆。');
    });

    it('四個數都是 0 寫「沒有報名進出」', async () => {
      await setup();
      countsMock.mockReturnValue(of({ data: { joined: 0, left: 0, paused: 0, voided: 0 } }));
      component['onMonthChange']('last30');
      fixture.detectChanges();

      expect(hero()).toBe('近30天沒有報名進出。');
    });

    // #1524：載入中不能說成「沒有」，失敗也不能寫 0
    it('計數載入中或失敗時，標題是頁名，不寫數字；列表照常', async () => {
      await setup();
      countsMock.mockReturnValue(NEVER);
      component['onMonthChange']('2026-08');
      fixture.detectChanges();
      expect(hero()).toBe(RoutesCatalog.ADMIN_ENROLLMENTS.label);
      expect(qa('event-count')).toHaveLength(0);

      countsMock.mockReturnValue(throwError(() => new Error('boom')));
      component['onMonthChange']('2026-09');
      fixture.detectChanges();
      expect(hero()).toBe(RoutesCatalog.ADMIN_ENROLLMENTS.label);
      expect(qa('enrollment-row')).toHaveLength(1);
    });

    it('摘要：共 N 筆之後列四種事件數', async () => {
      await setup();
      countsMock.mockReturnValue(of({ data: { joined: 5, left: 2, paused: 1, voided: 1 } }));
      component['onMonthChange']('last30');
      fixture.detectChanges();

      expect(qa('event-count').map((el) => el.textContent!.replace(/\s+/g, ''))).toEqual([
        '·新報名5',
        '·退班2',
        '·停權中1',
        '·作廢1',
      ]);
    });

    it('計數跟著期間、學生、班、狀態、分校走，但不帶分頁', async () => {
      await setup();
      component['onClassChange']('class-1');
      component['onStatusChange']('withdrawal');

      const call = countsMock.mock.calls.at(-1)![0];
      expect(call).toMatchObject({ classId: 'class-1', status: 'withdrawal', from: ago(29) });
      expect(call.page).toBeUndefined();
      expect(call.event).toBeUndefined();

      countsMock.mockClear();
      component['onPageChange'](2);
      expect(countsMock).not.toHaveBeenCalled();
    });

    // 計畫席 10-10 裁 (a)：照 A6，選「退班」時新報名寫 0
    it('選事件：列表帶 event；計數只留那一種，其他歸零；篩選摘要與清除都算它', async () => {
      await setup();
      countsMock.mockReturnValue(of({ data: { joined: 5, left: 2, paused: 1, voided: 0 } }));
      listMock.mockClear();

      component['onEventChange']('left');
      fixture.detectChanges();

      expect(listMock.mock.calls[0][0].event).toBe('left');
      expect(hero()).toBe('近30天新報名0筆，退班2筆。');
      expect(chipLabels()).toEqual(['事件：退班']);
      expect(component['hasFilter']()).toBe(true);

      listMock.mockClear();
      component['clearFilters']();
      expect(listMock.mock.calls[0][0].event).toBeUndefined();
      expect(component['event']()).toBeNull();
    });

    it('有指定事件時 pill 寫那件事：報了又退的人在「新報名」篩選下是新報名', async () => {
      const churned = enrollment({
        status: 'withdrawal',
        effectiveFrom: ago(8),
        effectiveTo: ago(2),
      });
      await setup([churned]);
      expect(q('event-pill')!.textContent).toContain('退班');

      component['onEventChange']('joined');
      fixture.detectChanges();
      expect(q('event-pill')!.textContent).toContain('新報名');
    });

    it('退班副行分「辦理退班」與「到期結束」；到期結束的狀態欄寫「已結束」不寫在學', async () => {
      await setup([
        enrollment({ id: 'w', status: 'withdrawal', effectiveTo: ago(5) }),
        enrollment({ id: 'x', status: 'active', effectiveTo: ago(3) }),
        // 排定日還沒到：仍是新報名、在學，沒有副行
        enrollment({ id: 'y', status: 'active', effectiveTo: ago(-20) }),
        // effective_to 當天還在籍：歸成退班（同 API 的 ≤），狀態欄還不是「已結束」
        enrollment({ id: 'z', status: 'active', effectiveTo: TODAY }),
      ]);

      expect(component['rows']().map((r) => r.event.kind)).toEqual([
        'left',
        'left',
        'joined',
        'left',
      ]);
      expect(qa('event-note').map((el) => el.textContent!.trim())).toEqual([
        '辦理退班',
        '到期結束',
        '到期結束',
      ]);
      expect(qa('status-text').map((el) => el.textContent!.trim())).toEqual([
        '退班',
        '已結束',
        '在學',
        '在學',
      ]);
    });

    // charter #1524：每條 switchMap 要有亂序 spec —— 先發的慢回應不能蓋掉後發的
    it('列表亂序回應：只認最後一次條件的結果', async () => {
      await setup();
      const slow = new Subject<EnrollmentListResponse>();
      const fast = new Subject<EnrollmentListResponse>();
      listMock.mockReturnValueOnce(slow).mockReturnValueOnce(fast);

      component['onStatusChange']('withdrawal');
      component['onStatusChange']('suspended');
      fast.next({
        data: [enrollment({ id: 'new' })],
        meta: { total: 1, page: 1, pageSize: 20, totalPages: 1 },
      });
      slow.next({
        data: [enrollment({ id: 'old' })],
        meta: { total: 1, page: 1, pageSize: 20, totalPages: 1 },
      });

      expect(component['rows']().map((r) => r.enrollment.id)).toEqual(['new']);
    });

    it('計數亂序回應：只認最後一次條件的結果', async () => {
      await setup();
      const slow = new Subject<{ data: typeof COUNTS }>();
      const fast = new Subject<{ data: typeof COUNTS }>();
      countsMock.mockReturnValueOnce(slow).mockReturnValueOnce(fast);

      component['onStatusChange']('withdrawal');
      component['onStatusChange']('suspended');
      fast.next({ data: { joined: 2, left: 0, paused: 7, voided: 0 } });
      slow.next({ data: { joined: 9, left: 9, paused: 0, voided: 0 } });

      expect(component['counts']()).toEqual({ joined: 2, left: 0, paused: 7, voided: 0 });
    });
  });

  describe('從費用方案「N 筆報名在用」進來（#1314 F1b）', () => {
    it('帶 feeTemplateId 篩、期間改全部（「N 筆在用」不分時候）；摘要寫方案名，計數同一批', async () => {
      await setup([enrollment()], 1, { feeTemplateId: 'ft-1' });
      const params = listMock.mock.calls.at(-1)![0];
      expect(params.feeTemplateId).toBe('ft-1');
      expect(params.from).toBeUndefined();
      expect(countsMock.mock.calls.at(-1)![0].feeTemplateId).toBe('ft-1');
      expect(chipLabels()).toEqual(['費用方案：國中月繳']);
    });

    it('清除篩選：方案也拿掉，網址上的參數一起清', async () => {
      await setup([enrollment()], 1, { feeTemplateId: 'ft-1' });
      fixture.detectChanges();
      q('clear-filters')!.click();
      expect(listMock.mock.calls.at(-1)![0].feeTemplateId).toBeUndefined();
      expect(navigateMock).toHaveBeenCalledWith(
        [],
        expect.objectContaining({ queryParams: { feeTemplateId: null } }),
      );
    });

    it('按「費用方案」chip 的 ✕：方案篩選拿掉、網址參數一起清（#3062 二讀 E1）', async () => {
      await setup([enrollment()], 1, { feeTemplateId: 'ft-1' });
      fixture.detectChanges();
      const chip = qa('filter-chip-remove').find((b) => b.textContent!.includes('費用方案'))!;
      chip.click();
      fixture.detectChanges();
      expect(listMock.mock.calls.at(-1)![0].feeTemplateId).toBeUndefined();
      expect(navigateMock).toHaveBeenCalledWith(
        [],
        expect.objectContaining({ queryParams: { feeTemplateId: null } }),
      );
      expect(chipLabels().some((l) => l.includes('費用方案'))).toBe(false);
    });

    it('沒帶參數：不篩方案，期間維持近 30 天', async () => {
      await setup();
      const params = listMock.mock.calls.at(-1)![0];
      expect(params.feeTemplateId).toBeUndefined();
      expect(params.from).toBeDefined();
      expect(feeTemplatesListMock).not.toHaveBeenCalled();
    });
  });

  describe('列尾 ⋯（#1314 EN1）：只是入口，開班級頁同一支對話框', () => {
    type Item = { label?: string; command?: () => void };
    const items = () => (component as unknown as { rowMenuItems: () => Item[] }).rowMenuItems();
    const openMenu = () => {
      q('row-menu')!.click();
      fixture.detectChanges();
    };
    // 元件自己 provide DialogService（遮蔽 TestBed），spy 要掛在元件的 injector 上
    const dialogOpen = () => vi.spyOn(fixture.debugElement.injector.get(DialogService), 'open');

    it('進行中的報名：計費設定／退班／到班級詳情；點 ⋯ 不會觸發整列導頁', async () => {
      await setup();
      openMenu();
      expect(items().map((i) => i.label)).toEqual(['計費設定', '退班', '到班級詳情']);
      expect(navigateMock).not.toHaveBeenCalled();
    });

    it('退班／作廢是終態：只剩到班級詳情', async () => {
      await setup([enrollment({ status: 'withdrawal', effectiveTo: ago(3) })]);
      openMenu();
      expect(items().map((i) => i.label)).toEqual(['到班級詳情']);
    });

    it('計費設定開的是班級頁那支 EnrollmentBillingDialog，存了就重抓', async () => {
      await setup();
      const open = dialogOpen().mockReturnValue({ onClose: of(enrollment()) } as never);
      openMenu();
      listMock.mockClear();
      items()[0].command!();
      expect(open).toHaveBeenCalledWith(
        EnrollmentBillingDialogComponent,
        expect.objectContaining({ data: { enrollment: expect.objectContaining({ id: 'enr-1' }) } }),
      );
      expect(listMock).toHaveBeenCalled();
    });

    it('退班：開共用的退班視窗，退成了提示並回第一頁重抓；關掉不動（#3300）', async () => {
      await setup();
      const open = dialogOpen();
      const withdraw = (result: unknown) => {
        open.mockReturnValueOnce({ onClose: of(result) } as never);
        openMenu();
        listMock.mockClear();
        items().find((i) => i.label === '退班')!.command!();
        return listMock.mock.calls.length;
      };
      expect(withdraw(undefined)).toBe(0);
      expect(open).toHaveBeenCalledWith(
        WithdrawDialogComponent,
        expect.objectContaining({ data: { enrollment: expect.objectContaining({ id: 'enr-1' }) } }),
      );
      expect(withdraw({ kind: 'withdrawn', due: 0, refund: 0 })).toBeGreaterThan(0);
      expect(messageAdd).toHaveBeenCalledWith(
        expect.objectContaining({ summary: '已退班', detail: '陳大同・國二數學 A' }),
      );
    });

    it('沒有財務管理權限：看不到「計費設定」「退班」（R36、R23）', async () => {
      permissions = ['manage_students'];
      await setup();
      openMenu();
      expect(items().map((i) => i.label)).toEqual(['到班級詳情']);
    });
  });

  it('預定退班（#3405）：上課中的寫上到哪天；自動退班的寫帳還沒算、⋯ 有「算退班的帳」，要財務管理', async () => {
    const scheduledWithdrawal = { lastDay: '2026-08-14', reason: '搬家' };
    const rows = [
      enrollment({ id: 'a', status: 'active', scheduledWithdrawal }),
      enrollment({ id: 'b', status: 'withdrawal', effectiveTo: '2026-08-14', scheduledWithdrawal }),
      enrollment({ id: 'c', status: 'withdrawal', effectiveTo: '2026-08-14' }),
    ];
    const menu = () =>
      rows.map((row) => {
        component['menuRow'].set(row);
        return component['rowMenuItems']().map((i) => i.label);
      });
    await setup(rows);
    const text = fixture.nativeElement.textContent;
    expect(text.match(/上到 8\/14/g)).toHaveLength(1);
    expect(text.match(/帳還沒算/g)).toHaveLength(1);
    expect(menu()).toEqual([
      ['計費設定', '退班', '到班級詳情'],
      ['算退班的帳', '到班級詳情'],
      ['到班級詳情'],
    ]);
  });

  // #2924 A3：報名 API 要 manage_students，只有 basic_operations 的不畫「直接報名」
  it('沒有 manage_students：不畫「直接報名」', async () => {
    permissions = ['basic_operations'];
    await setup();
    expect(q('direct-enroll')).toBeNull();
    expect(q('enrollments-page-menu-mobile')).toBeNull();
  });

  // #3157 手機減法（盤點表：直接報名折——現場報名在櫃台辦）：手機沒有底部欄，收進搜尋那一行的 ⋯
  it('手機：沒有底部欄；搜尋那一行的 ⋯ 裡只有「直接報名」，按了打開同一個對話框', async () => {
    await setup();
    const proto = HTMLDialogElement.prototype as any;
    proto.showModal = function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('.page-actions__dock')).toBeNull();
    const menu = q('enrollments-page-menu-mobile')!;
    expect(menu.getAttribute('aria-label')).toBe('更多動作');
    expect(menu.closest('.filter-bar__search')).not.toBeNull();
    expect(menu.classList).toContain('min-[640.02px]:hidden');
    const items = (component as any).mobilePageMenuItems as {
      label: string;
      command: () => void;
    }[];
    expect(items.map((i) => i.label)).toEqual(['直接報名']);
    items[0].command();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(q('direct-enroll-dialog')?.hasAttribute('open')).toBe(true);
  });

  it('桌機：「直接報名」照舊在工具列（<640 才藏）', async () => {
    await setup();
    expect(q('direct-enroll')!.textContent).toContain('直接報名');
    expect(q('direct-enroll')!.classList).toContain('max-[640.02px]:hidden');
  });

  it('直接報名（#1314 EN2）：工具列的按鈕打開對話框，報名成功回第一頁重抓', async () => {
    await setup();
    const proto = HTMLDialogElement.prototype as any;
    proto.showModal = function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    q('direct-enroll')!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(q('direct-enroll-dialog')?.hasAttribute('open')).toBe(true);
    listMock.mockClear();
    (component as unknown as { onDirectEnrolled: (e: unknown) => void }).onDirectEnrolled(
      enrollment(),
    );
    expect(listMock).toHaveBeenCalledWith(expect.objectContaining({ page: 1 }));
  });
});
