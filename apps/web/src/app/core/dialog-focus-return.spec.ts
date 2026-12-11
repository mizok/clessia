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
    else document.dispatchEvent(new Event('pointerdown'));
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

  it('滑鼠打開的不還焦點', async () => {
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
});
