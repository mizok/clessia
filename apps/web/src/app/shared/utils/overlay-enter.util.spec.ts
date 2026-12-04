import { enterOverlay } from './overlay-enter.util';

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
