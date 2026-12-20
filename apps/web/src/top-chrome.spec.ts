import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * #3133：狀態列佔掉的高度只有一個出口：tailwind.css 的 `--top-chrome`。#3144 拿掉 black-translucent 後
 * iOS 主畫面 app 的 `env(safe-area-inset-top)` 也是 0，但出口保留（頁面再鑽到狀態列底下時只改一處）。這裡守兩件事：
 * 1. 沒有人繞過出口直接寫 env(safe-area-inset-top)（之後要調只改一處）
 * 2. 手機貼底抽屜（`overlay-motion--from-bottom-narrow`）的高上限都扣掉 `--top-chrome` ——
 *    原本上緣只留 24／48px，比狀態列還矮，高的抽屜頂端（標頭、關閉鈕）會被狀態列壓住
 */
const src = resolve(process.cwd(), 'apps/web/src');

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return files(p);
    return /\.(html|ts|css)$/.test(d.name) && !d.name.endsWith('.spec.ts') ? [p] : [];
  });
}

const all = [...files(join(src, 'app')), join(src, 'styles.css')].map((p) => ({
  p: p.slice(src.length + 1),
  s: readFileSync(p, 'utf8'),
}));

describe('狀態列高度只有 --top-chrome 一個出口（#3133）', () => {
  it('tailwind.css 定義 --top-chrome＝env(safe-area-inset-top)', () => {
    const tw = readFileSync(join(src, 'tailwind.css'), 'utf8');
    expect(tw).toMatch(/--top-chrome:\s*env\(safe-area-inset-top,\s*0px\)/);
  });

  it('app／styles.css 沒有直接寫 env(safe-area-inset-top)', () => {
    expect(all.filter((f) => f.s.includes('safe-area-inset-top')).map((f) => f.p)).toEqual([]);
  });

  // PrimeNG p-dialog（全站多數表單）走 styles.css 的手機規則，不在上面那條掃的 class 裡
  it('styles.css 手機 p-dialog 貼底抽屜的高上限扣掉 --top-chrome', () => {
    const css = readFileSync(join(src, 'styles.css'), 'utf8');
    const mobile =
      /@media \(max-width: 860px\) \{\s*\.p-dialog-mask:has\(> \.p-dialog:not\(\.role-picker-dialog\)\)[\s\S]*?\n {2}\}/.exec(
        css,
      )?.[0] ?? '';
    const rule = /\.p-dialog:not\(\.role-picker-dialog\) \{([^}]*)\}/.exec(mobile)?.[1] ?? '';
    const maxHeight = /max-height:\s*calc\(([^;]*)\)\s*!important/.exec(rule)?.[1] ?? '';
    expect(maxHeight).toContain('var(--window-height');
    expect(maxHeight).toContain('- var(--top-chrome)');
  });

  it('手機貼底抽屜的高上限都扣掉 --top-chrome', () => {
    const sheets = all.flatMap((f) =>
      [...f.s.matchAll(/class="([^"]*overlay-motion--from-bottom-narrow[^"]*)"/g)].map((m) => ({
        p: f.p,
        cls: m[1].split(/\s+/),
      })),
    );
    // 下面的檢查要真的有抓到東西才算數
    expect(sheets.length).toBeGreaterThan(20);
    const bad = sheets.filter(({ cls }) => {
      const mobile =
        cls.find((c) => c.startsWith('max-wide:max-h-')) ?? cls.find((c) => c.startsWith('max-h-'));
      if (!mobile) return false; // 沒有高上限＝內容撐開的小卡
      if (mobile.includes('--top-chrome')) return false;
      // 全高 sheet 改用 top 定上緣（登記請假）：上緣要讓出狀態列
      if (mobile === 'max-wide:max-h-none')
        return !cls.some((c) => c.includes('top-[') && c.includes('--top-chrome'));
      // ponytail: 純百分比（排課 88%）上緣留 12%，844 高約 100px > 狀態列；矮到撞上時改成扣 --top-chrome
      if (/^max-h-\[\d+%\]$/.test(mobile)) return false;
      return true;
    });
    expect(bad.map((b) => b.p)).toEqual([]);
  });
});
