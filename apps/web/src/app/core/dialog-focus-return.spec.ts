import { watchDialogFocusReturn } from './dialog-focus-return';

describe('watchDialogFocusReturn', () => {
  let stop: () => void;
  let trigger: HTMLButtonElement;
  const mask = () => {
    const m = document.createElement('div');
    m.className = 'p-dialog-mask';
    m.innerHTML = '<button id="inside">裡面</button>';
    return m;
  };
  const tick = () => new Promise((r) => setTimeout(r));

  beforeEach(() => {
    document.body.innerHTML = '<button id="opener">新增</button><button id="other">別的</button>';
    trigger = document.getElementById('opener') as HTMLButtonElement;
    stop = watchDialogFocusReturn(document);
  });
  afterEach(() => stop());

  async function openAndClose(viaKeyboard: boolean, moveFocusOut = true) {
    trigger.focus();
    if (viaKeyboard) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    else {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' })); // 先有過鍵盤操作，才測得到滑鼠把旗標清掉
      document.dispatchEvent(new Event('pointerdown'));
    }
    const m = mask();
    document.body.appendChild(m);
    await tick();
    m.querySelector<HTMLElement>('#inside')!.focus();
    m.remove();
    if (moveFocusOut) (document.activeElement as HTMLElement).blur();
    await tick();
  }

  it('鍵盤打開、關閉後焦點回到觸發鈕', async () => {
    await openAndClose(true);
    expect(document.activeElement).toBe(trigger);
  });

  it('滑鼠打開、滑鼠關的不還焦點', async () => {
    await openAndClose(false);
    expect(document.activeElement).toBe(document.body);
  });

  it('關閉後焦點已經在別處（例如導向別頁的元素）就不搶', async () => {
    trigger.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    const m = mask();
    document.body.appendChild(m);
    await tick();
    m.remove();
    document.getElementById('other')!.focus();
    await tick();
    expect(document.activeElement?.id).toBe('other');
  });

  it('疊兩層：內層關閉還給外層裡的元素，外層關閉還給最外面的觸發鈕', async () => {
    trigger.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    const outer = mask();
    document.body.appendChild(outer);
    await tick();
    const innerOpener = document.createElement('button');
    outer.appendChild(innerOpener);
    innerOpener.focus();
    const inner = mask();
    document.body.appendChild(inner);
    await tick();
    inner.remove();
    (document.activeElement as HTMLElement | null)?.blur();
    await tick();
    expect(document.activeElement).toBe(innerOpener);
    outer.remove();
    (document.activeElement as HTMLElement | null)?.blur();
    await tick();
    expect(document.activeElement).toBe(trigger);
  });

  it('mask 出現前焦點就已經進了對話框（PrimeNG 先聚焦再被觀察到）：關閉後回原觸發鈕，不是對話框裡的元素', async () => {
    trigger.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    const m = mask();
    document.body.appendChild(m);
    m.querySelector<HTMLElement>('#inside')!.focus(); // 同一個 task 內，觀察回呼還沒跑
    await tick();
    m.remove();
    await tick();
    expect(document.activeElement).toBe(trigger);
  });

  it('鍵盤打開、滑鼠點 ✕ 關：不還焦點（滑鼠操作不搶）', async () => {
    trigger.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    const m = mask();
    document.body.appendChild(m);
    await tick();
    m.querySelector<HTMLElement>('#inside')!.focus();
    document.dispatchEvent(new Event('pointerdown')); // 滑鼠點 ✕
    m.remove();
    await tick();
    expect(document.activeElement).toBe(document.body);
  });
});
