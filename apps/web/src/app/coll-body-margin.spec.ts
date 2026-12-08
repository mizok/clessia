import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 摺疊章（.coll）展開後白底 `.coll__body` 要離灰卡底邊 space-3（12-08 截圖：貼死）。
 * 原因：`::details-content` 是 overflow: clip（高度過渡），clip 不建立排版環境，內容區的下方 margin
 * 會穿出灰卡。jsdom 算不出這個版面，所以讀 styles.css 原文守兩件事：margin 還在、details-content 是 flow-root。
 */
const css = readFileSync(join(resolve(process.cwd(), 'apps/web/src'), 'styles.css'), 'utf8');

describe('.coll 展開後內容區的下方間距', () => {
  it('.coll__body 有下方 margin（space-3）', () => {
    const body = css.match(/\n {2}\.coll__body\s*\{([^}]*)\}/)![1]!;
    expect(body).toMatch(/margin:\s*0 var\(--space-3\) var\(--space-3\)/);
  });

  it('.coll::details-content 建立排版環境（flow-root），margin 才關得在灰卡裡', () => {
    const rule = css.match(/\.coll::details-content\s*\{([^}]*)\}/);
    expect(rule?.[1]).toContain('display: flow-root');
  });
});
