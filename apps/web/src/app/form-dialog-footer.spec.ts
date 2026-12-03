import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 表單彈窗的動作列貼底（#1772，A6 `.fdlg__foot { position: sticky; bottom: 0 }`）。
 * sticky 會扣掉捲動容器的 padding：`.p-dialog-content` 底部 16px 留著，動作列就浮在離底 16px、
 * 底下露出捲動中的內容。jsdom 不載全域樣式，所以直接讀 styles.css 原文（同 skeleton-shimmer.spec）。
 */
const css = readFileSync(join(resolve(process.cwd(), 'apps/web/src'), 'styles.css'), 'utf8');
const rule = (sel: string) =>
  new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';

describe('表單彈窗動作列貼底（#1772）', () => {
  it('動作列 sticky bottom 0', () => {
    const r = rule('.form-dialog__footer');
    expect(r).toMatch(/position:\s*sticky/);
    expect(r).toMatch(/bottom:\s*0/);
  });

  it('有動作列的彈窗，content 底部 padding 歸 0（留白交給動作列自己的 padding）', () => {
    expect(rule('.p-dialog .p-dialog-content:has(.form-dialog__footer)')).toMatch(
      /padding-bottom:\s*0/,
    );
    // A6 `.fdlg__foot { padding: 0 24px 24px }`：按鈕下留 24px
    expect(rule('.form-dialog__footer')).toMatch(/padding-bottom:\s*var\(--space-6\)/);
  });
});

/** #2666：手機長對話框的黏底動作列透明，捲動時鈕疊在欄位上 */
describe('動作列有自己的底色（#2666）', () => {
  /** 某個 @media 區塊內的規則（只看第一個寫了這條規則的 860 斷點區塊） */
  const mobileRule = (sel: string) => {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const m of css.matchAll(/@media \(max-width: 860px\) \{/g)) {
      const body = css.slice(m.index!);
      const hit = new RegExp(`\\n\\s*${esc}\\s*\\{([^}]*)\\}`).exec(body);
      const end = body.indexOf('\n  }\n');
      if (hit && hit.index < end) return hit[1];
    }
    return '';
  };
  const bg = (block: string) => /background:\s*([^;]+);/.exec(block)?.[1].trim();

  it('沒有任何動作列規則的底色是 inherit 或 transparent', () => {
    const blocks = [...css.matchAll(/([^{}]*form-dialog__footer[^{}]*)\{([^}]*)\}/g)];
    expect(blocks.length).toBeGreaterThan(0);
    for (const [, sel, body] of blocks) {
      expect(bg(body) ?? '', sel.trim()).not.toMatch(/inherit|transparent/);
    }
  });

  it('桌機：基本規則是 --color-white', () => {
    expect(bg(rule('.form-dialog__footer'))).toBe('var(--color-white)');
  });

  // 白底動作列會蓋掉 .p-dialog 的圓角（#2667 之後桌機底兩角變直角）：裁切交給捲動容器
  it('.p-dialog-content 圓角跟外框（inherit），白底動作列不蓋掉圓角', () => {
    expect(rule('.p-dialog .p-dialog-content')).toMatch(/border-radius:\s*inherit/);
  });

  it('手機：動作列跟貼底抽屜讀同一個 --sheet-bg', () => {
    expect(bg(mobileRule('.form-dialog--a6 .form-dialog__footer'))).toBe('var(--sheet-bg)');
    expect(bg(mobileRule('.p-dialog:has(.form-dialog--a6)'))).toBe('var(--sheet-bg)');
  });
});
