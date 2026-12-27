import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';

import { EnrollmentsService, type ResumeInvoice, type ResumePlan } from '@core/enrollments.service';
import { ResumeDialogComponent } from './resume-dialog.component';

const bill = (paid: number, over: Partial<ResumeInvoice> = {}): ResumeInvoice => ({
  id: 'i1',
  title: '12 月學費',
  total: 3000,
  paid,
  max: 3000,
  dates: ['2026-12-01', '2026-12-08', '2026-12-15', '2026-12-22'],
  ...over,
});
/** 送出去的那一張：畫面上看到的一起帶 */
const sent = ({ id, total, paid, dates }: ResumeInvoice, amount: number | null) => ({
  id,
  amount,
  total,
  paid,
  dates,
});
const PLAN: ResumePlan = {
  invoices: [],
  unscheduled: [],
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
  const fill = async (value: string, id = 'i1') => {
    const input = el().querySelector<HTMLInputElement>(`#resume-amount-${id}`)!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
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
        provideRouter([]),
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

  it('還沒繳：列出錯過的堂，沒有預設；填少收多少、寫原因才能送', async () => {
    await open({ invoices: [bill(0)] });
    expect(text()).toContain('停權期間錯過 4 堂：12/1、12/8、12/15、12/22');
    expect(submit().disabled).toBe(true);
    await pick('少收一部分');
    await writeNote('出國');
    expect(submit().disabled).toBe(true);
    await fill('1200');
    expect(text()).toContain('帳單會是 1,800 元');
    // 沒繳過錢就不提退費
    expect(text()).not.toContain('退 0 元');
    submit().click();
    expect(resume).toHaveBeenCalledWith('e1', {
      invoices: [sent(bill(0), 1200)],
      newInvoicesTotal: 0,
      note: '出國',
    });
    expect(close).toHaveBeenCalledWith({ refundable: 0 });
  });

  it('全部照收、不退也要寫原因（空白不算），金額送 null', async () => {
    for (const [paid, label] of [
      [0, '全部照收'],
      [3000, '不退'],
    ] as const) {
      TestBed.resetTestingModule();
      await open({ invoices: [bill(paid)] });
      await pick(label);
      expect(text()).toContain('帳單會是 3,000 元');
      expect(submit().disabled).toBe(true);
      await writeNote('   ');
      expect(submit().disabled).toBe(true);
      await writeNote('家長同意');
      submit().click();
      expect(resume.mock.calls[0]![1]).toMatchObject({
        invoices: [sent(bill(paid), null)],
        note: '家長同意',
      });
    }
  });

  it('已繳清寫「退多少元」；繳一部分的寫這次退多少，沒得退也寫退 0 元', async () => {
    await open({ invoices: [bill(3000)] });
    await pick('退一部分');
    expect(text()).toContain('退多少元');
    await fill('500');
    expect(text()).toContain('帳單會是 2,500 元，這次退 500 元');
    expect(text()).toContain('這裡不會直接退錢');

    TestBed.resetTestingModule();
    await open({ invoices: [bill(1000)] });
    await pick('少收一部分');
    await fill('3000');
    expect(text()).toContain('帳單會是 0 元，這次退 1,000 元');
    await fill('500');
    expect(text()).toContain('帳單會是 2,500 元，這次退 0 元');
    expect(text()).not.toContain('這裡不會直接退錢');
  });

  it('0、小數、超過這班剩下的學費：不能送，寫可以填到多少', async () => {
    await open({ invoices: [bill(0, { max: 2000 })] });
    await pick('少收一部分');
    await writeNote('出國');
    for (const wrong of ['0', '-1', '1.5', '2001', '']) {
      await fill(wrong);
      expect(submit().disabled, wrong).toBe(true);
      expect(text()).toContain('請填 1 到 2,000 的整數');
    }
    await fill('2000');
    expect(submit().disabled).toBe(false);
  });

  it('兩張帳單各填各的，有一張沒選就不能送', async () => {
    const second = bill(3000, { id: 'i2', title: '1 月學費' });
    await open({ invoices: [bill(0), second] });
    await pick('少收一部分');
    await fill('1500');
    await writeNote('出國');
    expect(submit().disabled).toBe(true);
    await pick('不退');
    submit().click();
    expect(resume.mock.calls[0]![1].invoices).toEqual([sent(bill(0), 1500), sent(second, null)]);
  });

  it('沒有錯過的課只要確認；堂數制寫剩幾堂', async () => {
    await open({});
    expect(text()).toContain('沒有要少收或退費的課');
    expect(submit().disabled).toBe(false);
    TestBed.resetTestingModule();
    await open({ packRemaining: 6 });
    expect(text()).toContain('還剩 6 堂');
  });

  it('補開的帳單、班滿、取消的餐、沒對帳的轉帳都寫出來，補開的金額一起送', async () => {
    await open({
      newInvoices: [
        { title: '1 月學費', amount: 1500, uncounted: null },
        { title: '2 月學費', amount: 3000, uncounted: 'none_scheduled' },
        { title: '3 月學費', amount: 3000, uncounted: 'open_ended' },
      ],
      full: { taken: 10, quota: 10 },
      cancelledMeals: 3,
      pendingReports: 1,
    });
    expect(text()).toContain('會補開 1 月學費 1,500 元，只收恢復後的課');
    expect(text()).toContain('會補開 2 月學費 3,000 元，這期還沒排課');
    expect(text()).toContain(
      '會補開 3 月學費 3,000 元，後面的課還沒排，算不出停權幾堂，停權沒上的堂先沒扣；',
    );
    expect(text()).toContain('目前 10／10，仍然可以恢復');
    expect(text()).toContain('取消了 3 天的餐');
    expect(text()).toContain('有轉帳還沒對帳');
    submit().click();
    expect(resume.mock.calls[0]![1].newInvoicesTotal).toBe(7500);
    // 有補開就不寫這句：兩句擺在一起互相矛盾
    expect(text()).not.toContain('沒有要少收或退費的課');
  });

  it('停權期間的課還沒排：寫期別、日期、帳單連結；不寫「沒有要少收」，照樣能恢復', async () => {
    const lines = () =>
      [...el().querySelectorAll('[data-testid="resume-unscheduled"]')].map((p) =>
        p.textContent!.replace(/\s+/g, ' ').trim(),
      );
    const unscheduled = [
      { id: 'i1', title: '12 月學費', dates: ['2026-12-01', '2026-12-08'] },
      { id: 'i2', title: '1 月學費', dates: [] },
    ];
    await open({ unscheduled });
    expect(lines()).toEqual([
      '12 月學費：停權期間 12/1、12/8 的課還沒排出來，這裡不能少收。要少收或退費，請到這張帳單改。',
      '1 月學費：後面的課還沒排，算不出停權幾堂，這裡不能少收。要少收或退費，請到這張帳單改。',
    ]);
    expect([...el().querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual([
      '/admin/payments?invoice=i1',
      '/admin/payments?invoice=i2',
    ]);
    expect(text()).not.toContain('沒有要少收或退費的課');
    expect(submit().disabled).toBe(false);

    // 部分列得出、部分列不出：兩邊都寫
    TestBed.resetTestingModule();
    await open({ invoices: [bill(0)], unscheduled });
    expect(text()).toContain('停權期間錯過 4 堂');
    expect(lines()).toHaveLength(2);
  });

  it('送出時金額變了：重抓、清掉選擇、寫原因，視窗不關', async () => {
    await open({ invoices: [bill(3000)] });
    await pick('退一部分');
    await fill('500');
    await writeNote('出國');
    resume.mockReturnValue(
      throwError(() => ({
        error: { code: 'RESUME_CHANGED', message: '金額剛剛變了，請再看一次' },
      })),
    );
    submit().click();
    await settle();
    expect(resumePlan).toHaveBeenCalledTimes(2);
    expect(text()).toContain('金額剛剛變了，請再看一次');
    expect(radio('退一部分').checked).toBe(false);
    expect(submit().disabled).toBe(true);
    expect(close).not.toHaveBeenCalled();
  });

  it('讀不到：寫原因，可以再試一次', async () => {
    await open({ invoices: [bill(0)] });
    resumePlan.mockReturnValue(throwError(() => ({})));
    fixture = TestBed.createComponent(ResumeDialogComponent);
    await settle();
    expect(text()).toContain('沒有讀到帳單');
    resumePlan.mockReturnValue(of({ data: { ...PLAN, invoices: [bill(0)] } }));
    [...el().querySelectorAll('button')].find((b) => b.textContent!.trim() === '再試一次')!.click();
    await settle();
    expect(text()).toContain('錯過 4 堂');
  });
});
