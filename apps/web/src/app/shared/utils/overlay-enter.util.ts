/** 兩格間隔小於這個就算「畫得順了」（60Hz 一格 16.7ms，120Hz 8.3ms） */
const STEADY_FRAME_MS = 40;
/** 最多等這麼久：一直卡也要出來，寧可少一段動畫，不能讓人等 */
const MAX_WAIT_MS = 400;

/**
 * 彈出物開了之後呼叫（擁有者 12-04 iPhone 實測，styles.css `.overlay-motion--deferred`）：
 *
 * - **焦點放在容器**（tabindex=-1）：不放第一顆鈕 —— 觸控開啟時第一顆鈕會亮框，看起來像被選了。
 *   讀屏照樣進到對話框裡，鍵盤 Tab 一下就到第一顆鈕（那時才有 focus-visible 框）。
 * - **畫面連續順兩格才加 `overlay-motion--in`**：選擇身分是一進頁就開，那時 PreloadAllModules
 *   正在載其他頁的 chunk，WebKit 實測開啟後有 ~90ms 一格都沒畫；過渡從開啟那刻就算，
 *   第一個畫出來的格已經 95%，看起來就是直接跳出來。等卡頓過了才起跑，最多等 MAX_WAIT_MS。
 */
export function enterOverlay(el: HTMLElement): void {
  el.tabIndex = -1;
  el.focus({ preventScroll: true });
  const start = performance.now();
  let last = start;
  let steady = 0;
  const step = (now: number) => {
    steady = now - last < STEADY_FRAME_MS ? steady + 1 : 0;
    last = now;
    if (steady >= 2 || now - start > MAX_WAIT_MS) el.classList.add('overlay-motion--in');
    else requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

const LEAVING = 'overlay-motion--leaving';
/** 退場最多等這麼久就關（--motion-exit 140ms 的兩倍）：沒有動畫、過渡被吃掉、分頁在背景都不會卡著不關 */
const MAX_LEAVE_MS = 280;
/** 每次退場一個號碼：反轉後再退場時，上一輪的計時器到了不能把新的這輪提早關掉 */
const leaveRun = new WeakMap<HTMLElement, number>();

/**
 * 關 popover 用這支，不要直接 hidePopover()（#3173，styles.css `.overlay-motion--leaving`）：
 * WebKit 沒有 `overlay`，hidePopover 的當下就離開 top layer、display 變 none，退場一格都沒有。
 * 所以還開著時先加 `--leaving` 退回起點，過渡跑完（最多 MAX_LEAVE_MS）才真的 hidePopover。
 * 呼叫端自己確認它開著（jsdom 不認 `:popover-open`）；退場中再呼叫不會重來。
 */
export function leaveOverlay(el: HTMLElement): void {
  if (el.classList.contains(LEAVING)) return;
  el.classList.add(LEAVING);
  const run = (leaveRun.get(el) ?? 0) + 1;
  leaveRun.set(el, run);
  // getAnimations 會先算樣式，所以這時拿到的就是剛加 class 起跑的退場過渡
  const done = Promise.all(
    (el.getAnimations?.() ?? []).map((a) => a.finished.catch(() => undefined)),
  );
  void Promise.race([done, new Promise((r) => setTimeout(r, MAX_LEAVE_MS))]).then(() => {
    // 中途被 cancelLeave 反轉了，或已經是下一輪：不關
    if (leaveRun.get(el) !== run || !el.classList.contains(LEAVING)) return;
    el.classList.remove(LEAVING);
    el.hidePopover?.();
  });
}

/** 退場中又要開（再按一次 ☰）：拿掉 `--leaving`，過渡從目前的位置倒回去。回傳有沒有在退場 */
export function cancelLeave(el: HTMLElement): boolean {
  if (!el.classList.contains(LEAVING)) return false;
  el.classList.remove(LEAVING);
  return true;
}
