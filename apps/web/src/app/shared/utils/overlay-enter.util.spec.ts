import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cancelLeave, enterOverlay, leaveOverlay } from './overlay-enter.util';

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
});
