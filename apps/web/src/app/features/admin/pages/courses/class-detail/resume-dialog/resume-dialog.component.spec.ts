import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';

import { EnrollmentsService, type ResumeInvoice, type ResumePlan } from '@core/enrollments.service';
import { ResumeDialogComponent } from './resume-dialog.component';

const SESSIONS = ['2026-12-01', '2026-12-08', '2026-12-15', '2026-12-22'].map((date) => ({
  date,
  amount: 375,
}));
const opt = (
  value: ResumeInvoice['options'][number]['value'],
  waived: number,
  paid: number,
): ResumeInvoice['options'][number] => ({
  value,
  waived,
  newTotal: 3000 - waived,
  refundable: Math.max(0, paid - (3000 - waived)),
});
const bill = (paid: number, options: ResumeInvoice['options']): ResumeInvoice => ({
  id: 'i1',
  title: '12 月學費',
  total: 3000,
  paid,
  sessions: SESSIONS,
  options,
});
const UNPAID = bill(0, [opt('reduce', 1500, 0), opt('no_reduce', 0, 0)]);
const PAID_2000 = bill(2000, [opt('refund', 1500, 2000), opt('no_refund', 1000, 2000)]);
const PLAN: ResumePlan = {
  invoices: [],
  newInvoices: [],
  packRemaining: null,
  full: null,
  cancelledMeals: 0,
  pendingReports: 0,
};

describe('ResumeDialogComponent（#3455）', () => {
  let fixture: ComponentFixture<ResumeDialogComponent>;
  const resumePlan = vi.fn();
  const resume = vi.fn();
  const close = vi.fn();

  const el = () => fixture.nativeElement as HTMLElement;
  const text = () => el().textContent!.replace(/\s+/g, ' ');
  const submit = () =>
    [...el().querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      ['恢復在學', '處理中…'].includes(b.textContent!.trim()),
    )!;
  const radio = (label: string) =>
    [...el().querySelectorAll('label')]
      .find((l) => l.textContent!.trim() === label)!
      .querySelector('input')!;
  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const pick = async (label: string) => {
    radio(label).dispatchEvent(new Event('change'));
    await settle();
  };
  const writeNote = async (value: string) => {
    const input = el().querySelector<HTMLTextAreaElement>('#resume-note')!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await settle();
  };
  const open = async (over: Partial<ResumePlan>) => {
    resumePlan.mockReset().mockReturnValue(of({ data: { ...PLAN, ...over } }));
    resume.mockReset().mockReturnValue(of({ data: { refundable: 0 } }));
    close.mockReset();
    TestBed.configureTestingModule({
      imports: [ResumeDialogComponent],
      providers: [
        { provide: EnrollmentsService, useValue: { resumePlan, resume } },
        { provide: DynamicDialogRef, useValue: { close } },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: { enrollment: { id: 'e1', studentName: '王小明', className: '國一' } },
          },
        },
      ],
    });
    fixture = TestBed.createComponent(ResumeDialogComponent);
    await settle();
  };

  it('還沒繳：列出錯過的堂，預設從帳單減，直接能送', async () => {
    await open({ invoices: [UNPAID] });
    expect(text()).toContain('錯過 4 堂，1,500 元');
    expect(text()).toContain('12/1、12/8、12/15、12/22');
    expect(radio('從帳單減掉').checked).toBe(true);
    expect(text()).toContain('帳單會是 1,500 元');
    submit().click();
    expect(resume).toHaveBeenCalledWith('e1', {
      invoices: [{ id: 'i1', choice: 'reduce', waived: 1500 }],
      newInvoicesTotal: 0,
      note: null,
    });
    expect(close).toHaveBeenCalledWith({ refundable: 0 });
  });

  it('不減：原因可以不填', async () => {
    await open({ invoices: [UNPAID] });
    await pick('不減');
    expect(submit().disabled).toBe(false);
    submit().click();
    expect(resume.mock.calls[0]![1]).toMatchObject({
      invoices: [{ id: 'i1', choice: 'no_reduce', waived: 0 }],
      note: null,
    });
  });

  it('已經多繳：沒有預設，沒選不能恢復；選退寫可以退多少、不會直接退錢', async () => {
    await open({ invoices: [PAID_2000] });
    expect(submit().disabled).toBe(true);
    await pick('退 500 元');
    expect(text()).toContain('帳單會是 1,500 元，可以退 500 元');
    expect(text()).toContain('這裡不會直接退錢');
    expect(submit().disabled).toBe(false);
  });

  it('不退：帳單停在已繳的 2,000，要填原因（空白不算）', async () => {
    await open({ invoices: [PAID_2000] });
    await pick('不退');
    expect(text()).toContain('帳單會是 2,000 元');
    expect(text()).not.toContain('可以退');
    expect(submit().disabled).toBe(true);
    await writeNote('   ');
    expect(submit().disabled).toBe(true);
    await writeNote('家長同意');
    submit().click();
    expect(resume.mock.calls[0]![1]).toMatchObject({
      invoices: [{ id: 'i1', choice: 'no_refund', waived: 1000 }],
      note: '家長同意',
    });
  });

  it('兩張帳單各選各的，有一張沒選就不能送', async () => {
    await open({ invoices: [UNPAID, { ...PAID_2000, id: 'i2', title: '1 月學費' }] });
    expect(submit().disabled).toBe(true);
    await pick('退 500 元');
    submit().click();
    expect(resume.mock.calls[0]![1].invoices).toEqual([
      { id: 'i1', choice: 'reduce', waived: 1500 },
      { id: 'i2', choice: 'refund', waived: 1500 },
    ]);
  });

  it('減完會變負數：不能恢復，請先到帳單調整', async () => {
    await open({ invoices: [bill(0, [])] });
    expect(text()).toContain('請先到帳單調整');
    expect(submit().disabled).toBe(true);
  });

  it('沒有錯過的課只要確認；堂數制寫剩幾堂', async () => {
    await open({});
    expect(text()).toContain('沒有要減或退的課');
    expect(submit().disabled).toBe(false);
    TestBed.resetTestingModule();
    await open({ packRemaining: 6 });
    expect(text()).toContain('還剩 6 堂');
  });

  it('補開的帳單、班滿、取消的餐、沒對帳的轉帳都寫出來，補開的金額一起送', async () => {
    await open({
      newInvoices: [{ title: '1 月學費', amount: 1500 }],
      full: { taken: 10, quota: 10 },
      cancelledMeals: 3,
      pendingReports: 1,
    });
    expect(text()).toContain('會補開 1 月學費 1,500 元');
    expect(text()).toContain('目前 10／10，仍然可以恢復');
    expect(text()).toContain('取消了 3 天的餐');
    expect(text()).toContain('有轉帳還沒對帳');
    submit().click();
    expect(resume.mock.calls[0]![1].newInvoicesTotal).toBe(1500);
    // 有補開就不寫這句：兩句擺在一起互相矛盾
    expect(text()).not.toContain('沒有要減或退的課');
  });

  it('送出時金額變了：重抓、清掉選擇、寫原因，視窗不關', async () => {
    await open({ invoices: [PAID_2000] });
    await pick('退 500 元');
    resume.mockReturnValue(
      throwError(() => ({
        error: { code: 'RESUME_CHANGED', message: '金額剛剛變了，請再看一次' },
      })),
    );
    submit().click();
    await settle();
    expect(resumePlan).toHaveBeenCalledTimes(2);
    expect(text()).toContain('金額剛剛變了，請再看一次');
    expect(radio('退 500 元').checked).toBe(false);
    expect(submit().disabled).toBe(true);
    expect(close).not.toHaveBeenCalled();
  });

  it('讀不到：寫原因，可以再試一次', async () => {
    await open({ invoices: [UNPAID] });
    resumePlan.mockReturnValue(throwError(() => ({})));
    fixture = TestBed.createComponent(ResumeDialogComponent);
    await settle();
    expect(text()).toContain('沒有讀到帳單');
    resumePlan.mockReturnValue(of({ data: { ...PLAN, invoices: [UNPAID] } }));
    [...el().querySelectorAll('button')].find((b) => b.textContent!.trim() === '再試一次')!.click();
    await settle();
    expect(text()).toContain('錯過 4 堂');
  });
});
