import { signal } from '@angular/core';
import { SystemClockService } from '@core/system-clock.service';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';

import { BillingCalendarsService } from '@core/billing-calendars.service';
import { ClassesService } from '@core/classes.service';
import { EnrollmentsService } from '@core/enrollments.service';
import { FeeTemplatesService } from '@core/fee-templates.service';
import { BatchPlanFieldsComponent } from '../../../enrollments/batch-plan-fields/batch-plan-fields.component';

import { CopyRosterDialogComponent } from './copy-roster-dialog.component';

/** 一律開單（擁有者 12-07 ②）：整批一個方案 */
const PLAN = { billingMode: 'monthly', feeTemplateId: 'ft-1' } as const;

function setup() {
  const copyFromClass = vi.fn((_input: unknown) =>
    of({ copied: 2, skipped: 1, invoicedTotal: 6000 }),
  );
  const close = vi.fn();
  TestBed.configureTestingModule({
    imports: [CopyRosterDialogComponent],
    providers: [
      { provide: ClassesService, useValue: { list: () => of({ data: [] }) } },
      {
        provide: EnrollmentsService,
        useValue: {
          copyFromClass,
          list: () => of({ data: [] }),
          prorationPreview: () =>
            of({ fullAmount: 3000, amount: 3000, note: null, periodLabel: '3 月', opensOn: null }),
        },
      },
      { provide: FeeTemplatesService, useValue: { list: () => of({ data: [] }) } },
      { provide: BillingCalendarsService, useValue: { list: () => of({ data: [] }) } },
      { provide: DynamicDialogRef, useValue: { close } },
      { provide: DynamicDialogConfig, useValue: { data: { classId: 'class-target' } } },
    ],
  });
  const fixture = TestBed.createComponent(CopyRosterDialogComponent);
  fixture.detectChanges();
  const cmp = fixture.componentInstance as any;
  /** 已選來源班、在第 2 步 */
  cmp.selectedClassId.set('class-src');
  cmp.sourceEnrollments.set([
    { id: 'e1', status: 'active' },
    { id: 'e2', status: 'active' },
    { id: 'e3', status: 'pending_payment' },
  ]);
  cmp.step.set(2);
  fixture.detectChanges();
  return { fixture, cmp, copyFromClass, close, el: fixture.nativeElement as HTMLElement };
}

describe('CopyRosterDialogComponent —— 一律開單（12-07 ②）', () => {
  it('生效日是台灣的今天，不看裝置日期（R34，#3371）', () => {
    setup();
    Object.defineProperty(TestBed.inject(SystemClockService), 'todayTaipei', {
      value: signal('2031-08-01'),
    });
    const c = TestBed.createComponent(CopyRosterDialogComponent).componentInstance as any;
    expect(c.today).toBe('2031-08-01');
  });

  it('第 2 步有整批方案欄；沒選方案時複製鈕停用、submit 不打 API', () => {
    const { cmp, el, copyFromClass } = setup();
    expect(el.querySelector('app-batch-plan-fields')).not.toBeNull();
    cmp.submit();
    expect(copyFromClass).not.toHaveBeenCalled();
  });

  it('選到的學生帶去試算（#3489：試聽過這班的人金額會不一樣）', () => {
    const { cmp, el, fixture } = setup();
    cmp.sourceEnrollments.set([
      { id: 'e1', studentId: 's1', status: 'active' },
      { id: 'e2', studentId: 's2', status: 'suspended' },
    ]);
    fixture.detectChanges();
    expect(el.querySelector('app-batch-plan-fields')).not.toBeNull();
    const fields = fixture.debugElement.query(By.directive(BatchPlanFieldsComponent));
    expect(fields.componentInstance.studentIds()).toEqual(['s1']);
  });

  it('來源班已經結束：跟著班結束的照結束前的狀態算人數，自己退班的不算（#3476）', () => {
    const { cmp } = setup();
    cmp.sourceEnrollments.set([
      { id: 'e1', status: 'withdrawal', statusBeforeClassEnd: 'active' },
      { id: 'e2', status: 'withdrawal', statusBeforeClassEnd: 'suspended' },
      { id: 'e3', status: 'withdrawal', statusBeforeClassEnd: null },
      { id: 'e4', status: 'pending_payment', statusBeforeClassEnd: null },
    ]);
    expect(cmp.filteredCount()).toBe(2);
    cmp.selectedStatuses.set(['withdrawal']);
    expect(cmp.filteredCount()).toBe(1);
  });

  it('送出帶方案；結果頁寫開了幾張、合計多少', () => {
    const { cmp, fixture, el, copyFromClass, close } = setup();
    cmp.plan.set({ ...PLAN });
    cmp.submit();
    expect(copyFromClass).toHaveBeenCalledWith({
      targetClassId: 'class-target',
      sourceClassId: 'class-src',
      statuses: ['active', 'pending_payment'],
      ...PLAN,
    });
    fixture.detectChanges();
    expect(
      el
        .querySelector('[data-testid="copy-roster-invoiced"]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toBe('開了 2 張帳單，合計 NT$6,000，收到錢才正式');
    cmp.done();
    expect(close).toHaveBeenCalledWith('copied');
  });

  it.each([
    'CLASS_ENDED',
    'CLASS_INACTIVE',
    'NO_BILLING_PERIOD',
    'NO_LESSONS_LEFT',
    'ZERO_AMOUNT_NOTE_REQUIRED',
    'INVALID_FEE_TEMPLATE',
  ])('伺服器回 %s（整批沒寫）：照伺服器的話說，留在第 2 步', (code) => {
    const { cmp, copyFromClass } = setup();
    copyFromClass.mockReturnValueOnce(
      throwError(() => ({ error: { code, error: '伺服器說的下一步' } })) as never,
    );
    cmp.plan.set({ ...PLAN });
    cmp.submit();
    expect(cmp.copyError()).toBe('伺服器說的下一步');
    expect(cmp.step()).toBe(2);
  });
});
