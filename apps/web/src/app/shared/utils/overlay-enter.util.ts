import { motionMs } from './motion.util';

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
/** 退場最多等過渡時長的這麼多倍就關（讀過渡自己的時長，側邊選單比較慢也不會被截斷；讀不到用 --motion-exit）：
 * 沒有動畫、過渡被吃掉、分頁在背景都不會卡著不關 */
const MAX_LEAVE_TIMES = 2;
/** 每次退場一個號碼：反轉後再退場時，上一輪的計時器到了不能把新的這輪提早關掉 */
const leaveRun = new WeakMap<HTMLElement, number>();

/**
 * 關 popover／原生 dialog 用這支，不要直接 hidePopover()／close()（#3173、#3175，styles.css `.overlay-motion--leaving`）：
 * WebKit 沒有 `overlay`，關的當下就離開 top layer、display 變 none，退場一格都沒有。
 * 所以還開著時先加 `--leaving` 退回起點，過渡跑完（最多過渡時長的兩倍）才真的關。
 * 關著的 dialog、沒有元素（`this.x()?.nativeElement` 還沒畫）直接略過；popover 由呼叫端確認它開著
 * （jsdom 不認 `:popover-open`）。不略過的話 `--leaving` 會掛在關著的元素上，那段時間內再打開就帶著它開、然後被關掉。
 * 退場中再呼叫不會重來。
 * 退場中被別的路關掉了（Chromium 第二次 Esc 不給取消、原生直接關）：收掉這一輪，計時器到了不再動它。
 */
export function leaveOverlay(el: HTMLElement | null | undefined): void {
  if (!el || (el instanceof HTMLDialogElement && !el.open)) return;
  // 沒有 Web Animations（jsdom）就沒有退場可等：照原樣當下關
  if (typeof el.getAnimations !== 'function') return closeNow(el);
  if (el.classList.contains(LEAVING)) return;
  el.classList.add(LEAVING);
  // getAnimations 會先算樣式，所以這時拿到的就是剛加 class 起跑的退場過渡
  const leaving = el.getAnimations();
  // 沒有過渡（減少動態效果、transition: none 的 toast 容器）：當下關，不多等一個 microtask
  if (!leaving.length) {
    el.classList.remove(LEAVING);
    return closeNow(el);
  }
  const exitMs =
    Math.max(...leaving.map((a) => Number(a.effect?.getComputedTiming().endTime ?? 0))) ||
    motionMs('--motion-exit');
  const run = (leaveRun.get(el) ?? 0) + 1;
  leaveRun.set(el, run);
  const settle = () => {
    el.removeEventListener('close', onClosedElsewhere);
    el.removeEventListener('toggle', onClosedElsewhere);
  };
  const onClosedElsewhere = (e: Event) => {
    if (e.type === 'toggle' && (e as ToggleEvent).newState !== 'closed') return;
    settle();
    if (leaveRun.get(el) !== run) return;
    leaveRun.set(el, run + 1);
    el.classList.remove(LEAVING);
  };
  el.addEventListener('close', onClosedElsewhere);
  el.addEventListener('toggle', onClosedElsewhere);
  const done = Promise.all(leaving.map((a) => a.finished.catch(() => undefined)));
  void Promise.race([done, new Promise((r) => setTimeout(r, exitMs * MAX_LEAVE_TIMES))]).then(
    () => {
      // 中途被 cancelLeave 反轉了、被別的路關掉了，或已經是下一輪：不關
      if (leaveRun.get(el) !== run || !el.classList.contains(LEAVING)) return;
      settle();
      el.classList.remove(LEAVING);
      closeNow(el);
    },
  );
}

function closeNow(el: HTMLElement): void {
  if (el instanceof HTMLDialogElement) el.close();
  else el.hidePopover?.();
}

/** 退場中又要開（再按一次 ☰）：拿掉 `--leaving`，過渡從目前的位置倒回去。回傳有沒有在退場 */
export function cancelLeave(el: HTMLElement): boolean {
  if (!el.classList.contains(LEAVING)) return false;
  el.classList.remove(LEAVING);
  return true;
}

/**
 * 不經元件程式碼的兩條關閉路，在 document 上接一次（#3175，app.config 的 provideAppInitializer 掛）。
 * 全部原生 popover／dialog 都接（styles.css 的退場規則是 `:where([popover], dialog)`，沒掛 overlay-motion 的也有退場）；
 * 沒有過渡的（toast 容器 `transition: none`）getAnimations 是空的，等於照原樣關。
 *
 * - **原生 dialog 的 Esc**（`cancel` 事件，不冒泡）：capture 階段在 dialog 身上補一個排在最後的監聽，
 *   元件自己的 `(cancel)`（離開前先問、改走自己的關法）跑完、沒 preventDefault 才接手。
 *   Chromium 的 CloseWatcher 沒有使用者啟動時 `cancel` 不給取消（例如連按兩次 Esc）：那次不接，讓它原生直接關。
 * - **宣告式 `popovertarget`**（hide／toggle）：冒泡到 document 時元件的 click 已經跑完，preventDefault
 *   還擋得住原生的開關動作。`show` 不管；退場中按 toggle＝倒回。
 *
 * 攔不住的：auto popover 點外面／Esc 的 light dismiss（hide 不能取消）—— WebKit 上桌機浮層照舊沒退場。
 */
export function installOverlayLeave(doc: Document): void {
  doc.addEventListener(
    'cancel',
    (e) => {
      const dialog = e.target;
      if (!(dialog instanceof HTMLDialogElement)) return;
      dialog.addEventListener(
        'cancel',
        (ev) => {
          if (ev.defaultPrevented || !ev.cancelable) return;
          ev.preventDefault();
          leaveOverlay(dialog);
        },
        { once: true },
      );
    },
    true,
  );
  doc.addEventListener('click', (e) => {
    if (e.defaultPrevented) return;
    const btn = (e.target as Element | null)?.closest?.('[popovertarget]');
    const action = btn?.getAttribute('popovertargetaction') ?? 'toggle';
    if (!btn || action === 'show') return;
    const pop = doc.getElementById(btn.getAttribute('popovertarget') ?? '');
    if (!pop?.matches(':popover-open')) return;
    e.preventDefault();
    if (action === 'toggle' && cancelLeave(pop)) return;
    leaveOverlay(pop);
  });
}
