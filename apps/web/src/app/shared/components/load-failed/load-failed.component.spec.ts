import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';

import { LoadFailedComponent } from './load-failed.component';

describe('LoadFailedComponent', () => {
  function render(compact?: boolean) {
    const fixture = TestBed.createComponent(LoadFailedComponent);
    fixture.componentRef.setInput('description', '沒有讀到課表，可能是連線問題');
    if (compact !== undefined) {
      fixture.componentRef.setInput('compact', compact);
    }
    const retry = vi.fn();
    fixture.componentInstance.retry.subscribe(retry);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const btn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重試'),
    ) as HTMLButtonElement;
    return { el, btn, retry };
  }

  it('預設是整塊空狀態：標題「載入失敗」＋說明＋重試', () => {
    const { el, btn } = render(); // 不傳 compact：守預設值
    expect(el.textContent).toContain('載入失敗');
    expect(el.textContent).toContain('沒有讀到課表，可能是連線問題');
    expect(btn).toBeTruthy();
  });

  it('compact：一行說明＋重試，沒有「載入失敗」標題；點重試 emit 一次', () => {
    const { el, btn, retry } = render(true);
    expect(el.textContent).not.toContain('載入失敗');
    expect(el.textContent).toContain('沒有讀到課表，可能是連線問題');
    btn.click();
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
