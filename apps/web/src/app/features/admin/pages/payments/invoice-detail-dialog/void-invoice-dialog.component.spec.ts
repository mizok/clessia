import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { InvoicesService } from '@core/invoices.service';
import { VoidInvoiceDialogComponent } from './void-invoice-dialog.component';

function mount(netPaid: number, items: { type: string }[] = [], failWith?: unknown) {
  const inv = { id: 'inv-1', netPaid, items };
  const voidInvoice = vi.fn(() =>
    failWith ? throwError(() => failWith) : of({ data: { ...inv, status: 'void' } }),
  );
  const close = vi.fn();
  TestBed.configureTestingModule({
    imports: [VoidInvoiceDialogComponent],
    providers: [
      { provide: InvoicesService, useValue: { voidInvoice } },
      { provide: DynamicDialogRef, useValue: { close } },
      { provide: DynamicDialogConfig, useValue: { data: { invoice: inv } } },
    ],
  });
  const fixture = TestBed.createComponent(VoidInvoiceDialogComponent);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const btn = (label: string) =>
    [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent!.includes(label),
    )!;
  const type = (v: string) => {
    const t = el.querySelector<HTMLTextAreaElement>('#invoice-void-reason')!;
    t.value = v;
    t.dispatchEvent(new Event('input'));
    fixture.detectChanges();
  };
  return { fixture, el, btn, type, voidInvoice, close };
}

describe('VoidInvoiceDialog', () => {
  it('標題、後果、必填原因；原因空不能送', () => {
    const { el, btn, type, voidInvoice } = mount(0);
    expect(el.querySelector('h2')!.textContent).toContain('作廢這張帳單？');
    expect(el.textContent).toContain('作廢後不能修改、不能收款，不可撤銷');
    expect(btn('確認作廢').disabled).toBe(true);
    btn('確認作廢').click();
    expect(voidInvoice).not.toHaveBeenCalled();
    type('   ');
    expect(btn('確認作廢').disabled).toBe(true);
  });

  it('填原因後確認：打 void API 一次，關閉時帶回新帳單', () => {
    const { btn, type, voidInvoice, close } = mount(0);
    type('開錯月份');
    btn('確認作廢').click();
    expect(voidInvoice).toHaveBeenCalledTimes(1);
    expect(voidInvoice).toHaveBeenCalledWith('inv-1', '開錯月份');
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ status: 'void' }));
  });

  it('取消：不打 API', () => {
    const { btn, voidInvoice, close } = mount(0);
    btn('取消').click();
    expect(voidInvoice).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledWith();
  });

  it('已收淨額 > 0：寫出下一步，確認鈕停用，填了原因也不能送', () => {
    const { el, btn, type, voidInvoice } = mount(1000);
    expect(el.querySelector('[data-testid="void-blocked"]')!.textContent).toContain(
      '已收淨額 1,000 元 —— 先記一筆退款把淨額歸零',
    );
    type('開錯');
    expect(btn('確認作廢').disabled).toBe(true);
    expect(voidInvoice).not.toHaveBeenCalled();
  });

  it('淨額 < 0：寫「退款比收款多」，確認鈕停用', () => {
    const { el, btn } = mount(-500);
    expect(el.querySelector('[data-testid="void-blocked"]')!.textContent).toContain(
      '退款比收款多 500 元',
    );
    expect(btn('確認作廢').disabled).toBe(true);
  });

  it('明細有堂數包：先寫「先處理堂數包」，確認鈕停用，填了原因也不能送', () => {
    const { el, btn, type, voidInvoice } = mount(0, [{ type: 'session_pack' }]);
    expect(el.querySelector('[data-testid="void-blocked"]')!.textContent).toContain(
      '這張帳單連到堂數包，先處理堂數包才能作廢',
    );
    type('開錯');
    expect(btn('確認作廢').disabled).toBe(true);
    expect(voidInvoice).not.toHaveBeenCalled();
  });

  it('原因前後的空白會去掉再送出', () => {
    const { btn, type, voidInvoice } = mount(0);
    type('  開錯月份  ');
    btn('確認作廢').click();
    expect(voidInvoice).toHaveBeenCalledWith('inv-1', '開錯月份');
  });

  it('後端 409：對話框裡顯示後端那句話，不關窗、可以再按；沒有訊息時顯示預設句', () => {
    const a = mount(0, [], { error: { error: '已作廢' } });
    a.type('x');
    a.btn('確認作廢').click();
    a.fixture.detectChanges();
    expect(a.el.querySelector('[role="alert"]')!.textContent).toContain('已作廢');
    expect(a.close).not.toHaveBeenCalled();
    expect(a.btn('確認作廢').disabled).toBe(false);
    TestBed.resetTestingModule();
    const b = mount(0, [], { error: {} });
    b.type('x');
    b.btn('確認作廢').click();
    b.fixture.detectChanges();
    expect(b.el.querySelector('[role="alert"]')!.textContent).toContain('作廢失敗，請稍後再試');
  });

  it('有餐費明細且沒被擋：提示餐費會回到未結算；沒有餐費就不提', () => {
    expect(mount(0, [{ type: 'meal' }]).el.textContent).toContain('餐費會回到未結算');
    TestBed.resetTestingModule();
    expect(mount(0, [{ type: 'tuition' }]).el.textContent).not.toContain('餐費會回到未結算');
  });
});
