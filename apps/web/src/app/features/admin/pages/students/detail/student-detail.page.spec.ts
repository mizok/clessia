import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { LIST_RETURN } from '@core/list-return.service';
import { SystemClockService } from '@core/system-clock.service';
import { ActivatedRoute, convertToParamMap, provideRouter, Router } from '@angular/router';
import { Subject, BehaviorSubject, NEVER, map, of, throwError, type Observable } from 'rxjs';
import { DialogService } from 'primeng/dynamicdialog';
import { CheckinBackfillDialogComponent } from './checkin-backfill-dialog/checkin-backfill-dialog.component';

import { WithdrawDialogComponent } from '../../enrollments/withdraw-dialog/withdraw-dialog.component';
import { StudentDetailPage } from './student-detail.page';
import { StudentsService, type StudentAttendanceDays } from '@core/students.service';
import { ScoresService } from '@core/scores.service';
import { LeaveService } from '@core/leave.service';
import {
  LEAVE_DIALOG_CONTENT_STYLE,
  LeaveFormDialogComponent,
} from '@shared/components/leave-form-dialog/leave-form-dialog.component';
import { EnrollmentsService, type Enrollment } from '@core/enrollments.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { AuthService } from '@core/auth.service';
import { CheckinCardsService } from '@core/checkin-cards.service';
import { OrgSettingsService } from '@core/org-settings.service';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { MessageService } from 'primeng/api';
import { ReferenceDataService } from '@core/reference-data.service';

describe('StudentDetailPage', () => {
  let fixture: ComponentFixture<StudentDetailPage>;
  /** 到班卡（#1100 #42）：補發／作廢要 manage_students */
  let permissions = ['manage_students', 'manage_courses'];
  const checkinCardsMock = {
    reissue: vi.fn(),
    revoke: vi.fn(),
    get: vi.fn(() =>
      of({ active: { last4: 'CDEF', issuedAt: '2026-10-02T03:00:00Z' }, hasAnyCard: true }),
    ),
  };

  const seedStudentId = '61000000-0000-0000-0000-000000000001';
  const paramMap$ = new BehaviorSubject(convertToParamMap({ id: seedStudentId }));

  const studentsServiceMock: Record<string, ReturnType<typeof vi.fn>> = {
    get: vi.fn(() =>
      of({
        data: {
          id: seedStudentId,
          orgId: 'org-1',
          name: '出勤測試學生01',
          grade: 'J1',
          school: '測試國中',
          birthday: null,
          gender: null,
          phone: null,
          email: null,
          address: null,
          emergencyContactName: null,
          emergencyContactPhone: null,
          notes: null,
          isActive: true,
          parentNames: [],
          campusNames: [],
          hasEnrollments: true,
          createdAt: '2026-04-01T00:00:00Z',
          updatedAt: '2026-04-01T00:00:00Z',
          parents: [],
        },
      }),
    ),
  };

  /** 只有一校（日到班）：出勤章直接是到班格，沒有分校 pill */
  const oneDailyCampus = (
    days: StudentAttendanceDays['days'],
    summary: StudentAttendanceDays['summary'],
  ): StudentAttendanceDays => ({
    days,
    summary,
    today: null,
    nextSession: { date: '2026-10-17', startTime: '15:00:00', className: '數學 A' },
    campuses: [{ campusId: 'cp-a', name: 'A 校', mode: 'daily_checkin', days, summary }],
  });
  const attendance = oneDailyCampus(
    [
      { date: '2026-09-05', state: 'came', dailyCheckin: false, sessions: [] },
      { date: '2026-09-12', state: 'absent', dailyCheckin: false, sessions: [] },
      { date: '2026-10-17', state: 'future', dailyCheckin: false, sessions: [] },
    ],
    { due: 2, came: 1, absentDates: ['2026-09-12'] },
  );
  studentsServiceMock['attendanceDays'] = vi.fn(() => of(attendance));
  const scoresServiceMock = {
    getStudentSummary: vi.fn(() =>
      of({
        data: {
          studentId: seedStudentId,
          studentName: 'x',
          subjects: [
            {
              subjectName: '英文',
              academySum: 92,
              academyTotalSum: 100,
              schoolAvg: null,
              totalRecords: 1,
            },
          ],
        },
      }),
    ),
  };
  const leaveServiceMock = {
    list: vi.fn(() => of({ data: [], meta: { total: 0, page: 1, pageSize: 50, totalPages: 1 } })),
  };
  const dialogOpen = vi.fn();

  const enrollmentsServiceMock = {
    // `data` 標型別 —— 不標的話會被推論成 `never[]`，
    // 之後用 `mockReturnValue` 餵真的 enrollment 進去會編譯失敗
    list: vi.fn(() =>
      of({
        data: [] as Enrollment[],
        meta: { total: 0, page: 1, pageSize: 50, totalPages: 1 },
      }),
    ),
    create: vi.fn(() =>
      of({
        data: {
          id: 'enrollment-1',
          classId: 'class-1',
          studentId: seedStudentId,
        },
      }),
    ),
  };

  beforeEach(async () => {
    studentsServiceMock['get'].mockClear();
    studentsServiceMock['attendanceDays'].mockClear();
    dialogOpen.mockReset();
    enrollmentsServiceMock.list.mockClear();
    enrollmentsServiceMock.create.mockClear();

    await TestBed.configureTestingModule({
      imports: [StudentDetailPage],
      providers: [
        provideRouter([]),
        // 頁上掛著直接報名對話框（加入班級＝開單，12-07）：它要 toast 與價目表／繳費期
        MessageService,
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StudentsService, useValue: studentsServiceMock },
        { provide: EnrollmentsService, useValue: enrollmentsServiceMock },
        { provide: ScoresService, useValue: scoresServiceMock },
        { provide: LeaveService, useValue: leaveServiceMock },
        { provide: DialogService, useValue: { open: dialogOpen } },
        { provide: OverlayContainerService, useValue: { getContainer: () => null } },
        {
          provide: AuthService,
          useValue: {
            activeRole: () => 'admin',
            hasPermission: (p: string) => permissions.includes(p),
          },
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
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { paramMap: convertToParamMap({ id: seedStudentId }) },
            paramMap: paramMap$.asObservable(),
          },
        },
      ],
    })
      // 頁面自己 `providers: [DialogService]`，只在 providers 陣列放 mock 蓋不掉
      .overrideProvider(DialogService, { useValue: { open: dialogOpen } })
      .compileComponents();

    fixture = TestBed.createComponent(StudentDetailPage);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  // #3551：選單的同一個網址不帶記號，才分得出是返回
  it('上方的返回連結帶「返回」記號', () => {
    const nav = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLAnchorElement>('a[href="/admin/students"]')!
      .click();
    expect(nav.mock.calls[0][0].toString()).toBe('/admin/students');
    expect(nav.mock.calls[0][1]?.info).toBe(LIST_RETURN);
  });

  it('找不到學生時的「返回列表」也帶記號', () => {
    const nav = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    (fixture.componentInstance as unknown as { goBack: () => void }).goBack();
    expect(nav).toHaveBeenCalledWith(['/admin/students'], { info: LIST_RETURN });
  });

  // #1705：學生檔案的摺疊列（含帳單章）同一組，一次只開一個 —— 帳單章是另一個元件，名字要自己對上
  it('所有摺疊列（含帳單章）同一個 name', () => {
    const colls = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLDetailsElement>(
        'details.coll',
      ),
    ];
    // 預設權限沒有 manage_finance：沒有帳單章（#2867）；有 manage_students：有學生帳號列
    expect(colls.length).toBe(5); // 成績、紀錄、家長、學生帳號、基本資料
    expect(new Set(colls.map((d) => d.getAttribute('name')))).toEqual(new Set(['student-folds']));
  });

  it('學生帳號列只給 manage_students（建帳號＝管理學生資料）', async () => {
    const fold = (f: ComponentFixture<StudentDetailPage>) =>
      (f.nativeElement as HTMLElement).querySelector('app-student-account-fold');
    expect(fold(fixture)).not.toBeNull();
    permissions = ['basic_operations'];
    const other = TestBed.createComponent(StudentDetailPage);
    other.detectChanges();
    await other.whenStable();
    expect(fold(other)).toBeNull();
    permissions = ['manage_students', 'manage_courses'];
  });

  // #2867：帳單 API 要 manage_finance —— 沒有就整章不畫，不要畫一章「載入失敗」
  describe('帳單章跟財務權限走', () => {
    const titles = (f: ComponentFixture<StudentDetailPage>) =>
      [...(f.nativeElement as HTMLElement).querySelectorAll('details.coll h2')].map((h) =>
        h.textContent?.trim(),
      );

    it('沒有 manage_finance：沒有帳單章、不打帳單 API、沒有「載入失敗」', () => {
      const http = TestBed.inject(HttpTestingController);
      expect(titles(fixture)).not.toContain('帳單');
      expect(http.match((r) => r.url.includes('/api/invoices'))).toHaveLength(0);
      expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('載入失敗');
    });

    it('有 manage_finance：畫帳單章', async () => {
      permissions = ['manage_students', 'manage_finance', 'manage_courses'];
      try {
        const other = TestBed.createComponent(StudentDetailPage);
        other.detectChanges();
        await other.whenStable();
        other.detectChanges();
        expect(titles(other)).toContain('帳單');
      } finally {
        permissions = ['manage_students', 'manage_courses'];
      }
    });
  });

  // #2924 A22：範圍外／不存在的網址只出一組字（原本另有「載入失敗／無法載入學生資料」notice 同時出）
  it.each([
    [404, '找不到學生資料', '可能已刪除，或不在你管理的分校', '無法載入'],
    [500, '無法載入學生資料', '請稍後再試', '找不到'],
  ])('讀學生 %s：空狀態「%s」，不另起載入失敗的提示', async (status, title, desc, absent) => {
    studentsServiceMock['get'].mockReturnValueOnce(throwError(() => ({ status })));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const f = TestBed.createComponent(StudentDetailPage);
    f.detectChanges();
    await f.whenStable();
    const text = (f.nativeElement as HTMLElement).textContent!.replace(/\s+/g, '');
    expect(text).toContain(title);
    expect(text).toContain(desc.replace(/\s+/g, ''));
    expect(text).not.toContain('載入失敗');
    expect(text).not.toContain(absent);
    // 找不到配 not-found；載入失敗不配圖（#3074）
    expect(
      (f.nativeElement as HTMLElement)
        .querySelector('[data-testid="empty-state-illustration"]')
        ?.getAttribute('src') ?? null,
    ).toBe(status === 404 ? '/illustrations/empty/not-found-256.png' : null);
  });

  it('loads student and enrollments from route params', () => {
    expect(studentsServiceMock['get']).toHaveBeenCalledWith(seedStudentId);
    expect(enrollmentsServiceMock.list).toHaveBeenCalledWith({
      studentId: seedStudentId,
      pageSize: 50,
    });
  });

  // 報名一律開單（12-07）：選好班不再直接建報名，改開直接報名對話框（預填學生＋班）開單；
  // 撞課、額滿、已在班上由那支對話框處理
  it('選好班 → 開直接報名對話框，預填學生與班，不自己打 create', () => {
    const cmp = fixture.componentInstance as unknown as {
      addToClass: (cls: { id: string; name: string; endDate?: string }) => void;
      directEnroll: () => { open: (prefill: unknown) => void };
      enrollClassOptions: () => unknown;
      student: () => unknown;
    };
    const open = vi.spyOn(cmp.directEnroll(), 'open').mockImplementation(() => undefined);
    cmp.addToClass({ id: 'class-1', name: '數學 B', endDate: '2027-02-10' });
    expect(open).toHaveBeenCalledWith({ student: cmp.student(), classId: 'class-1' });
    expect(cmp.enrollClassOptions()).toEqual([
      { label: '數學 B', value: 'class-1', endDate: '2027-02-10' },
    ]);
    expect(enrollmentsServiceMock.create).not.toHaveBeenCalled();
  });

  /**
   * **#638 這支最容易做錯的地方，所以用測試釘住條件的兩側。**
   *
   * 「還沒開帳」是 `enrollment-rules` 6.2 明寫的**合法暫時狀態**；
   * 「沒有計費模式」才是一筆永遠收不到錢的報名。
   *
   * 條件抓寬的代價很具體：行政每建一筆正常的延後開帳報名都會看到警告，
   * **而每天早上紅一次的東西一週內就會被學會忽略** —— 那時真正該看的也一起沒了。
   */
  describe('needsBillingSetup 的邊界（#638）', () => {
    const check = (e: Partial<Enrollment>) =>
      (
        fixture.componentInstance as unknown as { needsBillingSetup: (x: Enrollment) => boolean }
      ).needsBillingSetup(e as Enrollment);

    it('沒有計費模式 → 要提示', () => {
      expect(check({ billingMode: null })).toBe(true);
    });

    it('有模式就不提示，即使還沒開帳 —— 延後開帳是合法的', () => {
      expect(check({ billingMode: 'monthly' })).toBe(false);
      expect(check({ billingMode: 'period' })).toBe(false);
    });

    /**
     * `session_pack` 永遠不進月結 run（買包時才開帳），看起來很像
     * 「不會被收錢」—— **但它是有模式的**。有人想補一個 session_pack 特判時，
     * 這條會擋住。
     */
    it('陷阱：session_pack 是有模式的，不算異常', () => {
      expect(check({ billingMode: 'session_pack' })).toBe(false);
    });
  });

  describe('A6 換形（#1314 SD）', () => {
    // 到班格按月摺疊看「今天」：釘在 10/10，fixture 的 9、10 月都在最近 8 週內
    // （外層 beforeEach 已建好注入器，不能 overrideProvider；頁面建立時才讀 todayTaipei）
    beforeEach(() => {
      Object.defineProperty(TestBed.inject(SystemClockService), 'todayTaipei', {
        value: signal('2026-10-10'),
      });
    });

    async function renderWithEnrollment() {
      enrollmentsServiceMock.list.mockReturnValue(
        of({
          data: [
            {
              id: 'enrollment-1',
              studentId: seedStudentId,
              classId: 'class-1',
              courseId: 'course-1',
              className: '三年級數學 A',
              courseName: '數學',
              effectiveFrom: '2026-09-01',
              status: 'active',
              billingMode: 'monthly',
              createdAt: '2026-09-01T02:00:00Z',
              classSchedule: [
                { weekday: 6, startTime: '15:00:00', endTime: '16:30:00', teacherName: '簡志明' },
              ],
              teacherName: '簡志明',
            } as unknown as Enrollment,
          ],
          meta: { total: 1, page: 1, pageSize: 50, totalPages: 1 },
        }),
      );
      fixture = TestBed.createComponent(StudentDetailPage);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      return fixture.nativeElement as HTMLElement;
    }

    it('有報名 → 以最早報名日起、到「今天＋21」查到班格；畫面寫到班數字與沒到日期', async () => {
      const el = await renderWithEnrollment();
      const [id, from, to] = studentsServiceMock['attendanceDays'].mock.calls.at(-1) as string[];
      expect(id).toBe(seedStudentId);
      expect(from).toBe('2026-09-01');
      expect(to > from).toBe(true);
      expect(el.querySelector('[data-testid="attendance-stat"]')?.textContent).toContain('1');
      expect(el.querySelector('[data-testid="absent-line"]')?.textContent).toContain('沒到 1 天');
      expect(el.querySelectorAll('[role="listitem"]').length).toBe(3);
    });

    it('到班資料讀失敗：說沒有讀到、按重試只重打到班這一支，成功後畫出到班格（C-29）', async () => {
      studentsServiceMock['attendanceDays'].mockReturnValueOnce(throwError(() => new Error('x')));
      const el = await renderWithEnrollment();
      expect(el.textContent).toContain('沒有讀到到班資料，可能是連線問題');

      const calls = studentsServiceMock['attendanceDays'].mock.calls.length;
      const enrollmentCalls = enrollmentsServiceMock.list.mock.calls.length;
      const retry = Array.from(el.querySelectorAll('app-load-failed button')).find((b) =>
        b.textContent?.includes('重試'),
      ) as HTMLButtonElement;
      retry.click();
      fixture.detectChanges();

      expect(studentsServiceMock['attendanceDays'].mock.calls.length).toBe(calls + 1);
      expect(enrollmentsServiceMock.list.mock.calls.length).toBe(enrollmentCalls); // 只重打到班，報名不重查
      expect(el.textContent).not.toContain('沒有讀到到班資料');
      expect(el.querySelectorAll('[role="listitem"]').length).toBe(3);
    });

    it('沒有報名 → 照樣查到班格（只有試聽的學生也看得到，#3341）', async () => {
      studentsServiceMock['attendanceDays'].mockClear();
      studentsServiceMock['attendanceDays'].mockReturnValueOnce(
        of({ ...attendance, days: [], campuses: [] }),
      );
      enrollmentsServiceMock.list.mockReturnValue(
        of({ data: [], meta: { total: 0, page: 1, pageSize: 50, totalPages: 1 } }),
      );
      fixture = TestBed.createComponent(StudentDetailPage);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(studentsServiceMock['attendanceDays']).toHaveBeenCalledTimes(1);
      expect((fixture.nativeElement as HTMLElement).textContent).toContain(
        '這段期間還沒有他的課。',
      );
    });

    describe('到班格每格講得出日期、按月分組（擁有者 12-03）', () => {
      const cells = (el: HTMLElement) =>
        [...el.querySelectorAll('[role="listitem"]')].map((c) =>
          [...c.children].map((x) => x.textContent!.trim()).join(' '),
        );

      it('過去的格上日期下狀態字（沒到寫「沒到」）；未來的格只寫日期；title 照留', async () => {
        const el = await renderWithEnrollment();
        expect(cells(el)).toEqual(['9/5 到', '9/12 沒到', '10/17']);
        expect(el.querySelector('[role="listitem"]')!.getAttribute('title')).toBe('9/5（六） 到班');
      });

      it('今天還沒上的那格：title 寫「還沒到」，不寫「還沒到那天」（#3213）', async () => {
        Object.defineProperty(TestBed.inject(SystemClockService), 'todayTaipei', {
          value: signal('2026-10-17'),
        });
        const el = await renderWithEnrollment();
        const titles = [...el.querySelectorAll('[role="listitem"]')].map((c) =>
          c.getAttribute('title'),
        );
        expect(titles.at(-1)).toBe('10/17（六） 還沒到');
      });

      it('月份標頭常駐、旁邊摘要（0 的不寫）', async () => {
        const el = await renderWithEnrollment();
        const heads = [...el.querySelectorAll('[data-testid="att-month"]')].map(
          (m) =>
            m.querySelector('span')!.textContent!.trim() +
            '｜' +
            m
              .querySelector('[data-testid="att-month-summary"]')!
              .textContent!.replace(/\s+/g, ' ')
              .trim(),
        );
        expect(heads).toEqual(['9 月｜到 1 · 沒到 1', '10 月｜']);
      });

      it('比最近 8 週更早的月份摺成一列：摘要看得到沒到，點開才有格子，再點收起', async () => {
        studentsServiceMock['attendanceDays'].mockReturnValueOnce(
          of(
            oneDailyCampus(
              [
                { date: '2026-07-04', state: 'absent', dailyCheckin: false, sessions: [] },
                { date: '2026-07-11', state: 'came', dailyCheckin: false, sessions: [] },
                ...attendance.days,
              ],
              attendance.summary,
            ),
          ),
        );
        const el = await renderWithEnrollment();
        const btn = el.querySelector<HTMLButtonElement>('[data-testid="att-month"] button')!;
        expect(btn.querySelector('span')!.textContent!.trim()).toBe('7 月');
        expect(
          btn
            .querySelector('[data-testid="att-month-summary"]')!
            .textContent!.replace(/\s+/g, ' ')
            .trim(),
        ).toBe('到 1 · 沒到 1');
        expect(btn.getAttribute('aria-expanded')).toBe('false');
        expect(cells(el)).not.toContain('7/4 沒到');

        btn.click();
        fixture.detectChanges();
        expect(btn.getAttribute('aria-expanded')).toBe('true');
        expect(cells(el).slice(0, 2)).toEqual(['7/4 沒到', '7/11 到']);

        btn.click();
        fixture.detectChanges();
        expect(cells(el)).not.toContain('7/4 沒到');
      });
    });

    it('課程列寫時段與老師，在學不寫狀態字', async () => {
      const el = await renderWithEnrollment();
      const row = el.querySelector('[data-testid="enrollment-item"]')!.textContent!;
      expect(row).toContain('週六 15:00–16:30 · 簡志明 老師');
      expect(row).not.toContain('在學');
    });

    it('工具列情境句：沒有今天的課＋下一堂', async () => {
      const el = await renderWithEnrollment();
      const text = el.querySelector('[data-testid="situation"]')!.textContent!.replace(/\s+/g, ' ');
      expect(text).toContain('今天沒有他的課');
      expect(text).toContain('下一堂 10/17（六） 15:00');
    });

    describe('hero 數字列、成績摘要、副行（#1314 SD 殘差）', () => {
      const latestAcademy = {
        examId: 'e1',
        examName: '段考',
        examDate: '2026-10-01',
        score: 82,
        totalScore: 100,
        classAvg: 76,
        rank: 2,
        classSize: 20,
      };
      const withLatest = () =>
        scoresServiceMock.getStudentSummary.mockReturnValueOnce(
          of({
            data: {
              studentId: seedStudentId,
              studentName: 'x',
              subjects: [
                {
                  subjectName: '英文',
                  academySum: 92,
                  academyTotalSum: 100,
                  schoolAvg: null,
                  totalRecords: 2,
                },
                {
                  subjectName: '數學',
                  academySum: 50,
                  academyTotalSum: 100,
                  schoolAvg: null,
                  totalRecords: 3,
                },
              ],
              latestAcademy,
            },
          }) as never,
        );

      it('有最近一場校內考 → hero 多一個「82 分 最近一次考試」，成績列寫「5 次 · 最近 82 分（班平均 76）」', async () => {
        withLatest();
        const el = await renderWithEnrollment();
        const stat = el
          .querySelector('[data-testid="exam-stat"]')!
          .textContent!.replace(/\s+/g, ' ');
        expect(stat).toContain('82');
        expect(stat).toContain('最近一次考試');
        expect(stat).toContain('82分'); // 滿分 100：單位只寫「分」
        expect(el.textContent).toContain('5 次 · 最近 82 分（班平均 76）');
      });

      it('沒有校內考 → 沒有考試數字，成績列只寫次數', async () => {
        const el = await renderWithEnrollment();
        expect(el.querySelector('[data-testid="exam-stat"]')).toBeNull();
        expect(el.textContent).toContain('1 次');
        expect(el.textContent).not.toContain('最近一次考試');
      });

      it('人名標題用 72／44 的大字（nameSize）', async () => {
        const el = await renderWithEnrollment();
        const h1 = el.querySelector('h1')!;
        expect(h1.classList.contains('wide:text-[72px]')).toBe(true);
      });

      it('副行：學校用簡稱、多個班寫「班A 等 N 班」', async () => {
        let base: Record<string, unknown> = {};
        (
          studentsServiceMock['get'] as unknown as () => Observable<{
            data: Record<string, unknown>;
          }>
        )().subscribe((r) => {
          base = r.data;
        });
        studentsServiceMock['get'].mockReturnValueOnce(
          of({
            data: {
              ...base,
              school: { id: 's1', name: '臺北市立景美國民中學', shortName: '景美國中' },
            },
          }),
        );
        const one = {
          studentId: seedStudentId,
          classId: 'c',
          courseId: 'co',
          courseName: '數學',
          effectiveFrom: '2026-09-01',
          status: 'active',
          billingMode: 'monthly',
          createdAt: '2026-09-01T02:00:00Z',
          classSchedule: [],
        };
        enrollmentsServiceMock.list.mockReturnValue(
          of({
            data: [
              { ...one, id: 'e1', className: '班A' },
              { ...one, id: 'e2', className: '班B' },
            ] as unknown as Enrollment[],
            meta: { total: 2, page: 1, pageSize: 50, totalPages: 1 },
          }),
        );
        fixture = TestBed.createComponent(StudentDetailPage);
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();
        const sub = (fixture.nativeElement as HTMLElement)
          .querySelector('h1')!
          .parentElement!.querySelector('p')!.textContent!;
        expect(sub.replace(/\s+/g, ' ').trim()).toBe('國一 · 景美國中 · 班A 等 2 班');
      });
    });

    it('成績列寫各科平均', async () => {
      const el = await renderWithEnrollment();
      expect(el.textContent).toContain('補習班考 92%');
    });

    it('登記請假：開請假對話框並預帶這位學生', async () => {
      dialogOpen.mockReturnValue({ onClose: of(null) });
      await renderWithEnrollment();
      fixture.componentInstance['openLeaveDialog']();
      expect(dialogOpen).toHaveBeenCalledWith(
        LeaveFormDialogComponent,
        expect.objectContaining({
          data: { student: { id: seedStudentId, name: '出勤測試學生01' }, pickSessions: true },
          // 動作列 sticky 的底部留白交給動作列（#1768）
          contentStyle: LEAVE_DIALOG_CONTENT_STYLE,
        }),
      );
    });

    it('送出請假後重抓請假紀錄與到班格', async () => {
      dialogOpen.mockReturnValue({ onClose: of({ id: 'l1' }) });
      await renderWithEnrollment();
      leaveServiceMock.list.mockClear();
      studentsServiceMock['attendanceDays'].mockClear();
      fixture.componentInstance['openLeaveDialog']();
      expect(leaveServiceMock.list).toHaveBeenCalled();
      expect(studentsServiceMock['attendanceDays']).toHaveBeenCalled();
      expect(fixture.componentInstance['notice']()?.summary).toBe('已登記請假');
    });

    // #3283：打卡 API 寫入要 basic_operations；列課用頁上讀好的到班資料
    describe('補登到班', () => {
      afterEach(() => {
        permissions = ['manage_students', 'manage_courses'];
      });
      const labels = () =>
        (fixture.componentInstance['menuItems']() as Array<{ label?: string }>).map((i) => i.label);

      it('有 basic_operations 才在 ⋯ 裡；沒有就不畫', async () => {
        await renderWithEnrollment();
        expect(labels()).not.toContain('補登到班');
        permissions = ['basic_operations'];
        await renderWithEnrollment();
        expect(labels()).toContain('補登到班');
      });

      it('開對話框帶這位學生與到班資料；補完寫提示、重讀到班格', async () => {
        permissions = ['basic_operations'];
        dialogOpen.mockReturnValue({ onClose: of({ date: '2026-12-22' }) });
        await renderWithEnrollment();
        studentsServiceMock['attendanceDays'].mockClear();
        fixture.componentInstance['openBackfillDialog']();
        expect(dialogOpen).toHaveBeenCalledWith(
          CheckinBackfillDialogComponent,
          expect.objectContaining({
            data: {
              student: { id: seedStudentId, name: '出勤測試學生01' },
              attendance: fixture.componentInstance['attendance'](),
            },
          }),
        );
        expect(studentsServiceMock['attendanceDays']).toHaveBeenCalled();
        expect(fixture.componentInstance['notice']()).toMatchObject({
          summary: '已補登到班',
          detail: '出勤測試學生01 12/22 的到班已補登',
        });
      });

      it('補登的課裡有已經不收的（#3475）：提示寫出是哪一班', async () => {
        permissions = ['basic_operations'];
        dialogOpen.mockReturnValue({
          onClose: of({ date: '2026-12-22', waived: ['國二數學 A 班'] }),
        });
        await renderWithEnrollment();
        fixture.componentInstance['openBackfillDialog']();
        expect(fixture.componentInstance['notice']()).toMatchObject({
          severity: 'warning',
          detail: '出勤測試學生01 12/22 的到班已補登。國二數學 A 班這堂已經不收，帳單沒有加錢',
        });
      });
    });

    it('沒有待收款 → 主要行動是「登記請假」、沒有次要', async () => {
      await renderWithEnrollment();
      const c = fixture.componentInstance as unknown as {
        primaryAction: () => { label: string };
        secondaryAction: () => unknown;
      };
      expect(c.primaryAction().label).toBe('登記請假');
      expect(c.secondaryAction()).toBeNull();
    });
  });

  /**
   * #722：在籍班級列的鍵盤操作。
   *
   * **工單寫的「沒有 `tabindex`、沒有 `role`」不成立** —— 那一列本來就有
   * `role="button"` + `tabindex="0"` + `(keydown.enter)`，比工單指為範本的
   * `/admin/enrollments`（只有 `tabindex` 與 Enter，沒有 `role`）**更完整**。
   * 下面前兩條就是把這個前提釘住，免得下次又被當成缺陷開一次。
   *
   * **真正缺的是 Space**：對 `role="button"` 來說 Enter 與 Space 都是啟動鍵，
   * 而這一列按 Space 什麼都不會發生（瀏覽器還會把頁面往下捲）。
   * repo 裡 `payments` 與 `contact-book` 的可點列都已經是 Enter + Space。
   */
  // #2864：分校權限只決定能不能打開學生，打開後整個人都看得到（計畫席 12-08）
  describe('受限管理員看跨分校學生的課', () => {
    const row = (over: Record<string, unknown>) =>
      ({
        studentId: seedStudentId,
        courseId: 'course-1',
        courseName: '數學',
        effectiveFrom: '2026-09-01',
        status: 'active',
        billingMode: 'monthly',
        createdAt: '2026-09-01T02:00:00Z',
        classSchedule: [],
        teacherName: null,
        ...over,
      }) as unknown as Enrollment;

    async function render({
      failed = false,
      billingMode = 'monthly',
    }: { failed?: boolean; billingMode?: string | null } = {}) {
      const ref = TestBed.inject(ReferenceDataService);
      ref.campuses.set(failed ? [] : ([{ id: 'cp-a', name: '文山分校' }] as never));
      ref.campusesLoaded.set(true);
      ref.campusesFailed.set(failed);
      enrollmentsServiceMock.list.mockReturnValue(
        of({
          data: [
            row({
              id: 'e-a',
              classId: 'c-a',
              className: '國三數學 A 班',
              campusId: 'cp-a',
              campusName: '文山分校',
              billingMode,
            }),
            row({
              id: 'e-b',
              classId: 'c-b',
              className: '國三英文 B 班',
              campusId: 'cp-b',
              campusName: '景美分校',
              billingMode,
            }),
          ],
          meta: { total: 2, page: 1, pageSize: 50, totalPages: 1 },
        }),
      );
      fixture = TestBed.createComponent(StudentDetailPage);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      return [
        ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
          '[data-testid="enrollment-item"]',
        ),
      ];
    }

    it('進頁會載分校清單（範圍判斷要它）', () => {
      const spy = vi.spyOn(TestBed.inject(ReferenceDataService), 'loadCampuses');
      TestBed.createComponent(StudentDetailPage).detectChanges();
      expect(spy).toHaveBeenCalled();
    });

    it('兩個分校的班都列出，每列標分校名', async () => {
      const rows = await render();
      expect(rows.map((r) => r.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
        expect.stringContaining('國三數學 A 班'),
        expect.stringContaining('國三英文 B 班'),
      ]);
      expect(rows[0].textContent).toContain('文山分校');
      expect(rows[1].textContent).toContain('景美分校');
    });

    it('沒有計費模式：範圍內的列有「設定計費」，範圍外的列沒有；沒有財務管理的都沒有（#3373）', async () => {
      expect(
        (await render({ billingMode: null })).map((r) => r.textContent!.includes('設定計費')),
      ).toEqual([false, false]);
      permissions = ['manage_students', 'manage_finance', 'manage_courses'];
      try {
        const rows = await render({ billingMode: null });
        expect(rows[0].textContent).toContain('設定計費');
        expect(rows[1].textContent).not.toContain('設定計費');
      } finally {
        permissions = ['manage_students', 'manage_courses'];
      }
    });

    it('退班（#3300）：要財務管理、班在範圍內；按了只開視窗不進班級，退成了提示並重抓', async () => {
      const button = (row: HTMLElement) =>
        row.closest('li')!.querySelector<HTMLElement>('[data-testid="enrollment-more"]') ??
        undefined;
      expect((await render()).map(button)).toEqual([undefined, undefined]);
      permissions = ['manage_students', 'manage_finance', 'manage_courses'];
      try {
        const rows = await render();
        expect(button(rows[1])).toBeUndefined();
        const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
        const closed = new Subject<unknown>();
        dialogOpen.mockReturnValue({ onClose: closed });
        // 列上不直接露出退班（#3772）：點「⋯」才有，而且「⋯」不在進班級的那塊裡面
        expect(rows[0].closest('li')!.textContent).not.toContain('退班');
        expect(rows[0].contains(button(rows[0])!)).toBe(false);
        button(rows[0])!.click();
        fixture.detectChanges();
        expect(dialogOpen).not.toHaveBeenCalled();
        const items = [...document.querySelectorAll<HTMLElement>('.popup-menu [role="menuitem"]')];
        expect(items.map((i) => i.textContent!.trim())).toEqual(['退班']);
        items[0].click();
        expect(dialogOpen).toHaveBeenCalledWith(
          WithdrawDialogComponent,
          expect.objectContaining({
            data: { enrollment: expect.objectContaining({ className: '國三數學 A 班' }) },
          }),
        );
        expect(navigate).not.toHaveBeenCalled();
        enrollmentsServiceMock.list.mockClear();
        closed.next({ kind: 'withdrawn', due: 0, refund: 500 });
        fixture.detectChanges();
        expect(enrollmentsServiceMock.list).toHaveBeenCalledTimes(1);
        expect((fixture.nativeElement as HTMLElement).textContent).toContain(
          '可以退 500 元，請到帳單記退費',
        );
      } finally {
        permissions = ['manage_students', 'manage_courses'];
      }
    });

    it('停權紀錄（#3402）：停幾次列幾行，寫哪天停、哪天恢復與原因；API 沒給的不列', async () => {
      await render();
      const base = { classId: 'c-a', campusId: 'cp-a', campusName: '文山分校' };
      enrollmentsServiceMock.list.mockReturnValue(
        of({
          data: [
            row({
              ...base,
              id: 'e-1',
              className: '數學',
              status: 'suspended',
              suspensions: [
                { from: '2026-07-01', to: '2026-07-09', reason: '出國' },
                { from: '2026-08-02', to: null, reason: null },
              ],
            }),
            row({ ...base, id: 'e-2', className: '英文' }),
          ],
          meta: { total: 2, page: 1, pageSize: 50, totalPages: 1 },
        }),
      );
      fixture = TestBed.createComponent(StudentDetailPage);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const lines = [
        ...(fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid="suspension"]'),
      ].map((el) => el.textContent?.trim());
      expect(lines).toEqual(['7/1 停權，7/9 恢復：出國', '8/2 停權，還沒恢復']);
    });

    it('預定退班（#3405）：上課中的寫上到哪天；自動退班、帳還沒算的也列出來，算完的不列', async () => {
      permissions = ['manage_students', 'manage_finance', 'manage_courses'];
      try {
        await render();
        const base = { classId: 'c-a', campusId: 'cp-a', campusName: '文山分校' };
        const plan = { lastDay: '2026-08-14', reason: '搬家' };
        enrollmentsServiceMock.list.mockReturnValue(
          of({
            data: [
              row({ ...base, id: 'e-1', className: '數學', scheduledWithdrawal: plan }),
              row({
                ...base,
                id: 'e-2',
                className: '英文',
                status: 'withdrawal',
                scheduledWithdrawal: plan,
              }),
              row({ ...base, id: 'e-3', className: '自然', status: 'withdrawal' }),
            ],
            meta: { total: 3, page: 1, pageSize: 50, totalPages: 1 },
          }),
        );
        fixture = TestBed.createComponent(StudentDetailPage);
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();
        const listed = [
          ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
            '[data-testid="enrollment-item"]',
          ),
        ];
        expect(listed).toHaveLength(2);
        expect(listed[0].textContent).toContain('上到 8/14');
        expect(listed[1].textContent).toContain('帳還沒算');
        const menus = listed.map((row) => {
          const more = row
            .closest('li')!
            .querySelector<HTMLElement>('[data-testid="enrollment-more"]')!;
          more.click();
          fixture.detectChanges();
          const open = document.querySelector<HTMLElement>('.popup-menu')!.textContent!.trim();
          more.click();
          fixture.detectChanges();
          return [more.getAttribute('aria-label'), open];
        });
        expect(menus).toEqual([
          ['數學 的更多動作', '退班'],
          ['英文 的更多動作', '算退班的帳'],
        ]);
      } finally {
        permissions = ['manage_students', 'manage_courses'];
      }
    });

    it('分校清單讀失敗：判不出範圍就全當範圍內，列照常可點（讓 API 決定）', async () => {
      const rows = await render({ failed: true });
      expect(rows.map((r) => r.getAttribute('role'))).toEqual(['button', 'button']);
    });

    it('範圍外分校的班：不是按鈕、點了不導向；範圍內照常', async () => {
      const rows = await render();
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      expect(rows[1].getAttribute('role')).toBeNull();
      rows[1].click();
      expect(navigate).not.toHaveBeenCalled();
      expect(rows[0].getAttribute('role')).toBe('button');
      rows[0].click();
      expect(navigate).toHaveBeenCalledWith(['/admin/courses', 'course-1', 'classes', 'c-a']);
    });
  });

  describe('普通管理員（#3705）', () => {
    afterEach(() => {
      permissions = ['manage_students', 'manage_courses'];
      studentsServiceMock['get'].mockReset().mockImplementation(originalGet);
    });
    const originalGet = studentsServiceMock['get'].getMockImplementation() as () => unknown;
    const render = async (perms: string[]) => {
      permissions = perms;
      studentsServiceMock['get'].mockImplementation(() =>
        (originalGet() as Observable<{ data: object }>).pipe(
          map((r) => ({
            data: {
              ...r.data,
              email: 'kid@example.com',
              address: '台北市文山區',
              notes: '對花生過敏',
              parents: [
                {
                  id: 'p1',
                  name: '王媽',
                  relation: '母親',
                  phone: '0912345678',
                  email: 'mom@example.com',
                  isPrimary: true,
                },
              ],
            },
          })),
        ),
      );
      enrollmentsServiceMock.list.mockReturnValue(
        of({
          data: [
            {
              id: 'e1',
              studentId: seedStudentId,
              classId: 'c1',
              courseId: 'k1',
              className: '三年級數學 A',
              courseName: '數學',
              status: 'active',
              billingMode: 'monthly',
              createdAt: '2026-09-01T02:00:00Z',
              classSchedule: [],
            } as unknown as Enrollment,
          ],
          meta: { total: 1, page: 1, pageSize: 50, totalPages: 1 },
        }),
      );
      fixture = TestBed.createComponent(StudentDetailPage);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      return fixture.nativeElement as HTMLElement;
    };

    it('家長只有姓名、關係、電話；學生的 Email、地址整列沒有，備註照寫；班級列不是按鈕', async () => {
      const el = await render(['basic_operations']);
      const text = el.textContent!;
      for (const s of ['王媽', '母親', '0912345678', '對花生過敏', '三年級數學 A'])
        expect(text).toContain(s);
      for (const s of ['mom@example.com', 'kid@example.com', '台北市文山區', 'Email', '地址'])
        expect(text).not.toContain(s);
      expect(el.querySelector('[data-testid="enrollment-item"]')!.getAttribute('role')).toBeNull();
      expect(el.querySelector('app-student-account-fold')).toBeNull();
      const labels = (
        fixture.componentInstance as unknown as { menuItems: () => { label?: string }[] }
      )
        .menuItems()
        .map((i) => i.label);
      expect(labels).toEqual(['補登到班']);
    });

    it('沒有收款鈕：帳單沒讀，主要行動是登記請假', async () => {
      const el = await render(['basic_operations']);
      const c = fixture.componentInstance as unknown as {
        primaryAction: () => { label: string };
        secondaryAction: () => unknown;
      };
      expect(c.primaryAction().label).toBe('登記請假');
      expect(c.secondaryAction()).toBeNull();
      expect(el.textContent).not.toContain('收款');
      expect(
        TestBed.inject(HttpTestingController).match((r) => r.url.includes('/api/invoices')),
      ).toHaveLength(0);
    });

    it('高級照舊全部都有', async () => {
      const text = (await render(['basic_operations', 'manage_students', 'manage_courses']))
        .textContent!;
      for (const s of ['mom@example.com', 'kid@example.com', '台北市文山區'])
        expect(text).toContain(s);
    });

    it('⋯ 裡一項都沒有就不放那顆鈕', async () => {
      const more = (el: HTMLElement) => el.querySelector('button[aria-label="更多動作"]');
      expect(more(await render(['basic_operations']))).not.toBeNull();
      expect(more(await render([]))).toBeNull();
    });
  });

  describe('#722 在籍班級列的鍵盤操作', () => {
    const enrollmentRow = () =>
      fixture.nativeElement.querySelector('[data-testid="enrollment-item"]') as HTMLElement;

    async function renderWithOneEnrollment() {
      enrollmentsServiceMock.list.mockReturnValue(
        of({
          data: [
            {
              id: 'enrollment-1',
              studentId: seedStudentId,
              classId: 'class-1',
              courseId: 'course-1',
              className: '三年級數學 A',
              courseName: '數學',
              campusName: '文山旗艦校',
              effectiveFrom: '2026-09-01',
              status: 'active',
              billingMode: 'monthly',
              createdAt: '2026-09-01T02:00:00Z',
              classSchedule: [
                { weekday: 6, startTime: '15:00:00', endTime: '16:30:00', teacherName: '簡志明' },
              ],
              teacherName: '簡志明',
            } as unknown as Enrollment,
          ],
          meta: { total: 1, page: 1, pageSize: 50, totalPages: 1 },
        }),
      );

      fixture = TestBed.createComponent(StudentDetailPage);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      return TestBed.inject(Router);
    }

    it('列是鍵盤觸達得到的 —— `role="button"` + `tabindex="0"`（前提確認，不是新行為）', async () => {
      await renderWithOneEnrollment();

      const row = enrollmentRow();
      expect(row).toBeTruthy();
      expect(row.getAttribute('tabindex')).toBe('0');
      expect(row.getAttribute('role')).toBe('button');
    });

    it('Enter 觸發導向（既有行為，反向對照）', async () => {
      const router = await renderWithOneEnrollment();
      const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);

      enrollmentRow().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }),
      );

      expect(navigate).toHaveBeenCalledWith(['/admin/courses', 'course-1', 'classes', 'class-1']);
    });

    it('Space 也要觸發導向 —— `role="button"` 的標準啟動鍵有兩個', async () => {
      const router = await renderWithOneEnrollment();
      const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);

      enrollmentRow().dispatchEvent(
        new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }),
      );

      expect(navigate).toHaveBeenCalledWith(['/admin/courses', 'course-1', 'classes', 'class-1']);
    });
  });

  // #1641 5b（使用者 10-16 裁定第 3 點）：只有第一次進頁才是骨架；之後重抓保留舊內容並變淡
  describe('這學期的課：載入（#1641 5b）', () => {
    it('第一次進頁、名單還沒回來：顯示骨架', async () => {
      enrollmentsServiceMock.list.mockReturnValueOnce(NEVER as never);
      const first = TestBed.createComponent(StudentDetailPage);
      first.detectChanges();
      await first.whenStable();
      const el = first.nativeElement as HTMLElement;
      expect(el.querySelector('app-reload-veil p-skeleton')).not.toBeNull();
      expect(el.querySelector('.reload-veil--stale')).toBeNull();
    });

    it('重抓：舊內容留著並變淡，不回到骨架', () => {
      enrollmentsServiceMock.list.mockReturnValueOnce(NEVER as never);
      (
        fixture.componentInstance as unknown as { loadEnrollments: (id: string) => void }
      ).loadEnrollments(seedStudentId);
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('.reload-veil--stale')).not.toBeNull();
      expect(el.querySelector('app-reload-veil p-skeleton')).toBeNull();
      // 這支 spec 的學生有一筆報名（三年級數學 A）—— 重抓期間它還在
      expect(el.querySelectorAll('[data-testid="enrollment-item"]').length).toBeGreaterThan(0);
    });
  });

  describe('到班卡補發／作廢（#1100 #42）', () => {
    type Page = {
      menuItems: () => Array<{ label?: string; styleClass?: string }>;
      reissueCard: () => void;
      revokeCard: () => void;
      notice: () => { summary: string } | null;
      cardText: () => string;
    };
    const page = (f = fixture) => f.componentInstance as unknown as Page;
    /** 確認框：按下確定、填了理由 */
    const acceptWith = (notes: string) =>
      dialogOpen.mockReturnValue({ onClose: of({ notes }) } as never);

    afterEach(() => {
      permissions = ['manage_students', 'manage_courses'];
      vi.restoreAllMocks();
    });

    const statusEl = (f = fixture) =>
      (f.nativeElement as HTMLElement).querySelector('[data-testid="checkin-card-status"]');

    it('發卡日寫台灣日期：早上 8 點前發的卡，直接切 UTC 會少一天（R34，#3371）', () => {
      (fixture.componentInstance as any).card.set({
        active: { last4: 'CDEF', issuedAt: '2026-12-31T16:30:00Z' },
        hasAnyCard: true,
        cardBlockedReason: null,
      });
      expect((fixture.componentInstance as any).cardText()).toBe('末四碼 CDEF · 2027/01/01 發卡');
    });

    it('基本資料顯示現況：有效卡只有末四碼與發卡日', () => {
      expect(checkinCardsMock.get).toHaveBeenCalledWith(seedStudentId);
      expect(statusEl()?.textContent?.trim()).toBe('末四碼 CDEF · 2026/10/02 發卡');
    });

    it.each([
      [{ active: null, hasAnyCard: true }, '已作廢，尚未補發'],
      [{ active: null, hasAnyCard: false }, '尚未發卡'],
    ])('沒有有效卡：分得出作廢過與還沒發（%o）', async (res, text) => {
      checkinCardsMock.get.mockReturnValueOnce(of(res) as never);
      const other = TestBed.createComponent(StudentDetailPage);
      other.detectChanges();
      await other.whenStable();
      expect(page(other).cardText()).toBe(text);
    });

    // #3241：上課分校全是隨堂點名的學生不發卡；之前發的卡還有效就照寫，才知道有卡可以作廢
    it.each([
      [null, '這間分校採隨堂點名，不用到班卡'],
      [
        { last4: 'CDEF', issuedAt: '2026-10-02T03:00:00Z' },
        '末四碼 CDEF · 2026/10/02 發卡（這間分校採隨堂點名，不用到班卡）',
      ],
    ])('純隨堂學生：到班卡欄寫原因、補發反灰、作廢照常（有效卡 %o）', async (active, text) => {
      checkinCardsMock.get.mockReturnValueOnce(
        of({ active, hasAnyCard: !!active, cardBlockedReason: 'PER_SESSION_ONLY' }) as never,
      );
      const other = TestBed.createComponent(StudentDetailPage);
      other.detectChanges();
      await other.whenStable();
      expect(page(other).cardText()).toBe(text);
      const items = page(other).menuItems() as Array<{ label?: string; disabled?: boolean }>;
      expect(items.find((i) => i.label?.startsWith('補發到班卡'))).toMatchObject({
        label: '補發到班卡（這間分校採隨堂點名，不用到班卡）',
        disabled: true,
      });
      expect(items.find((i) => i.label === '作廢到班卡')?.disabled).toBeFalsy();
    });

    it('只試聽、沒報名：到班卡欄與反灰的補發都寫報名後再發（#3230）', async () => {
      checkinCardsMock.get.mockReturnValueOnce(
        of({ active: null, hasAnyCard: false, cardBlockedReason: 'TRIAL_ONLY' }) as never,
      );
      const other = TestBed.createComponent(StudentDetailPage);
      other.detectChanges();
      await other.whenStable();
      expect(page(other).cardText()).toBe('試聽生不發卡，報名後再發');
      const items = page(other).menuItems() as Array<{ label?: string; disabled?: boolean }>;
      expect(items.find((i) => i.label?.startsWith('補發到班卡'))).toMatchObject({
        label: '補發到班卡（試聽生不發卡，報名後再發）',
        disabled: true,
      });
    });

    it('讀不到：講讀不到，不假裝沒卡', async () => {
      checkinCardsMock.get.mockReturnValueOnce(throwError(() => new Error('x')) as never);
      const other = TestBed.createComponent(StudentDetailPage);
      other.detectChanges();
      await other.whenStable();
      expect(page(other).cardText()).toBe('讀不到到班卡資料');
    });

    it('沒有 basic_operations 也沒有 manage_students：不顯示、不打 API', async () => {
      permissions = ['view_reports'];
      checkinCardsMock.get.mockClear();
      const other = TestBed.createComponent(StudentDetailPage);
      other.detectChanges();
      await other.whenStable();
      expect(checkinCardsMock.get).not.toHaveBeenCalled();
      expect(statusEl(other)).toBeNull();
    });

    it('有 manage_students 才有補發、作廢', () => {
      expect(
        page()
          .menuItems()
          .map((i) => i.label),
      ).toEqual(expect.arrayContaining(['補發到班卡', '作廢到班卡']));
      // #3155：補發要印新卡，手機砍；作廢手機照留（折在 ⋯）
      const cls = (label: string) =>
        page()
          .menuItems()
          .find((i) => i.label === label)?.styleClass;
      expect(cls('補發到班卡')).toBe('max-[640.02px]:hidden');
      expect(cls('作廢到班卡')).toBeUndefined();
      permissions = ['basic_operations'];
      const other = TestBed.createComponent(StudentDetailPage);
      const labels = page(other)
        .menuItems()
        .map((i) => i.label);
      expect(labels).not.toContain('補發到班卡');
      expect(labels).not.toContain('作廢到班卡');
    });

    // #2924 A3：報名 API 要 manage_students；只有 basic_operations 的不畫「報名新班」（不讓人填完才 403）
    it('報名新班：有 manage_students 才有；只有 basic_operations 沒有', () => {
      expect(
        page()
          .menuItems()
          .map((i) => i.label),
      ).toContain('報名新班');
      permissions = ['basic_operations'];
      const other = TestBed.createComponent(StudentDetailPage);
      other.detectChanges();
      expect(
        page(other)
          .menuItems()
          .map((i) => i.label),
      ).not.toContain('報名新班');
    });

    it('補發：帶理由呼叫 API，新卡直接進列印', async () => {
      const doc = document.implementation.createHTMLDocument('');
      vi.spyOn(window, 'open').mockReturnValue({
        document: doc,
        setTimeout: vi.fn(),
        close: vi.fn(),
      } as never);
      checkinCardsMock.reissue.mockReturnValue(
        of({
          studentId: seedStudentId,
          studentName: '出勤測試學生01',
          code: 'CK1-0123456789ABCDEF',
        }),
      );
      acceptWith('遺失');

      page().reissueCard();
      await vi.waitFor(() => expect(page().notice()?.summary).toBe('已補發'));
      expect(checkinCardsMock.reissue).toHaveBeenCalledWith(seedStudentId, '遺失');
      expect(doc.body.textContent).toContain('CK1-0123-4567-89AB-CDEF');
    });

    it('補發時彈出視窗被擋：不呼叫 API（卡沒換），提示允許彈出視窗', async () => {
      vi.spyOn(window, 'open').mockReturnValue(null);
      checkinCardsMock.reissue.mockClear();
      acceptWith('遺失');

      page().reissueCard();
      await vi.waitFor(() => expect(page().notice()?.summary).toBe('無法開啟列印視窗'));
      expect(checkinCardsMock.reissue).not.toHaveBeenCalled();
    });

    it('作廢：成功提示；沒有有效卡（409）講清楚', async () => {
      acceptWith('退班');
      checkinCardsMock.revoke.mockReturnValueOnce(of(undefined));
      checkinCardsMock.get.mockClear();
      page().revokeCard();
      expect(checkinCardsMock.revoke).toHaveBeenCalledWith(seedStudentId, '退班');
      expect(page().notice()?.summary).toBe('已作廢');
      expect(checkinCardsMock.get).toHaveBeenCalledTimes(1); // 現況重讀

      checkinCardsMock.revoke.mockReturnValueOnce(
        throwError(() => new HttpErrorResponse({ status: 409 })),
      );
      page().revokeCard();
      expect(page().notice()?.summary).toBe('沒有可作廢的卡');
    });

    it('確認框按取消：什麼都不做', () => {
      dialogOpen.mockReturnValue({ onClose: of(false) } as never);
      checkinCardsMock.revoke.mockClear();
      page().revokeCard();
      expect(checkinCardsMock.revoke).not.toHaveBeenCalled();
    });
  });

  it('編輯資料（手機，#2396 L4）：導到整頁表單，不開對話框', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: true, media: q }));
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    dialogOpen.mockClear();
    (fixture.componentInstance as any).openEditDialog();
    vi.unstubAllGlobals();
    expect(navigate).toHaveBeenCalledWith([
      '/admin/students',
      (fixture.componentInstance as any).student().id,
      'edit',
    ]);
    expect(dialogOpen).not.toHaveBeenCalled();
  });
});
