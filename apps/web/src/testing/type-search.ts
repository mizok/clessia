import type { ComponentFixture } from '@angular/core/testing';
import { vi } from 'vitest';

/**
 * 在 PrimeNG 邊打邊搜的輸入框打字、等清單出來。先 `vi.useFakeTimers()`；測完在 `afterEach` 依序
 * `vi.useRealTimers()`、`fixture.destroy()`、`vi.unstubAllGlobals()`（各支 spec 共用同一個環境，替身不還原會弄壞後面的 spec）。
 * 清單掛在 body 上，斷言要看 `document.body.textContent`。
 */
export async function typeSearch(
  fixture: ComponentFixture<unknown>,
  selector: string,
  text: string,
): Promise<void> {
  // 清單打開時 PrimeNG 會問動畫偏好，jsdom 沒有這支
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  const input = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(selector)!;
  input.focus();
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  for (let i = 0; i < 2; i++) {
    await vi.advanceTimersByTimeAsync(400);
    fixture.detectChanges();
  }
}
