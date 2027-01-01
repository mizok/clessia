import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { ToastComponent } from './toast.component';

/**
 * #1615：全站唯一的 toast 出口（A6 kit.html／a6.css:674-689）。
 * 灰底一種面、圖示換色（使用者裁 1）；標題一行、內文一行（裁 2）；錯誤 6 秒、其餘照 A6（裁 3）。
 */
describe('ToastComponent（#1615）', () => {
  let fixture: ComponentFixture<ToastComponent>;
  let messages: MessageService;
  const el = () => fixture.nativeElement as HTMLElement;
  const toasts = () => [...el().querySelectorAll<HTMLElement>('.toast')];
  const pop = () => el().querySelector<HTMLElement>('[popover]')!;
  const live = () => el().querySelector<HTMLElement>('[data-testid="toast-live"]');

  beforeEach(() => {
    vi.useFakeTimers();
    TestBed.configureTestingModule({ providers: [MessageService] });
    messages = TestBed.inject(MessageService);
    fixture = TestBed.createComponent(ToastComponent);
    fixture.detectChanges();
  });

  afterEach(() => vi.useRealTimers());

  function add(m: Parameters<MessageService['add']>[0]) {
    messages.add(m);
    fixture.detectChanges();
  }

  it('標題一行、內文一行；只有標題就只有一行', () => {
    add({ severity: 'success', summary: '已儲存', detail: '出勤模式已更新' });
    add({ severity: 'success', summary: '已刪除' });
    const [both, only] = toasts();
    expect(both.querySelector('.toast__title')?.textContent?.trim()).toBe('已儲存');
    expect(both.querySelector('.toast__detail')?.textContent?.trim()).toBe('出勤模式已更新');
    expect(only.querySelector('.toast__title')?.textContent?.trim()).toBe('已刪除');
    expect(only.querySelector('.toast__detail')).toBeNull();
  });

  it('只有內文：內文當標題那一行', () => {
    add({ severity: 'info', detail: '已複製' });
    expect(toasts()[0].querySelector('.toast__title')?.textContent?.trim()).toBe('已複製');
  });

  it.each([
    ['success', 'success'],
    ['error', 'error'],
    ['danger', 'error'],
    ['warn', 'warn'],
    ['warning', 'warn'],
    ['info', 'info'],
    [undefined, 'info'],
  ])('severity %s → 同一個灰面，圖示是 toast__icon--%s', (severity, kind) => {
    add({ severity, summary: 'x' });
    const t = toasts()[0];
    expect(t.classList).toContain('toast');
    expect(t.querySelector(`.toast__icon--${kind}`)).not.toBeNull();
  });

  it('同時最多 3 則，新的在下面、最舊的先走', () => {
    for (const n of [1, 2, 3, 4]) add({ severity: 'success', summary: `第${n}則` });
    expect(toasts().map((t) => t.querySelector('.toast__title')?.textContent?.trim())).toEqual([
      '第2則',
      '第3則',
      '第4則',
    ]);
  });

  it('時間：成功 4 秒、錯誤 6 秒、有給 life 就照 life', () => {
    add({ severity: 'success', summary: '成功' });
    add({ severity: 'error', summary: '錯誤' });
    add({ severity: 'warn', summary: '自訂', life: 8000 });
    const titles = () =>
      toasts()
        .filter((t) => !t.classList.contains('toast--leaving'))
        .map((t) => t.querySelector('.toast__title')?.textContent?.trim());

    vi.advanceTimersByTime(4000);
    fixture.detectChanges();
    expect(titles()).toEqual(['錯誤', '自訂']);
    vi.advanceTimersByTime(2000);
    fixture.detectChanges();
    expect(titles()).toEqual(['自訂']);
    vi.advanceTimersByTime(2000);
    fixture.detectChanges();
    expect(titles()).toEqual([]);
    vi.advanceTimersByTime(200);
    fixture.detectChanges();
    expect(toasts()).toHaveLength(0); // 出場動畫跑完才拿掉節點
  });

  it('倍率放慢時，退場跑完才拿掉（#3201）：停留秒數不變', () => {
    const root = document.documentElement.style;
    root.setProperty('--motion-exit', 'calc(0.14s * 1.5)'); // 210ms
    try {
      add({ severity: 'success', summary: '成功' });
      vi.advanceTimersByTime(4000);
      fixture.detectChanges();
      expect(toasts()[0].classList).toContain('toast--leaving');
      vi.advanceTimersByTime(209);
      fixture.detectChanges();
      expect(toasts()).toHaveLength(1);
      vi.advanceTimersByTime(30);
      fixture.detectChanges();
      expect(toasts()).toHaveLength(0);
    } finally {
      root.removeProperty('--motion-exit');
    }
  });

  it('滑過時暫停倒數，離開後接著算剩下的', () => {
    add({ severity: 'success', summary: '成功' });
    vi.advanceTimersByTime(3000);
    toasts()[0].dispatchEvent(new Event('pointerenter'));
    vi.advanceTimersByTime(10000);
    fixture.detectChanges();
    expect(toasts()[0].classList).not.toContain('toast--leaving');
    toasts()[0].dispatchEvent(new Event('pointerleave'));
    vi.advanceTimersByTime(1000);
    fixture.detectChanges();
    expect(toasts()[0].classList).toContain('toast--leaving');
  });

  it('sticky：不會自己消失，給一顆「關閉」', () => {
    add({ severity: 'error', summary: '名單沒有確認', sticky: true });
    vi.advanceTimersByTime(60000);
    fixture.detectChanges();
    const close = toasts()[0].querySelector<HTMLButtonElement>('.toast__action');
    expect(close?.textContent?.trim()).toBe('關閉');
    close!.click();
    vi.advanceTimersByTime(200);
    fixture.detectChanges();
    expect(toasts()).toHaveLength(0);
  });

  it('data.action：鈕寫自訂字，按了關掉並執行、不發「已復原」', () => {
    const run = vi.fn();
    add({ severity: 'success', summary: '已更新', data: { action: { label: '產生課堂', run } } });
    const btn = toasts()[0].querySelector<HTMLButtonElement>('.toast__action')!;
    expect(btn.textContent?.trim()).toBe('產生課堂');
    btn.click();
    fixture.detectChanges();
    expect(run).toHaveBeenCalledTimes(1);
    expect(el().textContent).not.toContain('已復原');
  });

  it('有 undo 的給「復原」，按了執行並跳「已復原」；停 6 秒', () => {
    const undo = vi.fn();
    add({ severity: 'success', summary: '已提醒', data: { undo } });
    expect(toasts()[0].querySelector('.toast__action')?.textContent?.trim()).toBe('復原');
    vi.advanceTimersByTime(5000);
    fixture.detectChanges();
    expect(toasts()[0].classList).not.toContain('toast--leaving');

    toasts()[0].querySelector<HTMLButtonElement>('.toast__action')!.click();
    fixture.detectChanges();
    expect(undo).toHaveBeenCalledTimes(1);
    expect(toasts().at(-1)?.querySelector('.toast__title')?.textContent?.trim()).toBe('已復原');
  });

  it('clear() 收掉全部', () => {
    add({ severity: 'success', summary: 'a' });
    add({ severity: 'success', summary: 'b' });
    messages.clear();
    vi.advanceTimersByTime(200);
    fixture.detectChanges();
    expect(toasts()).toHaveLength(0);
  });

  it('addAll 一次多則', () => {
    messages.addAll([
      { severity: 'success', summary: 'a' },
      { severity: 'error', summary: 'b' },
    ]);
    fixture.detectChanges();
    expect(toasts()).toHaveLength(2);
  });

  /**
   * #2187：live region 不能放在 popover 上 —— popover 關著是 display:none（不在無障礙樹），
   * 每則又先 hide 再 show，VoiceOver 會把「剛冒出來就有字」的 region 當初始內容不念。
   */
  it('live region 常駐：還沒有任何 toast 時就在，而且不在 popover 裡', () => {
    expect(live()).not.toBeNull();
    expect(live()!.getAttribute('role')).toBe('status');
    expect(live()!.getAttribute('aria-live')).toBe('polite');
    expect(pop().contains(live())).toBe(false);
    expect(pop().hasAttribute('role')).toBe(false);
    expect(pop().hasAttribute('aria-live')).toBe(false);
  });

  it('live region 跟著換字：新的一則加一段，同一個 region 節點不換', () => {
    const region = live();
    add({ severity: 'success', summary: '已儲存', detail: '出勤模式已更新' });
    expect(live()).toBe(region);
    expect(live()!.textContent).toContain('已儲存，出勤模式已更新');

    // 同樣的字再來一次也要是新的一段，報讀器才會再念
    add({ severity: 'success', summary: '已儲存', detail: '出勤模式已更新' });
    expect(live()!.querySelectorAll('p')).toHaveLength(2);
  });

  it('toast 離開後 live region 裡那段也拿掉（不會越積越多）', () => {
    add({ severity: 'success', summary: 'a' });
    vi.advanceTimersByTime(4000 + 200);
    fixture.detectChanges();
    expect(live()!.querySelectorAll('p')).toHaveLength(0);
    expect(live()).not.toBeNull();
  });

  // A6 a6.js:298：底部有列時浮在它上面 12px
  describe('底部的列（data-toast-dock）', () => {
    let resized: () => void;
    const observe = vi.fn();
    const disconnect = vi.fn();
    const made: HTMLElement[] = [];
    /** `height` 0＝收起來（電腦寬的底部選單、鍵盤升起時） */
    const dock = (height: number) => {
      const d = document.createElement('div');
      d.setAttribute('data-toast-dock', '');
      const at = { height };
      vi.spyOn(d, 'getClientRects').mockImplementation(
        () => (at.height ? [{}] : []) as unknown as DOMRectList,
      );
      vi.spyOn(d, 'getBoundingClientRect').mockImplementation(
        () => ({ top: at.height ? window.innerHeight - at.height : 0 }) as DOMRect,
      );
      document.body.append(d);
      made.push(d);
      return Object.assign(at, { el: d });
    };
    const bottom = () => pop().style.bottom;
    const settle = () => Promise.resolve();

    beforeEach(() => {
      observe.mockClear();
      disconnect.mockClear();
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(cb: () => void) {
            resized = cb;
          }
          observe = observe;
          unobserve = vi.fn();
          disconnect = disconnect;
        },
      );
      fixture.destroy();
      fixture = TestBed.createComponent(ToastComponent);
      fixture.detectChanges();
    });
    afterEach(() => {
      fixture.destroy();
      made.splice(0).forEach((d) => d.remove());
    });

    it('浮在它上面 12px；沒有就離底 16px', () => {
      add({ severity: 'success', summary: 'a' });
      expect(bottom()).toBe('16px');
      dock(64);
      add({ severity: 'success', summary: 'b' });
      expect(bottom()).toBe('76px');
    });

    it('收起來的不算：電腦寬的底部選單在、但不顯示，位置不變', () => {
      dock(0);
      add({ severity: 'success', summary: 'a' });
      expect(bottom()).toBe('16px');
    });

    it('提示還留著時列才出現、換成別的、拿掉（換頁）：跟著重量', async () => {
      add({ severity: 'info', summary: 'a', sticky: true });
      const nav = dock(57);
      await settle();
      expect(bottom()).toBe('69px');
      dock(120);
      await settle();
      expect(bottom()).toBe('132px');
      made.forEach((d) => d.remove());
      await settle();
      expect(bottom()).toBe('16px');
      expect(observe).toHaveBeenCalledTimes(2);
      expect(observe).toHaveBeenCalledWith(nav.el);
    });

    it('列收起來、再出現（鍵盤升起又收）：跟著重量', () => {
      const nav = dock(57);
      add({ severity: 'info', summary: 'a', sticky: true });
      nav.height = 0;
      resized();
      expect(bottom()).toBe('16px');
      nav.height = 57;
      resized();
      expect(bottom()).toBe('69px');
    });

    it('整頁表單的取消／儲存列也避開；對話框裡同一種列不算', () => {
      const nested = (host: string) => {
        const at = dock(114);
        at.el.removeAttribute('data-toast-dock');
        at.el.className = 'form-dialog__footer';
        const box = document.createElement('div');
        box.className = host;
        box.append(at.el);
        document.body.append(box);
        made.push(box);
      };
      nested('p-dialog');
      add({ severity: 'success', summary: 'a' });
      expect(bottom()).toBe('16px');
      nested('form-page');
      add({ severity: 'success', summary: 'b' });
      expect(bottom()).toBe('126px');
    });

    it('提示都關了就不再看', () => {
      add({ severity: 'success', summary: 'a' });
      add({ severity: 'info', summary: 'b', sticky: true });
      vi.advanceTimersByTime(4000 + 200);
      expect(disconnect).not.toHaveBeenCalled();
      fixture.detectChanges();
      toasts()[0].querySelector('button')!.click();
      vi.advanceTimersByTime(200);
      expect(disconnect).toHaveBeenCalled();
    });
  });
});
