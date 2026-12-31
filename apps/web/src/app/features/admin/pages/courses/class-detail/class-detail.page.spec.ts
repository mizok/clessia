import { signal } from '@angular/core';
import { LIST_RETURN } from '@core/list-return.service';
import { SystemClockService } from '@core/system-clock.service';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter, Router } from '@angular/router';
import { NEVER, Subject, of, throwError } from 'rxjs';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { WithdrawDialogComponent } from '../../enrollments/withdraw-dialog/withdraw-dialog.component';

import { ResumeDialogComponent } from './resume-dialog/resume-dialog.component';
import { ClassDetailPage } from './class-detail.page';
import { ClassEndDialogComponent } from '../class-end-dialog/class-end-dialog.component';
import { ClassReopenDialogComponent } from '../class-reopen-dialog/class-reopen-dialog.component';
import { ClassesService } from '@core/classes.service';
import { EnrollmentsService, type Enrollment } from '@core/enrollments.service';
import { AuthService } from '@core/auth.service';
import { InvoicesService } from '@core/invoices.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { CoursesService } from '@core/courses.service';
import { ReferenceDataService } from '@core/reference-data.service';

describe('ClassDetailPage', () => {
  let fixture: ComponentFixture<ClassDetailPage>;
  let component: ClassDetailPage;
  const seedCourseId = 'b29e3697-08da-4b50-8fc8-6834c23e954e';
  const seedClassId = '62000000-0000-0000-0000-000000000001';

  const classesServiceMock = {
    get: vi.fn(() =>
      of({
        data: {
          id: seedClassId,
          orgId: 'org-1',
          campusId: 'campus-1',
          courseId: seedCourseId,
          courseName: '英文',
          name: '英文班 B',
          maxStudents: 20,
          gradeLevels: ['J2'],
          nextClassId: null,
          isActive: true,
          createdAt: '2026-04-01T00:00:00Z',
          updatedAt: '2026-04-01T00:00:00Z',
          schedules: [],
        },
      }),
    ),
  };
  const enrollmentsServiceMock = {
    // `data` 標型別 —— 不標會被推論成 `never[]`，之後餵真的 enrollment 進去編譯失敗
    list: vi.fn(() =>
      of({
        data: [] as Enrollment[],
        meta: { total: 0, page: 1, pageSize: 100, totalPages: 1 },
      }),
    ),
    removal: vi.fn(() =>
      of({ data: { blocked: null, invoices: [], lastClassWithCard: false, meals: [] } }),
    ),
    delete: vi.fn(),
  };
  const coursesServiceMock = {
    get: vi.fn(() => of({ data: { id: seedCourseId, campusId: 'campus-1' } })),
  };
  const messageAdd = vi.fn();
  const forStudent = vi.fn();
  const hasPermission = vi.fn((_permission: string) => true);

  beforeEach(async () => {
    classesServiceMock.get.mockClear();
    enrollmentsServiceMock.list.mockClear();
    (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as typeof ResizeObserver;

    await TestBed.configureTestingModule({
      imports: [ClassDetailPage],
      providers: [
        provideRouter([]),
        { provide: ClassesService, useValue: classesServiceMock },
        { provide: EnrollmentsService, useValue: enrollmentsServiceMock },
        { provide: InvoicesService, useValue: { forStudent } },
        { provide: AuthService, useValue: { hasPermission } },
        { provide: MessageService, useValue: { add: messageAdd } },
        { provide: CoursesService, useValue: coursesServiceMock },
        {
          provide: ReferenceDataService,
          useValue: {
            loadCampuses: vi.fn(),
            loadTeachers: vi.fn(),
            campuses: () => [],
            teachers: () => [],
          },
        },
        { provide: DialogService, useValue: { open: vi.fn() } },
        { provide: OverlayContainerService, useValue: { getContainer: () => null } },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: {
                get: (key: string) =>
                  key === 'classId' ? seedClassId : key === 'courseId' ? seedCourseId : null,
              },
            },
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(ClassDetailPage);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
  });

  // #3551：選單的同一個網址不帶記號，才分得出是返回
  it('上方的返回連結帶「返回」記號', () => {
    const nav = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLAnchorElement>('a[href="/admin/courses"]')!
      .click();
    expect(nav.mock.calls[0][0].toString()).toBe('/admin/courses');
    expect(nav.mock.calls[0][1]?.info).toBe(LIST_RETURN);
  });

  it('上課時段結束了沒看台灣的今天，不看裝置日期（R34，#3371）', () => {
    Object.defineProperty(TestBed.inject(SystemClockService), 'todayTaipei', {
      value: signal('2031-08-01'),
    });
    const c = TestBed.createComponent(ClassDetailPage).componentInstance as any;
    expect(c.isScheduleEnded({ effectiveTo: '2031-07-31' })).toBe(true);
    expect(c.isScheduleEnded({ effectiveTo: '2031-08-01' })).toBe(false);
  });

  it('班結束日過了（#3367）：收起三顆加學生的鈕、寫哪天結束；結束當天照常可以加', () => {
    Object.defineProperty(TestBed.inject(SystemClockService), 'todayTaipei', {
      value: signal('2027-02-11'),
    });
    const f = TestBed.createComponent(ClassDetailPage);
    f.detectChanges();
    const text = () => (f.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');
    const buttons = () =>
      [...(f.nativeElement as HTMLElement).querySelectorAll('button')]
        .map((b) => b.textContent!.trim())
        .filter((t) => ['加入學生', '複製名單', 'Excel 匯入'].includes(t));
    const endOn = (endDate: string) => {
      (f.componentInstance as any).cls.update((c: object) => ({ ...c, endDate }));
      f.detectChanges();
    };

    const generate = () =>
      (f.nativeElement as HTMLElement).querySelector('[data-testid="generate-sessions"]');
    const title = () => (f.nativeElement as HTMLElement).querySelector('h1')!.textContent!;

    endOn('2027-02-10');
    // 標頭寫哪天結束、不放「產生課堂」（#3413）
    expect(title()).toContain('已結束（2/10）');
    expect(title()).not.toContain('開班中');
    expect(generate()).toBeNull();
    expect(text()).toContain('這班 2/10 已結束，不能再加學生');
    expect(text()).not.toContain('用上面的');
    expect(buttons()).toEqual([]);

    endOn('2027-02-11');
    expect(text()).not.toContain('已結束');
    expect(buttons()).toEqual(['加入學生', '複製名單', 'Excel 匯入']);
    expect(title()).toContain('開班中');
    expect(generate()).not.toBeNull();
  });

  it('結束的班帶去看班結束後要處理的錢（帶這一班）；沒有財務管理的不給連結（#3404）', () => {
    Object.defineProperty(TestBed.inject(SystemClockService), 'todayTaipei', {
      value: signal('2027-02-11'),
    });
    const link = () => {
      const f = TestBed.createComponent(ClassDetailPage);
      f.detectChanges();
      (f.componentInstance as any).cls.update((c: object) => ({ ...c, endDate: '2027-02-10' }));
      f.detectChanges();
      const ended = (f.nativeElement as HTMLElement).querySelector('[data-testid="class-ended"]')!;
      return ended.querySelector('a');
    };
    expect(link()?.textContent?.trim()).toBe('看班結束後要處理的錢');
    expect(link()?.getAttribute('href')).toBe(`/admin/payments/class-end?classId=${seedClassId}`);
    hasPermission.mockImplementation((p) => p !== 'manage_finance');
    try {
      expect(link()).toBeNull();
    } finally {
      hasPermission.mockImplementation(() => true);
    }
  });

  describe('工具列（A6 class.html .tbar__act）：產生課堂＋⋮', () => {
    it('⋮ 有編輯班級、停用班級、課堂管理（同課程列表班級 ⋮ 的動作，換位置）', () => {
      const items = (component as any).classMenuItems() as Array<{ label: string }>;
      expect(items.map((i) => i.label)).toEqual(['編輯班級', '停用班級', '課堂管理']);
    });

    it('停用的班：產生課堂是 aria-disabled，按了說明要先恢復開班；⋮ 改成「恢復開班」', () => {
      (component as any).cls.update((c: Record<string, unknown>) => ({ ...c, isActive: false }));
      fixture.detectChanges();
      const btn = fixture.nativeElement.querySelector(
        '[data-testid="generate-sessions"]',
      ) as HTMLButtonElement;
      expect(btn.getAttribute('aria-disabled')).toBe('true');
      messageAdd.mockClear();
      btn.click();
      expect(messageAdd).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'warn', summary: '無法產生課堂' }),
      );
      const items = (component as any).classMenuItems() as Array<{ label: string }>;
      expect(items[1].label).toBe('恢復開班');
    });

    it('編輯班級（手機，#2396 L4）：導到整頁表單，不抓、不開對話框', () => {
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: true, media: q }));
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      coursesServiceMock.get.mockClear();
      (component as any).openEditClass();
      vi.unstubAllGlobals();
      expect(navigate).toHaveBeenCalledWith([
        '/admin/courses',
        (component as any).cls().courseId,
        'classes',
        seedClassId,
        'edit',
      ]);
      expect(coursesServiceMock.get).not.toHaveBeenCalled();
    });

    // R29（#3365）：停用＝今天結束，不再有「僅停用、課照常」；先抓預覽再開提前結束視窗，處理完重抓班級
    it('停用班級：抓停用的預覽、開提前結束視窗（停用模式、結束日＝預覽給的今天）；處理完重抓', () => {
      const preview = {
        className: '英文班 B',
        campusName: '本校',
        fromDate: null,
        endDate: '2026-12-26',
        sessions: { count: 2, first: '2026-12-28', last: '2027-01-04' },
        ending: [{ enrollmentId: 'e1', name: '王子睿' }],
        meals: [],
        paidAfter: [],
      };
      (classesServiceMock as any).endPreview = vi.fn(() => of({ data: preview }));
      const onClose = new Subject<unknown>();
      const open = vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue({ onClose } as never);
      const items = (component as any).classMenuItems() as Array<{
        label: string;
        command: () => void;
      }>;
      items.find((i) => i.label === '停用班級')!.command();
      expect((classesServiceMock as any).endPreview).toHaveBeenCalledWith(seedClassId, {
        deactivate: true,
      });
      expect(open).toHaveBeenCalledWith(
        ClassEndDialogComponent,
        expect.objectContaining({
          data: expect.objectContaining({
            mode: 'end',
            via: 'deactivate',
            classId: seedClassId,
            toDate: '2026-12-26',
            ending: preview.ending,
          }),
        }),
      );
      classesServiceMock.get.mockClear();
      onClose.next({ mode: 'end' });
      expect(classesServiceMock.get).toHaveBeenCalledWith(seedClassId);
    });

    it('恢復開班：開視窗問結束日與誰回來；做完重抓班級與名單（#3469）', () => {
      (component as any).cls.update((c: Record<string, unknown>) => ({ ...c, isActive: false }));
      (classesServiceMock as any).reopenPreview = vi.fn(() =>
        of({ data: { className: '英文班 B', stage: 'ended' } }),
      );
      const onClose = new Subject<unknown>();
      const open = vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue({ onClose } as never);
      const items = (component as any).classMenuItems() as Array<{
        label: string;
        command: () => void;
      }>;
      items.find((i) => i.label === '恢復開班')!.command();
      expect((classesServiceMock as any).reopenPreview).toHaveBeenCalledWith(seedClassId, null);
      expect(open).toHaveBeenCalledWith(
        ClassReopenDialogComponent,
        expect.objectContaining({ data: expect.objectContaining({ classId: seedClassId }) }),
      );
      classesServiceMock.get.mockClear();
      onClose.next({ endDate: null, sessionIds: [], generate: false });
      expect(classesServiceMock.get).toHaveBeenCalledWith(seedClassId);
    });

    it('停用班級：預覽抓不到就提示，不開視窗', () => {
      (classesServiceMock as any).endPreview = vi.fn(() =>
        throwError(() => ({ error: { error: '班級不存在' } })),
      );
      const open = vi.spyOn(fixture.debugElement.injector.get(DialogService), 'open');
      messageAdd.mockClear();
      const items = (component as any).classMenuItems() as Array<{
        label: string;
        command: () => void;
      }>;
      items.find((i) => i.label === '停用班級')!.command();
      expect(open).not.toHaveBeenCalled();
      expect(messageAdd).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'error', detail: '班級不存在' }),
      );
    });

    it('編輯班級：點了才抓課程與班級清單（表單要課程、下一階班級）', () => {
      (classesServiceMock as any).list = vi.fn(() => of({ data: [] }));
      (component as any).openEditClass();
      expect(coursesServiceMock.get).toHaveBeenCalledWith(seedCourseId);
      expect((classesServiceMock as any).list).toHaveBeenCalledWith({ pageSize: 0 });
    });
  });

  it('loads class and enrollments from route params even without component input binding', () => {
    expect(component).toBeTruthy();
    expect(classesServiceMock.get).toHaveBeenCalledWith(seedClassId);
    // #3311：報名到期不改 status，名單要請後端照今天濾掉已經結束的
    expect(enrollmentsServiceMock.list).toHaveBeenCalledWith({
      classId: seedClassId,
      pageSize: 100,
      current: true,
    });
  });

  it('恢復停權：開視窗；取消不動，恢復後提示多繳多少、重抓名單（#3455）', () => {
    const onClose = new Subject<unknown>();
    // 元件自己 providers 了 DialogService、MessageService，從元件的 injector 拿
    const injector = fixture.debugElement.injector;
    const open = vi
      .spyOn(injector.get(DialogService), 'open')
      .mockReturnValue({ onClose } as never);
    const page = fixture.componentInstance as any;
    const toast = vi.spyOn(page.messageService, 'add').mockClear();
    const enrollment = { id: 'e-1', studentName: '王小明' } as Enrollment;
    enrollmentsServiceMock.list.mockClear();

    page.resume(enrollment);
    expect(open.mock.calls[0]![0]).toBe(ResumeDialogComponent);
    expect(open.mock.calls[0]![1]!.data).toEqual({ enrollment });
    onClose.next(undefined);
    expect(toast).not.toHaveBeenCalled();
    expect(enrollmentsServiceMock.list).not.toHaveBeenCalled();

    onClose.next({ refundable: 1500 });
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ detail: '王小明。多繳 1,500 元，請到帳單記退費' }),
    );
    expect(enrollmentsServiceMock.list).toHaveBeenCalled();
    onClose.next({ refundable: 0 });
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ detail: '王小明' }));
  });

  // #3311：在籍人數跟班級列表同一個口徑（在籍＋待繳費）；名單照樣列停權的人
  it('在籍人數只算在籍與待繳費，停權的照列在名單上但不算', async () => {
    const row = (id: string, status: string) =>
      ({
        id,
        studentId: `s-${id}`,
        studentName: id,
        classId: seedClassId,
        status,
      }) as unknown as Enrollment;
    enrollmentsServiceMock.list.mockReturnValue(
      of({
        data: [row('a', 'active'), row('b', 'pending_payment'), row('c', 'suspended')],
        meta: { total: 3, page: 1, pageSize: 100, totalPages: 1 },
      }),
    );
    fixture = TestBed.createComponent(ClassDetailPage);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="enrolled-count"]')?.textContent?.trim()).toBe('2');
    expect(el.querySelectorAll('[data-part=student]')).toHaveLength(3);
  });

  /**
   * #998：取數失敗時畫面不能只剩麵包屑。課程列表在 #795 接上了 `app-load-failed`，這頁漏了 ——
   * toast 幾秒就消失，之後 `<main>` 裡沒有任何說明，也沒有重試。
   * 斷言**畫面主體**，不是某個 signal（同 courses.page.spec 的 #788 那條）。
   */
  it('班不存在（404）：色面「找不到這個班」、內容配圖說可能已刪除，不是載入失敗（#3074）', () => {
    classesServiceMock.get.mockReturnValueOnce(throwError(() => ({ status: 404 })));
    (component as unknown as { loadClass: () => void }).loadClass();
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('app-load-failed')).toBeNull();
    expect(host.querySelector('h1')?.textContent).toContain('找不到這個班');
    expect(host.textContent).toContain('可能已經刪除，或不在你管理的分校');
    expect(
      host.querySelector('[data-testid="empty-state-illustration"]')?.getAttribute('src'),
    ).toBe('/illustrations/empty/not-found-256.png');
  });

  it('取數失敗時渲染「載入失敗」與重試，而不是只剩麵包屑', () => {
    classesServiceMock.get.mockReturnValueOnce(throwError(() => new Error('boom')));
    (component as unknown as { loadClass: () => void }).loadClass();
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('app-load-failed')).not.toBeNull();
    expect(host.textContent).toContain('載入失敗');

    // 重試真的重打，而且成功後回到正常畫面
    const callsBefore = classesServiceMock.get.mock.calls.length;
    host.querySelector<HTMLButtonElement>('app-load-failed button')!.click();
    fixture.detectChanges();

    expect(classesServiceMock.get.mock.calls.length).toBe(callsBefore + 1);
    expect(host.querySelector('app-load-failed')).toBeNull();
    expect(host.querySelector('[data-part=grade]')).not.toBeNull();
  });

  /**
   * #999：移除學生的確認文案原本寫「此操作不留紀錄」—— 跟事實相反：刪除報名在後端會寫
   * `audit_logs`（`enrollment` / `delete`，#851 接上的）。後半句「無法復原」仍然成立。
   * 元件自己 `providers` 了 `DialogService`，所以從元件的 injector 拿，不是 TestBed 的 mock。
   */
  it('移除學生的確認文案不宣稱「不留紀錄」，並說明紀錄會保留', () => {
    const dialog = fixture.debugElement.injector.get(DialogService);
    const open = vi.spyOn(dialog, 'open').mockReturnValue(null as never);

    (component as unknown as { confirmRemove: (e: unknown) => void }).confirmRemove({
      id: 'enr-1',
      studentName: '王小明',
    });

    const message = (open.mock.calls[0][1] as { data: { message: string } }).data.message;
    expect(message).toContain('王小明');
    expect(message).toContain('無法復原');
    expect(message).toContain('操作紀錄會保留');
    expect(message).not.toContain('不留紀錄');
  });

  it('上課時段：老師下面寫教室（A6 class.html「教室 X」／「沒有指定教室」，#1796）', async () => {
    const slot = (id: string, classroomName: string | null) => ({
      id,
      classId: 'class-1',
      weekday: 1,
      startTime: '19:00:00',
      endTime: '20:30:00',
      teacherId: null,
      teacherName: '王老師',
      effectiveTo: null,
      classroomId: classroomName ? 'room-1' : null,
      classroomName,
    });
    const cmp = fixture.componentInstance as any;
    cmp.cls.update((c: Record<string, unknown>) => ({
      ...c,
      schedules: [slot('s1', 'A 教室'), slot('s2', null)],
    }));
    cmp.tab.set('schedule');
    fixture.detectChanges();
    await fixture.whenStable();
    const rooms = [...fixture.nativeElement.querySelectorAll('[data-classroom]')].map(
      (e: Element) => e.textContent!.trim(),
    );
    expect(rooms).toEqual(['教室 A 教室', '沒有指定教室']);
  });

  it('分頁照 A6 .tabs：nav「班級內容」裡的按鈕，aria-current 標目前那頁；名冊章以章名當名字', () => {
    const el = fixture.nativeElement as HTMLElement;
    const nav = el.querySelector('nav[aria-label="班級內容"]')!;
    const current = () =>
      [...nav.querySelectorAll('button')]
        .filter((b) => b.getAttribute('aria-current') === 'true')
        .map((b) => b.textContent!.trim());
    expect(current()).toEqual(['學生名單']);
    expect(el.querySelector('[role="tablist"]')).toBeNull();
    const section = el.querySelector('section[aria-labelledby="class-roster-h"]')!;
    expect(section.querySelector('h2#class-roster-h')).not.toBeNull();

    (nav.querySelector('[data-tab="schedule"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(current()).toEqual(['課表']);
    expect(el.querySelector('h2#class-schedule-h')).not.toBeNull();
  });

  it('shows grade chips in the hero summary block', () => {
    // A6 換版（#991 courses C2）：年級寫在色面副標裡，掛點是 data-part=grade
    const gradeChip = fixture.nativeElement.querySelector('[data-part=grade]');

    expect(gradeChip?.textContent).toContain('國二');
  });

  /**
   * #726：學生列是 `role="button"` 但只處理 Enter。
   *
   * 對 `role="button"` 來說 **Enter 與 Space 都是標準啟動鍵** —— 螢幕閱讀器告訴
   * 使用者「這是一顆按鈕」，而按下按鈕的慣用鍵沒有反應。
   *
   * `#725` 修掉 `student-detail` 之後，**這是全 repo 唯一一個
   * `role="button"` 而沒有 Space 的列**（`payments`、`contact-book` 都已經是
   * Enter + Space）—— 孤例比普遍缺陷更容易在下次 review 被當成「本來就是這樣」。
   */
  describe('#726 學生列的鍵盤操作', () => {
    const studentRow = () =>
      fixture.nativeElement.querySelector('[data-part=student]') as HTMLElement;

    async function renderWithOneStudent() {
      enrollmentsServiceMock.list.mockReturnValue(
        of({
          data: [
            {
              id: 'enrollment-1',
              studentId: 'student-9',
              studentName: '王小明',
              classId: seedClassId,
              status: 'active',
            } as unknown as Enrollment,
          ],
          meta: { total: 1, page: 1, pageSize: 100, totalPages: 1 },
        }),
      );

      fixture = TestBed.createComponent(ClassDetailPage);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      return TestBed.inject(Router);
    }

    it('列是鍵盤觸達得到的 —— `role="button"` + `tabindex="0"`（前提確認）', async () => {
      await renderWithOneStudent();

      const row = studentRow();
      expect(row).toBeTruthy();
      expect(row.getAttribute('role')).toBe('button');
      expect(row.getAttribute('tabindex')).toBe('0');
    });

    it('Enter 觸發導向（既有行為，反向對照）', async () => {
      const router = await renderWithOneStudent();
      const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);

      studentRow().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }),
      );

      expect(navigate).toHaveBeenCalledWith(['/admin/students', 'student-9']);
    });

    it('Space 也要觸發導向 —— `role="button"` 的標準啟動鍵有兩個', async () => {
      const router = await renderWithOneStudent();
      const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);

      studentRow().dispatchEvent(
        new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }),
      );

      expect(navigate).toHaveBeenCalledWith(['/admin/students', 'student-9']);
    });
  });

  // #1641 5b（使用者 10-16 裁定第 1 點）：移除是樂觀的 —— 按下就淡出；失敗要放回去並說明
  it('名單的「移除」上危險色（#1360）', () => {
    const page = component as unknown as {
      selectedEnrollment: { set: (v: unknown) => void };
      actionMenuItems: () => { label?: string; danger?: boolean }[];
    };
    page.selectedEnrollment.set({ id: 'e1', status: 'active', attendanceCount: 0 });
    expect(page.actionMenuItems().find((i) => i.label === '移除')?.danger).toBe(true);
  });

  it('退班開共用的退班視窗；退成了提示還要收、可以退多少並重抓，關掉不動（#3300）', () => {
    const e = { id: 'e1', studentName: '甲', className: '數學', status: 'active' };
    const open = vi.spyOn(fixture.debugElement.injector.get(DialogService), 'open');
    const page = component as unknown as {
      selectedEnrollment: { set: (v: unknown) => void };
      actionMenuItems: () => { label?: string; command?: () => void }[];
    };
    page.selectedEnrollment.set(e);
    const withdraw = (result: unknown) => {
      open.mockReturnValueOnce({ onClose: of(result) } as never);
      enrollmentsServiceMock.list.mockClear();
      page.actionMenuItems().find((i) => i.label === '退班')!.command!();
      return enrollmentsServiceMock.list.mock.calls.length;
    };
    expect(withdraw(undefined)).toBe(0);
    expect(open).toHaveBeenCalledWith(
      WithdrawDialogComponent,
      expect.objectContaining({ data: { enrollment: e } }),
    );
    expect(withdraw({ kind: 'withdrawn', due: 2000, refund: 500 })).toBe(1);
    expect(TestBed.inject(MessageService).add).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: '已退班',
        detail: '甲・數學。還要收 2,000 元。可以退 500 元，請到帳單記退費',
      }),
    );
  });

  describe('待繳費的「收款」（#3295）', () => {
    const PENDING = { id: 'e1', studentId: 's1', studentName: '甲', status: 'pending_payment' };
    const bill = (id: string, over: Record<string, unknown> = {}) => ({
      id,
      invoiceNo: `INV-${id}`,
      status: 'unpaid',
      total: 3000,
      netPaid: 0,
      dueDate: '2026-12-31',
      items: [{ type: 'tuition', amount: 3000, enrollmentId: 'e1', periodMonth: '2026-12-01' }],
      ...over,
    });
    const item = () => {
      const page = component as unknown as {
        selectedEnrollment: { set: (v: unknown) => void };
        actionMenuItems: () => { label?: string; disabled?: boolean; command?: () => void }[];
      };
      page.selectedEnrollment.set(PENDING);
      return page.actionMenuItems().find((i) => i.label?.startsWith('收款'))!;
    };
    const collect = (invoices: unknown[], ...closes: unknown[]) => {
      const open = vi.spyOn(fixture.debugElement.injector.get(DialogService), 'open');
      open.mockReset();
      for (const c of closes) open.mockReturnValueOnce({ onClose: of(c) } as never);
      forStudent.mockReset().mockReturnValue(of({ data: invoices }));
      messageAdd.mockClear();
      enrollmentsServiceMock.list.mockClear();
      item().command!();
      return open.mock.calls.map((c) => (c[1] as { data: Record<string, any> }).data);
    };

    it('只有一張：直接開收款框，收到錢重抓名單', () => {
      const mine = bill('i1');
      const opened = collect(
        [
          mine,
          bill('paid', { status: 'paid', netPaid: 3000 }),
          bill('void', { status: 'void' }),
          bill('other', { items: [{ type: 'tuition', amount: 3000, enrollmentId: 'e9' }] }),
        ],
        mine,
      );
      expect(forStudent).toHaveBeenCalledWith('s1');
      expect(opened).toEqual([{ invoice: mine, kind: 'payment' }]);
      expect(enrollmentsServiceMock.list).toHaveBeenCalledTimes(1);
    });

    it('取消收款：名單不重抓', () => {
      collect([bill('i1')], undefined);
      expect(enrollmentsServiceMock.list).not.toHaveBeenCalled();
    });

    it('好幾張：先選，選了哪張就收哪張', () => {
      const second = bill('i2', { netPaid: 1000, status: 'partial' });
      const [picker, payment] = collect([bill('i1'), second], { choice: 'i2' }, undefined);
      expect(picker!['choice'].options).toEqual([
        { value: 'i1', label: '12 月學費', hint: 'INV-i1 · 尚欠 3,000 元' },
        { value: 'i2', label: '12 月學費', hint: 'INV-i2 · 尚欠 2,000 元' },
      ]);
      expect(payment).toEqual({ invoice: second, kind: 'payment' });
    });

    it('沒有可以收的帳單：說明，不開框', () => {
      expect(collect([])).toEqual([]);
      expect(messageAdd).toHaveBeenCalledWith(
        expect.objectContaining({ summary: '沒有可以收款的帳單' }),
      );
    });

    it('沒有財務管理權限：看得到、按不了，寫明原因', () => {
      hasPermission.mockImplementation((p) => p !== 'manage_finance');
      try {
        expect(item()).toMatchObject({ label: '收款（需要財務管理權限）', disabled: true });
      } finally {
        hasPermission.mockImplementation(() => true);
      }
    });
  });

  describe('移除前先問（#3280）', () => {
    const remove = (data: unknown) => {
      const open = vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue({ onClose: of(true) } as never);
      enrollmentsServiceMock.delete.mockReset().mockReturnValue(NEVER as never);
      enrollmentsServiceMock.removal.mockReturnValueOnce(of({ data }) as never);
      (component as unknown as { confirmRemove(e: unknown): void }).confirmRemove({
        id: 'e1',
        studentName: '甲',
      });
      return open.mock.calls[0]![1] as { header: string; data: { message: string } };
    };

    it('退班與移除都給，不看出勤筆數', () => {
      const page = component as unknown as {
        selectedEnrollment: { set: (v: unknown) => void };
        actionMenuItems: () => { label?: string }[];
      };
      for (const attendanceCount of [0, 3]) {
        page.selectedEnrollment.set({ id: 'e1', status: 'active', attendanceCount });
        const labels = page.actionMenuItems().map((i) => i.label);
        expect(labels).toEqual(expect.arrayContaining(['退班', '移除']));
      }
    });

    it.each([
      ['active', ['停權', '退班']],
      ['suspended', ['恢復在學', '退班']],
    ])(
      '%s：停權、恢復、計費設定、退班要財務管理，沒有的看不到；移除照常（R23、R36、R47）',
      (status, money) => {
        const page = component as unknown as {
          selectedEnrollment: { set: (v: unknown) => void };
          actionMenuItems: () => { label?: string }[];
        };
        const labels = () => {
          page.selectedEnrollment.set({ id: 'e1', status });
          return page
            .actionMenuItems()
            .map((i) => i.label)
            .filter(Boolean);
        };
        expect(labels()).toEqual([money[0], '計費設定', money[1], '移除']);
        hasPermission.mockImplementation((p) => p !== 'manage_finance');
        try {
          expect(labels()).toEqual(['移除']);
        } finally {
          hasPermission.mockImplementation(() => true);
        }
      },
    );

    it('停權開視窗；停成了才重抓，寫取消了幾天的餐；關掉什麼都不做（#3403）', () => {
      const onClose = new Subject<unknown>();
      const open = vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue({ onClose } as never);
      const add = TestBed.inject(MessageService).add as ReturnType<typeof vi.fn>;
      add.mockClear();
      const page = component as unknown as { confirmSuspend(e: unknown): void };
      const enrollment = { id: 'e1', studentName: '甲' };
      page.confirmSuspend(enrollment);
      expect((open.mock.calls[0]![1] as { data: unknown }).data).toEqual({ enrollment });
      enrollmentsServiceMock.list.mockClear();
      onClose.next(undefined);
      expect(add).not.toHaveBeenCalled();
      expect(enrollmentsServiceMock.list).not.toHaveBeenCalled();
      onClose.next({ mealsCancelled: 2 });
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ summary: '已停權', detail: '甲。取消了 2 天的餐' }),
      );
      expect(enrollmentsServiceMock.list).toHaveBeenCalled();
    });

    it('確認框寫每張帳單的金額；最後一班且有卡多一行', () => {
      const { data } = remove({
        blocked: null,
        invoices: [
          { id: 'i1', invoiceNo: 'A001', action: 'void', amount: 12000 },
          { id: 'i2', invoiceNo: 'A002', action: 'trim', amount: 3000 },
        ],
        lastClassWithCard: true,
        meals: [],
      });
      expect(data.message.split('\n')).toEqual([
        '確定要移除「甲」？移除後無法復原（操作紀錄會保留）。',
        '帳單 A001（12,000 元）會整張作廢。',
        '帳單 A002 會拿掉這班的 3,000 元，其他項目照收。',
        '這是最後一個在讀的班，移除後到班卡刷不進去；之後報了別班，同一張卡就能用。',
      ]);
      expect(enrollmentsServiceMock.delete).toHaveBeenCalledWith('e1', undefined);
    });

    it('之後的餐寫在確認框；今天有訂餐多一題、沒有預設，選的帶去移除（#3494）', () => {
      const open = vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue({ onClose: of({ choice: 'keep' }) } as never);
      enrollmentsServiceMock.delete.mockReset().mockReturnValue(NEVER as never);
      const meals = [
        { date: '2026-12-26', unitPrice: 80, today: true, invoiceId: null, campusNames: [] },
        { date: '2027-01-05', unitPrice: 80, today: false, invoiceId: null, campusNames: [] },
        { date: '2027-01-07', unitPrice: 90, today: false, invoiceId: 'i1', campusNames: [] },
      ];
      enrollmentsServiceMock.removal.mockReturnValueOnce(
        of({ data: { blocked: null, invoices: [], lastClassWithCard: false, meals } }) as never,
      );
      (component as unknown as { confirmRemove(e: unknown): void }).confirmRemove({
        id: 'e1',
        studentName: '甲',
      });
      const { data } = open.mock.calls[0]![1] as {
        data: { message: string; choice: { label: string; required: boolean } };
      };
      expect(data.message).toContain(
        '之後沒有課的餐一起取消：1/5、1/7（170 元）。已經開進帳單的會扣掉，繳過的到帳單記退費。',
      );
      expect(data.choice).toMatchObject({ label: '今天的餐（80 元）要不要取消？', required: true });
      expect(enrollmentsServiceMock.delete).toHaveBeenCalledWith('e1', 'keep');
    });

    // #3488：以前有財務管理的人也只看得到「請辦理退班」，要自己再去找
    it.each([
      ['attended', '已經上過課，要改辦退班：上過的課照收，之後的可以少收。'],
      ['paid', '這筆報名收過錢，要改辦退班：上過的課照收，之後的可以少收。'],
    ])('擋（%s）、有財務管理：按「改辦退班」接著開退班視窗，不移除', (code, message) => {
      const open = vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValueOnce({ onClose: of(true) } as never)
        .mockReturnValueOnce({ onClose: NEVER } as never);
      open.mockClear();
      enrollmentsServiceMock.delete.mockClear();
      enrollmentsServiceMock.removal.mockReturnValueOnce(
        of({
          data: {
            blocked: { code, message: '伺服器那句' },
            invoices: [],
            lastClassWithCard: false,
            meals: [],
          },
        }) as never,
      );
      const enrollment = { id: 'e1', studentName: '甲' };
      (component as unknown as { confirmRemove(e: unknown): void }).confirmRemove(enrollment);
      expect(open.mock.calls[0]![1]).toMatchObject({
        header: '不能移除',
        data: { message, acceptLabel: '改辦退班' },
      });
      expect(open.mock.calls[1]![0]).toBe(WithdrawDialogComponent);
      expect(open.mock.calls[1]![1]).toMatchObject({ data: { enrollment } });
      expect(enrollmentsServiceMock.delete).not.toHaveBeenCalled();
    });

    it('擋（還沒對帳）：退班也解決不了，只講原因', () => {
      const opened = remove({
        blocked: { code: 'reported', message: '家長回報已轉帳，請先到帳單確認有沒有收到' },
        invoices: [],
        lastClassWithCard: false,
        meals: [],
      });
      expect(opened).toMatchObject({
        data: { message: '家長回報已轉帳，請先到帳單確認有沒有收到', rejectVisible: false },
      });
    });

    it('擋、沒有財務管理：只講原因，按了知道了也不移除', () => {
      hasPermission.mockImplementation((p) => p !== 'manage_finance');
      const opened = remove({
        blocked: { code: 'paid', message: '這筆報名收過錢，請有財務管理權限的人辦理退班或退費' },
        invoices: [],
        lastClassWithCard: false,
        meals: [],
      });
      expect(opened).toMatchObject({
        header: '不能移除',
        data: {
          message: '這筆報名收過錢，請有財務管理權限的人辦理退班或退費',
          rejectVisible: false,
        },
      });
      expect(enrollmentsServiceMock.delete).not.toHaveBeenCalled();
      hasPermission.mockImplementation(() => true);
    });

    it('沒讀到：跳錯誤，不開確認框', () => {
      const open = vi.spyOn(fixture.debugElement.injector.get(DialogService), 'open');
      open.mockClear();
      enrollmentsServiceMock.removal.mockReturnValueOnce(throwError(() => new Error('x')) as never);
      (component as unknown as { confirmRemove(e: unknown): void }).confirmRemove({ id: 'e1' });
      expect(open).not.toHaveBeenCalled();
      expect(TestBed.inject(MessageService).add).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'error' }),
      );
    });
  });

  describe('樂觀移除（#1641 5b）', () => {
    type Page = {
      enrollments: { set: (v: unknown[]) => void; (): { id: string }[] };
      confirmRemove: (e: unknown) => void;
    };
    const page = () => component as unknown as Page;
    const ids = () =>
      page()
        .enrollments()
        .map((e) => e.id);
    const accept = () =>
      vi
        .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue({ onClose: of(true) } as never);

    it('失敗：那一列放回原位，並跳錯誤 toast', () => {
      accept();
      page().enrollments.set([{ id: 'e1' }, { id: 'e2' }]);
      enrollmentsServiceMock.delete.mockReturnValueOnce(
        throwError(() => ({ error: { error: 'changed' } })),
      );
      page().confirmRemove({ id: 'e2', studentName: '乙' });
      expect(ids()).toEqual(['e1', 'e2']);
      expect(TestBed.inject(MessageService).add).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'error' }),
      );
    });

    it('開窗後才被擋：放回並照伺服器給的原因說明', () => {
      accept();
      page().enrollments.set([{ id: 'e1' }]);
      enrollmentsServiceMock.delete.mockReturnValueOnce(
        throwError(() => ({
          error: {
            error: 'attended',
            message: '這位學生已經來上過課，請有財務管理權限的人辦理退班',
          },
        })),
      );
      page().confirmRemove({ id: 'e1', studentName: '甲' });
      expect(ids()).toEqual(['e1']);
      expect(TestBed.inject(MessageService).add).toHaveBeenCalledWith(
        expect.objectContaining({ detail: '這位學生已經來上過課，請有財務管理權限的人辦理退班' }),
      );
    });

    it('成功：維持拿掉，背景重抓不變淡', () => {
      accept();
      page().enrollments.set([{ id: 'e1' }, { id: 'e2' }]);
      enrollmentsServiceMock.delete.mockReturnValueOnce(of(undefined));
      enrollmentsServiceMock.list.mockReturnValueOnce(NEVER as never);
      page().confirmRemove({ id: 'e2', studentName: '乙' });
      expect(ids()).toEqual(['e1']);
      expect(component['enrollmentsLoading']()).toBe(false);
    });
  });
  // #3362（R26）：結束日前 14 天內，色面下提示＋「延長結束日」「通知家長」；發過改寫「已於 M/D 通知家長」
  describe('班級快結束的提示（#3362）', () => {
    const setup = async (endDate: string, notifiedOn: string | null = null) => {
      Object.defineProperty(TestBed.inject(SystemClockService), 'todayTaipei', {
        value: signal('2026-12-25'),
      });
      const getEndingNotice = vi.fn(() =>
        of({ data: { endDate, currentCount: 12, parentsNotifiedOn: notifiedOn } }),
      );
      const notifyEndingParents = vi.fn();
      Object.assign(classesServiceMock, { getEndingNotice, notifyEndingParents });
      const data = { ...(classDataOf() as object), endDate };
      classesServiceMock.get.mockImplementationOnce(() => of({ data }) as never);
      const f = TestBed.createComponent(ClassDetailPage);
      f.detectChanges();
      await f.whenStable();
      f.detectChanges();
      const el = f.nativeElement as HTMLElement;
      const q = (id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      const text = (id: string) => q(id)?.textContent!.replace(/\s+/g, ' ').trim() ?? null;
      return { f, q, text, getEndingNotice, notifyEndingParents };
    };
    const classDataOf = () => {
      let data: unknown;
      classesServiceMock.get().subscribe((r) => (data = r.data));
      return data;
    };

    it('學費改期改完，班級要重讀（人數才會變）；沒改就關掉的不重讀（#3529）', () => {
      const open = vi.spyOn(fixture.debugElement.injector.get(DialogService), 'open');
      const before = classesServiceMock.get.mock.calls.length;
      open.mockReturnValueOnce({ onClose: of(false) } as never);
      component['openPeriodMoves']('class-1');
      expect(classesServiceMock.get).toHaveBeenCalledTimes(before);
      open.mockReturnValueOnce({ onClose: of(true) } as never);
      component['openPeriodMoves']('class-1');
      expect(classesServiceMock.get).toHaveBeenCalledTimes(before + 1);
    });

    it('班延期、學費要改期（#3529）：財務有鈕，沒有權限的只看到人數', async () => {
      const show = async () => {
        const data = { ...(classDataOf() as object), periodMoveCount: 3 };
        classesServiceMock.get.mockImplementationOnce(() => of({ data }) as never);
        const f = TestBed.createComponent(ClassDetailPage);
        f.detectChanges();
        await f.whenStable();
        f.detectChanges();
        return (f.nativeElement as HTMLElement).querySelector('[data-testid="period-moves"]')!;
      };
      const finance = await show();
      expect(finance.textContent).toContain('3 位');
      expect(finance.querySelector('button')?.textContent).toContain('處理學費改期');
      hasPermission.mockImplementation((x) => x !== 'manage_finance');
      try {
        const other = await show();
        expect(other.textContent).toContain('請有財務管理權限的人處理');
        expect(other.querySelector('button')).toBeNull();
      } finally {
        hasPermission.mockImplementation(() => true);
      }
    });

    it('14 天內：寫哪天結束、幾位在班，兩顆鈕；第 15 天、已結束的不拿也不出', async () => {
      const t = await setup('2027-01-08');
      expect(t.text('class-ending-line')).toBe('這班 1/8 結束，還有 12 位在班');
      expect(t.text('extend-end-date')).toBe('延長結束日');
      expect(t.text('notify-ending-parents')).toBe('通知家長');
      // 「延長結束日」打開編輯班級
      const edit = vi
        .spyOn(t.f.componentInstance as unknown as { openEditClass(): void }, 'openEditClass')
        .mockImplementation(() => undefined);
      t.q('extend-end-date')!.click();
      expect(edit).toHaveBeenCalledTimes(1);

      for (const end of ['2027-01-09', '2026-12-24']) {
        const u = await setup(end);
        expect(u.getEndingNotice).not.toHaveBeenCalled();
        expect(u.q('class-ending')).toBeNull();
      }
    });

    it('發過了：不給鈕，寫「已於 M/D 通知家長」', async () => {
      const t = await setup('2027-01-08', '2026-12-20');
      expect(t.q('notify-ending-parents')).toBeNull();
      expect(t.text('class-ending-notified')).toBe('已於 12/20 通知家長');
    });

    it('按「通知家長」先確認，確認了才送；送出後改寫「已於（今天）通知家長」', async () => {
      const t = await setup('2027-01-08');
      t.notifyEndingParents.mockReturnValue(of({ data: { endDate: '2027-01-08', parents: 9 } }));
      const onClose = new Subject<unknown>();
      const open = vi
        .spyOn(t.f.debugElement.injector.get(DialogService), 'open')
        .mockReturnValue({ onClose } as never);
      t.q('notify-ending-parents')!.click();
      expect(open).toHaveBeenCalledTimes(1);
      expect(t.notifyEndingParents).not.toHaveBeenCalled();
      onClose.next(true);
      t.f.detectChanges();
      expect(t.notifyEndingParents).toHaveBeenCalledWith(seedClassId);
      expect(t.text('class-ending-notified')).toBe('已於 12/25 通知家長');
    });

    it('別人先發過（409 ALREADY_SENT）：照伺服器的日期改寫，不報錯；沒家長帳號（422）報錯、鈕還在', async () => {
      const t = await setup('2027-01-08');
      // 每次開確認框給新的 onClose：共用一個的話，第二次 next 會連第一次的訂閱一起觸發
      let onClose = new Subject<unknown>();
      vi.spyOn(t.f.debugElement.injector.get(DialogService), 'open').mockImplementation(() => {
        onClose = new Subject<unknown>();
        return { onClose } as never;
      });
      messageAdd.mockClear();
      t.notifyEndingParents.mockReturnValueOnce(
        throwError(() => ({
          status: 422,
          error: { error: '這班沒有家長帳號可以通知', code: 'NO_PARENTS' },
        })),
      );
      t.q('notify-ending-parents')!.click();
      onClose.next(true);
      t.f.detectChanges();
      expect(messageAdd).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'error', detail: '這班沒有家長帳號可以通知' }),
      );
      // 失敗後鈕不鎖，可以再按
      expect((t.q('notify-ending-parents') as HTMLButtonElement).disabled).toBe(false);

      messageAdd.mockClear();
      t.notifyEndingParents.mockReturnValueOnce(
        throwError(() => ({
          status: 409,
          error: { error: '已於 12/21 通知', code: 'ALREADY_SENT', notifiedOn: '2026-12-21' },
        })),
      );
      t.q('notify-ending-parents')!.click();
      onClose.next(true);
      t.f.detectChanges();
      expect(messageAdd).not.toHaveBeenCalled();
      expect(t.text('class-ending-notified')).toBe('已於 12/21 通知家長');
    });
  });
});
