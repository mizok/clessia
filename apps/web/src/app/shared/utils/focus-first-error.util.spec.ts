import { focusFirstError } from './focus-first-error.util';

describe('focusFirstError：捲到第一個錯的欄位並放進游標（#3566）', () => {
  let host: HTMLElement;
  const scrolled = vi.fn();
  const original = Element.prototype.scrollIntoView;
  beforeEach(() => {
    scrolled.mockClear();
    Element.prototype.scrollIntoView = function (this: Element, arg) {
      scrolled(this.id, arg);
    };
    host = document.body.appendChild(document.createElement('div'));
  });
  afterEach(() => {
    host.remove();
    Element.prototype.scrollIntoView = original;
    vi.unstubAllGlobals();
  });

  const frame = () => new Promise((r) => requestAnimationFrame(r));
  async function run(html: string, selector?: string) {
    host.innerHTML = html;
    focusFirstError(host, selector);
    await frame();
  }

  it('照畫面順序的第一個；沒標錯的跳過', async () => {
    await run('<input id="a"><input id="b" aria-invalid="true"><input id="c" aria-invalid="true">');
    expect(document.activeElement?.id).toBe('b');
    expect(scrolled.mock.calls).toEqual([['b', { block: 'center', behavior: 'smooth' }]]);
  });

  it('下拉（combobox）也放得進游標', async () => {
    await run('<span id="s" role="combobox" tabindex="0" aria-invalid="true"></span>');
    expect(document.activeElement?.id).toBe('s');
  });

  it('標在外框上：捲外框、游標進裡面的輸入框；勾選框不搶游標', async () => {
    const box = (input: string) => `<div id="box" data-invalid="true">${input}</div>`;
    await run(box('<input id="t">'), '[data-invalid="true"]');
    expect(scrolled.mock.calls[0][0]).toBe('box');
    expect(document.activeElement?.id).toBe('t');
    await run(box('<input id="k" type="checkbox">'), '[data-invalid="true"]');
    expect(document.activeElement).toBe(document.body);
  });

  it('沒有錯：不捲、不動游標', async () => {
    await run('<input id="a" aria-invalid="false">');
    expect(scrolled).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
  });

  it('減少動態：直接到位', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    await run('<input id="a" aria-invalid="true">');
    expect(scrolled.mock.calls[0][1]).toEqual({ block: 'center', behavior: 'auto' });
  });
});
