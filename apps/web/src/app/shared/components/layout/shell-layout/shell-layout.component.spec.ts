import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Component, ElementRef, afterNextRender, inject, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, RouterOutlet, provideRouter, type NavigationExtras } from '@angular/router';
import { By } from '@angular/platform-browser';
import { LIST_RETURN, ListReturnService } from '@core/list-return.service';
import { TabSwipeDirective } from '@shared/directives/tab-swipe.directive';
import { providePrimeNG } from 'primeng/config';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { Subject, of } from 'rxjs';

import { AuthService, type UserRole } from '@core/auth.service';
import { AppVersionService } from '@core/app-version.service';
import { InboxBadgeService } from '@core/inbox-badge.service';
import { NavigationService } from '@core/navigation.service';
import { SetupProgressService } from '@core/setup-progress.service';
import { CampusContextService } from '@core/campus-context.service';
import { ChildScopeService } from '@core/child-scope.service';
import { ShellLayoutComponent } from './shell-layout.component';
import { HANDHELD_QUERY } from '@shared/utils/handheld.util';
import { ParentIdentityDialogComponent } from './parent-identity-dialog/parent-identity-dialog.component';

/** shell-layout 底下的 InheritSizeDirective 需要它；jsdom 沒有（專案既有慣例是各 spec 自備） */
class MockResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

@Component({ selector: 'blank-page', template: '' })
class BlankPage {}

@Component({ selector: 'nested-page', imports: [RouterOutlet], template: '<router-outlet />' })
class NestedPage {}

/** 帶錨點的頁：畫好之後自己把 main 捲到那一段 */
@Component({ selector: 'linked-page', template: '' })
class LinkedPage {
  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef);
    afterNextRender(() => (host.nativeElement.closest('main')!.scrollTop = 250));
  }
}

function stubAuth(roles: UserRole[], activeRole: UserRole | null) {
  return {
    roles: signal<UserRole[]>(roles),
    activeRole: signal<UserRole | null>(activeRole),
    profile: signal({ id: 'u1', display_name: '王主任', branch_id: null }),
    user: signal({ id: 'u1', email: 'a@example.com' }),
    permissions: signal<string[]>(['*']),
    hasPermission: () => true,
    navigateToRoleShell: vi.fn().mockResolvedValue(true),
    signOutEverywhere: vi.fn(async () => true),
    signOut: vi.fn(async () => undefined), // 真的是 async（#2542 起元件會接它的 rejection）
    linkedProviders: vi.fn(async (): Promise<string[] | null> => []),
    parentHasChildren: vi.fn(async (): Promise<boolean | null> => false),
    closeParentIdentity: vi.fn(async () => undefined),
    orgName: signal<string | null>('晨曦文理補習班'),
  };
}

const item = (label: string, route: string) => ({
  label,
  route,
  icon: 'pi-x',
});

/** 管理端「更多」四段的替身；預設空（老師、家長那種），四段的測試自己塞 */
let stubGroups: { label: string; items: ReturnType<typeof item>[] }[] = [];
/** 最近去過的替身 */
let stubRecent: ReturnType<typeof item>[] = [];
const recordVisit = vi.fn();
/** 建置進度：殼在切到管理員時讀一次（「更多」要不要列「開始使用」） */
let stubSetupComplete: boolean | null = null;
const setupGet = vi.fn(() => of({ steps: [], complete: false }));
afterEach(() => {
  stubSetupComplete = null;
  setupGet.mockClear();
  stubGroups = [];
  stubRecent = [];
  recordVisit.mockReset();
});

async function setup(
  roles: UserRole[],
  activeRole: UserRole | null,
  more = true,
  bell: { route?: string | null; unread?: number } = {},
) {
  const auth = stubAuth(roles, activeRole);
  const moreGroups =
    stubGroups.length > 0
      ? stubGroups
      : more
        ? [{ label: '課務管理', items: [item('課務異動', '/admin/changes')] }]
        : [];
  const bellRoute = bell.route === undefined ? `/${activeRole}/notifications` : bell.route;
  const badge = {
    unread: signal(bell.unread ?? 0),
    hasInbox: signal(activeRole === 'teacher' || activeRole === 'parent'),
  };
  TestBed.configureTestingModule({
    imports: [ShellLayoutComponent],
    providers: [
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      providePrimeNG({}),
      { provide: AuthService, useValue: auth },
      {
        provide: NavigationService,
        useValue: {
          topItems: signal([item('儀表板', '/admin/dashboard'), item('學生', '/admin/students')]),
          // 管理員的「更多」是六群（擁有者 12-11）；stubGroups 有給就用它
          moreGroups: signal(moreGroups),
          // 手機底部列與抽屜（擁有者 12-12）：替身底部列兩頁＋通知那格；抽屜跟「更多」同一份
          bottomItems: signal([
            item('儀表板', '/admin/dashboard'),
            item('學生', '/admin/students'),
            ...(bellRoute ? [item('通知', bellRoute)] : []),
          ]),
          drawerGroups: signal(moreGroups),
          recent: signal(stubRecent),
          recordVisit,
          homeRoute: signal('/admin/dashboard'),
          notificationsRoute: signal(bellRoute),
        },
      },
      { provide: InboxBadgeService, useValue: badge },
      {
        provide: SetupProgressService,
        useValue: { get: setupGet, complete: signal(stubSetupComplete) },
      },
      MessageService,
    ],
  });
  const fixture = TestBed.createComponent(ShellLayoutComponent);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const messages = TestBed.inject(MessageService);
  return { fixture, auth, badge, messages, el: fixture.nativeElement as HTMLElement };
}

const switchItems = (el: HTMLElement) =>
  Array.from(el.querySelectorAll<HTMLButtonElement>('[role="group"] button'));

describe('ShellLayoutComponent —— A6 頂欄', () => {
  let originalResizeObserver: typeof globalThis.ResizeObserver | undefined;

  beforeEach(() => {
    originalResizeObserver = globalThis.ResizeObserver;
    (globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver =
      MockResizeObserver as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    (globalThis as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver =
      originalResizeObserver;
  });

  it.each([
    ['Asia/Taipei', false],
    ['Asia/Tokyo', true],
    ['America/Los_Angeles', true],
  ])('裝置時區 %s：「時間都是台灣時間」出現＝%s（R34，#3371）', async (timeZone, shown) => {
    const real = Intl.DateTimeFormat.prototype.resolvedOptions;
    const spy = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockImplementation(function (this: Intl.DateTimeFormat) {
        return { ...real.call(this), timeZone };
      });
    const { el } = await setup(['admin'], 'admin');
    spy.mockRestore();
    expect(el.textContent!.includes('時間都是台灣時間')).toBe(shown);
  });

  describe('頭像圓章取字（A6）', () => {
    const initialFor = async (displayName: string, email = 'a@example.com') => {
      const { auth, fixture, el } = await setup(['admin'], 'admin');
      auth.profile.set({ id: 'u1', display_name: displayName, branch_id: null });
      auth.user.set({ id: 'u1', email });
      fixture.detectChanges();
      return el.querySelector('button[popovertarget="shell-account"] span[aria-hidden="true"]')
        ?.textContent;
    };

    it('中文名取第一個字', async () => expect(await initialFor('王主任')).toBe('王'));
    it('英文名大寫', async () => expect(await initialFor('alice')).toBe('A'));
    it('前後空白不算', async () => expect(await initialFor('  bob  ')).toBe('B'));
    it('沒有名字就用 email 第一個字', async () => expect(await initialFor('')).toBe('A'));
    it('名字與 email 都空 → ?', async () => expect(await initialFor('', '')).toBe('?'));
    it('代理對（𠮷）不被拆半', async () => expect(await initialFor('𠮷野')).toBe('𠮷'));
  });

  // #2293：有行動欄時的內容留白讀 tailwind.css 的 --tray-clearance（欄高＋safe-area），
  // 跟手機行動欄同一組 token（#3076 起欄貼底、沒有離底間距）；不再手寫 92px。jsdom 不跑 Tailwind，斷言 class 是意圖
  it('手機有托盤時，內容底部留白讀 --tray-clearance', async () => {
    const { el } = await setup(['admin'], 'admin');
    const content = el.querySelector('.shell-content')!;
    expect(content.className).toContain('has-[.page-actions\\_\\_dock]:pb-(--tray-clearance)');
    expect(content.className).not.toContain('92px');
  });

  // #2735：只寫 overflow-y-auto 時 x 被算成 auto，一列撐破就讓整片內容橫捲（手機實機：課表週條）
  it('內容區不准橫向捲（overflow-x-hidden 與 overflow-y-auto 同在）', async () => {
    const { el } = await setup(['admin'], 'admin');
    const content = el.querySelector('.shell-content')!;
    expect(content.classList).toContain('overflow-x-hidden');
    expect(content.classList).toContain('overflow-y-auto');
  });

  it('頂欄列出 topItems，字標連到第一項（角色首頁）', async () => {
    const { el } = await setup(['admin'], 'admin');
    const nav = el.querySelector('header nav[aria-label="主要導覽"]')!;

    expect(Array.from(nav.querySelectorAll('a')).map((a) => a.textContent?.trim())).toEqual([
      '儀表板',
      '學生',
    ]);
    expect(el.querySelector('header a')?.getAttribute('href')).toBe('/admin/dashboard');
  });

  it('有「更多」分組才出「更多」鈕，鈕指向同一個 popover', async () => {
    const withMore = await setup(['admin'], 'admin');
    const btn = withMore.el.querySelector('[popovertarget="shell-more"]');

    expect(btn?.textContent).toContain('更多');
    expect(withMore.el.querySelector('#shell-more')?.textContent).toContain('課務異動');

    TestBed.resetTestingModule();
    const none = await setup(['teacher'], 'teacher', false);
    expect(none.el.querySelector('[popovertarget="shell-more"]')).toBeNull();
  });

  describe('管理端：直達四頁＋「更多」六群（擁有者 12-11）', () => {
    const groups = () => [
      {
        label: '學務管理',
        items: [item('到班打卡', '/admin/checkin'), item('學生請假管理', '/admin/leave')],
      },
      { label: '行政財務', items: [item('餐費管理', '/admin/meals')] },
    ];
    const nav = (el: HTMLElement) => el.querySelector('header nav[aria-label="主要導覽"]')!;

    it('桌機頂欄：直達連結＋一顆「更多」；「更多」裡每段有標題、列該段的頁', async () => {
      stubGroups = groups();
      const { el } = await setup(['admin'], 'admin', false);
      expect(
        Array.from(nav(el).querySelectorAll('a, button')).map((e) => e.textContent?.trim()),
      ).toEqual(['儀表板', '學生', '更多']);
      const pop = el.querySelector('#shell-more')!;
      expect(Array.from(pop.querySelectorAll('h3')).map((h) => h.textContent?.trim())).toEqual([
        '學務管理',
        '行政財務',
      ]);
      expect(Array.from(pop.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual([
        '/admin/checkin',
        '/admin/leave',
        '/admin/meals',
      ]);
      // #3048：寫全名，不縮成四字
      expect(Array.from(pop.querySelectorAll('a')).map((a) => a.textContent?.trim())).toEqual([
        '到班打卡',
        '學生請假管理',
        '餐費管理',
      ]);
    });

    it('沒有任何釘選：頂欄沒有常用連結、「更多」沒有圖釘', async () => {
      stubGroups = groups();
      const { el } = await setup(['admin'], 'admin', false);
      expect(el.querySelector('[data-part="pin"], [data-part="pinned"]')).toBeNull();
      expect(el.textContent).not.toContain('常用');
    });

    it('最近去過：「更多」最上面一段（手機同一個面板），照 recent 的順序', async () => {
      stubGroups = groups();
      stubRecent = [item('餐費管理', '/admin/meals'), item('學生請假管理', '/admin/leave')];
      const { el } = await setup(['admin'], 'admin', false);
      const first = el.querySelector('#shell-more h3')!;
      expect(first.textContent?.trim()).toBe('最近去過');
      const hrefs = (sel: string) =>
        Array.from(el.querySelectorAll(sel)).map((a) => a.getAttribute('href'));
      expect(hrefs('#shell-more [data-part="recent"]')).toEqual(['/admin/meals', '/admin/leave']);
      expect(
        Array.from(el.querySelectorAll('#shell-more [data-part="recent"]')).map((a) =>
          a.textContent?.trim(),
        ),
      ).toEqual(['餐費管理', '學生請假管理']);
      expect(el.querySelectorAll('[data-part="recent"]').length).toBe(2);
    });

    it('沒去過「更多」裡的頁：沒有「最近去過」段', async () => {
      stubGroups = groups();
      const { el } = await setup(['admin'], 'admin', false);
      expect(el.querySelector('[aria-label="最近去過"]')).toBeNull();
    });

    it('每次導航交給 nav.recordVisit 記一筆（含查詢字串，判斷在 NavigationService）', async () => {
      stubGroups = groups();
      const { fixture } = await setup(['admin'], 'admin', false);
      const { Router } = await import('@angular/router');
      TestBed.inject(Router).resetConfig([{ path: '**', children: [] }]);
      await TestBed.inject(Router).navigateByUrl('/admin/leave?x=1');
      fixture.detectChanges();
      expect(recordVisit).toHaveBeenLastCalledWith('/admin/leave?x=1');
    });

    // 擁有者 12-12 定案 D：手機頂欄沒有分頁列，導覽在底部列＋☰ 左側抽屜；「更多」面板只剩桌機在用
    it('手機：頂欄分頁列只在桌機出現；「更多」面板仍是一個、內容跟桌機同源', async () => {
      stubGroups = groups();
      const { el } = await setup(['admin'], 'admin', false);
      expect(nav(el).classList).toContain('max-wide:hidden');
      expect(el.querySelectorAll('[popover]#shell-more').length).toBe(1);
      expect(
        Array.from(el.querySelectorAll('#shell-more a')).map((a) => a.getAttribute('href')),
      ).toEqual(groups().flatMap((g) => g.items.map((i) => i.route)));
    });

    it.each([
      ['/admin/meals?status=x', 'true'],
      ['/admin/leave/abc-123', 'true'],
      ['/admin/dashboard', null],
    ])(
      '目前頁 %s：「更多」鈕 aria-current=%s（在「更多」裡含詳情子路徑才標）',
      async (url, want) => {
        stubGroups = groups();
        const { fixture, el } = await setup(['admin'], 'admin', false);
        const { Router } = await import('@angular/router');
        TestBed.inject(Router).resetConfig([{ path: '**', children: [] }]);
        await TestBed.inject(Router).navigateByUrl(url);
        fixture.detectChanges();
        expect(el.querySelector('[popovertarget="shell-more"]')?.getAttribute('aria-current')).toBe(
          want,
        );
      },
    );

    it('建置進度：管理員還不知道時讀一次；已經知道就不讀；老師不讀', async () => {
      await setup(['admin'], 'admin', false);
      expect(setupGet).toHaveBeenCalledTimes(1);
      TestBed.resetTestingModule();
      setupGet.mockClear();
      stubSetupComplete = true;
      await setup(['admin'], 'admin', false);
      expect(setupGet).not.toHaveBeenCalled();
      TestBed.resetTestingModule();
      stubSetupComplete = null;
      await setup(['teacher'], 'teacher', false);
      expect(setupGet).not.toHaveBeenCalled();
    });
  });

  /** #34 的教訓：切個身分不該走一趟 `/select-role`。入口在帳戶浮層的身分膠囊，就地切換（擁有者 12-12 提案） */
  describe('身分膠囊', () => {
    const chipText = (el: HTMLElement) =>
      switchItems(el).map((b) => b.textContent?.replace(/\s+/g, ' ').trim());
    const pressed = (el: HTMLElement) => switchItems(el).map((b) => b.getAttribute('aria-pressed'));
    const where = (el: HTMLElement) =>
      el
        .querySelector('[data-testid="shell-account-where"]')!
        .textContent!.replace(/\s+/g, ' ')
        .trim();

    it('多重身分：一排膠囊（固定順序：管理員、老師、家長），目前的 aria-pressed=true；第二行「現在是 〔身分〕」', async () => {
      const { el } = await setup(['parent', 'teacher', 'admin'], 'teacher');
      expect(el.querySelector('[role="group"]')!.getAttribute('aria-label')).toBe('切換身分');
      expect(chipText(el)).toEqual(['管理員', '任課老師', '家長']);
      expect(pressed(el)).toEqual(['false', 'true', 'false']);
      expect(where(el)).toBe('現在是 任課老師');
    });

    it('點別的就切（交給 auth.navigateToRoleShell），成功 toast「已切換到 〈身分〉」', async () => {
      const { el, auth, messages } = await setup(['admin', 'teacher', 'parent'], 'admin');
      const add = vi.spyOn(messages, 'add');
      switchItems(el)
        .find((b) => b.textContent?.includes('家長'))!
        .click();
      await vi.waitFor(() => expect(add).toHaveBeenCalled());
      expect(auth.navigateToRoleShell).toHaveBeenCalledWith('parent');
      expect(add).toHaveBeenCalledWith({ severity: 'success', summary: '已切換到 家長' });
    });

    it('導航沒成功（被 guard 擋下／取消）：不提示', async () => {
      const { el, auth, messages } = await setup(['admin', 'teacher'], 'admin');
      auth.navigateToRoleShell.mockResolvedValue(false);
      const add = vi.spyOn(messages, 'add');
      switchItems(el)
        .find((b) => b.textContent?.includes('任課老師'))!
        .click();
      await Promise.resolve();
      await Promise.resolve();
      expect(auth.navigateToRoleShell).toHaveBeenCalledWith('teacher');
      expect(add).not.toHaveBeenCalled();
    });

    it('切到家長身分：孩子清單重讀；切到別的身分不動', async () => {
      const { el } = await setup(['admin', 'teacher', 'parent'], 'admin');
      const reset = vi.spyOn(TestBed.inject(ChildScopeService), 'reset');
      const pick = (label: string) =>
        switchItems(el)
          .find((b) => b.textContent?.includes(label))!
          .click();
      pick('任課老師');
      expect(reset).not.toHaveBeenCalled();
      pick('家長');
      expect(reset).toHaveBeenCalledTimes(1);
    });

    it('點目前的身分：不切也不提示（不用 disabled，報讀器才聽得到「目前是哪個」）', async () => {
      const { el, auth, messages } = await setup(['admin', 'teacher'], 'admin');
      const add = vi.spyOn(messages, 'add');
      const current = switchItems(el).find((b) => b.getAttribute('aria-pressed') === 'true')!;
      expect(current.disabled).toBe(false);
      current.click();
      await Promise.resolve();
      expect(auth.navigateToRoleShell).not.toHaveBeenCalled();
      expect(add).not.toHaveBeenCalled();
    });

    it('只有一個身分、也開不了家長身分（純家長）：整排不出；第二行不寫「現在是」，寫孩子數', async () => {
      const { el, fixture } = await setup(['parent'], 'parent');
      expect(el.querySelector('[role="group"]')).toBeNull();
      expect(where(el)).toBe('家長');
      const scope = TestBed.inject(ChildScopeService) as unknown as {
        _children: { set: (v: unknown[]) => void };
      };
      scope._children.set([{ id: 'k1' }, { id: 'k2' }]);
      fixture.detectChanges();
      expect(where(el)).toBe('家長 · 2 個孩子');
    });

    it('管理員／老師第二行帶目前分校', async () => {
      TestBed.overrideProvider(CampusContextService, {
        useValue: {
          inUse: signal(false),
          allowAll: signal(false),
          campuses: signal([]),
          id: signal('c1'),
          name: signal('景美分校'),
          select: vi.fn(),
          use: vi.fn(),
        },
      });
      const { el } = await setup(['admin', 'teacher'], 'admin');
      expect(where(el)).toBe('現在是 管理員 · 景美分校');
    });
  });

  describe('開啟家長身分：虛線「＋ 家長」膠囊（計畫席 12-05 流程）', () => {
    const addChip = (el: HTMLElement) =>
      el.querySelector<HTMLButtonElement>('[data-testid="shell-open-parent-identity"]');

    it('只有老師身分、還不是家長：膠囊排是「任課老師」＋「＋ 家長」，第二行不寫「現在是」', async () => {
      const { el } = await setup(['teacher'], 'teacher');
      expect(switchItems(el).map((b) => b.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
        '任課老師',
        '＋ 家長',
      ]);
      expect(addChip(el)!.hasAttribute('aria-pressed')).toBe(false);
      expect(el.querySelector('[data-testid="shell-account-where"]')!.textContent).not.toContain(
        '現在是',
      );
    });

    it('管理員也有；已是家長的人沒有', async () => {
      expect(addChip((await setup(['admin'], 'admin')).el)).not.toBeNull();
      TestBed.resetTestingModule();
      expect(addChip((await setup(['admin', 'parent'], 'admin')).el)).toBeNull();
    });

    it('按下去開「開啟家長身分」對話框；對話框回「去個人設定」就到個人設定頁的帳號段', async () => {
      const { el, fixture } = await setup(['admin'], 'admin');
      const dialog = fixture.debugElement.injector.get(DialogService);
      const closed = new Subject<unknown>();
      const open = vi.spyOn(dialog, 'open').mockReturnValue({ onClose: closed } as never);
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

      addChip(el)!.click();
      expect(open.mock.calls[0]![0]).toBe(ParentIdentityDialogComponent);
      closed.next('settings');
      expect(open).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledWith(['/admin/me'], { fragment: 'account' });
    });
  });

  describe('項目與底部列', () => {
    afterEach(() => vi.unstubAllGlobals());
    const items = (el: HTMLElement) =>
      Array.from(el.querySelectorAll<HTMLButtonElement>('#shell-account button')).filter(
        (b) => !b.closest('[role="group"]'),
      );
    const label = (b: HTMLButtonElement) => b.textContent!.replace(/\s+/g, ' ').trim();
    async function openMenu(t: Awaited<ReturnType<typeof setup>>) {
      // 打開會走 anchor() 定位，它讀 matchMedia；jsdom 沒有（#3030 CI 的 unhandled error）
      vi.stubGlobal('matchMedia', () => ({ matches: false }));
      const pop = t.el.querySelector('#shell-account')!;
      const e = new Event('toggle') as Event & { newState: string };
      e.newState = 'open';
      pop.dispatchEvent(e);
      await t.fixture.whenStable();
      t.fixture.detectChanges();
    }

    it('項目是 個人設定（右側寫那頁有什麼）、登入方式、登出；底部是「登出所有裝置」；沒有「帳號設定」', async () => {
      const { el } = await setup(['admin', 'teacher'], 'admin');
      expect(items(el).map(label)).toEqual(['個人設定 帳號', '登入方式', '登出', '登出所有裝置']);
      expect(el.querySelector('#shell-account')!.textContent).not.toContain('帳號設定');
    });

    describe('關閉家長身分（#3278）', () => {
      const closeBtn = (el: HTMLElement) =>
        el.querySelector<HTMLButtonElement>('[data-testid="shell-close-parent-identity"]');

      it('教職員兼家長才有；純家長、還不是家長的人沒有', async () => {
        for (const [roles, shown] of [
          [['admin', 'parent'], true],
          [['teacher', 'parent'], true],
          [['parent'], false],
          [['admin', 'teacher'], false],
        ] as [UserRole[], boolean][]) {
          expect(closeBtn((await setup(roles, roles[0]!)).el) !== null).toBe(shown);
          TestBed.resetTestingModule();
        }
      });

      it('有掛孩子：看得到、按不動，寫「有掛孩子，請找櫃台處理」；每次打開都重讀', async () => {
        const t = await setup(['admin', 'parent'], 'admin');
        t.auth.parentHasChildren.mockResolvedValue(true);
        await openMenu(t);
        expect(closeBtn(t.el)!.disabled).toBe(true);
        expect(label(closeBtn(t.el)!)).toBe('關閉家長身分 有掛孩子，請找櫃台處理');

        t.auth.parentHasChildren.mockResolvedValue(false);
        await openMenu(t);
        expect(closeBtn(t.el)!.disabled).toBe(false);
        expect(label(closeBtn(t.el)!)).toBe('關閉家長身分');
      });

      it('沒掛孩子：按下去關閉並提示可以再開；人在管理端就留在原地', async () => {
        const t = await setup(['admin', 'parent'], 'admin');
        const add = vi.spyOn(t.messages, 'add');
        await openMenu(t);
        closeBtn(t.el)!.click();
        await t.fixture.whenStable();
        expect(t.auth.closeParentIdentity).toHaveBeenCalledTimes(1);
        expect(add).toHaveBeenCalledWith({
          severity: 'success',
          summary: '家長身分已關閉',
          detail: '之後可以從同一個選單再開',
        });
        expect(t.auth.navigateToRoleShell).not.toHaveBeenCalled();
      });

      it('人在家長端關閉：換到剩下的身分', async () => {
        const t = await setup(['teacher', 'parent'], 'parent');
        t.auth.closeParentIdentity.mockImplementation(async () => {
          t.auth.roles.set(['teacher']);
          return undefined;
        });
        await openMenu(t);
        closeBtn(t.el)!.click();
        await t.fixture.whenStable();
        expect(t.auth.navigateToRoleShell).toHaveBeenCalledWith('teacher');
      });

      it('伺服器擋下（剛好被掛上孩子）：說出伺服器給的理由，不換身分', async () => {
        const t = await setup(['teacher', 'parent'], 'parent');
        const add = vi.spyOn(t.messages, 'add');
        t.auth.closeParentIdentity.mockRejectedValue(
          new HttpErrorResponse({ status: 403, error: { error: '有掛孩子，請找櫃台處理' } }),
        );
        await openMenu(t);
        closeBtn(t.el)!.click();
        await t.fixture.whenStable();
        expect(add).toHaveBeenCalledWith({
          severity: 'error',
          summary: '家長身分沒有關閉',
          detail: '有掛孩子，請找櫃台處理',
        });
        expect(t.auth.navigateToRoleShell).not.toHaveBeenCalled();
      });
    });

    // #3033：慣用手只在觸控裝置有，桌機不寫
    it('家長的「個人設定」右側寫「通知」；觸控裝置多「慣用手」', async () => {
      expect(label(items((await setup(['parent'], 'parent')).el)[0])).toBe('個人設定 通知');
      TestBed.resetTestingModule();
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === HANDHELD_QUERY }));
      expect(label(items((await setup(['parent'], 'parent')).el)[0])).toBe('個人設定 慣用手、通知');
      TestBed.resetTestingModule();
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === HANDHELD_QUERY }));
      expect(label(items((await setup(['admin'], 'admin')).el)[0])).toBe('個人設定 帳號、慣用手');
    });

    it('打開選單才讀綁定狀態：沒綁寫「還沒綁 LINE」、綁了寫「LINE 已綁定」；點了到個人設定的登入方式段', async () => {
      const t = await setup(['admin'], 'admin');
      expect(t.auth.linkedProviders).not.toHaveBeenCalled();
      await openMenu(t);
      expect(t.el.querySelector('[data-testid="shell-login-hint"]')!.textContent!.trim()).toBe(
        '還沒綁 LINE',
      );
      TestBed.resetTestingModule();

      const linked = await setup(['admin'], 'admin');
      linked.auth.linkedProviders.mockResolvedValue(['line']);
      await openMenu(linked);
      expect(linked.el.querySelector('[data-testid="shell-login-hint"]')!.textContent!.trim()).toBe(
        'LINE 已綁定',
      );
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      items(linked.el)
        .find((b) => b.textContent?.includes('登入方式'))!
        .click();
      expect(navigate).toHaveBeenCalledWith(['/admin/me'], { fragment: 'login' });
    });

    it('讀不到綁定狀態：右側不寫（不猜）', async () => {
      const t = await setup(['admin'], 'admin');
      t.auth.linkedProviders.mockResolvedValue(null);
      await openMenu(t);
      expect(t.el.querySelector('[data-testid="shell-login-hint"]')).toBeNull();
    });

    it.each(['admin', 'teacher', 'parent'] as const)(
      '底部左邊是機構名（/api/me 帶的，%s 也有）',
      async (role) => {
        const { el } = await setup([role], role);
        expect(el.querySelector('[data-testid="shell-org-name"]')!.textContent!.trim()).toBe(
          '晨曦文理補習班',
        );
      },
    );
  });

  it.each([
    ['admin', '/admin/me'],
    ['teacher', '/teacher/me'],
    ['parent', '/parent/me'],
  ] as const)('「個人設定」：%s 到 %s（取代原本的帳號設定對話框）', async (role, path) => {
    const { el, fixture } = await setup([role], role);
    const open = vi.spyOn(fixture.debugElement.injector.get(DialogService), 'open');
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const item = Array.from(el.querySelectorAll<HTMLButtonElement>('#shell-account button')).find(
      (b) => b.textContent?.includes('個人設定'),
    )!;
    item.click();
    expect(navigate).toHaveBeenCalledWith([path], {});
    expect(open).not.toHaveBeenCalled();
  });

  it('帳戶鈕的無障礙名稱講出人與目前身分', async () => {
    const { el } = await setup(['admin', 'teacher'], 'admin');

    expect(el.querySelector('[popovertarget="shell-account"]')?.getAttribute('aria-label')).toBe(
      '帳戶：王主任，目前身分 管理員',
    );
  });

  it('登出交給 auth.signOut', async () => {
    const { el, auth } = await setup(['admin'], 'admin');
    const btn = Array.from(el.querySelectorAll<HTMLButtonElement>('#shell-account button')).find(
      (b) => b.textContent?.includes('登出'),
    );

    btn!.click();
    expect(auth.signOut).toHaveBeenCalled();
  });

  // #3192：outlet 收進快取／接回時，殼記與還原 main 的捲動、呼叫頁面鉤子、收掉跟手預覽層
  describe('底部列分頁常駐的接線', () => {
    async function wired() {
      const ctx = await setup(['admin'], 'admin');
      const outlet = ctx.fixture.debugElement
        .query(By.directive(RouterOutlet))
        .injector.get(RouterOutlet);
      const settle = vi.spyOn(
        ctx.fixture.debugElement
          .query(By.directive(TabSwipeDirective))
          .injector.get(TabSwipeDirective),
        'settle',
      );
      return { ...ctx, outlet, settle };
    }

    it('(detach)：呼叫 onTabPause', async () => {
      const { outlet } = await wired();
      const page = { onTabPause: vi.fn(), onTabResume: vi.fn() };
      outlet.detachEvents.emit(page);
      expect(page.onTabPause).toHaveBeenCalledTimes(1);
      expect(page.onTabResume).not.toHaveBeenCalled();
    });

    it('(attach)：收掉預覽層、呼叫 onTabResume 一次', async () => {
      const { outlet, settle } = await wired();
      const page = { onTabResume: vi.fn() };
      outlet.attachEvents.emit(page);
      expect(settle).toHaveBeenCalledTimes(1);
      expect(page.onTabResume).toHaveBeenCalledTimes(1);
    });

    it('(activate)（沒快取、新建）：也收掉預覽層', async () => {
      const { outlet, settle } = await wired();
      outlet.activateEvents.emit({});
      expect(settle).toHaveBeenCalledTimes(1);
    });
  });

  // #3551：網址路徑變了就從最上面；只改 query、# 不動
  describe('換頁從最上面開始', () => {
    async function routed() {
      const ctx = await setup(['admin'], 'admin');
      const router = TestBed.inject(Router);
      router.resetConfig([
        { path: 'admin/dashboard', component: BlankPage },
        { path: 'admin/students', component: BlankPage },
        { path: 'admin/students/:id', component: BlankPage },
        {
          path: 'admin/settings',
          component: NestedPage,
          children: [
            { path: 'general', component: BlankPage },
            { path: 'campuses', component: BlankPage },
          ],
        },
        { path: 'admin/linked', component: LinkedPage },
        { path: 'admin/blocked', component: BlankPage, canActivate: [() => false] },
      ]);
      const main = ctx.el.querySelector<HTMLElement>('main')!;
      const header = ctx.el.querySelector<HTMLElement>('header')!;
      const go = async (url: string, extras?: NavigationExtras) => {
        await router.navigateByUrl(url, extras);
        ctx.fixture.detectChanges();
        await ctx.fixture.whenStable();
      };
      const scrollTo = (top: number) => {
        main.scrollTop = top;
        main.dispatchEvent(new Event('scroll'));
        ctx.fixture.detectChanges();
      };
      return { ...ctx, main, header, go, scrollTo };
    }

    it.each([
      ['換到別頁', '/admin/dashboard', '/admin/students/a'],
      ['同一頁換人（同一個 instance）', '/admin/students/a', '/admin/students/b'],
      ['系統設定裡互換（內層 outlet）', '/admin/settings/general', '/admin/settings/campuses'],
    ])('%s：main 回到最上面', async (_, from, to) => {
      const { main, go, scrollTo } = await routed();
      await go(from);
      scrollTo(400);
      await go(to);
      expect(main.scrollTop).toBe(0);
    });

    it.each([
      ['query', '/admin/students/a?tab=scores'],
      ['#', '/admin/students/a#changes'],
    ])('只改 %s：不動', async (_, to) => {
      const { main, go, scrollTo } = await routed();
      await go('/admin/students/a');
      scrollTo(400);
      await go(to);
      expect(main.scrollTop).toBe(400);
    });

    it('導航被擋下：原頁不動', async () => {
      const { main, go, scrollTo } = await routed();
      await go('/admin/dashboard');
      scrollTo(400);
      await go('/admin/blocked');
      expect(main.scrollTop).toBe(400);
    });

    it('頂欄陰影跟著收掉，不等 scroll 事件', async () => {
      const { header, go, scrollTo } = await routed();
      await go('/admin/dashboard');
      scrollTo(400);
      expect(header.hasAttribute('data-scrolled')).toBe(true);
      await go('/admin/students/a');
      expect(header.hasAttribute('data-scrolled')).toBe(false);
    });

    it('從名單進學生頁、按那頁的返回：接回原位，陰影也在；點選單去就從最上面', async () => {
      const { main, header, go, scrollTo } = await routed();
      await go('/admin/students');
      scrollTo(400);
      await go('/admin/students/a');
      expect(main.scrollTop).toBe(0);
      await go('/admin/students', { info: LIST_RETURN });
      expect(main.scrollTop).toBe(400);
      expect(header.hasAttribute('data-scrolled')).toBe(true);

      await go('/admin/students/a');
      await go('/admin/students');
      expect(main.scrollTop).toBe(0);
    });

    it('外框重建（登出、換身分）：忘掉名單上次的位置', async () => {
      const { main, go, scrollTo } = await routed();
      await go('/admin/students');
      scrollTo(400);
      await go('/admin/students/a');
      TestBed.createComponent(ShellLayoutComponent);
      await go('/admin/students', { info: LIST_RETURN });
      expect(main.scrollTop).toBe(0);
    });

    it('從最上面開始的那次沒捲就離開：記的是最上面，不是更早的位置', async () => {
      const { main, go, scrollTo } = await routed();
      await go('/admin/students');
      scrollTo(400);
      await go('/admin/students/a');
      await go('/admin/students');
      await go('/admin/students/a');
      await go('/admin/students', { info: LIST_RETURN });
      expect(main.scrollTop).toBe(0);
    });

    it('連結指定的位置不被蓋掉：新頁畫好後自己捲的留著', async () => {
      const { main, go, scrollTo } = await routed();
      await go('/admin/dashboard');
      scrollTo(400);
      await go('/admin/linked');
      expect(main.scrollTop).toBe(250);
    });
  });

  // #3552：頁面還能往下捲的箭頭。換頁時先藏，停穩才判斷
  describe('往下捲的箭頭', () => {
    const PAGE = 'app-scroll-hint[data-part="page-scroll-hint"]';
    let seen: Map<Element, (visible: boolean) => void>;
    beforeEach(() => {
      seen = new Map();
      vi.stubGlobal(
        'IntersectionObserver',
        class {
          constructor(cb: IntersectionObserverCallback, init: IntersectionObserverInit) {
            seen.set(init.root as Element, (isIntersecting) =>
              cb([{ isIntersecting } as IntersectionObserverEntry], this as never),
            );
          }
          observe = vi.fn();
          disconnect = vi.fn();
        },
      );
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    async function withArrow() {
      const ctx = await setup(['admin'], 'admin');
      const router = TestBed.inject(Router);
      let release!: (ok: boolean) => void;
      router.resetConfig([
        { path: 'admin/dashboard', component: BlankPage },
        { path: 'admin/students', component: BlankPage },
        {
          path: 'admin/slow',
          component: BlankPage,
          canActivate: [() => new Promise<boolean>((r) => (release = r))],
        },
      ]);
      await router.navigateByUrl('/admin/dashboard');
      await new Promise((r) => setTimeout(r, 320));
      const main = ctx.el.querySelector<HTMLElement>('main')!;
      seen.get(main)!(false);
      ctx.fixture.detectChanges();
      const arrow = () => {
        ctx.fixture.detectChanges();
        return !!ctx.el.querySelector(`${PAGE} .scroll-hint__arrow`);
      };
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      return { ...ctx, router, main, arrow, wait, release: (ok: boolean) => release(ok) };
    }

    it('看的是 main 與手機側邊選單會捲的那塊', async () => {
      const { el, main, arrow } = await withArrow();
      const drawer = el.querySelector('[data-part="drawer-scroll"]')!;
      expect([...seen.keys()]).toEqual([main, drawer]);
      expect(arrow()).toBe(true);
    });

    it('換到別頁：一開始就藏，換完停 300ms 才出現', async () => {
      const { router, arrow, wait, release } = await withArrow();
      const done = router.navigateByUrl('/admin/slow');
      await wait(0);
      expect(arrow()).toBe(false);
      release(true);
      await done;
      expect(arrow()).toBe(false);
      await wait(150);
      expect(arrow()).toBe(false);
      await wait(200);
      expect(arrow()).toBe(true);
    });

    it('導航被擋下：恢復', async () => {
      const { router, arrow, wait, release } = await withArrow();
      const done = router.navigateByUrl('/admin/slow');
      await wait(0);
      release(false);
      await done;
      await wait(320);
      expect(arrow()).toBe(true);
    });

    it('只改篩選（query）：不藏', async () => {
      const { router, arrow } = await withArrow();
      await router.navigateByUrl('/admin/dashboard?due=overdue');
      expect(arrow()).toBe(true);
    });

    it('返回名單、還在等資料捲回原位：先不出現', async () => {
      const { main, arrow } = await withArrow();
      const lists = TestBed.inject(ListReturnService);
      lists.apply(main, 400);
      expect(arrow()).toBe(false);
      lists.finish();
      expect(arrow()).toBe(true);
    });
  });

  describe('登出所有裝置', () => {
    const open = async (accept: boolean, revoked = true) => {
      const t = await setup(['admin'], 'admin');
      t.auth.signOutEverywhere.mockResolvedValue(revoked);
      const dlg = t.fixture.debugElement.injector.get(DialogService);
      const onClose = new Subject<boolean>();
      const spy = vi.spyOn(dlg, 'open').mockReturnValue({ onClose } as never);
      const btn = Array.from(
        t.el.querySelectorAll<HTMLButtonElement>('#shell-account button'),
      ).find((b) => b.textContent?.includes('登出所有裝置'));
      return { ...t, btn, spy, answer: () => onClose.next(accept) };
    };

    it('選單有這一項，點了先問、還不登出', async () => {
      const { btn, spy, auth } = await open(true);
      expect(btn).toBeTruthy();
      btn!.click();
      expect(JSON.stringify(spy.mock.calls[0][1])).toContain(
        '其他手機、電腦上的登入會在 5 分鐘內失效',
      );
      expect(auth.signOutEverywhere).not.toHaveBeenCalled();
    });

    it('確認後才登出所有裝置', async () => {
      const t = await open(true);
      t.btn!.click();
      t.answer();
      expect(t.auth.signOutEverywhere).toHaveBeenCalled();
    });

    it('取消就不動', async () => {
      const t = await open(false);
      t.btn!.click();
      t.answer();
      expect(t.auth.signOutEverywhere).not.toHaveBeenCalled();
    });

    it('全部登出成功：跳成功提示、不跳警告，講明其他裝置最晚 5 分鐘失效', async () => {
      const { btn, answer, messages } = await open(true, true);
      const add = vi.spyOn(messages, 'add');
      btn!.click();
      answer();
      await new Promise((r) => setTimeout(r));
      expect(add).toHaveBeenCalledTimes(1);
      expect(add).toHaveBeenCalledWith({
        severity: 'success',
        summary: '已登出所有裝置，其他裝置最晚 5 分鐘內失效',
      });
    });

    it('其他裝置沒登出成功時跳一句提示', async () => {
      const { btn, answer, messages } = await open(true, false);
      const add = vi.spyOn(messages, 'add');
      btn!.click();
      answer();
      await new Promise((r) => setTimeout(r));
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ summary: expect.stringContaining('只登出了這一台') }),
      );
    });
  });

  it('全站搜尋只給管理員（#1138）：老師、家長的頂欄沒有', async () => {
    const admin = await setup(['admin'], 'admin');
    expect(admin.el.querySelector('app-global-search')).not.toBeNull();
    TestBed.resetTestingModule();
    const teacher = await setup(['teacher'], 'teacher');
    expect(teacher.el.querySelector('app-global-search')).toBeNull();
  });

  describe('頂欄分校（#1138 H2）', () => {
    const ctx = (inUse: boolean, n: number, allowAll = true) => ({
      inUse: signal(inUse),
      allowAll: signal(allowAll),
      campuses: signal(Array.from({ length: n }, (_, i) => ({ id: `c${i}`, name: `分校${i}` }))),
      id: signal<string | null>(null),
      name: signal<string | null>(null),
      select: vi.fn(),
      use: vi.fn(),
    });
    async function withCtx(c: ReturnType<typeof ctx>) {
      TestBed.overrideProvider(CampusContextService, { useValue: c });
      return setup(['admin'], 'admin');
    }

    it('頁面沒接上就不出現（過渡期：不讓頂欄跟頁面說不同的分校）', async () => {
      const { el } = await withCtx(ctx(false, 3));
      expect(el.querySelector('[popovertarget="shell-campus"]')).toBeNull();
    });

    it('日常頁（不允許全部）：選單只有每一間，沒有「全部分校」（#1607）', async () => {
      const c = ctx(true, 2, false);
      c.id.set('c0');
      c.name.set('分校0');
      const { el } = await withCtx(c);
      expect(el.querySelector('[popovertarget="shell-campus"]')?.textContent).toContain('分校0');
      const items = Array.from(
        document.querySelectorAll<HTMLButtonElement>('#shell-campus button'),
      );
      expect(items.map((b) => b.textContent?.trim())).toEqual(['分校0', '分校1']);
    });

    it('報表頁、多間分校：下拉鈕寫「全部分校」，選單有全部＋每一間，點了寫回去', async () => {
      const c = ctx(true, 2);
      const { el } = await withCtx(c);
      expect(el.querySelector('[popovertarget="shell-campus"]')?.textContent).toContain('全部分校');
      const items = Array.from(
        document.querySelectorAll<HTMLButtonElement>('#shell-campus button'),
      );
      expect(items.map((b) => b.textContent?.trim())).toEqual(['全部分校', '分校0', '分校1']);
      items[2].click();
      expect(c.select).toHaveBeenCalledWith('c1');
    });

    it('只管一間：只寫名字、不給點', async () => {
      const { el } = await withCtx(ctx(true, 1));
      expect(el.querySelector('[popovertarget="shell-campus"]')).toBeNull();
      expect(el.textContent).toContain('分校0');
    });
  });

  /**
   * #1314 殼層對齊 A6（用 conformance 工具量，不靠肉眼）。jsdom 沒有版面，量不到尺寸；能量到的是
   * **產生那個尺寸的 class**。基底（手機）≥44px（A27，`constitution-enforcement.md:101`），
   * 桌機照稿縮（`wide:` 覆寫）——兩個 class 都要在，拿掉任一個都紅。
   */
  // #1866（使用者 10-22）：手機頂欄不換行。jsdom 沒有版面，釘的是產生「一列放得下」的 class
  describe('新版本藥丸（#2808 改版）／手機對話框（#3086）', () => {
    it('桌機：藥丸在頂欄 <header> 裡；關了不再出現。手機藏起來（改走對話框）', async () => {
      // 桌機寬度：手機的更新對話框不開，只有藥丸
      vi.stubGlobal('matchMedia', () => ({ matches: true }));
      const { fixture, el } = await setup(['admin'], 'admin');
      expect(el.querySelector('app-update-pill')!.textContent?.trim()).toBe('');
      // 沒新版時元素是空的，靠 empty:hidden 收掉
      expect(el.querySelector('app-update-pill')!.classList).toContain('empty:hidden');
      TestBed.inject(AppVersionService).markStale('main-NEW222.js');
      fixture.detectChanges();
      const pill = el.querySelector('header app-update-pill')!;
      expect(pill.textContent).toContain('有新版本 · 更新');
      // 手機不再是 fixed 浮在底部的膠囊（#3086）
      expect(pill.classList).toContain('max-wide:hidden');
      expect(pill.className).not.toContain('max-wide:fixed');
      expect(el.querySelector('dialog[data-testid="update-dialog"]')!.hasAttribute('open')).toBe(
        false,
      );
      pill.querySelector<HTMLButtonElement>('button[aria-label="關閉"]')!.click();
      fixture.detectChanges();
      expect(el.querySelector('header app-update-pill')!.textContent).not.toContain('有新版本');
      vi.unstubAllGlobals();
    });

    it('殼層掛著手機的更新對話框', async () => {
      const { el } = await setup(['admin'], 'admin');
      expect(
        el.querySelector('app-update-dialog dialog[data-testid="update-dialog"]'),
      ).not.toBeNull();
    });
  });

  describe('手機頂欄一列（#1866）', () => {
    it('工具組在手機的假想寬度是 0（flex: 1 1 0＋min-w-0），所以永遠跟 Logo 排在同一列', async () => {
      const { el } = await setup(['admin'], 'admin');
      const tools = el.querySelector('header .page-wrap > div.ml-auto')!;
      expect(tools.classList).toContain('max-wide:flex-[1_1_0]');
      expect(tools.classList).toContain('max-wide:min-w-0');
    });

    it('Logo 與搜尋鈕不被擠壓（shrink-0）：分校名再長，搜尋鈕也維持 44px（A27）', async () => {
      const { el } = await setup(['admin'], 'admin');
      expect(el.querySelector('header .page-wrap > a')!.classList).toContain('shrink-0');
      expect(el.querySelector('app-global-search')!.classList).toContain('shrink-0');
    });

    // 放不下的寬度由分校名吸收：外層 min-w-0 讓 flex 子項縮得下去，內層 truncate 畫省略號
    const campusCtx = (n: number) => ({
      inUse: signal(true),
      allowAll: signal(true),
      campuses: signal(Array.from({ length: n }, (_, i) => ({ id: `c${i}`, name: `分校${i}` }))),
      id: signal<string | null>(null),
      name: signal<string | null>(null),
      select: vi.fn(),
      use: vi.fn(),
    });

    it('只有一間分校：名字外層 min-w-0、內層 truncate，長名截斷而不撐破頂欄', async () => {
      TestBed.overrideProvider(CampusContextService, { useValue: campusCtx(1) });
      const { el } = await setup(['admin'], 'admin');
      const tools = el.querySelector('header .page-wrap > div.ml-auto')!;
      const outer = Array.from(tools.children).find((c) => c.textContent?.trim() === '分校0')!;
      expect(outer.classList).toContain('min-w-0');
      expect(outer.querySelector(':scope > span')!.classList).toContain('truncate');
    });

    it('多間分校：分校鈕 min-w-0、名字 truncate', async () => {
      TestBed.overrideProvider(CampusContextService, { useValue: campusCtx(2) });
      const { el } = await setup(['admin'], 'admin');
      const btn = el.querySelector('[popovertarget="shell-campus"]')!;
      expect(btn.classList).toContain('min-w-0');
      expect(btn.querySelector(':scope > span')!.classList).toContain('truncate');
    });

    it('未讀徽章從鈴鐺中線偏右往右長，不貼右邊往左長（「99+」不蓋住鈴鐺）', async () => {
      // 角標要有未讀才畫出來；錨點是模板寫死的 class，直接讀模板原文（同 route-lateral-fade.spec 讀 styles.css）
      const tpl = readFileSync(
        resolve(
          process.cwd(),
          'apps/web/src/app/shared/components/layout/shell-layout/shell-layout.component.html',
        ),
        'utf8',
      );
      const badge = /data-part="bell-badge"[\s\S]*?class="([^"]+)"/.exec(tpl)![1]!;
      expect(badge).toContain('left-[calc(50%+3px)]');
      expect(badge).not.toMatch(/\bright-/);
    });

    it('帳戶鈕只留頭像（手機桌機一致，使用者 10-22）：沒有名字、身分字樣與箭頭，aria-label 寫出名字與身分', async () => {
      const { el } = await setup(['admin'], 'admin');
      const acc = el.querySelector('[popovertarget="shell-account"]')!;
      expect(acc.children).toHaveLength(1);
      expect(acc.children[0]!.classList).toContain('rounded-full');
      expect(acc.querySelector('.pi-chevron-down')).toBeNull();
      expect(acc.getAttribute('aria-label')).toMatch(/帳戶：.+，目前身分 管理員/);
    });
  });

  describe('A6 幾何（#1314 殼層）', () => {
    const cls = (e: Element | null) => (e as HTMLElement).className.split(/\s+/);
    const has = (e: Element | null, ...names: string[]) => {
      const c = cls(e);
      for (const n of names) expect(c, n).toContain(n);
    };

    /**
     * 頂欄一列（擁有者 12-12 定案 D）：手機高 48、上下各留 4（圖示觸控區 40），導覽不在頂欄（在底部列）；
     * 桌機一列高 56、導覽在字標後面。工具組仍是最後一個、ml-auto 在組上。
     */
    it('頂欄一列：手機 h-12 py-0.5（控制項 44，R3 觸控下限）、桌機 h-14；導覽手機藏起來、桌機在字標後', async () => {
      const { el } = await setup(['admin'], 'admin');
      const row = el.querySelector('header > div')!;
      has(row, 'flex', 'flex-nowrap', 'items-center', 'h-12', 'py-0.5', 'wide:h-14', 'wide:py-0');
      expect(cls(row)).not.toContain('flex-wrap');
      const nav = el.querySelector('header nav[aria-label="主要導覽"]')!;
      has(nav, 'max-wide:hidden', 'flex');
      const kids = Array.from(row.children);
      expect(kids.indexOf(nav)).toBe(1);
      expect(cls(kids[kids.length - 1])).toContain('ml-auto');
    });

    it('字標：手機 44px 點擊區但只占 22px 版面（負邊距）、桌機 24px 字、高度回到行高；mark 在字前（#2428）', async () => {
      const { el } = await setup(['admin'], 'admin');
      const brand = el.querySelector('header a')!;
      // 桌機不再 wide:block：mark 與字要並排，全程 inline-flex＋gap，高度靠 wide:min-h-0 回到內容高
      has(
        brand,
        'min-h-11',
        'wide:min-h-0',
        'wide:text-[24px]',
        'inline-flex',
        'gap-2',
        'wide:gap-2.5',
      );
      has(brand, 'max-wide:my-[-11px]');
      expect(cls(brand)).not.toContain('wide:block');
      const mark = brand.querySelector('app-brand-mark')!;
      expect(mark).not.toBeNull();
      has(mark, 'h-5', 'wide:h-6');
      expect(brand.textContent?.trim()).toBe('Clessia');
    });

    it('導覽連結（桌機）：框線與 padding 在 <a> 自己（不是內層 span），目前頁 2px 橘線', async () => {
      const { el } = await setup(['admin'], 'admin');
      const links = Array.from(el.querySelectorAll('header nav[aria-label="主要導覽"] > a'));
      expect(links).toHaveLength(2);
      for (const a of links) {
        has(a, 'min-h-11', 'wide:min-h-0', 'border-b-[1.5px]', 'py-0.5', 'gap-1', 'leading-normal');
        has(a, 'aria-[current=page]:border-b-2', 'aria-[current=page]:border-accent-vivid');
        expect(a.querySelector('span')).toBeNull();
      }
    });

    it('「更多」鈕：同導覽連結的框線與高度規則；箭頭 14px', async () => {
      const { el } = await setup(['admin'], 'admin');
      const btn = el.querySelector('[popovertarget="shell-more"]')!;
      has(btn, 'min-h-11', 'wide:min-h-0', 'border-b-[1.5px]', 'py-0.5', 'leading-normal');
      has(btn.querySelector('i'), 'text-base');
    });

    it('搜尋、分校、帳戶是同一組（margin-left:auto 在組上，不在各鈕上）', async () => {
      const campus = {
        inUse: signal(true),
        allowAll: signal(true),
        campuses: signal([
          { id: 'c0', name: '分校0' },
          { id: 'c1', name: '分校1' },
        ]),
        id: signal<string | null>(null),
        name: signal<string | null>(null),
        select: vi.fn(),
        use: vi.fn(),
      };
      TestBed.overrideProvider(CampusContextService, { useValue: campus });
      const { el } = await setup(['admin'], 'admin');
      const group = el.querySelector('app-global-search')!.parentElement!;
      has(group, 'ml-auto', 'flex', 'wide:gap-x-4');
      expect(group.querySelector('[popovertarget="shell-campus"]')).not.toBeNull();
      expect(group.querySelector('[popovertarget="shell-account"]')).not.toBeNull();
      // 各鈕自己不再帶 ml-auto
      expect(cls(el.querySelector('[popovertarget="shell-account"]'))).not.toContain('ml-auto');
      expect(cls(el.querySelector('app-global-search'))).not.toContain('ml-auto');
    });

    it('非管理員：帳戶鈕自己成一組靠右（ml-auto 在組上）', async () => {
      const { el } = await setup(['teacher'], 'teacher');
      const group = el.querySelector('[popovertarget="shell-account"]')!.parentElement!;
      has(group, 'ml-auto');
    });

    it.each([
      [null, '切換分校：全部分校'],
      ['分校1', '切換分校：分校1'],
    ])(
      '分校鈕（名字 %s）：aria-label 是「%s」；名字手機也顯示、沒有大樓圖示、白字',
      async (name, label) => {
        const campus = {
          inUse: signal(true),
          allowAll: signal(true),
          campuses: signal([
            { id: 'c0', name: '分校0' },
            { id: 'c1', name: '分校1' },
          ]),
          id: signal<string | null>(null),
          name: signal<string | null>(name),
          select: vi.fn(),
          use: vi.fn(),
        };
        TestBed.overrideProvider(CampusContextService, { useValue: campus });
        const { el } = await setup(['admin'], 'admin');
        const btn = el.querySelector('[popovertarget="shell-campus"]')!;
        expect(btn.getAttribute('aria-label')).toBe(label);
        expect(btn.textContent).toContain(name ?? '全部分校');
        expect(btn.querySelector('.pi-building')).toBeNull();
        has(btn, 'text-white', 'pr-[18px]', 'min-h-11', 'wide:min-h-0');
        // 名字手機也顯示（A6 兩列頂欄）：不再有 hidden／wide:inline
        expect(cls(btn.querySelector('span'))).not.toContain('hidden');
      },
    );

    it('「更多」彈窗：手機 340 寬／桌機內容寬；手機 2 欄流排（#1701）→ 桌機三欄（管理員六群 3×2，擁有者 12-11）、欄距 32', async () => {
      const { el } = await setup(['admin'], 'admin');
      const pop = el.querySelector('#shell-more')!;
      has(pop, 'max-wide:w-[340px]', 'wide:w-fit');
      expect(cls(pop)).not.toContain('w-[340px]');
      const grid = pop.querySelector('[data-part="more-scroll"] > div')!;
      has(
        grid,
        'max-wide:columns-2',
        'wide:grid',
        'wide:grid-cols-[repeat(3,max-content)]',
        'wide:gap-x-8',
        'wide:gap-y-6',
      );
    });

    it('「更多」群組標題 h3：13px 粗、zinc-800、字距、下方 1px 線；項目 14px 常規字重、桌機 29px', async () => {
      const { el } = await setup(['admin'], 'admin');
      has(
        el.querySelector('#shell-more h3'),
        'text-md',
        'font-bold',
        'text-zinc-800',
        'tracking-[0.04em]',
        'border-b',
        'border-zinc-200',
        'pb-1.5',
        'mb-2',
      );
      has(
        el.querySelector('#shell-more a'),
        'text-base',
        'font-normal',
        'leading-normal',
        'min-h-11',
        'wide:min-h-0',
        'wide:py-1',
        'wide:block',
      );
    });

    // 帳戶浮層（擁有者 12-12 提案）：白底、手機抽屜 --sheet-bg；項目每列 44、手機 48
    it('帳戶浮層：手機抽屜 --sheet-bg、桌機白；項目每列 44、手機 48', async () => {
      const { el } = await setup(['admin', 'teacher'], 'admin');
      has(el.querySelector('#shell-account'), 'bg-white', 'max-wide:bg-(--sheet-bg)');
      const list = Array.from(el.querySelectorAll<HTMLElement>('#shell-account button')).filter(
        (b) => !b.closest('[role="group"]') && !b.textContent?.includes('登出所有裝置'),
      );
      for (const b of list) has(b, 'min-h-11', 'max-wide:min-h-12');
    });
  });

  /**
   * 「更多」貼著按鈕下緣往下 8px（A6 a6.js）；帳戶／分校仍從頁首下緣算。
   * 「更多」鈕桌機縮成 27px 後，從頁首算會比稿低 15px（工具量到的 Δy）。
   */
  describe('彈窗定位', () => {
    const place = async (which: 'more' | 'campus', before?: (pop: HTMLElement) => void) => {
      const campus = {
        inUse: signal(true),
        allowAll: signal(true),
        campuses: signal([
          { id: 'c0', name: '分校0' },
          { id: 'c1', name: '分校1' },
        ]),
        id: signal<string | null>(null),
        name: signal<string | null>(null),
        select: vi.fn(),
        use: vi.fn(),
      };
      TestBed.overrideProvider(CampusContextService, { useValue: campus });
      const { fixture, el } = await setup(['admin'], 'admin');
      const popId = which === 'more' ? 'shell-more' : 'shell-campus';
      const opener = el.querySelector(`[popovertarget="${popId}"]`) as HTMLElement;
      const header = el.querySelector('header') as HTMLElement;
      const rect = (o: Partial<DOMRect>) => () =>
        ({ left: 0, right: 0, top: 0, bottom: 0, ...o }) as DOMRect;
      opener.getBoundingClientRect = rect({ left: 300, right: 348, top: 14, bottom: 41 });
      header.getBoundingClientRect = rect({ bottom: 56 });
      const pop = document.getElementById(popId)!;
      before?.(pop);
      (
        fixture.componentInstance as unknown as {
          onPopoverToggle: (e: unknown, w: 'more' | 'campus') => void;
        }
      ).onPopoverToggle({ target: pop, newState: 'open' }, which);
      return pop.style.top;
    };

    /**
     * #1701：手機 360×640 時「更多」被切掉兩項（人員管理、系統設定）。保底：最大高度到可視區底部留 16px，
     * 超出就選單自己捲。選單在 top layer，`100%` 就是可視高 —— 不用 vh（c6）
     */
    it('更多：捲動層最大高度＝可視高扣掉上緣與底部 16px（px，不用 vh），popover 本身不動', async () => {
      await place('more');
      const pop = document.getElementById('shell-more')!;
      const scroller = pop.querySelector<HTMLElement>('[data-part="more-scroll"]')!;
      expect(scroller.style.maxHeight).toBe(`${window.innerHeight - 49 - 16}px`);
      expect(scroller.classList).toContain('overflow-y-auto');
      expect(pop.style.maxHeight).toBe('');
      expect(pop.classList).toContain('px-5'); // 內距留在 popover，維持 A6
    });

    // 審核席 #1721 突變：替身裡 popover 與捲動層一樣高（chrome 0）時，不扣內距＋框線也會綠
    it('更多：扣掉 popover 的內距與框線（chrome），不然選單底部超出、最後一兩項被切掉', async () => {
      const height = (el: HTMLElement, h: number) =>
        Object.defineProperty(el, 'offsetHeight', { get: () => h, configurable: true });
      await place('more', (pop) => {
        height(pop, 500);
        height(pop.querySelector<HTMLElement>('[data-part="more-scroll"]')!, 466); // 16+16 內距、1+1 框線
      });
      const scroller = document.querySelector<HTMLElement>(
        '#shell-more [data-part="more-scroll"]',
      )!;
      expect(scroller.style.maxHeight).toBe(`${window.innerHeight - 49 - 16 - 34}px`);
    });

    it('更多：可視高極矮時，捲動層至少留 120px（不會縮成 0 或負的）', async () => {
      const original = Object.getOwnPropertyDescriptor(window, 'innerHeight');
      Object.defineProperty(window, 'innerHeight', { value: 100, configurable: true });
      try {
        await place('more');
        const scroller = document.querySelector<HTMLElement>(
          '#shell-more [data-part="more-scroll"]',
        )!;
        expect(scroller.style.maxHeight).toBe('120px');
      } finally {
        if (original) Object.defineProperty(window, 'innerHeight', original);
      }
    });

    it('分校：不加最大高度（只有「更多」會長）', async () => {
      await place('campus');
      expect(document.getElementById('shell-campus')!.style.maxHeight).toBe('');
    });

    it('更多：按鈕下緣 41 + 8 = 49px（不是頁首下緣 56 + 8）', async () => {
      expect(await place('more')).toBe('49px');
    });

    it('分校：仍從頁首下緣 56 + 8 = 64px', async () => {
      expect(await place('campus')).toBe('64px');
    });
  });

  /** #1683：通知中心從「更多」移到頂欄鈴鐺，三個角色都要有（A6 偏離，R5） */
  describe('通知鈴鐺', () => {
    const bell = (el: HTMLElement) => el.querySelector<HTMLAnchorElement>('[data-part=bell]');

    it.each<[UserRole, string]>([
      ['admin', '/admin/notifications'],
      ['teacher', '/teacher/notifications'],
      ['parent', '/parent/notifications'],
    ])('%s：有鈴鐺、連到 %s、放在帳戶按鈕左邊', async (role, href) => {
      const { el } = await setup([role], role);
      const link = bell(el)!;

      expect(link.getAttribute('href')).toBe(href);
      const account = el.querySelector('[popovertarget="shell-account"]')!;
      expect(link.compareDocumentPosition(account) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(link.parentElement).toBe(account.parentElement);
    });

    // 手機頂欄高 48（12-12），控制項仍守 R3 的 44（harness 觸控 gate）、上下各留 2；桌機 40
    it('觸控目標手機 44px（size-11）、桌機 40px', async () => {
      const { el } = await setup(['parent'], 'parent');
      expect(bell(el)!.classList).toContain('size-11');
      expect(bell(el)!.classList).toContain('wide:size-10');
      // 底色畫小一圈（#3597）：不能塗在整顆按鈕上
      expect(bell(el)!.classList).toContain('hover-pad');
      expect(bell(el)!.className).not.toMatch(/(^| )(hover|aria-\[current=page\]):bg-/);
    });

    it('帳戶鈕：手機 44、桌機 40；右邊距 -6px 手機桌機都有，頭像右緣跟 Logo 左緣一樣離邊 16px（#1850）', async () => {
      const { el } = await setup(['parent'], 'parent');
      const account = el.querySelector('[popovertarget="shell-account"]')!;
      const c = account.className.split(/\s+/);
      for (const n of ['min-h-11', 'wide:min-h-10', 'px-1.5', '-mr-1.5']) expect(c, n).toContain(n);
      expect(c).not.toContain('wide:-mr-1.5');
      // 灰底畫小一圈（#3597）：滑過與打開時都不塗滿整顆
      expect(c).toContain('hover-pad');
      expect(account.className).not.toMatch(/(^| )(hover|aria-expanded):bg-/);
    });

    it('管理員：沒有未讀時沒有角標，aria-label 跟老師家長同一套', async () => {
      const { el } = await setup(['admin'], 'admin', true, { unread: 0 });
      expect(el.querySelector('[data-part=bell-badge]')).toBeNull();
      expect(bell(el)!.getAttribute('aria-label')).toBe('通知，沒有未讀');
    });

    it('管理員也有通知（#1693、#1692）：有未讀就顯示角標', async () => {
      const { el } = await setup(['admin'], 'admin', true, { unread: 5 });
      expect(el.querySelector('[data-part=bell-badge]')!.textContent!.trim()).toBe('5');
      expect(bell(el)!.getAttribute('aria-label')).toBe('通知，5 則未讀');
    });

    it.each<[number, string | null, string]>([
      [0, null, '通知，沒有未讀'],
      [3, '3', '通知，3 則未讀'],
      [99, '99', '通知，99 則未讀'],
      [100, '99+', '通知，100 則未讀'],
      [120, '99+', '通知，120 則未讀'],
    ])('家長未讀 %d：角標 %s、aria-label「%s」（角標本身 aria-hidden）', async (n, text, label) => {
      const { el } = await setup(['parent'], 'parent', true, { unread: n });
      const badge = el.querySelector('[data-part=bell-badge]');

      expect(badge?.textContent?.trim() ?? null).toBe(text);
      if (badge) expect(badge.getAttribute('aria-hidden')).toBe('true');
      expect(bell(el)!.getAttribute('aria-label')).toBe(label);
    });

    it('角標跟著 service 的數字變', async () => {
      const { el, badge, fixture } = await setup(['teacher'], 'teacher', true, { unread: 1 });
      const num = el.querySelector<HTMLElement>('[data-part=bell-badge]')!;
      vi.stubGlobal('matchMedia', () => ({ matches: false }));
      const animate = vi.fn();
      num.animate = animate;

      badge.unread.set(4);
      fixture.detectChanges();
      expect(num.textContent!.trim()).toBe('4');
      expect(animate).toHaveBeenCalledTimes(1); // 數字淡入（#1676）
      vi.unstubAllGlobals();
    });

    it('沒有目的地（掃碼機台）：不畫鈴鐺', async () => {
      const { el } = await setup(['kiosk'], 'kiosk', true, { route: null });
      expect(bell(el)).toBeNull();
    });
  });

  /** #1701：手機的「更多」看得出「下面還有」，到底才消失 */
  describe('更多選單：下面還有', () => {
    async function openMore() {
      const { fixture, el } = await setup(['admin'], 'admin');
      const host = document.getElementById('shell-more')!;
      const pop = host.querySelector<HTMLElement>('[data-part="more-scroll"]')!;
      const metrics = { scrollTop: 0, clientHeight: 400, scrollHeight: 600 };
      for (const k of Object.keys(metrics) as (keyof typeof metrics)[])
        Object.defineProperty(pop, k, { get: () => metrics[k], configurable: true });
      (
        fixture.componentInstance as unknown as {
          onPopoverToggle: (e: unknown, w: 'more') => void;
        }
      ).onPopoverToggle({ target: host, newState: 'open' }, 'more');
      return { pop, host, metrics, el };
    }

    it('超出：打開就標 data-more-below（底部淡出）—— 標在捲動層，不是 popover（不然白底跟著淡掉）', async () => {
      const { pop, host } = await openMore();
      expect(pop.hasAttribute('data-more-below')).toBe(true);
      expect(host.hasAttribute('data-more-below')).toBe(false);
      expect(host.className).not.toContain('mask-image');
    });

    it('捲到底：拿掉；往回捲：又出現', async () => {
      const { pop, metrics } = await openMore();
      metrics.scrollTop = 200;
      pop.dispatchEvent(new Event('scroll'));
      expect(pop.hasAttribute('data-more-below')).toBe(false);
      metrics.scrollTop = 50;
      pop.dispatchEvent(new Event('scroll'));
      expect(pop.hasAttribute('data-more-below')).toBe(true);
    });

    // 審核席 #1721 突變：高 DPI 螢幕捲到底時 scrollTop 是小數，差不到 1px 也算到底
    it('捲到底差不到 1px（高 DPI 的小數 scrollTop）：算到底，淡出拿掉', async () => {
      const { pop, metrics } = await openMore();
      metrics.scrollTop = 199.5;
      pop.dispatchEvent(new Event('scroll'));
      expect(pop.hasAttribute('data-more-below')).toBe(false);
    });

    it('放得下：不標', async () => {
      const { pop, metrics } = await openMore();
      metrics.scrollHeight = 400;
      pop.dispatchEvent(new Event('scroll'));
      expect(pop.hasAttribute('data-more-below')).toBe(false);
    });

    // (b)：手機是欄式流排，分組不從中間斷開 —— 不是「一列兩組對齊」（那會被最長的那組撐高）
    it('手機是兩欄流排，分組不斷開', async () => {
      await openMore();
      const list = document.querySelector('#shell-more [data-part="more-scroll"] > div')!;
      expect(list.classList).toContain('max-wide:columns-2');
      expect(list.classList).not.toContain('grid-cols-2');
      for (const g of Array.from(list.children))
        expect(g.classList).toContain('break-inside-avoid');
    });
  });
});

/**
 * 手機底部分頁列＋☰ 側邊抽屜（擁有者 12-12 定案 D）。各角色有哪幾格、權限過濾在 NavigationService
 * （navigation.service.spec 守）；這裡守殼怎麼畫它們：☰ 在最左、目前頁標示、通知格徽章、抽屜內容與開關。
 * Esc、點遮罩（點外面）關、焦點回 ☰ 是原生 auto popover 給的 —— 釘的是接線（popover 屬性與 popovertarget）。
 */
describe('ShellLayoutComponent —— 手機底部列與側邊抽屜', () => {
  beforeEach(() => vi.stubGlobal('ResizeObserver', MockResizeObserver));
  afterEach(() => vi.unstubAllGlobals());

  const bar = (el: HTMLElement) => el.querySelector<HTMLElement>('[data-part="bottom-nav"]')!;
  const cells = (el: HTMLElement) =>
    Array.from(bar(el).querySelectorAll<HTMLElement>('a, button')).map((e) =>
      e.textContent?.trim(),
    );
  const toggle = (el: HTMLElement) =>
    el.querySelector<HTMLButtonElement>('[data-part="drawer-toggle"]')!;

  it('底部列：☰ 選單固定最左，後面照 bottomItems 的順序；只在手機出現', async () => {
    const { el } = await setup(['admin'], 'admin', true, { unread: 0 });
    expect(cells(el)).toEqual(['選單', '儀表板', '學生', '通知']);
    expect(bar(el).firstElementChild).toBe(toggle(el));
    expect(bar(el).classList).toContain('wide:hidden');
    // 提示浮在它上面，不蓋住選單（#3750）
    expect(bar(el).hasAttribute('data-toast-dock')).toBe(true);
    expect(Array.from(bar(el).querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual([
      '/admin/dashboard',
      '/admin/students',
      '/admin/notifications',
    ]);
  });

  // #3168：程式 focus（打卡站卡號欄一進頁就 focus）不開鍵盤，底部列不能因此收起。收起只看
  // WindowSizeDirective 量出來的 <html data-keyboard-open>（那半在 window-size.directive.spec 守）。
  // jsdom 不跑 Tailwind，只能釘接線；真瀏覽器的前後截圖附在 PR。
  it('底部列只在軟鍵盤升起（<html data-keyboard-open>）時收起，輸入欄 focus 不算', async () => {
    const { el } = await setup(['admin'], 'admin');
    const hides = Array.from(bar(el).classList).filter((c) => c.endsWith(':hidden'));
    expect(hides).toEqual(['wide:hidden', 'in-data-[keyboard-open]:hidden']);
  });

  it('目前頁那格 aria-current=page，其他格沒有', async () => {
    const { fixture, el } = await setup(['admin'], 'admin');
    const { Router } = await import('@angular/router');
    TestBed.inject(Router).resetConfig([{ path: '**', children: [] }]);
    await TestBed.inject(Router).navigateByUrl('/admin/students');
    fixture.detectChanges();
    const current = Array.from(bar(el).querySelectorAll('a[aria-current="page"]')).map((a) =>
      a.textContent?.trim(),
    );
    expect(current).toEqual(['學生']);
  });

  it('通知格：有未讀才出數字（超過 99 寫 99+），報讀念「通知，N 則未讀」', async () => {
    const { el } = await setup(['teacher'], 'teacher', true, { unread: 120 });
    const tab = bar(el).querySelector('a[href="/teacher/notifications"]')!;
    expect(tab.querySelector('[data-part="tab-badge"]')?.textContent?.trim()).toBe('99+');
    expect(tab.getAttribute('aria-label')).toBe('通知，120 則未讀');
    TestBed.resetTestingModule();
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    const none = await setup(['teacher'], 'teacher', true, { unread: 0 });
    expect(none.el.querySelector('[data-part="tab-badge"]')).toBeNull();
  });

  it('抽屜內容：最近去過在最上面，下面是 drawerGroups 各群（群標題＋該群的頁）', async () => {
    stubGroups = [
      { label: '學務管理', items: [item('到班打卡', '/admin/checkin')] },
      { label: '行政財務', items: [item('餐費管理', '/admin/meals')] },
    ];
    stubRecent = [item('餐費管理', '/admin/meals')];
    const { el } = await setup(['admin'], 'admin');
    const drawer = el.querySelector<HTMLElement>('#shell-drawer')!;
    expect(Array.from(drawer.querySelectorAll('h3')).map((h) => h.textContent?.trim())).toEqual([
      '最近去過',
      '學務管理',
      '行政財務',
    ]);
    const hrefs = (sel: string) =>
      Array.from(drawer.querySelectorAll(sel)).map((a) => a.getAttribute('href'));
    expect(hrefs('[data-part="drawer-recent"]')).toEqual(['/admin/meals']);
    expect(hrefs('[data-part="drawer-item"]')).toEqual(['/admin/checkin', '/admin/meals']);
    // 底部一行只有登出（B1，擁有者 12-21：名字與身分在標頭已有，不再重複）
    expect(drawer.textContent).not.toContain('王主任 · 管理員');
    expect(drawer.textContent).toContain('登出');
  });

  // #3039 擁有者 12-12 稿：群條＋兩欄純文字列、最近去過膠囊、標頭放人
  describe('抽屜視覺（#3039）', () => {
    it('項目寫全名（#3048）、單欄（B1）；最近去過最多三顆膠囊、也寫全名', async () => {
      stubGroups = [
        {
          label: '學務管理',
          items: [
            item('學生請假管理', '/admin/leave'),
            item('家長管理', '/admin/parents'),
            item('聯絡簿', '/admin/contact-book'),
          ],
        },
      ];
      stubRecent = [
        item('餐費管理', '/admin/meals'),
        item('課程管理', '/admin/courses'),
        item('學生請假管理', '/admin/leave'),
        item('人員管理', '/admin/staff'),
      ];
      const { el } = await setup(['admin'], 'admin');
      const drawer = el.querySelector<HTMLElement>('#shell-drawer')!;
      const texts = (sel: string) =>
        Array.from(drawer.querySelectorAll(sel)).map((a) => a.textContent?.trim());
      expect(texts('[data-part="drawer-item"]')).toEqual(['學生請假管理', '家長管理', '聯絡簿']);
      expect(texts('[data-part="drawer-recent"]')).toEqual([
        '餐費管理',
        '課程管理',
        '學生請假管理',
      ]);
      const grid = drawer.querySelector('[data-part="drawer-grid"]')!;
      // B1（擁有者 12-21）：單欄，一列一項全寬
      expect(grid.classList).not.toContain('grid-cols-2');
      expect(grid.classList).toContain('flex-col');
      // 列高 48（B1），沒有框
      for (const a of drawer.querySelectorAll('[data-part="drawer-item"]')) {
        expect(a.classList).toContain('min-h-12!');
        // #3048：名字放不下就換行，不截斷
        const name = a.querySelector('span')!;
        expect(name.classList).not.toContain('truncate');
        expect(name.classList).toContain('leading-tight');
        expect(a.className).not.toMatch(/\bborder\b/);
      }
    });

    // #3220：全域觸控下限 2.75rem（未分層）蓋得過 min-h-12，要 ! 才是規格的 48
    it('抽屜列高 48，不被全域 44 蓋掉', async () => {
      stubGroups = [{ label: '學務管理', items: [item('家長管理', '/admin/parents')] }];
      const { el } = await setup(['admin'], 'admin');
      expect(el.querySelector('#shell-drawer [data-part="drawer-item"]')!.classList).toContain(
        'min-h-12!',
      );
    });

    it('目前頁那一項 aria-current=page（淡橘底橘字），其他沒有', async () => {
      stubGroups = [
        {
          label: '學務管理',
          items: [item('家長管理', '/admin/parents'), item('聯絡簿', '/admin/contact-book')],
        },
      ];
      const { fixture, el } = await setup(['admin'], 'admin');
      const { Router } = await import('@angular/router');
      TestBed.inject(Router).resetConfig([{ path: '**', children: [] }]);
      await TestBed.inject(Router).navigateByUrl('/admin/parents');
      fixture.detectChanges();
      const current = Array.from(
        el.querySelectorAll<HTMLElement>('#shell-drawer [data-part="drawer-item"]'),
      ).filter((a) => a.getAttribute('aria-current') === 'page');
      expect(current.map((a) => a.textContent?.trim())).toEqual(['家長管理']);
      expect(current[0].classList).toContain('aria-[current=page]:bg-accent-50');
    });

    // #3087 擁有者 12-17「字太小了」：抽屜字級一律走 type scale（項目 16、群條 12、標頭 18／13…），
    // 不再寫死 10.5／11／12.5px 這種低於 base 的 px。jsdom 量不到實際字級，守的是「不准再寫死 px」
    it('抽屜裡的字級全走 token，不寫死 text-[…px]', async () => {
      stubGroups = [
        {
          label: '學務管理',
          items: [item('家長管理', '/admin/parents'), item('聯絡簿', '/admin/contact-book')],
        },
      ];
      const { el } = await setup(['admin'], 'admin');
      const drawer = el.querySelector('#shell-drawer')!;
      expect(drawer.querySelectorAll('[data-part="drawer-item"]').length).toBe(2);
      const hardcoded = Array.from(drawer.querySelectorAll<HTMLElement>('*'))
        .map((n) => n.getAttribute('class') ?? '')
        .filter((c) => /(^|\s)text-\[[\d.]+px\]/.test(c));
      expect(hardcoded).toEqual([]);
    });

    it('標頭放人：名字、「身分 · 分校」；底部身分與登出', async () => {
      const { el } = await setup(['admin'], 'admin');
      const head = el.querySelector('[data-part="drawer-head"]')!;
      expect(head.textContent).toContain('王主任');
      expect(head.querySelector('[data-part="drawer-where"]')!.textContent!.trim()).toMatch(
        /^管理員/,
      );
      expect(head.querySelector('[aria-label="關閉選單"]')).not.toBeNull();
    });
  });

  // #3115：老師抽屜改成整份列出，那句「所有的頁都在下方那一列。」拿掉
  it('抽屜不再有「所有的頁都在下方那一列。」那句（老師也不寫）', async () => {
    const { el } = await setup(['teacher'], 'teacher', false);
    expect(el.querySelector('[data-part="drawer-empty"]')).toBeNull();
    expect(el.textContent).not.toContain('所有的頁都在下方那一列');
  });

  // #3038：auto popover 在 pointerdown 就關、::backdrop 不吃點擊 → 點遮罩會穿透點到下面的頁面。改 manual＋真的遮罩
  // #3173：☰ 與 ✕ 不用 popovertarget —— 那會直接 hidePopover，WebKit 上抽屜瞬間不見；改走 closeDrawer 先滑出
  it('抽屜是 manual popover（點遮罩不穿透）；☰ 原生開、✕ 不用 popovertarget（那會直接 hide）', async () => {
    const { el } = await setup(['admin'], 'admin');
    const drawer = el.querySelector<HTMLElement>('#shell-drawer')!;
    expect(drawer.getAttribute('popover')).toBe('manual');
    expect(drawer.getAttribute('aria-label')).toBe('選單');
    // ☰ 只負責「開」（原生 invoker：Tab 順序、關了焦點回 ☰）；關與倒回走 toggleDrawer
    expect(toggle(el).getAttribute('popovertarget')).toBe('shell-drawer');
    expect(toggle(el).getAttribute('popovertargetaction')).toBe('show');
    expect(el.querySelectorAll('[popovertarget="shell-drawer"]').length).toBe(1);
    expect(drawer.querySelector('[aria-label="關閉選單"]')!.hasAttribute('popovertarget')).toBe(
      false,
    );
  });

  describe('抽屜的遮罩與自動關（#3038）', () => {
    const open = async (role: 'admin' = 'admin') => {
      const t = await setup([role], role);
      const drawer = t.el.querySelector<HTMLElement>('#shell-drawer')!;
      const hide = vi.fn();
      (drawer as unknown as { hidePopover: () => void }).hidePopover = hide;
      // 抽屜有一段跑不完的退場過渡（沒有過渡的 leaveOverlay 會當下關）
      Object.assign(drawer, { getAnimations: () => [{ finished: new Promise(() => undefined) }] });
      const e = new Event('toggle') as Event & { newState: string };
      Object.defineProperty(e, 'newState', { value: 'open' });
      drawer.dispatchEvent(e);
      t.fixture.detectChanges();
      const scrim = t.el.querySelector<HTMLElement>('[data-part="drawer-scrim"]')!;
      return { ...t, drawer, hide, scrim };
    };
    /** 關是非同步的：先滑出（jsdom 沒有動畫＝下一個 microtask 就關） */
    const hidden = (hide: ReturnType<typeof vi.fn>, n = 1) =>
      vi.waitFor(() => expect(hide).toHaveBeenCalledTimes(n));

    it('遮罩：關著時不攔點擊、開著時攔下（pointer-events），點了關抽屜；報讀器看不到它', async () => {
      const { scrim, hide, fixture, drawer } = await open();
      expect(scrim.getAttribute('aria-hidden')).toBe('true');
      expect(scrim.hasAttribute('data-open')).toBe(true);
      expect(scrim.classList).toContain('data-open:pointer-events-auto');
      scrim.click();
      // 遮罩在退場起點就淡出（跟抽屜同時），不等抽屜真的關掉
      fixture.detectChanges();
      expect(scrim.hasAttribute('data-open')).toBe(false);
      expect(scrim.classList).toContain('pointer-events-none');
      expect(drawer.classList).toContain('overlay-motion--leaving');
      await hidden(hide);
      expect(drawer.classList).not.toContain('overlay-motion--leaving');
    });

    // #3173：退場是 JS 撐的（WebKit 沒有 overlay），滑出中再按 ☰ 要倒回來，不是關掉也不是重新進場
    it('滑出中再按 ☰：倒回來、保持開著（不關、不重開）；連點遮罩只關一次', async () => {
      const { el, drawer, hide, scrim, fixture } = await open();
      // 一個永遠跑不完的退場過渡：要靠反轉或 280ms 上限收尾
      Object.assign(drawer, { getAnimations: () => [{ finished: new Promise(() => undefined) }] });
      toggle(el).click();
      fixture.detectChanges();
      expect(toggle(el).getAttribute('aria-expanded')).toBe('false');
      toggle(el).click();
      fixture.detectChanges();
      expect(drawer.classList).not.toContain('overlay-motion--leaving');
      expect(toggle(el).getAttribute('aria-expanded')).toBe('true');
      expect(scrim.hasAttribute('data-open')).toBe(true);
      await new Promise((r) => setTimeout(r, 320));
      expect(hide).not.toHaveBeenCalled();
      scrim.click();
      scrim.click();
      await new Promise((r) => setTimeout(r, 320));
      expect(hide).toHaveBeenCalledTimes(1);
    });

    it('抽屜不覆寫 transition（Tailwind transition-*／duration-*／ease-* 會整條蓋掉全站的進退場）', async () => {
      const { drawer } = await open();
      expect(
        Array.from(drawer.classList).filter((c) => /^(transition|duration-|ease-|delay-)/.test(c)),
      ).toEqual([]);
      expect(drawer.classList).toContain('overlay-motion');
      expect(drawer.classList).toContain('overlay-motion--from-left');
    });

    it('遮罩淡入淡出，減少動態時不過渡；抽屜從左滑入（overlay-motion--from-left，減少動態由全站樣式關掉）', async () => {
      const { scrim, drawer } = await open();
      expect(scrim.classList).toContain('transition-opacity');
      expect(scrim.classList).toContain('motion-reduce:transition-none');
      // 跟抽屜同一組時長（styles.css `.overlay-motion--from-left`，#3201）
      expect(scrim.classList).toContain('duration-(--motion-drawer-exit)');
      expect(scrim.classList).toContain('data-open:duration-(--motion-drawer-enter)');
      expect(drawer.classList).toContain('overlay-motion--from-left');
    });

    it('視窗寬度變了（跨斷點、旋轉）就關；只有高度變（手機鍵盤收放）不關', async () => {
      const { hide, drawer } = await open();
      const resize = (w: number, h: number) => {
        vi.stubGlobal('innerWidth', w);
        vi.stubGlobal('innerHeight', h);
        window.dispatchEvent(new Event('resize'));
      };
      resize(window.innerWidth, 500);
      expect(hide).not.toHaveBeenCalled();
      resize(1280, 500);
      // 先滑出（--leaving），還沒真的 hidePopover；改回直接 hide 這裡就紅
      expect(drawer.classList).toContain('overlay-motion--leaving');
      expect(hide).not.toHaveBeenCalled();
      await hidden(hide);
    });

    it('Esc 關；抽屜沒開時 Esc 不動它', async () => {
      const { hide, drawer, fixture } = await open();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      // 先滑出（--leaving），還沒真的 hidePopover；改回直接 hide 這裡就紅
      expect(drawer.classList).toContain('overlay-motion--leaving');
      expect(hide).not.toHaveBeenCalled();
      await hidden(hide);
      const e = new Event('toggle') as Event & { newState: string };
      Object.defineProperty(e, 'newState', { value: 'closed' });
      drawer.dispatchEvent(e);
      fixture.detectChanges();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      expect(hide).toHaveBeenCalledTimes(1);
    });

    it('點底部列一格（含目前這頁，不會換頁的那格）也收起抽屜', async () => {
      const { el, hide, fixture, drawer } = await open();
      const { Router } = await import('@angular/router');
      TestBed.inject(Router).resetConfig([{ path: '**', children: [] }]);
      bar(el).querySelector<HTMLAnchorElement>('a[data-part="bottom-tab"]')!.click();
      // 先滑出（--leaving），還沒真的 hidePopover；改回直接 hide 這裡就紅
      expect(drawer.classList).toContain('overlay-motion--leaving');
      expect(hide).not.toHaveBeenCalled();
      await fixture.whenStable();
      await hidden(hide);
    });
  });

  // #3036：iOS PWA 的 Home 指示條。--bottom-chrome＝底部列 56＋安全區，貼底的東西都疊在它上面
  it('安全區：--bottom-chrome 含 safe-area、底部列墊 safe-area、頂欄留 safe-area-inset-top；內容區不重複墊', async () => {
    const { el } = await setup(['admin'], 'admin');
    expect(el.querySelector('.group\\/shell')!.className).toContain(
      '[--bottom-chrome:calc(56px+env(safe-area-inset-bottom,0px))]',
    );
    expect(bar(el).className).toContain('pb-[env(safe-area-inset-bottom,0px)]');
    expect(el.querySelector('header')!.className).toContain('pt-(--top-chrome)');
    expect(el.querySelector('main')!.className).not.toContain('safe-area-inset-bottom');
  });

  // #3133：--top-chrome 出口（#3144 拿掉 black-translucent 後各處為 0，出口保留）。
  // #3144：頂欄 sticky top-0 —— iOS 26 狀態列只採 fixed／sticky 元素的底色；捲的是 main，視覺跟 relative 一樣
  it('狀態列：抽屜從 --top-chrome 下緣開始、不自己墊；頂欄墊 --top-chrome（黑底延伸到螢幕頂）', async () => {
    const { el } = await setup(['admin'], 'admin');
    const drawer = el.querySelector<HTMLElement>('#shell-drawer')!.className.split(/\s+/);
    expect(drawer).toContain('top-(--top-chrome)');
    expect(drawer).not.toContain('top-0');
    expect(drawer.some((c) => c.startsWith('pt-'))).toBe(false);
    const header = el.querySelector('header')!.className.split(/\s+/);
    expect(header).toContain('bg-zinc-900');
    expect(header).toContain('pt-(--top-chrome)');
    expect(header).toContain('sticky');
    expect(header).toContain('top-0');
    expect(header).not.toContain('relative');
  });

  it('☰ 的 aria-expanded 跟著抽屜開關', async () => {
    const { fixture, el } = await setup(['admin'], 'admin');
    const drawer = el.querySelector<HTMLElement>('#shell-drawer')!;
    expect(toggle(el).getAttribute('aria-expanded')).toBe('false');
    const fire = (newState: string) => {
      const e = new Event('toggle') as Event & { newState: string };
      Object.defineProperty(e, 'newState', { value: newState });
      drawer.dispatchEvent(e);
      fixture.detectChanges();
    };
    fire('open');
    expect(toggle(el).getAttribute('aria-expanded')).toBe('true');
    fire('closed');
    expect(toggle(el).getAttribute('aria-expanded')).toBe('false');
  });

  it('抽屜裡點一項：換頁並關抽屜', async () => {
    stubGroups = [{ label: '學務管理', items: [item('到班打卡', '/admin/checkin')] }];
    const { fixture, el } = await setup(['admin'], 'admin');
    const drawer = el.querySelector<HTMLElement>('#shell-drawer')!;
    const { Router } = await import('@angular/router');
    const router = TestBed.inject(Router);
    router.resetConfig([{ path: '**', children: [] }]);
    const hide = vi.fn();
    (drawer as unknown as { hidePopover: () => void }).hidePopover = hide;
    // 抽屜有一段跑不完的退場過渡（沒有過渡的 leaveOverlay 會當下關）
    Object.assign(drawer, { getAnimations: () => [{ finished: new Promise(() => undefined) }] });
    const opened = new Event('toggle') as Event & { newState: string };
    Object.defineProperty(opened, 'newState', { value: 'open' });
    drawer.dispatchEvent(opened);
    drawer.querySelector<HTMLAnchorElement>('[data-part="drawer-item"]')!.click();
    expect(drawer.classList).toContain('overlay-motion--leaving');
    expect(hide).not.toHaveBeenCalled();
    await fixture.whenStable();
    // 替身關了不發 toggle，所以退場的兜底（280ms）與換頁的上限（300ms）都會關一次；真的瀏覽器第一次關就換頁了
    await vi.waitFor(() => expect(hide).toHaveBeenCalled());
    await vi.waitFor(() => expect(router.url).toBe('/admin/checkin'));
  });

  // #3220：先滑出、滑完才導航（同時做的話換頁載 chunk 會讓抽屜卡一下才動）
  describe('抽屜選項目：退場走完才導航', () => {
    async function clickItem(init: MouseEventInit = {}) {
      stubGroups = [{ label: '學務管理', items: [item('到班打卡', '/admin/checkin')] }];
      const { el } = await setup(['admin'], 'admin');
      const drawer = el.querySelector<HTMLElement>('#shell-drawer')!;
      const { Router } = await import('@angular/router');
      const nav = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
      (drawer as unknown as { hidePopover: () => void }).hidePopover = vi.fn();
      Object.assign(drawer, {
        getAnimations: () => [{ finished: new Promise(() => undefined) }],
      });
      const opened = new Event('toggle') as Event & { newState: string };
      Object.defineProperty(opened, 'newState', { value: 'open' });
      drawer.dispatchEvent(opened);
      vi.useFakeTimers();
      // 記下頁面有沒有攔這一下，再自己攔掉（jsdom 不會真的開連結）
      let prevented: boolean | undefined;
      const watch = (e: Event) => {
        prevented = e.defaultPrevented;
        e.preventDefault();
      };
      window.addEventListener('click', watch);
      drawer
        .querySelector<HTMLAnchorElement>('[data-part="drawer-item"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
      window.removeEventListener('click', watch);
      return { drawer, nav, prevented };
    }
    const toggled = (newState: string) => Object.assign(new Event('toggle'), { newState });

    afterEach(() => vi.useRealTimers());

    it('抽屜真的關了才導航，只導一次；照一般換頁走，不帶跳過動畫的記號（#3484）', async () => {
      const { drawer, nav } = await clickItem();
      expect(nav).not.toHaveBeenCalled();
      drawer.dispatchEvent(toggled('open'));
      expect(nav).not.toHaveBeenCalled();
      drawer.dispatchEvent(toggled('closed'));
      vi.advanceTimersByTime(1000);
      expect(nav).toHaveBeenCalledTimes(1);
      expect(nav).toHaveBeenCalledWith('/admin/checkin');
    });

    it('一直沒關：上限（退場 200ms＋100ms）到了先關抽屜再導航，抽屜不會被換頁動畫凍住', async () => {
      const { drawer, nav } = await clickItem();
      const hide = vi.spyOn(drawer, 'hidePopover');
      vi.advanceTimersByTime(299);
      expect(nav).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(nav).toHaveBeenCalledTimes(1);
      expect(hide.mock.invocationCallOrder[0]).toBeLessThan(nav.mock.invocationCallOrder[0]!);
    });

    it.each([{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }])(
      '帶修飾鍵點（%o）：不攔，照瀏覽器開新分頁，原分頁不導航',
      async (init) => {
        const { nav, prevented } = await clickItem(init);
        vi.advanceTimersByTime(1000);
        expect(prevented).toBe(false);
        expect(nav).not.toHaveBeenCalled();
      },
    );
  });
});
