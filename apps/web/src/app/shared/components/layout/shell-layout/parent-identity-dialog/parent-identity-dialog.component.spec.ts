import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogRef } from 'primeng/dynamicdialog';
import { vi } from 'vitest';

import { AuthService } from '@core/auth.service';
import { ParentIdentityDialogComponent } from './parent-identity-dialog.component';

/**
 * 開啟家長身分（計畫席 12-05 模型圖）：姓名、手機取人員資料、唯讀；沒手機改成一句話＋「去個人設定」。
 * 按「開啟」呼叫 AuthService（它打 API 再重讀 /api/me），成功 toast「家長身分已開啟」。
 */
describe('ParentIdentityDialogComponent', () => {
  const openParentIdentity = vi.fn();
  const close = vi.fn();
  const add = vi.fn();

  function setup(phone: string | null) {
    openParentIdentity.mockReset();
    close.mockReset();
    add.mockReset();
    TestBed.configureTestingModule({
      imports: [ParentIdentityDialogComponent],
      providers: [
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: MessageService, useValue: { add } },
        {
          provide: AuthService,
          useValue: {
            profile: signal({ id: 'u1', display_name: '林主任', branch_id: null, phone }),
            openParentIdentity,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(ParentIdentityDialogComponent);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }
  const value = (el: HTMLElement, id: string) => el.querySelector<HTMLInputElement>(`#${id}`);

  it('有手機：說明、姓名與手機唯讀、按「開啟」→ 呼叫一次、toast「家長身分已開啟」、交回 opened', async () => {
    const { el } = setup('0912345678');
    openParentIdentity.mockResolvedValue(undefined);

    expect(el.querySelector('[data-testid="parent-identity-lead"]')?.textContent).toContain(
      '會把家長身分加到你這個帳號，之後登入可以選「家長」。孩子由櫃檯在家長管理幫你掛上。',
    );
    expect(value(el, 'parent-identity-name')!.value).toBe('林主任');
    expect(value(el, 'parent-identity-name')!.readOnly).toBe(true);
    expect(value(el, 'parent-identity-phone')!.value).toBe('0912345678');
    expect(value(el, 'parent-identity-phone')!.readOnly).toBe(true);

    el.querySelector<HTMLButtonElement>('[data-testid="parent-identity-confirm"]')!.click();
    await new Promise((r) => setTimeout(r));

    expect(openParentIdentity).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith({ severity: 'success', summary: '家長身分已開啟' });
    expect(close).toHaveBeenCalledWith('opened');
  });

  it('沒手機：一句話＋「去個人設定」，沒有開啟鈕；按下交回 settings、不打 API', () => {
    const { el } = setup(null);

    expect(el.querySelector('[data-testid="parent-identity-no-phone"]')?.textContent).toContain(
      '人員資料還沒有手機，先到個人設定補上。',
    );
    expect(el.querySelector('[data-testid="parent-identity-confirm"]')).toBeNull();
    expect(value(el, 'parent-identity-phone')).toBeNull();

    el.querySelector<HTMLButtonElement>('[data-testid="parent-identity-settings"]')!.click();
    expect(close).toHaveBeenCalledWith('settings');
    expect(openParentIdentity).not.toHaveBeenCalled();
  });

  it('API 失敗：顯示後端的原因、對話框不關，可以再按', async () => {
    const { el } = setup('0912345678');
    openParentIdentity.mockRejectedValue(
      new HttpErrorResponse({
        status: 400,
        error: { error: '人員資料還沒有手機，先到個人設定補上' },
      }),
    );
    const confirm = el.querySelector<HTMLButtonElement>('[data-testid="parent-identity-confirm"]')!;

    confirm.click();
    await new Promise((r) => setTimeout(r));

    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'error',
        detail: '人員資料還沒有手機，先到個人設定補上',
      }),
    );
    expect(close).not.toHaveBeenCalled();
    confirm.click();
    expect(openParentIdentity).toHaveBeenCalledTimes(2);
  });
});
