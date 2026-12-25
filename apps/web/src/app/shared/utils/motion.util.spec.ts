import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { MOTION_BASE_MS, motionMs } from './motion.util';

const css = readFileSync(resolve(process.cwd(), 'apps/web/src/styles.css'), 'utf8');
const root = document.documentElement.style;
/** styles.css 的 token（1.0 倍，毫秒）；沒有乘倍率的不算 */
const tokens = Object.fromEntries(
  [...css.matchAll(/(--[\w-]+): calc\(([\d.]+)s \* var\(--motion-scale\)\)/g)].map((m) => [
    m[1],
    Math.round(Number(m[2]) * 1000),
  ]),
);

afterEach(() => root.removeProperty('--motion-exit'));

describe('動態時長（#3201）', () => {
  it('讀回來的 calc 會乘倍率；秒、毫秒、壓縮過的寫法都認', () => {
    for (const [raw, ms] of [
      ['calc(0.14s * 1.5)', 210],
      ['calc(.14s*1.5)', 210],
      ['0.3s', 300],
      ['100ms', 100],
    ] as const) {
      root.setProperty('--motion-exit', raw);
      expect(motionMs('--motion-exit')).toBeCloseTo(ms);
    }
  });

  it('沒有樣式表時用 1.0 倍的值，而且那張表跟 styles.css 同值', () => {
    expect(motionMs('--motion-exit')).toBe(140);
    for (const [name, ms] of Object.entries(MOTION_BASE_MS)) expect(tokens[name], name).toBe(ms);
  });

  it('出場一律比進場短', () => {
    const exits = Object.keys(tokens).filter((t) => t.endsWith('-exit'));
    expect(exits.length).toBeGreaterThan(3);
    for (const t of exits) expect(tokens[t], t).toBeLessThan(tokens[t.replace(/exit$/, 'enter')]);
  });

  it('減少動態時倍率固定 1', () => {
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*:root \{\s*--motion-scale: 1;/,
    );
  });
});
