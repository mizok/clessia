import { TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { PeriodMovesService, type PeriodMove } from '@core/period-moves.service';
import { SystemClockService } from '@core/system-clock.service';

import { PeriodMoveDialogComponent, blockedReason } from './period-move-dialog.component';

const move = (over: Partial<PeriodMove> = {}): PeriodMove => ({
  itemId: 'i1',
  invoiceId: 'inv1',
  invoiceNo: null,
  enrollmentId: 'e1',
  studentName: '小明',
  classId: 'c1',
  className: '國二數學',
  amount: 12000,
  paid: false,
  from: { label: '10–12 月', billingPeriodId: 'p1', periodMonth: null },
  to: { label: '1–3 月', billingPeriodId: 'p2', periodMonth: null },
  opensOn: '2027-01-05',
  startsOn: '2027-01-05',
  dueDate: '2026-10-10',
  suggestedDueDate: '2027-01-05',
  sharedWith: [],
  waivedAmount: 0,
  partial: null,
  blocked: null,
  otherInvoice: null,
  ...over,
});

describe('PeriodMoveDialogComponent（#3529）', () => {
  async function open(rows: PeriodMove[], confirm = vi.fn(() => of({ moved: 1 }))) {
    const close = vi.fn();
    const list = vi.fn(() => of({ data: rows }));
    TestBed.configureTestingModule({
      imports: [PeriodMoveDialogComponent],
      providers: [
        { provide: PeriodMovesService, useValue: { list, confirm } },
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: DynamicDialogConfig, useValue: { data: { classId: 'c1' } } },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-27' } },
      ],
    });
    const fixture = TestBed.createComponent(PeriodMoveDialogComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const button = (name: string) =>
      [...el.querySelectorAll('button')].find((b) => b.textContent?.includes(name))!;
    const click = (name: string) => {
      button(name).click();
      fixture.detectChanges();
    };
    const text = (id = '') =>
      (id ? el.querySelector(`[data-testid="${id}"]`) : el)?.textContent?.replace(/\s+/g, ' ') ??
      '';
    return { fixture, el, button, click, text, close, list, confirm };
  }

  it('列原本哪期改到哪期，按了才送；建議的期限一起送', async () => {
    const t = await open([move()]);
    expect(t.text('move-list')).toMatch(/小明 ?10–12 月 → 1–3 月 ?12,000 元 · 還沒繳/);
    expect(t.confirm).not.toHaveBeenCalled();
    t.click('改期 1 位');
    expect(t.confirm).toHaveBeenCalledWith([
      { itemId: 'i1', billingPeriodId: 'p2', periodMonth: null, dueDate: '2027-01-05' },
    ]);
    expect(t.text('move-done')).toContain('已改 1 位');
    t.click('關閉');
    expect(t.close).toHaveBeenCalledWith(true);
  });

  it('同一張有別班：寫出來，期限沒動就不送', async () => {
    const t = await open([
      move({ sharedWith: ['國二英文', '餐費'], suggestedDueDate: '2026-10-10' }),
    ]);
    expect(t.text('move-shared')).toContain('國二英文、餐費');
    // 原期限早就過了，也要看得到
    expect(t.el.querySelector<HTMLInputElement>('input#move-due-i1')?.value).toBe('2026-10-10');
    t.click('改期 1 位');
    expect(t.confirm).toHaveBeenCalledWith([
      { itemId: 'i1', billingPeriodId: 'p2', periodMonth: null },
    ]);
  });

  it('已經少收過的不預先勾，勾了才會改', async () => {
    const t = await open([move({ waivedAmount: 500 })]);
    expect(t.text('move-waived')).toContain('已經少收 500 元');
    expect(t.button('改期 0 位').disabled).toBe(true);
    t.el.querySelector<HTMLInputElement>('input[type=checkbox]')!.click();
    t.fixture.detectChanges();
    expect(t.button('改期 1 位').disabled).toBe(false);
  });

  it('原本只收一部分的：名單標出來，改完再列一次並連到帳單', async () => {
    const t = await open([move({ amount: 6000, partial: { amount: 6000, fullAmount: 12000 } })]);
    expect(t.text('move-partial')).toContain('原本只收 6,000 元（整期 12,000 元）');
    t.click('改期 1 位');
    expect(t.text('move-done-partial')).toContain('小明：原本只收 6,000 元');
    expect(t.el.querySelector('[data-testid="move-done-partial"] a')?.getAttribute('href')).toBe(
      '/admin/payments?invoice=inv1',
    );
  });

  it('名單剛剛變了（409）：寫伺服器的話、重讀名單、沒有改完畫面', async () => {
    const confirm = vi.fn(() =>
      throwError(() => ({ status: 409, error: { error: '名單剛剛變了，這次都沒有改' } })),
    );
    const t = await open([move()], confirm as never);
    t.click('改期 1 位');
    expect(t.text()).toContain('名單剛剛變了，這次都沒有改');
    expect(t.list).toHaveBeenCalledTimes(2);
    expect(t.text('move-done')).toBe('');
  });

  it('不能改的：不能勾，寫原因；佔住新那期的還沒繳就連到那一張', async () => {
    const t = await open([
      move({
        paid: true,
        blocked: 'TARGET_BILLED',
        otherInvoice: { id: 'inv2', invoiceNo: null, paid: false },
      }),
    ]);
    expect(t.el.querySelector('input[type=checkbox]')).toBeNull();
    expect(t.text('move-blocked')).toContain('先把那張按「作廢」');
    expect(t.el.querySelector('[data-testid="move-blocked"] a')?.getAttribute('href')).toBe(
      '/admin/payments?invoice=inv2',
    );
  });

  it('每一種不能改的都寫得出下一步', () => {
    const other = { id: 'x', invoiceNo: null, paid: true };
    expect(blockedReason(move({ blocked: 'NO_BILLING_PERIOD', to: null }))).toContain('1/5');
    expect(blockedReason(move({ blocked: 'TARGET_BILLED', otherInvoice: other }))).toContain(
      '開這張帳單按「作廢」',
    );
    expect(
      blockedReason(move({ blocked: 'TARGET_BILLED', paid: true, otherInvoice: other })),
    ).toContain('退掉其中一期');
    expect(blockedReason(move({ blocked: 'BILLING_CHANGED' }))).toContain('取消排定的改計費');
    expect(blockedReason(move({ blocked: 'LEAVES_BEFORE_OPENING' }))).toContain('不用改期');
  });
});
