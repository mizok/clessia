import { DestroyRef, inject, signal, type Signal } from '@angular/core';

/**
 * 觸控裝置（#3033，計畫席 12-12）：看觸控能力，不看寬度 —— 桌機視窗縮窄也不算；
 * 也不看 user-agent（iPad 送桌面 UA）。慣用手只在這種裝置有意義，桌機不論寬度都不給選。
 */
export const HANDHELD_QUERY = '(pointer: coarse)';

/** 主要指標是手指，或有觸控點；沒有 matchMedia／navigator 的環境（SSR、jsdom）當桌機 */
export function handheldSignal(): Signal<boolean> {
  const touchPoints = (globalThis.navigator?.maxTouchPoints ?? 0) > 0;
  const mq = globalThis.matchMedia?.(HANDHELD_QUERY);
  const value = signal(touchPoints || (mq?.matches ?? false));
  if (mq?.addEventListener) {
    const onChange = (e: MediaQueryListEvent) => value.set(touchPoints || e.matches);
    mq.addEventListener('change', onChange);
    inject(DestroyRef).onDestroy(() => mq.removeEventListener('change', onChange));
  }
  return value.asReadonly();
}
