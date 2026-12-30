import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import type { ActivatedRouteSnapshot, ViewTransitionInfo } from '@angular/router';
import {
  NARROW_OWN_TRANSITION,
  NARROW_QUERY,
  ROLE_LAUNCH_INFO,
  ROUTE_DIR_ATTR,
  SWIPE_DIR_INFO,
  TAB_PAGER_INFO,
  onRouteViewTransition,
  routeDirection,
  samePage,
  urlDepth,
} from './route-transition';

/** `/a/b/c` 這種路徑拆成一層一段的 snapshot 鏈（形狀照 router：根沒有段、往下 firstChild） */
function snap(...levels: string[][]): ActivatedRouteSnapshot {
  let child: ActivatedRouteSnapshot | null = null;
  for (const segs of [...levels].reverse()) {
    child = {
      url: segs.map((path) => ({ path })),
      firstChild: child,
    } as unknown as ActivatedRouteSnapshot;
  }
  return { url: [], firstChild: child } as unknown as ActivatedRouteSnapshot;
}

describe('urlDepth', () => {
  it('把每一層的段數加總（admin 殼 + students + :id）', () => {
    expect(urlDepth(snap(['admin'], ['students'], ['123']))).toBe(3);
  });
  it('同一層帶兩段也算兩段（exams/:type/:id/scores）', () => {
    expect(urlDepth(snap(['admin'], ['grades'], ['exams', 'school', 'x', 'scores']))).toBe(6);
  });
  it('沒有 snapshot（第一次導覽）算 0', () => {
    expect(urlDepth(null)).toBe(0);
  });
});

describe('routeDirection', () => {
  it.each([
    ['列表 → 詳情是往深', 2, 3, 'forward'],
    ['詳情 → 列表是返回', 3, 2, 'back'],
    ['選單之間是同層', 2, 2, 'lateral'],
  ] as const)('%s', (_label, from, to, expected) => {
    expect(routeDirection(from, to)).toBe(expected);
  });
});

describe('onRouteViewTransition', () => {
  afterEach(() => {
    document.documentElement.removeAttribute(ROUTE_DIR_ATTR);
    vi.unstubAllGlobals();
    TestBed.resetTestingModule();
  });

  /** router 在注入情境裡呼叫它；`navInfo` 是當下這次導航的 `extras.info` */
  function run(i: ViewTransitionInfo, navInfo?: unknown) {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: Router, useValue: { currentNavigation: () => ({ extras: { info: navInfo } }) } },
      ],
    });
    TestBed.runInInjectionContext(() => onRouteViewTransition(i));
  }

  function info(from: ActivatedRouteSnapshot, to: ActivatedRouteSnapshot) {
    let finish!: () => void;
    const finished = new Promise<void>((r) => (finish = r));
    const transition = { skipTransition: vi.fn(), finished } as unknown as ViewTransition;
    return { info: { transition, from, to } as ViewTransitionInfo, transition, finish };
  }

  function stubReducedMotion(reduce: boolean) {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: reduce && q.includes('reduce') }));
  }

  it('往深一層：寫 forward，結束後拿掉', async () => {
    stubReducedMotion(false);
    const t = info(snap(['admin'], ['students']), snap(['admin'], ['students'], ['1']));
    run(t.info);
    expect(document.documentElement.getAttribute(ROUTE_DIR_ATTR)).toBe('forward');
    t.finish();
    await t.transition.finished;
    await Promise.resolve();
    expect(document.documentElement.hasAttribute(ROUTE_DIR_ATTR)).toBe(false);
  });

  it('快速連續換頁：前一個結束時不拿掉後一個的方向', async () => {
    stubReducedMotion(false);
    const first = info(snap(['admin'], ['students']), snap(['admin'], ['students'], ['1']));
    const second = info(snap(['admin'], ['students'], ['1']), snap(['admin'], ['students']));
    run(first.info);
    run(second.info);
    first.finish();
    await first.transition.finished;
    await Promise.resolve();
    expect(document.documentElement.getAttribute(ROUTE_DIR_ATTR)).toBe('back');
    second.finish();
    await second.transition.finished;
    await Promise.resolve();
    expect(document.documentElement.hasAttribute(ROUTE_DIR_ATTR)).toBe(false);
  });

  // #2292：開「全部異動」面板只加 #changes —— 換頁 VT 會把面板凍成快照、內容再淡進來
  it('只改 hash（路徑一樣）：跳過 transition、不寫方向', () => {
    stubReducedMotion(false);
    const from = snap(['admin'], ['sessions']);
    const to = snap(['admin'], ['sessions']);
    const t = info(from, to);
    run(t.info);
    expect(t.transition.skipTransition).toHaveBeenCalled();
    expect(document.documentElement.hasAttribute(ROUTE_DIR_ATTR)).toBe(false);
  });

  // #3665：儀表板點逾期進帳單頁（?due=overdue），再點底部「帳單」—— 同一頁的新舊畫面疊成雙影
  it('同路徑、只有 query 不同（多了、少了、換值）：跳過 transition、不寫方向', () => {
    stubReducedMotion(false);
    const at = (queryParams: object) =>
      ({ ...snap(['admin'], ['payments']), queryParams }) as unknown as ActivatedRouteSnapshot;
    for (const [from, to] of [
      [{ due: 'overdue' }, {}],
      [{}, { due: 'overdue' }],
      [{ from: '2026-12-21' }, { from: '2026-12-28' }],
    ]) {
      const t = info(at(from), at(to));
      run(t.info);
      expect(t.transition.skipTransition).toHaveBeenCalled();
      expect(document.documentElement.hasAttribute(ROUTE_DIR_ATTR)).toBe(false);
    }
  });

  it('換另一位學生（/students/1 → /students/2，段數一樣）：照常走換頁', () => {
    stubReducedMotion(false);
    const t = info(snap(['admin'], ['students'], ['1']), snap(['admin'], ['students'], ['2']));
    run(t.info);
    expect(t.transition.skipTransition).not.toHaveBeenCalled();
    expect(document.documentElement.getAttribute(ROUTE_DIR_ATTR)).toBe('lateral');
  });

  it('路徑不同、query 一樣：照常走換頁', () => {
    stubReducedMotion(false);
    expect(samePage(null, snap(['admin']))).toBe(false);
    const t = info(snap(['admin'], ['sessions']), snap(['admin'], ['students']));
    run(t.info);
    expect(t.transition.skipTransition).not.toHaveBeenCalled();
  });

  it('減少動態：跳過 transition、不寫方向', () => {
    stubReducedMotion(true);
    const t = info(snap(['admin'], ['students']), snap(['admin'], ['students'], ['1']));
    run(t.info);
    expect(t.transition.skipTransition).toHaveBeenCalled();
    expect(document.documentElement.hasAttribute(ROUTE_DIR_ATTR)).toBe(false);
  });

  describe('公開頁殼層（手機是兩面滑動，擁有者 12-04）', () => {
    /** 殼層那一層帶記號：根 → 殼層（'' 帶 data）→ 頁 */
    function inShell(page: string): ActivatedRouteSnapshot {
      const pageSnap = { url: [{ path: page }], firstChild: null, data: {} };
      const shell = { url: [], firstChild: pageSnap, data: { [NARROW_OWN_TRANSITION]: true } };
      return { url: [], firstChild: shell, data: {} } as unknown as ActivatedRouteSnapshot;
    }
    function stubNarrow(narrow: boolean) {
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: narrow && q === NARROW_QUERY }));
    }

    it('手機上登入 → 試聽申請：跳過換頁 VT（殼層自己滑）', () => {
      stubNarrow(true);
      const t = info(inShell('login'), inShell('trial'));
      run(t.info);
      expect(t.transition.skipTransition).toHaveBeenCalled();
      expect(document.documentElement.hasAttribute(ROUTE_DIR_ATTR)).toBe(false);
    });

    it('桌機上同樣換頁：照常走 VT（白面內容同層淡入）', () => {
      stubNarrow(false);
      const t = info(inShell('login'), inShell('trial'));
      run(t.info);
      expect(t.transition.skipTransition).not.toHaveBeenCalled();
      expect(document.documentElement.getAttribute(ROUTE_DIR_ATTR)).toBe('lateral');
    });

    it('手機上從公開頁換到後台：只有一邊在殼層裡，照常走 VT', () => {
      stubNarrow(true);
      const t = info(inShell('login'), snap(['admin'], ['students']));
      run(t.info);
      expect(t.transition.skipTransition).not.toHaveBeenCalled();
    });
  });

  // #3189：手機內容區左右滑切到底部列鄰居 —— 段數一樣，方向由那次導航的 extras.info 帶來
  describe('滑動切分頁的方向', () => {
    it('extras.info 帶 next：寫 next（不是段數算出來的 lateral）', () => {
      stubReducedMotion(false);
      const t = info(snap(['admin'], ['dashboard']), snap(['admin'], ['students']));
      run(t.info, { [SWIPE_DIR_INFO]: 'next' });
      expect(document.documentElement.getAttribute(ROUTE_DIR_ATTR)).toBe('next');
    });

    it('extras.info 帶 prev：寫 prev', () => {
      stubReducedMotion(false);
      const t = info(snap(['admin'], ['students']), snap(['admin'], ['dashboard']));
      run(t.info, { [SWIPE_DIR_INFO]: 'prev' });
      expect(document.documentElement.getAttribute(ROUTE_DIR_ATTR)).toBe('prev');
    });

    it('extras.info 缺席或不是滑動方向：照段數算', () => {
      stubReducedMotion(false);
      const deeper = info(snap(['admin'], ['students']), snap(['admin'], ['students'], ['1']));
      run(deeper.info, undefined);
      expect(document.documentElement.getAttribute(ROUTE_DIR_ATTR)).toBe('forward');
      const odd = info(snap(['admin'], ['dashboard']), snap(['admin'], ['students']));
      run(odd.info, { [SWIPE_DIR_INFO]: 'sideways' });
      expect(document.documentElement.getAttribute(ROUTE_DIR_ATTR)).toBe('lateral');
    });

    it('被搶的導航不殘留方向：滑動那次之後，下一次沒帶 info 的導航照段數', () => {
      stubReducedMotion(false);
      const swipe = info(snap(['admin'], ['dashboard']), snap(['admin'], ['students']));
      run(swipe.info, { [SWIPE_DIR_INFO]: 'next' });
      const tap = info(snap(['admin'], ['students']), snap(['admin'], ['sessions']));
      run(tap.info, undefined);
      expect(document.documentElement.getAttribute(ROUTE_DIR_ATTR)).toBe('lateral');
    });

    // #3192：跟手預覽已經把新頁滑到定位才導航，再疊 VT 會抖
    it('info 帶 TAB_PAGER_INFO：跳過這次換頁 VT、不寫方向', () => {
      stubReducedMotion(false);
      const t = info(snap(['admin'], ['dashboard']), snap(['admin'], ['students']));
      run(t.info, { [SWIPE_DIR_INFO]: 'next', [TAB_PAGER_INFO]: true });
      expect(t.transition.skipTransition).toHaveBeenCalled();
      expect(document.documentElement.hasAttribute(ROUTE_DIR_ATTR)).toBe(false);
    });

    it('info 帶 ROLE_LAUNCH_INFO（選完身分的蓋板在播，#3562）：跳過、不寫方向', () => {
      stubReducedMotion(false);
      const t = info(snap(['select-role']), snap(['admin'], ['dashboard']));
      run(t.info, { [ROLE_LAUNCH_INFO]: true });
      expect(t.transition.skipTransition).toHaveBeenCalled();
      expect(document.documentElement.hasAttribute(ROUTE_DIR_ATTR)).toBe(false);
    });

    // #3664：從通知點進來，首頁會在蓋板還在時自己再導一次（拿掉 ?child=），那次沒有帶記號
    it('選完身分的蓋板還蓋著（app-root 是 inert）：沒帶記號也跳過、不寫方向', () => {
      stubReducedMotion(false);
      const app = document.body.appendChild(document.createElement('app-root'));
      app.toggleAttribute('inert', true);
      const t = info(snap(['parent'], ['dashboard']), snap(['parent'], ['schedule']));
      run(t.info);
      app.remove();
      expect(t.transition.skipTransition).toHaveBeenCalled();
      expect(document.documentElement.hasAttribute(ROUTE_DIR_ATTR)).toBe(false);
    });

    it('減少動態：帶了方向也跳過、不寫', () => {
      stubReducedMotion(true);
      const t = info(snap(['admin'], ['dashboard']), snap(['admin'], ['students']));
      run(t.info, { [SWIPE_DIR_INFO]: 'next' });
      expect(t.transition.skipTransition).toHaveBeenCalled();
      expect(document.documentElement.hasAttribute(ROUTE_DIR_ATTR)).toBe(false);
    });
  });
});
