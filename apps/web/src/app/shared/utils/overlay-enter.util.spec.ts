import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cancelLeave, enterOverlay, installOverlayLeave, leaveOverlay } from './overlay-enter.util';

/** 一格一格手動推的 requestAnimationFrame：`frame(t)` 送出時間戳為 t 的那一格 */
function stubFrames() {
  let queue: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => queue.push(cb));
  vi.spyOn(performance, 'now').mockReturnValue(0);
  return (t: number) => {
    const run = queue;
    queue = [];
    run.forEach((cb) => cb(t));
  };
}

function dialogWithButton() {
  const el = document.createElement('div');
  el.innerHTML = '<button type="button">使用 LINE 登入</button>';
  document.body.append(el);
  return el;
}

describe('enterOverlay（彈出物開了之後：焦點放容器、畫得順才起跑）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('焦點在對話框本身，不在第一顆鈕', () => {
    stubFrames();
    const el = dialogWithButton();
    enterOverlay(el);
    expect(document.activeElement).toBe(el);
    expect(document.activeElement).not.toBe(el.querySelector('button'));
  });

  it('鍵盤使用者：第一顆鈕仍在 Tab 順序裡（容器是 -1，鈕不是）', () => {
    stubFrames();
    const el = dialogWithButton();
    enterOverlay(el);
    expect(el.tabIndex).toBe(-1);
    expect(el.querySelector('button')!.tabIndex).toBe(0);
  });

  it('開了先停在起點；連續順兩格才起跑', () => {
    const frame = stubFrames();
    const el = dialogWithButton();
    enterOverlay(el);
    const started = () => el.classList.contains('overlay-motion--in');
    expect(started()).toBe(false);
    frame(16);
    expect(started()).toBe(false);
    frame(33);
    expect(started()).toBe(true);
  });

  it('開的時候卡了一下（一格 90ms）：等卡頓過去、再順兩格才起跑', () => {
    const frame = stubFrames();
    const el = dialogWithButton();
    enterOverlay(el);
    const started = () => el.classList.contains('overlay-motion--in');
    frame(16);
    frame(106); // 卡頓
    expect(started()).toBe(false);
    frame(122);
    expect(started()).toBe(false);
    frame(139);
    expect(started()).toBe(true);
  });

  it('一直卡：最多等 400ms 就出來，不讓人乾等', () => {
    const frame = stubFrames();
    const el = dialogWithButton();
    enterOverlay(el);
    frame(100);
    frame(200);
    frame(300);
    expect(el.classList.contains('overlay-motion--in')).toBe(false);
    frame(401);
    expect(el.classList.contains('overlay-motion--in')).toBe(true);
  });
});

/** 開著的 popover：hidePopover 記次數，getAnimations 回傳一個手動結束的過渡 */
function openPopover(anims: 'one' | 'none' = 'one') {
  const el = document.createElement('div');
  document.body.append(el);
  const hidePopover = vi.fn();
  let finish: () => void = () => undefined;
  let cancel: () => void = () => undefined;
  const finished = new Promise<void>((res, rej) => {
    finish = res;
    cancel = () => rej(new DOMException('canceled', 'AbortError'));
  });
  Object.assign(el, {
    hidePopover,
    getAnimations: () => (anims === 'one' ? [{ finished }] : []),
  });
  return { el, hidePopover, finish: () => finish(), cancel: () => cancel() };
}
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe('leaveOverlay（#3173：WebKit 沒有 overlay，先滑出、滑完才 hidePopover）', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('還開著時先退場；過渡跑完才關', async () => {
    const { el, hidePopover, finish } = openPopover();
    leaveOverlay(el);
    expect(el.classList.contains('overlay-motion--leaving')).toBe(true);
    await flush();
    expect(hidePopover).not.toHaveBeenCalled();
    finish();
    await flush();
    expect(hidePopover).toHaveBeenCalledTimes(1);
    expect(el.classList.contains('overlay-motion--leaving')).toBe(false);
  });

  it('沒有動畫（測試環境、減少動態時沒東西可等）：直接關', async () => {
    const { el, hidePopover } = openPopover('none');
    leaveOverlay(el);
    await flush();
    expect(hidePopover).toHaveBeenCalledTimes(1);
  });

  it('過渡一直沒結束：最多等 280ms（--motion-exit 兩倍）也要關，不卡著開', async () => {
    vi.useFakeTimers();
    const { el, hidePopover } = openPopover();
    leaveOverlay(el);
    await vi.advanceTimersByTimeAsync(279);
    expect(hidePopover).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(hidePopover).toHaveBeenCalledTimes(1);
  });

  it('倍率放慢，退場上限跟著變（#3201）：1.5 倍時約 420ms 才關', async () => {
    vi.useFakeTimers();
    const root = document.documentElement.style;
    root.setProperty('--motion-exit', 'calc(0.14s * 1.5)');
    try {
      const { el, hidePopover } = openPopover();
      leaveOverlay(el);
      await vi.advanceTimersByTimeAsync(418);
      expect(hidePopover).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(3);
      expect(hidePopover).toHaveBeenCalledTimes(1);
    } finally {
      root.removeProperty('--motion-exit');
    }
  });

  it('過渡比較長的（側邊選單）：上限是它自己時長的兩倍，不會用 --motion-exit 截斷（#3201）', async () => {
    vi.useFakeTimers();
    const { el, hidePopover } = openPopover();
    const effect = { getComputedTiming: () => ({ endTime: 350 }) };
    Object.assign(el, {
      getAnimations: () => [{ finished: new Promise(() => undefined), effect }],
    });
    leaveOverlay(el);
    await vi.advanceTimersByTimeAsync(699);
    expect(hidePopover).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(hidePopover).toHaveBeenCalledTimes(1);
  });

  it('退場中再叫一次（連點遮罩）：不重來、只關一次', async () => {
    const { el, hidePopover, finish } = openPopover();
    leaveOverlay(el);
    leaveOverlay(el);
    finish();
    await flush();
    expect(hidePopover).toHaveBeenCalledTimes(1);
  });

  it('退場中反轉（再按 ☰）：不關，過渡被打斷也不關', async () => {
    vi.useFakeTimers();
    const { el, hidePopover, cancel } = openPopover();
    leaveOverlay(el);
    expect(cancelLeave(el)).toBe(true);
    expect(el.classList.contains('overlay-motion--leaving')).toBe(false);
    cancel();
    await vi.advanceTimersByTimeAsync(500);
    expect(hidePopover).not.toHaveBeenCalled();
  });

  it('反轉後又關：上一輪的計時器不會把這一輪提早關掉', async () => {
    vi.useFakeTimers();
    const { el, hidePopover } = openPopover();
    leaveOverlay(el);
    await vi.advanceTimersByTimeAsync(200);
    cancelLeave(el);
    leaveOverlay(el);
    await vi.advanceTimersByTimeAsync(100); // 第一輪的 280ms 到了
    expect(hidePopover).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(180);
    expect(hidePopover).toHaveBeenCalledTimes(1);
  });

  it('沒在退場時 cancelLeave 什麼都不做', () => {
    const { el } = openPopover();
    expect(cancelLeave(el)).toBe(false);
  });

  it('樣式：--leaving 在還開著時退回 --pop-from，用出場的時長與曲線；寫在方向修飾後面（同權重後寫的贏）', () => {
    const css = readFileSync(resolve(process.cwd(), 'apps/web/src/styles.css'), 'utf8');
    const at = css.indexOf('.overlay-motion--leaving:where(:popover-open, [open]) {');
    expect(at).toBeGreaterThan(-1);
    const rule = css.slice(at, css.indexOf('}', at));
    expect(rule).toContain('opacity: 0;');
    expect(rule).toContain('transform: var(--pop-from);');
    expect(rule).toContain('transition-duration: var(--motion-exit);');
    expect(rule).toContain('transition-timing-function: var(--leave);');
    expect(at).toBeGreaterThan(css.indexOf('.overlay-motion--from-bottom-narrow:where('));
  });

  it('退場期間遮罩也淡出（#3184 二讀：不然本體滑走、遮罩全暗到關的那一刻）', () => {
    const css = readFileSync(resolve(process.cwd(), 'apps/web/src/styles.css'), 'utf8');
    const at = css.indexOf('.overlay-motion--leaving:where(:popover-open, [open])::backdrop {');
    expect(at).toBeGreaterThan(-1);
    const rule = css.slice(at, css.indexOf('}', at));
    expect(rule).toContain('opacity: 0;');
    expect(rule).toContain('transition-duration: var(--motion-exit);');
    // 要排在「開著時遮罩 opacity: 1」那條後面才蓋得過（權重 class 比 :where 高，順序再保一層）
    expect(at).toBeGreaterThan(
      css.indexOf(':where([popover]:popover-open, dialog[open])::backdrop {'),
    );
  });
});

/** 開著的原生 dialog：close() 記次數、會發 close 事件（跟瀏覽器一樣）；getAnimations 回一個跑不完的過渡 */
function openDialog() {
  const el = document.createElement('dialog');
  el.setAttribute('open', '');
  document.body.append(el);
  const close = vi.fn(() => {
    el.removeAttribute('open');
    el.dispatchEvent(new Event('close'));
  });
  Object.assign(el, { close, getAnimations: () => [{ finished: new Promise(() => undefined) }] });
  return { el, close };
}
const esc = (el: HTMLElement, cancelable = true) => {
  const e = new Event('cancel', { cancelable });
  el.dispatchEvent(e);
  return e;
};

describe('leaveOverlay 關原生 dialog（#3175）', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('沒有過渡（減少動態效果、transition: none）：當下關，不留 --leaving（留著的話下次開看不見、再關不掉）', () => {
    const { el, close } = openDialog();
    Object.assign(el, { getAnimations: () => [] });
    leaveOverlay(el);
    expect(close).toHaveBeenCalledTimes(1);
    expect(el.classList.contains('overlay-motion--leaving')).toBe(false);
  });

  it('已經關著的 dialog、沒有元素：直接略過，不掛 --leaving（不然 280ms 內重開會帶著它開、再被關掉）', () => {
    vi.useFakeTimers();
    const { el, close } = openDialog();
    el.removeAttribute('open');
    leaveOverlay(el);
    expect(el.classList.contains('overlay-motion--leaving')).toBe(false);
    vi.advanceTimersByTime(300);
    expect(close).not.toHaveBeenCalled();
    expect(() => leaveOverlay(undefined)).not.toThrow();
    expect(() => leaveOverlay(null)).not.toThrow();
  });

  it('dialog 也是先退場、滑完才 close()（不是 hidePopover）', async () => {
    vi.useFakeTimers();
    const { el, close } = openDialog();
    leaveOverlay(el);
    expect(el.classList.contains('overlay-motion--leaving')).toBe(true);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(280);
    expect(close).toHaveBeenCalledTimes(1);
    expect(el.classList.contains('overlay-motion--leaving')).toBe(false);
  });
});

describe('installOverlayLeave（#3175：原生 dialog 的 Esc、宣告式 popovertarget 先滑出）', () => {
  // 每條測試各自的 document：監聽掛在 document 上，不留到下一條
  let doc: Document;
  beforeEach(() => {
    doc = document.implementation.createHTMLDocument('t');
    installOverlayLeave(doc);
  });
  afterEach(() => vi.useRealTimers());
  const inDoc = <T extends { el: HTMLElement }>(t: T) => (doc.body.append(t.el), t);

  it('Esc：取消原生的立刻關，改成滑出再關', async () => {
    vi.useFakeTimers();
    const { el, close } = inDoc(openDialog());
    expect(esc(el).defaultPrevented).toBe(true);
    expect(el.classList.contains('overlay-motion--leaving')).toBe(true);
    await vi.advanceTimersByTimeAsync(280);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('元件自己攔了 cancel（離開前先問）：不接手、不滑出', () => {
    const { el } = inDoc(openDialog());
    el.addEventListener('cancel', (e) => e.preventDefault());
    esc(el);
    expect(el.classList.contains('overlay-motion--leaving')).toBe(false);
  });

  it('cancel 不給取消（Chromium 沒有使用者啟動）：不接手，讓它原生直接關', () => {
    const { el } = inDoc(openDialog());
    expect(esc(el, false).defaultPrevented).toBe(false);
    expect(el.classList.contains('overlay-motion--leaving')).toBe(false);
  });

  it('連按兩次 Esc、兩次都給取消：不重來，只關一次', async () => {
    vi.useFakeTimers();
    const { el, close } = inDoc(openDialog());
    esc(el);
    await vi.advanceTimersByTimeAsync(60);
    expect(esc(el).defaultPrevented).toBe(true);
    await vi.advanceTimersByTimeAsync(220);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('連按兩次 Esc、第二次不給取消：原生直接關掉，退場收乾淨；之後馬上再開不會被舊計時器關掉', async () => {
    vi.useFakeTimers();
    const { el, close } = inDoc(openDialog());
    esc(el);
    await vi.advanceTimersByTimeAsync(60);
    // 第二次：不給取消，瀏覽器自己關（發 close 事件）
    esc(el, false);
    el.removeAttribute('open');
    el.dispatchEvent(new Event('close'));
    expect(el.classList.contains('overlay-motion--leaving')).toBe(false);
    el.setAttribute('open', ''); // 馬上又開
    await vi.advanceTimersByTimeAsync(500);
    expect(close).not.toHaveBeenCalled();
    expect(el.hasAttribute('open')).toBe(true);
  });

  /** 開著的 popover＋指向它的鈕（jsdom 不認 :popover-open，用 matches 替身） */
  function popoverWithButton(action?: 'hide' | 'toggle' | 'show') {
    const pop = doc.createElement('div');
    pop.id = 'menu';
    pop.setAttribute('popover', '');
    const hidePopover = vi.fn();
    let open = true;
    Object.assign(pop, {
      hidePopover,
      // 有一段跑不完的退場過渡（沒有過渡的 leaveOverlay 會當下關）
      getAnimations: () => [{ finished: new Promise(() => undefined) }],
      matches: (sel: string) => (sel === ':popover-open' ? open : false),
    });
    const btn = doc.createElement('button');
    btn.setAttribute('popovertarget', 'menu');
    if (action) btn.setAttribute('popovertargetaction', action);
    doc.body.append(pop, btn);
    const click = () => {
      const e = new MouseEvent('click', { bubbles: true, cancelable: true });
      btn.dispatchEvent(e);
      return e;
    };
    return { pop, btn, hidePopover, click, setOpen: (v: boolean) => (open = v) };
  }

  it('popovertarget hide／toggle：擋掉原生的立刻關，改成滑出再 hidePopover', async () => {
    for (const action of ['hide', undefined] as const) {
      const { pop, hidePopover, click } = popoverWithButton(action);
      expect(click().defaultPrevented).toBe(true);
      expect(pop.classList.contains('overlay-motion--leaving')).toBe(true);
      await vi.waitFor(() => expect(hidePopover).toHaveBeenCalledTimes(1));
      doc.body.innerHTML = '';
    }
  });

  it('滑出中再按 toggle：倒回來、不關', async () => {
    vi.useFakeTimers();
    const { pop, hidePopover, click } = popoverWithButton('toggle');
    Object.assign(pop, { getAnimations: () => [{ finished: new Promise(() => undefined) }] });
    click();
    expect(click().defaultPrevented).toBe(true);
    expect(pop.classList.contains('overlay-motion--leaving')).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(hidePopover).not.toHaveBeenCalled();
  });

  it('不接手：show 鈕、關著的 popover、元件自己 preventDefault 的點擊', () => {
    const show = popoverWithButton('show');
    expect(show.click().defaultPrevented).toBe(false);
    doc.body.innerHTML = '';
    const closed = popoverWithButton('toggle');
    closed.setOpen(false);
    expect(closed.click().defaultPrevented).toBe(false);
    doc.body.innerHTML = '';
    const own = popoverWithButton('hide');
    own.btn.addEventListener('click', (e) => e.preventDefault());
    own.click();
    expect(own.pop.classList.contains('overlay-motion--leaving')).toBe(false);
  });
});
