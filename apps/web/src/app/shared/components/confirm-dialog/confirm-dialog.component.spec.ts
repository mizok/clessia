import { TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { vi } from 'vitest';

import { ConfirmDialogComponent, type ConfirmDialogData } from './confirm-dialog.component';

describe('ConfirmDialogComponent（共用殼，#2290）', () => {
  function setup(data: ConfirmDialogData, header: string | undefined = '確認刪除') {
    const close = vi.fn();
    TestBed.configureTestingModule({
      imports: [ConfirmDialogComponent],
      providers: [
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: DynamicDialogConfig, useValue: { header, data } },
      ],
    });
    const fixture = TestBed.createComponent(ConfirmDialogComponent);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    return { fixture, host, close };
  }

  it('開窗端的 header 是 h2（可及名稱），訊息在內容區、不是副標（#2396）；✕ 回 undefined（不是次要鈕的 false）', () => {
    const { host, close } = setup({ message: '確定要刪除課程「數學」嗎？' });
    expect(host.querySelector('h2')!.textContent).toContain('確認刪除');
    expect(host.querySelector('[data-testid="confirm-message"]')!.textContent).toContain('數學');
    expect(host.querySelector('.dialog-header-inline__sub')).toBeNull();
    host.querySelector<HTMLButtonElement>('button[aria-label="關閉"]')!.click();
    expect(close).toHaveBeenCalledWith();
  });

  it('次要鈕回 false；rejectVisible: false 時只留主鈕；訊息保留換行', () => {
    const { host, close } = setup({ message: '第一行\n第二行', rejectLabel: '完全刪除' });
    expect(host.querySelector('[data-testid="confirm-message"]')!.classList).toContain(
      'whitespace-pre-line',
    );
    const reject = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('完全刪除'),
    )!;
    reject.click();
    expect(close).toHaveBeenCalledWith(false);
    TestBed.resetTestingModule();
    const only = setup({ message: 'x', rejectVisible: false });
    expect(only.host.querySelectorAll('.form-dialog__footer button')).toHaveLength(1);
  });

  it('按主鈕回 true；文字照開窗端給的', () => {
    const { host, close } = setup({ message: 'x', acceptLabel: '刪除' });
    const accept = host.querySelector<HTMLButtonElement>('[data-testid="confirm-accept"]')!;
    expect(accept.textContent).toContain('刪除');
    accept.click();
    expect(close).toHaveBeenCalledWith(true);
  });

  it('多問一題（#3277）：預設第一個選項，說明跟著選的換；主鈕帶選項關', async () => {
    const { fixture, host, close } = setup({
      message: 'x',
      choice: {
        label: '今天 17:00 的課還沒開始',
        options: [
          { value: 'leave', label: '不上了', hint: '不算堂數' },
          { value: 'finish', label: '會上完再走', hint: '照常算' },
        ],
      },
    });
    const radios = [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((r) => r.checked)).toEqual([true, false]);
    expect(host.textContent).toContain('不算堂數');
    radios[1]!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(host.textContent).toContain('照常算');
    host.querySelector<HTMLButtonElement>('[data-testid="confirm-accept"]')!.click();
    expect(close).toHaveBeenCalledWith({ choice: 'finish' });
  });

  it('一定要選的那題（#3494）：不給預設，沒選按了不關；選了帶選項關', async () => {
    const { fixture, host, close } = setup({
      message: 'x',
      choice: {
        label: '今天的餐要不要取消？',
        required: true,
        options: [
          { value: 'cancel', label: '取消', hint: '不送也不收這餐' },
          { value: 'keep', label: '不取消', hint: '照送照收' },
        ],
      },
    });
    const radios = [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    const accept = host.querySelector<HTMLButtonElement>('[data-testid="confirm-accept"]')!;
    expect(radios.map((r) => r.checked)).toEqual([false, false]);
    expect(host.textContent).toContain('請先選一個');
    expect(accept.getAttribute('aria-disabled')).toBe('true');
    accept.click();
    expect(close).not.toHaveBeenCalled();
    radios[1]!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(host.textContent).toContain('照送照收');
    accept.click();
    expect(close).toHaveBeenCalledWith({ choice: 'keep' });
  });

  it('必填原因沒填：主鈕標成停用、按了不關；填了帶原因關', async () => {
    const { fixture, host, close } = setup({ message: 'x', requireNotes: true });
    const accept = host.querySelector<HTMLButtonElement>('[data-testid="confirm-accept"]')!;
    expect(accept.getAttribute('aria-disabled')).toBe('true');
    accept.click();
    expect(close).not.toHaveBeenCalled();

    const area = host.querySelector('textarea')!;
    area.value = ' 家長要求 ';
    area.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    fixture.detectChanges();
    accept.click();
    expect(close).toHaveBeenCalledWith({ notes: '家長要求' });
  });

  it('沒給 header 時寫「確認」，不留空標題', () => {
    const { host } = setup({ message: 'x' }, undefined);
    expect(host.querySelector('h2')!.textContent).toContain('確認');
  });
});
