import { signal } from '@angular/core';
import { SystemClockService } from '@core/system-clock.service';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';

import { StudentPickerDialogComponent } from './student-picker-dialog.component';
import { StudentsService } from '@core/students.service';
import { EnrollmentsService } from '@core/enrollments.service';
import { FeeTemplatesService } from '@core/fee-templates.service';
import { BatchPlanFieldsComponent } from '../../../enrollments/batch-plan-fields/batch-plan-fields.component';
import { BillingCalendarsService } from '@core/billing-calendars.service';

describe('StudentPickerDialogComponent', () => {
  let fixture: ComponentFixture<StudentPickerDialogComponent>;

  const studentsServiceMock = {
    list: vi.fn(() =>
      of({
        data: [
          {
            id: 'student-1',
            orgId: 'org-1',
            name: '王小明',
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
            hasEnrollments: false,
            createdAt: '2026-04-01T00:00:00Z',
            updatedAt: '2026-04-01T00:00:00Z',
          },
          {
            id: 'student-2',
            orgId: 'org-1',
            name: '李小華',
            grade: 'J2',
            school: '示範國中',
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
            hasEnrollments: false,
            createdAt: '2026-04-01T00:00:00Z',
            updatedAt: '2026-04-01T00:00:00Z',
          },
        ],
        meta: { total: 2, page: 1, pageSize: 8, totalPages: 1 },
        summary: { total: 2, activeCount: 2 },
      }),
    ),
  };

  const INVOICE = { id: 'inv-1', invoiceNo: 'INV-1', amount: 4500, dueDate: '2026-05-15' };
  const enrollmentsServiceMock = {
    batchCreate: vi.fn(() =>
      of({
        results: [
          {
            studentId: 'student-1',
            status: 'enrolled',
            enrollmentId: 'enrollment-1',
            invoice: INVOICE,
          },
        ],
      }),
    ),
    prorationPreview: vi.fn(() =>
      of({ fullAmount: 4500, amount: 4500, note: null, periodLabel: '3 月', opensOn: null }),
    ),
  };
  /** 一律開單（12-07 ②）：整批一個方案 */
  const PLAN = { billingMode: 'monthly', feeTemplateId: 'ft-1' } as const;

  const feeTemplatesServiceMock = {
    list: vi.fn(() =>
      of({
        data: [
          { id: 'ft-1', name: '國中月繳', billingMode: 'monthly', amount: 4500, isActive: true },
        ],
      }),
    ),
  };

  const dialogRefMock = {
    close: vi.fn(),
  };

  /** 走完「選人 → 進確認頁」 */
  function pick(...ids: string[]): StudentPickerDialogComponent {
    const c = fixture.componentInstance;
    c['selectedIds'].set(new Set(ids));
    c['goToReview']();
    return c;
  }
  /** 選人＋方案（填齊） */
  function pickWithPlan(...ids: string[]): StudentPickerDialogComponent {
    const c = pick(...ids);
    c['plan'].set({ ...PLAN });
    return c;
  }

  beforeEach(async () => {
    studentsServiceMock.list.mockClear();
    enrollmentsServiceMock.batchCreate.mockClear();
    dialogRefMock.close.mockClear();
    feeTemplatesServiceMock.list.mockClear();
    enrollmentsServiceMock.batchCreate.mockReturnValue(
      of({
        results: [
          {
            studentId: 'student-1',
            status: 'enrolled',
            enrollmentId: 'enrollment-1',
            invoice: INVOICE,
          },
        ],
      }),
    );

    await TestBed.configureTestingModule({
      imports: [StudentPickerDialogComponent],
      providers: [
        { provide: StudentsService, useValue: studentsServiceMock },
        { provide: EnrollmentsService, useValue: enrollmentsServiceMock },
        { provide: FeeTemplatesService, useValue: feeTemplatesServiceMock },
        { provide: BillingCalendarsService, useValue: { list: () => of({ data: [] }) } },
        { provide: DynamicDialogRef, useValue: dialogRefMock },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: {
              classId: 'class-1',
              existingStudentIds: [],
              maxStudents: 10,
              currentActiveCount: 2,
            },
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(StudentPickerDialogComponent);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  it('入班生效日是台灣的今天，不看裝置日期（R34，#3371）', () => {
    Object.defineProperty(TestBed.inject(SystemClockService), 'todayTaipei', {
      value: signal('2031-08-01'),
    });
    const c = TestBed.createComponent(StudentPickerDialogComponent).componentInstance as any;
    expect(c.today).toBe('2031-08-01');
  });

  it('shows conflict warnings when batchCreate returns SCHEDULE_CONFLICT', () => {
    pickWithPlan('student-1');
    enrollmentsServiceMock.batchCreate.mockReturnValueOnce(
      throwError(() => ({
        error: {
          code: 'SCHEDULE_CONFLICT',
          warnings: [
            {
              studentId: 'student-1',
              conflictingClassId: 'class-conflict',
              conflictingClassName: '英文 A',
              conflictingCourseName: '英文',
              weekday: 2,
              startTime: '18:00:00',
              endTime: '20:00:00',
            },
          ],
        },
      })),
    );

    fixture.componentInstance['confirm']();

    expect(fixture.componentInstance['conflictWarnings']()).toEqual([
      expect.objectContaining({
        studentId: 'student-1',
        conflictingClassId: 'class-conflict',
      }),
    ]);
    expect(fixture.componentInstance['confirmError']()).toBeNull();
  });

  it('retries batchCreate with skipConflictCheck when forcing confirm', () => {
    pickWithPlan('student-1', 'student-2');

    fixture.componentInstance['confirmForce']();

    expect(enrollmentsServiceMock.batchCreate).toHaveBeenLastCalledWith({
      classId: 'class-1',
      studentIds: ['student-1', 'student-2'],
      skipConflictCheck: true,
      effectiveFrom: fixture.componentInstance['today'],
      ...PLAN,
    });
  });

  it('shows quota message when batchCreate returns OVER_QUOTA', () => {
    pickWithPlan('student-1');
    enrollmentsServiceMock.batchCreate.mockReturnValueOnce(
      throwError(() => ({
        error: {
          code: 'OVER_QUOTA',
        },
      })),
    );

    fixture.componentInstance['confirm']();

    expect(fixture.componentInstance['confirmError']()).toBe('超過班級人數上限，請減少加入人數');
  });

  // #2396 dialog-frame.md「操作量分級」L3：步驟標示在內容區第一行；回上一步只在底部列（內容區不再放「返回選擇」）
  it('步驟標示：第 1／3 步 選學生 → 第 2／3 步 確認與計費；第二步內容區沒有「返回選擇」', () => {
    const el = fixture.nativeElement as HTMLElement;
    const steps = () =>
      el.querySelector('app-dialog-steps')!.textContent!.replace(/\s+/g, ' ').trim();
    expect(steps()).toBe('第 1／3 步 · 選學生');
    pick('student-1');
    fixture.detectChanges();
    expect(steps()).toBe('第 2／3 步 · 確認與計費');
    expect(el.textContent).not.toContain('返回選擇');
    const back = [...el.querySelectorAll('.form-dialog__footer button')].find((b) =>
      b.textContent?.includes('上一步'),
    ) as HTMLButtonElement;
    back.click();
    fixture.detectChanges();
    expect(steps()).toBe('第 1／3 步 · 選學生');
  });

  // dialog-frame.md「內容區第一行的先後」（計畫席 11-10，#2404）：步驟標示在前、班名緊接其後，都是 text-sm zinc-600
  it('步驟標示在班名之前，兩行都是 text-sm zinc-600', () => {
    (fixture.componentInstance as any).className = '數學班A';
    fixture.componentRef.changeDetectorRef.markForCheck();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const steps = el.querySelector('app-dialog-steps p')!;
    const ctx = el.querySelector('[data-part="dialog-context"]')!;
    expect(ctx.textContent!.trim()).toBe('數學班A');
    expect(steps.compareDocumentPosition(ctx) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const p of [steps, ctx]) {
      expect(p.classList).toContain('text-sm');
      expect(p.classList).toContain('text-zinc-600');
    }
  });

  // 一律開單（擁有者 12-07 ②）：整批一個方案、照方案價，同交易每人開第一張
  describe('一律開單', () => {
    it('確認頁有整批方案欄；沒選方案時送出鈕停用、confirm 不打 API 並說缺什麼', () => {
      const c = pick('student-1', 'student-2');
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('app-batch-plan-fields')).not.toBeNull();
      const submit = [...el.querySelectorAll('.form-dialog__footer button')].find((b) =>
        b.textContent?.includes('加入並開單'),
      ) as HTMLButtonElement;
      expect(submit.textContent).toContain('加入並開單 2 人');
      expect(submit.disabled).toBe(true);

      c['confirm']();
      expect(enrollmentsServiceMock.batchCreate).not.toHaveBeenCalled();
      expect(c['confirmError']()).toBe('還沒填：費用方案');
    });

    it('選到的學生帶去試算（#3489）', () => {
      pick('student-1', 'student-2');
      fixture.detectChanges();
      const fields = fixture.debugElement.query(By.directive(BatchPlanFieldsComponent));
      expect(fields.componentInstance.studentIds()).toEqual(['student-1', 'student-2']);
    });

    it('送出帶方案與生效起（今天），沒有談定金額', () => {
      const c = pickWithPlan('student-1');
      c['confirm']();
      const sent = (enrollmentsServiceMock.batchCreate.mock.calls[0] as unknown[])[0] as Record<
        string,
        unknown
      >;
      expect(sent).toMatchObject({ ...PLAN, effectiveFrom: c['today'] });
      expect(sent).not.toHaveProperty('agreedAmount');
      expect(sent).not.toHaveProperty('adjustmentNote');
    });

    it('結果頁：每人寫帳單金額，摘要寫張數與合計；按完成才把結果交回', () => {
      enrollmentsServiceMock.batchCreate.mockReturnValueOnce(
        of({
          results: [
            {
              studentId: 'student-1',
              status: 'enrolled',
              enrollmentId: 'enrollment-1',
              invoice: INVOICE,
            },
            { studentId: 'student-2', status: 'already_exists' },
          ],
        }) as never,
      );
      const c = pickWithPlan('student-1', 'student-2');
      c['confirm']();
      fixture.detectChanges();

      expect(c['step']()).toBe('result');
      expect(c['resultLabel']('student-1')).toBe('已加入 · 帳單 NT$4,500');
      expect(c['resultLabel']('student-2')).toBe('已在班上，略過');
      expect((fixture.nativeElement as HTMLElement).textContent).toContain(
        '開了 1 張帳單，合計 NT$4,500，收到錢才正式',
      );
      expect(dialogRefMock.close).not.toHaveBeenCalled();

      c['closeWithResult']();
      expect(dialogRefMock.close).toHaveBeenCalledWith(
        expect.objectContaining({ results: expect.any(Array) }),
      );
    });

    it.each([
      'CLASS_ENDED',
      'CLASS_INACTIVE',
      'NO_BILLING_PERIOD',
      'NO_LESSONS_LEFT',
      'ZERO_AMOUNT_NOTE_REQUIRED',
      'INVALID_FEE_TEMPLATE',
    ])('伺服器回 %s（整批沒寫）：照伺服器的話說，留在確認頁', (code) => {
      enrollmentsServiceMock.batchCreate.mockReturnValueOnce(
        throwError(() => ({ error: { code, error: '伺服器說的下一步' } })) as never,
      );
      const c = pickWithPlan('student-1');
      c['confirm']();
      expect(c['confirmError']()).toBe('伺服器說的下一步');
      expect(c['step']()).toBe('reviewing');
    });
  });
});
