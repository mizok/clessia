import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { DialogService, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { CampusContextService } from '@core/campus-context.service';
import { ClassSettlementsService } from '@core/class-settlements.service';
import { InvoicesService, type OverpaidRow } from '@core/invoices.service';

import { RefundDialogComponent } from '../refund-dialog/refund-dialog.component';
import { OverpaidDialogComponent } from './overpaid-dialog.component';

const ROW: OverpaidRow = {
  invoiceId: 'i1',
  invoiceNo: 'INV-2612-001',
  studentId: 's1',
  studentName: '小明',
  classNames: ['國二數學', '美術'],
  total: 1600,
  netPaid: 2000,
  overpaid: 400,
  fromWithdrawal: false,
  fromScheduleFix: false,
};

describe('OverpaidDialogComponent（#3477 PR2 待退清單）', () => {
  let fixture: ComponentFixture<OverpaidDialogComponent>;
  const service = { overpaidQueue: vi.fn(), keepOverpaid: vi.fn() };
  const ref = { close: vi.fn() };
  const dialogs = { open: vi.fn() };

  const el = () => fixture.nativeElement as HTMLElement;
  const text = () => el().textContent!.replace(/\s+/g, ' ');
  const button = (label: string, scope: ParentNode = el()) =>
    [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent!.trim() === label,
    );
  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };

  async function open(rows: OverpaidRow[] | 'error', undecided: string[] = []) {
    service.overpaidQueue
      .mockReset()
      .mockReturnValue(rows === 'error' ? throwError(() => new Error('x')) : of(rows));
    service.keepOverpaid.mockReset();
    ref.close.mockReset();
    dialogs.open.mockReset();
    await TestBed.configureTestingModule({
      imports: [OverpaidDialogComponent],
      providers: [
        provideRouter([]),
        { provide: InvoicesService, useValue: service },
        {
          provide: ClassSettlementsService,
          useValue: { undecidedInvoices: () => of(new Map(undecided.map((id) => [id, 'c1']))) },
        },
        { provide: DynamicDialogRef, useValue: ref },
        { provide: CampusContextService, useValue: { id: () => 'campus-1' } },
      ],
    })
      .overrideComponent(OverpaidDialogComponent, {
        set: { providers: [{ provide: DialogService, useValue: dialogs }] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(OverpaidDialogComponent);
    await settle();
  }

  it('說明句：退或決定不退就拿掉、不退的錢留在這張帳單上（不暗示會抵下期）', async () => {
    await open([ROW]);
    expect(text()).toContain(
      '家長繳的比應繳多。退給家長，或決定不退並寫原因，就會從這裡拿掉。不退的錢留在這張帳單上。',
    );
    expect(text()).not.toContain('抵');
  });

  it('每列：學生、帳單上的班與帳單編號、可退多少，〔退費〕〔決定不退〕；讀的是頂欄這間分校', async () => {
    await open([ROW]);
    expect(service.overpaidQueue).toHaveBeenCalledWith('campus-1');
    const row = el().querySelector('[data-invoice="i1"]')!;
    expect(row.textContent!.replace(/\s+/g, ' ')).toContain('小明');
    expect(row.textContent!.replace(/\s+/g, ' ')).toContain('國二數學、美術 · INV-2612-001');
    expect(row.textContent!.replace(/\s+/g, ' ')).toContain('可退 400 元');
    expect(button('退費', row)).toBeDefined();
    expect(button('決定不退', row)).toBeDefined();
  });

  it('〔退費〕開退費視窗（這張帳單）；退了就重讀清單，關窗回報動過', async () => {
    await open([ROW]);
    dialogs.open.mockReturnValue({ onClose: of('reload') });
    service.overpaidQueue.mockReturnValue(of([]));
    button('退費')!.click();
    await settle();
    expect(dialogs.open).toHaveBeenCalledWith(
      RefundDialogComponent,
      expect.objectContaining({ data: { invoice: { id: 'i1' } } }),
    );
    expect(text()).toContain('沒有多繳要退的帳單');
    button('關閉')!.click();
    expect(ref.close).toHaveBeenCalledWith({ changed: true });
  });

  it('〔決定不退〕：列內寫原因（家長看不到），沒寫不能按；送出帶畫面上的應繳已繳，成功就重讀', async () => {
    await open([ROW]);
    button('決定不退')!.click();
    await settle();
    expect(text()).toContain('為什麼不退（必填，家長看不到）');
    // 舉例不暗示會抵下期（不會自動抵）
    expect(el().querySelector<HTMLInputElement>('#keep-note-i1')!.placeholder).toBe(
      '例：家長說不用退',
    );
    const confirm = button('確定不退')!;
    expect(confirm.disabled).toBe(true);
    const input = el().querySelector<HTMLInputElement>('#keep-note-i1')!;
    input.value = '家長說不用退';
    input.dispatchEvent(new Event('input'));
    await settle();
    expect(button('確定不退')!.disabled).toBe(false);
    service.keepOverpaid.mockReturnValue(of({ actionId: 'a1' }));
    service.overpaidQueue.mockReturnValue(of([]));
    button('確定不退')!.click();
    await settle();
    expect(service.keepOverpaid).toHaveBeenCalledWith('i1', {
      note: '家長說不用退',
      expected: { total: 1600, netPaid: 2000 },
    });
    expect(text()).toContain('沒有多繳要退的帳單');
    button('關閉')!.click();
    expect(ref.close).toHaveBeenCalledWith({ changed: true });
  });

  it('退班造成的（#3512）：寫原因時預告家長會看到哪一句；不是退班來的不寫', async () => {
    await open([
      { ...ROW, fromWithdrawal: true },
      { ...ROW, invoiceId: 'i2' },
    ]);
    const preview = () => el().querySelector('[data-testid="keep-preview"]')?.textContent?.trim();
    const [settled, other] = [...el().querySelectorAll('[data-invoice]')];
    button('決定不退', settled)!.click();
    await settle();
    expect(preview()).toBe('家長會在帳單看到：「退班已結算，不另外退費。有問題請洽櫃檯。」');
    button('決定不退', other)!.click();
    await settle();
    expect(button('確定不退', other)).toBeDefined();
    expect(preview()).toBeUndefined();
  });

  it('刪課的課表更正造成的（#3481）：那列標「課表更正，已通知家長會退」，別的不標', async () => {
    await open([
      { ...ROW, fromScheduleFix: true },
      { ...ROW, invoiceId: 'i2' },
    ]);
    const [fixed, other] = [...el().querySelectorAll('[data-invoice]')];
    const tag = (row: Element) =>
      row.querySelector('[data-testid="schedule-fix-tag"]')?.textContent?.trim();
    expect(tag(fixed!)).toBe('課表更正，已通知家長會退');
    expect(tag(other!)).toBeUndefined();
  });

  it('不退被擋（帳單剛被改過）：寫伺服器那句、重讀換成現在的數字', async () => {
    await open([ROW]);
    button('決定不退')!.click();
    await settle();
    const input = el().querySelector<HTMLInputElement>('#keep-note-i1')!;
    input.value = '留著';
    input.dispatchEvent(new Event('input'));
    await settle();
    service.keepOverpaid.mockReturnValue(
      throwError(() => ({ error: { error: '帳單剛被改過，請重新看一次' } })),
    );
    service.overpaidQueue.mockReturnValue(of([{ ...ROW, netPaid: 2200, overpaid: 600 }]));
    button('確定不退')!.click();
    await settle();
    expect(el().querySelector('[data-testid="overpaid-error"]')!.textContent).toContain(
      '帳單剛被改過，請重新看一次',
    );
    expect(text()).toContain('可退 600 元');
  });

  it('沒有就寫一句；讀不到給重試；沒動過關窗回報沒動', async () => {
    await open([]);
    expect(text()).toContain('沒有多繳要退的帳單');
    button('關閉')!.click();
    expect(ref.close).toHaveBeenCalledWith({ changed: false });
    TestBed.resetTestingModule();
    await open('error');
    expect(text()).toContain('沒有讀到多繳的帳單');
  });

  it('班結束、少收或照收還沒決定的那張：寫一句、帶去名單並關窗；別張不寫（#3404）', async () => {
    await open([ROW, { ...ROW, invoiceId: 'i2' }], ['i2']);
    const note = (id: string) =>
      el().querySelector(`[data-invoice="${id}"] [data-testid="overpaid-class-end"]`);
    expect(note('i1')).toBeNull();
    expect(note('i2')?.textContent?.replace(/\s+/g, ' ')).toContain(
      '這班結束了，少收或照收還沒決定，決定後可能還要再退。',
    );
    const link = note('i2')!.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('/admin/payments/class-end?classId=c1');
    vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    link.click();
    expect(ref.close).toHaveBeenCalledWith({ changed: false });
  });
});
