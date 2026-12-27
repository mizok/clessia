import { motionMs } from '@shared/utils/motion.util';

/**
 * 手機選完身分的動畫（#3562，擁有者 12-27 選甲）：logo 滑到畫面中間 → 三片打開再合起來 → 首頁淡入。
 *
 * 首頁載好時選身分頁會被拆掉，所以 logo 搬到 body 上的蓋板。蓋板放在對話框遮罩**下面一層**：
 * 遮罩淡掉時 logo 跟著變亮，不會先跳亮再動。
 * 動畫在選完那一刻一次排好、只動 transform 與透明度：首頁建畫面佔住主執行緒時，不會停在兩段中間。
 */
/** 選完這麼久首頁還沒到，就在 logo 下面寫「載入中…」 */
export const LOADING_AFTER_MS = 1500;
const EASE = 'cubic-bezier(0.3, 0, 0.1, 1)';
/** 左、右、底三片各往外多少（順序同 `BrandMarkComponent` 的 polygon） */
const FACES_OUT = ['translate(-6px, -4px)', 'translate(6px, -4px)', 'translate(0, 7px)'];

export interface RoleLaunch {
  /** 換頁完成：等動畫播完，蓋板淡出露出首頁，焦點交給它 */
  arrived(): Promise<void>;
  /** 沒進去：蓋板馬上拿掉，logo 回原位 */
  abort(): void;
}

/** `brand`＝選身分頁上的 logo 連字標；`mask`＝對話框的遮罩 */
export function startRoleLaunch(brand: HTMLElement, mask: Element | null): RoleLaunch {
  const doc = brand.ownerDocument;
  const app = doc.querySelector('app-root');

  const cover = doc.createElement('div');
  cover.className = 'fixed inset-0 overflow-hidden bg-white';
  cover.dataset['testid'] = 'role-launch';
  cover.style.zIndex = String((Number(mask && getComputedStyle(mask).zIndex) || 1000) - 1);

  // 終點用 CSS 定在正中間，再從原位滑過來：中途轉向、網址列收合也還是在正中間
  const logo = brand.cloneNode(true) as HTMLElement;
  logo.classList.add('absolute', 'top-1/2', 'left-1/2', '-translate-x-1/2', '-translate-y-1/2');
  logo.setAttribute('aria-hidden', 'true');
  const faces = splitFaces(logo);
  const status = doc.createElement('p');
  status.className =
    'absolute inset-x-0 top-[calc(50%+80px)] m-0 text-center text-md text-zinc-600';
  status.setAttribute('role', 'status');
  cover.append(logo, status);

  const from = brand.getBoundingClientRect();
  doc.body.append(cover);
  const to = logo.getBoundingClientRect();
  brand.style.visibility = 'hidden';
  app?.toggleAttribute('inert', true);

  const slide = motionMs('--motion-launch-slide');
  const dx = from.left + from.width / 2 - (to.left + to.width / 2);
  const dy = from.top + from.height / 2 - (to.top + to.height / 2);
  const played = Promise.all([
    logo.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], {
      duration: slide,
      easing: EASE,
      fill: 'backwards',
    }).finished,
    ...faces.map(
      (face, i) =>
        face.animate(
          [
            { transform: 'none', easing: 'ease-out' },
            { transform: FACES_OUT[i], offset: 0.4, easing: EASE },
            { transform: 'none' },
          ],
          { duration: motionMs('--motion-launch-open'), delay: slide },
        ).finished,
    ),
  ]);
  const loading = setTimeout(() => (status.textContent = '載入中…'), LOADING_AFTER_MS);

  const remove = () => {
    clearTimeout(loading);
    cover.remove();
    app?.toggleAttribute('inert', false);
  };
  return {
    async arrived() {
      clearTimeout(loading);
      try {
        await played;
        await cover.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: motionMs('--motion-launch-fade'),
          easing: 'ease-out',
          fill: 'forwards',
        }).finished;
      } finally {
        // 動畫被取消時 finished 會 reject：蓋板留著的話整個 app 都點不到
        remove();
        focusHome(doc);
      }
    },
    abort() {
      remove();
      brand.style.visibility = '';
    },
  };
}

/** 三片各放一個疊在一起的 svg，動的是整個盒子：動 polygon 每一格都要重畫，首頁載入時手機會掉格 */
function splitFaces(logo: HTMLElement): HTMLElement[] {
  const svg = logo.querySelector('svg')!;
  const box = logo.ownerDocument.createElement('span');
  box.className = 'relative block h-full';
  const faces = [...svg.querySelectorAll('polygon')].map((_, i) => {
    const face = logo.ownerDocument.createElement('span');
    // 第一片留在版面裡撐出大小，其餘疊上去
    face.className = `block h-full will-change-transform ${i ? 'absolute inset-0' : ''}`;
    const one = svg.cloneNode(true) as SVGElement;
    one.querySelectorAll('polygon').forEach((p, j) => j !== i && p.remove());
    one.style.overflow = 'visible';
    face.append(one);
    return face;
  });
  svg.replaceWith(box);
  box.append(...faces);
  return faces;
}

/** 首頁的 `main` 平常不能聚焦：借用一次，離開就還原。被導去登入頁時沒有殼，不動 */
function focusHome(doc: Document): void {
  const main = doc.querySelector<HTMLElement>('main.shell-content');
  if (!main) return;
  main.tabIndex = -1;
  main.addEventListener('blur', () => main.removeAttribute('tabindex'), { once: true });
  main.focus({ preventScroll: true });
}
