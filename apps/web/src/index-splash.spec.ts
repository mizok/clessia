import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

/**
 * 開站畫面（index.html 的 `.app-splash`，Angular 啟動前）的守門。
 * viewport 單位由 harness c6 掃 index.html 守，這裡守其他不變量。
 */
const html = readFileSync(resolve(process.cwd(), 'apps/web/src/index.html'), 'utf8');
const styles = readFileSync(resolve(process.cwd(), 'apps/web/src/styles.css'), 'utf8');

const style = /<style id="app-splash-style">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
const markup =
  /<div class="app-splash"[\s\S]*?<\/svg>[\s\S]*?<\/div>\s*(?=<\/body>)/.exec(html)?.[0] ?? '';

// #3036：沒有 viewport-fit=cover，iOS 的 env(safe-area-inset-*) 一律是 0 —— 底部列、浮動鈕貼到 Home 指示條
describe('index.html viewport', () => {
  it('viewport-fit=cover（safe-area 才有值）', () => {
    expect(/<meta\s+name="viewport"\s+content="[^"]*viewport-fit=cover/.test(html)).toBe(true);
  });

  // #3144：black-translucent 讓頁面鑽到狀態列底下（iOS 26 毛玻璃照留），主畫面 app 版面還少一個狀態列高 ——
  // 底部列下面露出一截空白。不放這個 meta（或 default）才對；顏色交給 .status-bar-sample
  it('沒有 black-translucent 狀態列', () => {
    const metas = html.match(/<meta\s+name="apple-mobile-web-app-status-bar-style"[^>]*>/g) ?? [];
    expect(metas.filter((m) => m.includes('black-translucent'))).toEqual([]);
  });
});

// #3144：iOS 26 主畫面 app 的狀態列只採 fixed／sticky、寬 ≥ 90%、高 > 10px 元素的 background-color。
// 這條要在首次繪製就在（不等 Angular）。#3147：iOS 27.2.1 實機上「什麼都不畫」（background-clip: text）的條
// 被當成沒背景、跳過，落回 html 背景＝灰毛玻璃 —— 所以真的畫出來、z-index 0 墊在所有定位元素下面
describe('index.html 狀態列採色條', () => {
  const rule = /\.status-bar-sample \{([^}]*)\}/.exec(html)?.[1] ?? '';
  const decl = (prop: string) =>
    new RegExp(`(?:^|[;\\s])${prop}:\\s*([^;]+);`).exec(rule)?.[1].trim();

  it('是 <body> 的第一個子元素', () => {
    const body = /<body>\s*(<[^>]+>)/.exec(html)?.[1];
    expect(body).toBe('<div class="status-bar-sample" aria-hidden="true">');
  });

  it('fixed、貼頂、左右到邊、高 12px（> 10 才走 background-color 快路徑）', () => {
    expect(decl('position')).toBe('fixed');
    expect(decl('top')).toBe('0');
    expect(decl('left')).toBe('0');
    expect(decl('right')).toBe('0');
    expect(decl('height')).toBe('12px');
  });

  // z 0：殼層 sticky 頂欄、PublicShell 軌道、開站畫面都蓋得過它（命中的是它們），條只在頂端什麼都沒有時當保底
  it('z-index 0（墊在定位元素下面）、不吃點擊', () => {
    expect(decl('z-index')).toBe('0');
    expect(decl('pointer-events')).toBe('none');
  });

  it('顏色讀 --status-bar-color（預設 zinc-900）、真的畫出來（沒有 background-clip）、沒有 backdrop-filter', () => {
    expect(decl('background-color')).toMatch(/^var\(--status-bar-color, #1a1614\)/);
    expect(styles).toContain('--zinc-900: #1a1614;');
    expect(rule).not.toContain('background-clip');
    expect(rule).not.toContain('backdrop-filter');
    expect(rule).not.toContain('opacity');
  });

  // 找不到合格元素時 WebKit 取 html 背景（底部那條系統補的帶子也是）：要黑，不是 body 的灰
  it('styles.css 的 html 底色是 zinc-900（body 仍是 zinc-100）', () => {
    const decls = (sel: string) =>
      [...styles.matchAll(new RegExp(`\\n {2}${sel} \\{([^}]*)\\}`, 'g'))]
        .map((m) => m[1])
        .join('');
    expect(decls('html')).toMatch(/background-color:\s*var\(--zinc-900\);/);
    expect(decls('body')).toMatch(/background-color:\s*var\(--zinc-100\);/);
  });
});

// #3149（實驗）：iOS 主畫面 app 直向開啟少一個狀態列高時，把 html 撐到螢幕高，讓 WebKit 把 view 長到全高。
// 拿 index.html 那支 script 原文餵假 window，守「什麼時候撐、什麼時候不動」
describe('index.html standalone 撐高', () => {
  const src = /<script id="standalone-fill">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';

  function run(w: { standalone?: boolean; width: number; height: number; screenHeight: number }) {
    const on: Record<string, () => void> = {};
    let pending: (() => void) | null = null;
    let armed = 0;
    const win = {
      navigator: { standalone: w.standalone },
      screen: { height: w.screenHeight },
      innerWidth: w.width,
      innerHeight: w.height,
      addEventListener: (type: string, fn: () => void) => (on[type] = fn),
      setTimeout: (fn: () => void, ms: number) => {
        expect(ms).toBe(3000);
        pending = fn;
        armed++;
        return armed;
      },
      clearTimeout: () => (pending = null),
    };
    const root = { style: { minHeight: '' } };
    new Function('window', 'document', src)(win, { documentElement: root });
    return {
      minHeight: () => root.style.minHeight,
      resize: (width: number, height: number) => {
        win.innerWidth = width;
        win.innerHeight = height;
        on['resize']();
      },
      /** 3 秒到了 */
      elapse: () => {
        const fn = pending;
        pending = null;
        fn?.();
      },
      pageshow: () => on['pageshow'](),
      armed: () => armed,
    };
  }
  const letterbox = { standalone: true, width: 402, height: 812, screenHeight: 874 };

  it('script 抓得到（下面的檢查才有意義），在 <head> 裡、比 main.js 早', () => {
    expect(src).toContain('minHeight');
    expect(html.indexOf('<script id="standalone-fill">')).toBeLessThan(html.indexOf('</head>'));
  });

  it('主畫面 app、直向、少一個狀態列高（812／874）→ html 撐到螢幕高（px，不是 vh）', () => {
    expect(run(letterbox).minHeight()).toBe('874px');
  });

  it('不是主畫面 app（Safari 分頁、Android、桌機）→ 不動', () => {
    expect(run({ ...letterbox, standalone: undefined }).minHeight()).toBe('');
    expect(run({ ...letterbox, standalone: false }).minHeight()).toBe('');
  });

  // 差距落在 1–120 的橫向（screen.height 回報成橫向的值）也不撐：橫向撐了會把 html 撐得比視窗高
  it('橫向 → 不動（即使差距在範圍內）', () => {
    expect(run({ standalone: true, width: 874, height: 360, screenHeight: 402 }).minHeight()).toBe(
      '',
    );
  });

  it('差距超過 120（iPad 分割視窗等）或沒有差距 → 不動', () => {
    expect(run({ standalone: true, width: 320, height: 700, screenHeight: 1180 }).minHeight()).toBe(
      '',
    );
    expect(run({ ...letterbox, height: 874 }).minHeight()).toBe('');
  });

  // 撐著時 html 比視窗高，iOS 聚焦輸入框可能捲根元素 —— 風險只留在這 3 秒
  it('3 秒沒長到全高就拿掉，之後一般的 resize 不再撐（不常駐）', () => {
    const r = run(letterbox);
    r.elapse();
    expect(r.minHeight()).toBe('');
    r.resize(402, 800);
    expect(r.minHeight()).toBe('');
  });

  it('長到全高、或轉橫 → 拿掉', () => {
    const grown = run(letterbox);
    grown.resize(402, 874);
    expect(grown.minHeight()).toBe('');
    const rotated = run(letterbox);
    rotated.resize(874, 402);
    expect(rotated.minHeight()).toBe('');
  });

  it('放棄之後，pageshow 或轉回直向再試一輪', () => {
    const r = run(letterbox);
    r.elapse();
    r.pageshow();
    expect(r.minHeight()).toBe('874px');
    r.elapse();
    r.resize(874, 402);
    r.resize(402, 812);
    expect(r.minHeight()).toBe('874px');
  });

  it('這一輪還在等時 pageshow 不重算時限（首次載入也會發 pageshow）', () => {
    const r = run(letterbox);
    r.pageshow();
    expect(r.armed()).toBe(1);
    r.elapse();
    expect(r.minHeight()).toBe('');
  });
});

describe('index.html 開站畫面', () => {
  it('樣式與標記都抓得到（下面的檢查才有意義）', () => {
    expect(style).toContain('.app-splash');
    expect(markup).toContain('role="status"');
  });

  it('放在 <app-root> 外面：Angular 第一次 render 不會把它整個換掉', () => {
    const appRoot = /\n\s*<app-root>([\s\S]*?)<\/app-root>/.exec(html)![1];
    expect(appRoot).not.toContain('app-splash');
    expect(html.indexOf('<div class="app-splash"')).toBeGreaterThan(html.indexOf('</app-root>'));
  });

  it('不得有外部資源：它要在任何下載完成之前就畫得出來', () => {
    for (const src of [style, markup]) {
      expect(src).not.toMatch(/url\(|@import|@font-face/);
      expect(src).not.toMatch(/\ssrc=/);
    }
    // 唯一允許的 href 是同一份 SVG 裡的 <use href="#…">
    expect(markup.match(/href="[^"]*"/g)?.every((h) => h.startsWith('href="#'))).toBe(true);
    expect(markup).not.toMatch(/<(script|img|link|image|iframe)\b/);
  });

  it('底色用 body 的 --zinc-100，fallback 跟 styles.css 的值一致（inlineCritical 下 token 可能還沒到）', () => {
    const token = /^\s*--zinc-100:\s*(#[0-9a-f]{6})/im.exec(styles)![1];
    const bg = /background-color:\s*var\(--zinc-100,\s*(#[0-9a-f]{6})\)/i.exec(style)?.[1];
    expect(bg?.toLowerCase()).toBe(token.toLowerCase());
  });

  it('color-scheme 固定 light：app 沒有深色模式，跟系統變深會在接手時黑→白一閃', () => {
    expect(style).toMatch(/\.app-splash\s*\{[^}]*color-scheme:\s*light/);
    expect(style).not.toContain('prefers-color-scheme');
  });

  it('減少動態：亮線不畫、改說「載入中…」', () => {
    const rm = /@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n {6}\}/.exec(style)?.[1];
    expect(rm).toMatch(/\.app-splash__flow\s*\{\s*display:\s*none/);
    expect(rm).toMatch(/\.app-splash__rm\s*\{[^}]*display:\s*block/);
    expect(markup).toContain('載入中…');
  });

  it('Logo 三面各有進場動畫，延遲遞增', () => {
    const delay = (c: string) =>
      parseFloat(
        new RegExp(`\\.app-splash__face-${c}\\s*\\{[^}]*animation-delay:\\s*([\\d.]+)s`).exec(
          style,
        )![1],
      );
    for (const c of ['l', 'r', 'b']) {
      expect(markup).toContain(`class="app-splash__face-${c}"`);
      expect(style).toMatch(new RegExp(`\\.app-splash__face-${c}\\s*\\{[^}]*animation-name`));
    }
    expect(delay('l')).toBe(0.12);
    expect(delay('l')).toBeLessThan(delay('r'));
    expect(delay('r')).toBeLessThan(delay('b'));
  });

  it('Logo 三面 fill-mode 是 both：否則延遲期間先全顯、再跳回起點，開站會閃一下', () => {
    const rule = /\.app-splash__brand polygon\s*\{([^}]*)\}/.exec(style)![1];
    expect(rule).toMatch(/animation-fill-mode:\s*both/);
  });

  it('減少動態：Logo 三面不動、直接畫成品', () => {
    const rm = /@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n {6}\}/.exec(style)![1];
    expect(rm).toMatch(/\.app-splash__brand polygon\s*\{\s*animation:\s*none/);
  });

  // 4KB → 4.5KB（使用者 11-12 裁）：開站畫面放品牌 mark，三片面約 200 bytes，原上限只剩 88
  it('gzip 後 4.5KB 內（index.html 每次載入都要下載）', () => {
    expect(gzipSync(style + markup, { level: 9 }).length).toBeLessThanOrEqual(4608);
  });

  /** 退場條件：第一個路由元件掛到 router-outlet 後面。app-toast 也是 outlet 的兄弟，不能算 */
  it('退場選擇器：只有路由元件掛上才成立，<app-toast> 不算', () => {
    const selector = /\n\s*(body:has\([^{]+\))\s*\.app-splash\s*\{/.exec(style)![1];
    document.body.innerHTML =
      '<app-root><div><router-outlet></router-outlet><app-toast></app-toast></div></app-root>';
    expect(document.querySelector(selector)).toBeNull();

    document.querySelector('router-outlet')!.after(document.createElement('app-dashboard'));
    expect(document.querySelector(selector)).not.toBeNull();
    document.body.innerHTML = '';
  });
});
