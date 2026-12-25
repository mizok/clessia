import { vi } from 'vitest';

/** jsdom 沒有 view transition、matchMedia：補上最小的替身，數得到跑了幾次。用完呼叫 `restore()` */
export function stubViewTransition() {
  const original = document.startViewTransition;
  const originalMatchMedia = globalThis.matchMedia;
  const start = vi.fn((update: () => void) => {
    update();
    return { finished: Promise.resolve() } as unknown as ViewTransition;
  });
  document.startViewTransition = start as never;
  globalThis.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as never;
  return {
    start,
    restore: () => {
      document.startViewTransition = original;
      globalThis.matchMedia = originalMatchMedia;
    },
  };
}
