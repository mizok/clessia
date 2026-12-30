import { motionMs } from '@shared/utils/motion.util';

/**
 * 手機選完身分的動畫（#3562、#3586，擁有者 12-27）：logo 滑到畫面中間 → 三片縮小、依序長回來，
 * 同時 Clessia 擦掉換成「你好！名字」→ 首頁淡入。
 *
 * 首頁載好時選身分頁會被拆掉，所以 logo 搬到 body 上的蓋板。蓋板放在對話框遮罩**下面一層**：
 * 遮罩淡掉時 logo 跟著變亮，不會先跳亮再動。
 * 動畫在選完那一刻一次排好：首頁建畫面佔住主執行緒時，不會停在兩段中間。
 * 除了擦字的 mask，都只動 transform 與透明度。
 */
/** 選完這麼久首頁還沒到，就在 logo 下面寫「載入中…」：整段 1.8 秒播完、淡出後還沒進去才寫（#3612） */
export const LOADING_AFTER_MS = 2300;
const SLIDE_EASE = 'cubic-bezier(0.3, 0, 0.1, 1)';
const LEAVE_EASE = 'cubic-bezier(0.4, 0, 0.8, 0.6)';
const ARRIVE_EASE = 'cubic-bezier(0.2, 0.7, 0.2, 1)';
/** 左、右、底三片縮放的中心，各在自己身上（順序同 `BrandMarkComponent` 的 polygon） */
const FACE_ORIGINS = ['25% 36%', '75% 36%', '50% 80%'];
/**
 * 整段的時間表（毫秒，從選完那一刻算）。整段共 `TOTAL`，對到 `--motion-launch`（現在 1.8 秒，#3612），
 * 放慢時每一格一起放慢、先後不變：這裡的數字是比例，不是實際毫秒。
 */
const TOTAL = 1200;
const FACES_START = 300;
/** 三片縮小變淡 200 → 依序晚 90 開始回來，各 300；最後一片回來時一輪結束 */
const SHRINK = 200;
const STAGGER = 90;
const GROW = 300;
const ROUND = 240 + 2 * STAGGER + GROW;
/** 首頁還沒到：三片全亮停這麼久，再做一輪 */
const REST = 600;

export interface RoleLaunch {
  /** 換頁完成：等動畫播完，蓋板淡出露出首頁，焦點交給它 */
  arrived(): Promise<void>;
  /** 沒進去：蓋板馬上拿掉，logo 回原位 */
  abort(): void;
}

/** `brand`＝選身分頁上的 logo 連字標；`mask`＝對話框的遮罩；`name`＝招呼的名字，沒有就只寫「你好！」 */
export function startRoleLaunch(
  brand: HTMLElement,
  mask: Element | null,
  name: string,
): RoleLaunch {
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
  // 只包複製出來的這顆：要能單獨動 Clessia 這幾個字
  const word = doc.createElement('span');
  word.append(...[...logo.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE));
  logo.append(word);
  const hello = greeting(doc, name);
  cover.append(logo, hello, status);

  const from = brand.getBoundingClientRect();
  doc.body.append(cover);
  const to = logo.getBoundingClientRect();
  brand.style.visibility = 'hidden';
  app?.toggleAttribute('inert', true);

  const ms = (at: number) => (at / TOTAL) * motionMs('--motion-launch');
  const dx = from.left + from.width / 2 - (to.left + to.width / 2);
  const dy = from.top + from.height / 2 - (to.top + to.height / 2);
  const played = Promise.all([
    logo.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], {
      duration: ms(420),
      easing: SLIDE_EASE,
      fill: 'backwards',
    }).finished,
    // 擦掉（柔邊 mask，由左往右）跟淡出分成兩個動畫：mask 要靠主執行緒畫，首頁忙時停住了字還是會淡掉
    word.animate([wipe('100% 0'), wipe('0% 0')], {
      duration: ms(300),
      delay: ms(280),
      easing: 'ease-in-out',
      fill: 'both',
    }).finished,
    word.animate(
      [
        { opacity: 1, transform: 'none' },
        { opacity: 0.85, offset: 0.5 },
        { opacity: 0, transform: 'translateX(10px)' },
      ],
      { duration: ms(300), delay: ms(280), easing: 'ease-in-out', fill: 'both' },
    ).finished,
    hello.animate(
      [
        { opacity: 0, transform: 'translateX(-12px)' },
        { opacity: 1, transform: 'none' },
      ],
      { duration: ms(320), delay: ms(540), easing: ARRIVE_EASE, fill: 'both' },
    ).finished,
    // 全亮之後多留的那一小段也算在裡面：三片的動畫結束＝整段結束
    ...faces.map(
      (face, i) =>
        face.animate(round(i, 0, TOTAL - FACES_START), {
          duration: ms(TOTAL - FACES_START),
          delay: ms(FACES_START),
        }).finished,
    ),
  ]);
  // 首頁慢時的下一輪也先排好：停 REST → 一輪，一直循環到首頁來
  const loops = faces.map((face, i) =>
    face.animate(round(i, REST, REST + ROUND), {
      duration: ms(REST + ROUND),
      delay: ms(FACES_START + ROUND),
      iterations: Infinity,
    }),
  );
  /** 停著就直接收；做到一半就做完這一輪，淡出時三片是完整的 */
  const settle = async () => {
    const played = Number(loops[0]!.currentTime) - ms(FACES_START + ROUND);
    const rounds = Math.floor(played / ms(REST + ROUND));
    if (played - rounds * ms(REST + ROUND) >= ms(REST)) {
      await Promise.all(
        loops.map((loop) => {
          loop.effect!.updateTiming({ iterations: rounds + 1 });
          return loop.finished;
        }),
      );
    }
    loops.forEach((loop) => loop.cancel());
  };
  const loading = setTimeout(() => (status.textContent = '載入中…'), LOADING_AFTER_MS);

  const remove = () => {
    clearTimeout(loading);
    loops.forEach((loop) => loop.cancel());
    cover.remove();
    app?.toggleAttribute('inert', false);
  };
  return {
    async arrived() {
      clearTimeout(loading);
      try {
        await played;
        await settle();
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

/** 一片做一輪：從 `start` 開始縮小變淡，輪到它時長回來，全亮到 `total` */
function round(i: number, start: number, total: number): Keyframe[] {
  const full = { opacity: 1, transform: 'none' };
  const small = { opacity: 0.35, transform: 'scale(0.72)' };
  const back = start + 240 + i * STAGGER;
  return [
    { ...full, offset: 0 },
    { ...full, offset: start / total, easing: LEAVE_EASE },
    { ...small, offset: (start + SHRINK) / total },
    { ...small, offset: back / total, easing: ARRIVE_EASE },
    { ...full, offset: (back + GROW) / total },
    { ...full, offset: 1 },
  ];
}

/** 由左往右擦掉的柔邊遮罩，寫法同 `text-swap.directive.ts`；Safari 的 mask 還有一部分要前綴 */
function wipe(position: string): Keyframe {
  const image = 'linear-gradient(90deg, transparent 40%, #000 60%)';
  return {
    maskImage: image,
    maskSize: '300% 100%',
    maskRepeat: 'no-repeat',
    maskPosition: position,
    webkitMaskImage: image,
    webkitMaskSize: '300% 100%',
    webkitMaskRepeat: 'no-repeat',
    webkitMaskPosition: position,
  } as Keyframe;
}

/**
 * 「你好！名字」，疊在 Clessia 的位置（logo 48＋間距 12：字的中線在整顆 logo 中線下面 30）。
 * 放在蓋板而不是 logo 裡：logo 只有 Clessia 那麼寬。太長只截名字，「你好！」一定完整。
 */
function greeting(doc: Document, name: string): HTMLElement {
  const hello = doc.createElement('p');
  hello.className =
    'absolute inset-x-4 top-[calc(50%+30px)] m-0 flex -translate-y-1/2 justify-center text-2xl font-bold whitespace-nowrap text-zinc-900';
  hello.dataset['testid'] = 'role-launch-hello';
  hello.setAttribute('aria-hidden', 'true');
  const hi = doc.createElement('span');
  hi.className = 'shrink-0';
  hi.textContent = '你好！';
  const who = doc.createElement('span');
  who.className = 'min-w-0 truncate';
  who.textContent = name;
  hello.append(hi, who);
  return hello;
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
    face.style.transformOrigin = FACE_ORIGINS[i]!;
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
