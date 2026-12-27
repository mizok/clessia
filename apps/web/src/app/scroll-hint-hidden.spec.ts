import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * 往下捲的箭頭什麼時候收起來（#3552）只寫在 styles.css，元件不知道。這裡拿**真的那幾條規則**放進 jsdom 看算出來的 display。
 * 守不到的：`[popover]:popover-open`（jsdom 沒有 showPopover）與列印。
 */
const css = readFileSync(resolve(process.cwd(), 'apps/web/src/styles.css'), 'utf8');
// 只取最外層的（行首沒有縮排）：列印那條在 @media 裡，抓進來就永遠是 none
const rules = [...css.matchAll(/^[^\s{}@][^{}@]*\.scroll-hint(?![\w-])[^{}]*\{[^{}]*\}/gm)]
  .map((m) => m[0])
  .join('\n');

describe('往下捲的箭頭收起來的時機（styles.css）', () => {
  let style: HTMLStyleElement;
  let root: HTMLElement;
  beforeEach(() => {
    style = document.head.appendChild(document.createElement('style'));
    style.textContent = rules;
    root = document.body.appendChild(document.createElement('div'));
  });
  afterEach(() => {
    style.remove();
    root.remove();
  });

  function display({ page = '', beside = '', overlay = '', attr = '' }) {
    root.innerHTML = `<div ${attr}><main class="shell-content">${page}</main><i class="scroll-hint"></i>${beside}</div>${overlay}`;
    return getComputedStyle(root.querySelector('.scroll-hint')!).display;
  }

  it.each([
    ['平常', {}],
    ['對話框沒開', { overlay: '<dialog></dialog>' }],
    ['手機整頁表單', { page: '<div class="form-page"></div>' }],
    ['手機貼底按鈕列', { page: '<div class="page-actions__dock" data-toast-dock></div>' }],
  ])('%s：看得到', (_, at) => expect(display(at)).toBe('block'));

  it.each([
    ['原生對話框開著', { overlay: '<dialog open></dialog>' }],
    ['PrimeNG 對話框開著', { overlay: '<div class="p-dialog-mask"></div>' }],
    ['下拉開著', { overlay: '<div class="p-select-overlay"></div>' }],
    ['多選下拉開著', { overlay: '<div class="p-multiselect-overlay"></div>' }],
    ['⋯ 選單開著', { overlay: '<div class="cdk-overlay-pane"></div>' }],
    ['批次列、儲存列', { page: '<div data-toast-dock></div>' }],
    ['左右滑的預覽層', { beside: '<div data-part="tab-pager"></div>' }],
    ['鍵盤開著', { attr: 'data-keyboard-open' }],
  ])('%s：收起來', (_, at) => expect(display(at)).toBe('none'));
});
