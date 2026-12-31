import { MessageService } from 'primeng/api';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, provideRouter, type Route, type Routes } from '@angular/router';

import { AuthService, type UserRole } from '@core/auth.service';

import { routes } from './app.routes';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { RoutePaths } from '@core/smart-enums/route-paths';
import { ADMIN_ROUTES } from '@features/admin/admin.routes';
import { TEACHER_ROUTES } from '@features/teacher/teacher.routes';
import { PARENT_ROUTES } from '@features/parent/parent.routes';
import { NARROW_OWN_TRANSITION } from '@core/route-transition';
import { authGuard } from '@core/auth.guard';
import { gettingStartedGuard, setupGuard } from '@core/setup.guard';
import { UserType } from '@core/smart-enums/user-type';

/**
 * 選單項目必須真的打得開。
 *
 * 這組測試存在的原因：`/admin/changes` 曾經同時是「選單上看得到」與「路由 redirect 到別頁」——
 * 頁面元件寫好了、選單開了，點下去卻被彈到課堂管理，而所有既有測試都是綠的。
 * 元件測試測不到這件事，因為它跟元件無關；它是選單與路由表之間的縫。
 */

/**
 * 三個角色的子路由是 `loadChildren`（#3031），config 裡沒有 `children` —— 用同一份陣列補上，
 * 不然下面每一條斷言都會「找不到任何 admin 路由」而變成空轉。
 * 補上之前先斷言 loadChildren 載回來的就是這三份（見「角色子路由 lazy」那組）。
 */
const LAZY_CHILDREN: Record<string, Routes> = {
  [RoutePaths.ADMIN_ROOT.relativePath]: ADMIN_ROUTES,
  [RoutePaths.TEACHER_ROOT.relativePath]: TEACHER_ROUTES,
  [RoutePaths.PARENT_ROOT.relativePath]: PARENT_ROUTES,
};

/** 熱 lazy chunk 的 beforeAll 上限（ms）；只給載入用，測試本身照預設 5 秒 */
const WARM_TIMEOUT = 60_000;

function flatten(list: readonly Route[], prefix = ''): Array<{ path: string; route: Route }> {
  return list.flatMap((route) => {
    const path = [prefix, route.path ?? ''].filter(Boolean).join('/');
    const self = route.path === undefined ? [] : [{ path, route }];
    const children = route.children ?? (route.loadChildren ? LAZY_CHILDREN[route.path ?? ''] : []);
    return [...self, ...flatten(children ?? [], path)];
  });
}

const allRoutes = flatten(routes);

/** 選單上看得到的項目 */
const menuEntries = RoutesCatalog.values.filter((entry) => entry.showInMenu);

describe('app routes', () => {
  it('選單上不是空的', () => {
    expect(menuEntries.length).toBeGreaterThan(0);
  });

  it.each(menuEntries.map((entry) => [entry.label, entry.absolutePath] as const))(
    '「%s」(%s) 在路由表裡有對應的項目',
    (_label, absolutePath) => {
      const target = absolutePath.replace(/^\//, '');

      expect(allRoutes.map((r) => r.path)).toContain(target);
    },
  );

  // 分校/學校/科目 從側欄收進 /admin/settings 的四個 tab（PR #G）。
  // 它們不再 showInMenu，所以上面兩個 it.each 管不到 —— 但別人存的書籤還在。
  describe('設定四頁：收進 tab 之後的可達性', () => {
    it.each([
      [RoutesCatalog.ADMIN_CAMPUSES],
      [RoutesCatalog.ADMIN_SCHOOLS],
      [RoutesCatalog.ADMIN_SUBJECTS],
      [RoutesCatalog.ADMIN_SETTINGS_GENERAL],
    ])('$absolutePath 載入得到頁面', (entry) => {
      const target = entry.absolutePath.replace(/^\//, '');
      const matches = allRoutes.filter((r) => r.path === target);

      expect(
        matches.some(({ route }) => !route.redirectTo && (route.loadComponent ?? route.component)),
      ).toBe(true);
    });

    // 舊網址 404 的話，別人存的書籤與外部連結會直接死掉
    it.each([['campuses'], ['schools'], ['subjects']])(
      '舊網址 /admin/%s 是 redirect，不是 404',
      (segment) => {
        const old = allRoutes.find((r) => r.path === `admin/${segment}`);

        expect(old?.route.redirectTo).toBe(`settings/${segment}`);
      },
    );

    it('側欄只留一項「系統設定」', () => {
      const settingsMenuItems = menuEntries.filter((e) =>
        e.absolutePath.startsWith('/admin/settings'),
      );

      expect(settingsMenuItems.map((e) => e.label)).toEqual(['系統設定']);
    });
  });

  it.each(menuEntries.map((entry) => [entry.label, entry.absolutePath] as const))(
    '「%s」(%s) 載入的是頁面，不是 redirect',
    (_label, absolutePath) => {
      const target = absolutePath.replace(/^\//, '');
      // 同一個路徑可能有多個項目：父層只負責分組、真正的頁面掛在 path: '' 的子路由上
      const matches = allRoutes.filter((r) => r.path === target);
      const reachable = matches.some(
        // canMatch 擋著的＝選單點下去進不來（停課沒補課頁打開前就是這樣，#3472）
        ({ route }) =>
          !route.redirectTo && !route.canMatch && (route.loadComponent ?? route.component),
      );

      expect(reachable).toBe(true);
    },
  );
});

/**
 * 選單過濾與路由守衛必須守同一個權限。
 *
 * 這是坑 #1（選單與路由表之間的縫）的第二種形狀：`RouteObj.permission` 只影響選單顯示，
 * 藏起入口卻沒掛 guard 的話，使用者直接打網址還是進得去；掛錯權限則是更安靜的版本 ——
 * 兩邊都「有東西」，但守的不是同一件事。`permissionGuard` 會把權限名掛在回傳的 guard 上，
 * 讓這件事斷言得到。
 */
// 老師儀表板在 2026-09 的「今日流」收斂裡刪掉了 —— 它獨有的只有四個數字與兩個連結，
// 而「今日課表」清單跟課表今天那一屏完全重複。跟設定四頁同一個處理：頁面沒了、網址還在。
describe('老師儀表板刪除之後', () => {
  it('/teacher/dashboard 是 redirect，不是 404 —— 老師可能存了書籤', () => {
    const entry = allRoutes.find((r) => r.path === 'teacher/dashboard');

    expect(entry).toBeDefined();
    expect(entry?.route.redirectTo).toBe('schedule');
    expect(entry?.route.loadComponent ?? entry?.route.component).toBeUndefined();
  });

  it('不再出現在選單裡', () => {
    expect(menuEntries.map((e) => e.absolutePath)).not.toContain('/teacher/dashboard');
  });

  /** 刪儀表板後剩三項；#3122 加成績登錄、聯絡簿（底部列只放前四格，聯絡簿從抽屜進） */
  it('老師選單五項：課表、學生、成績登錄、聯絡簿、通知中心', () => {
    const teacherItems = menuEntries.filter((e) => e.absolutePath.startsWith('/teacher/'));

    expect(teacherItems.map((e) => e.absolutePath).sort()).toEqual([
      '/teacher/class-logs',
      '/teacher/grades',
      '/teacher/notifications',
      '/teacher/schedule',
      '/teacher/students',
    ]);
  });
});

/**
 * #3122 審核席 R1：老師的登分頁跟管理端是同一個元件，差異全靠路由資料 `teacher: true`
 * （經 withComponentInputBinding 進 input）。漏了它，老師拿到的是管理端版本——看得到別班學生、
 * 有「加入其他學生」、學生名連到管理端，而元件自己的 spec 都是 setInput 進去的，抓不到。
 */
describe('老師登分頁的路由資料', () => {
  // 首次載入的時間不要算在第一條測試頭上（#3257）
  beforeAll(() => import('@shared/components/score-entry/score-entry.component'), WARM_TIMEOUT);

  const entry = TEACHER_ROUTES.find(
    (r) => r.path === RoutesCatalog.TEACHER_GRADES_SCORE_ENTRY.relativePath,
  );

  it('帶 teacher: true', () => {
    expect(entry?.data?.['teacher']).toBe(true);
  });

  it('載入的是共用的 ScoreEntryComponent，且掛了離開攔截', async () => {
    const { ScoreEntryComponent } =
      await import('@shared/components/score-entry/score-entry.component');
    expect(await entry?.loadComponent?.()).toBe(ScoreEntryComponent);
    expect(entry?.canDeactivate ?? []).toHaveLength(1);
  });
});

describe('app routes —— 帶 permission 的路由必須掛對 guard', () => {
  const permissioned = RoutesCatalog.values.filter((entry) => entry.permission);

  it('有帶 permission 的路由存在（否則這組測試是空跑）', () => {
    expect(permissioned.length).toBeGreaterThan(0);
  });

  it.each(
    permissioned.map((entry) => [entry.label, entry.absolutePath, entry.permission!] as const),
  )('「%s」(%s) 掛了 permissionGuard(%s)', (_label, absolutePath, permission) => {
    const target = absolutePath.replace(/^\//, '');
    const guards = allRoutes
      .filter((r) => r.path === target)
      .flatMap(({ route }) => route.canActivate ?? []);

    expect(guards.map((g) => (g as { permission?: unknown }).permission)).toContainEqual(
      permission,
    );
  });
});

/**
 * `RouteObj.access` 與 `app.routes.ts` 的 guard 必須同步（#693）——
 * **跟上面那組 `permission` 的斷言同一個模式**。
 *
 * 這個欄位的存在理由是 UI 地圖生成器看不到 `app.routes.ts`（它 `import`
 * `RoutesCatalog` 本人，刻意不 parse 原始碼）。**宣告一件執行期的事而沒有東西守著它，
 * 就是本 repo 記過的「schema 存在不蘊含 schema 會生效」** —— 所以兩個方向都要斷言。
 */
describe('app routes —— RouteObj.access 與實際 guard 必須同步', () => {
  const publicShell = routes.find((r) => r.path === '' && !r.canActivate);
  const publicChildren = (publicShell?.children ?? []).filter((r) => r.path);

  const guardNamesOf = (route: Route) =>
    (route.canActivate ?? []).map((g) => (g as { name?: string }).name ?? '');

  const catalogOf = (path: string) => RoutesCatalog.values.find((e) => e.relativePath === path);

  it('公開殼子有子路由（否則下面兩組是空跑）', () => {
    expect(publicChildren.length).toBeGreaterThan(0);
  });

  /** 方向一：宣告了 access 的，實際要掛上對應的 guard */
  it.each([
    ['guest-only', 'guestGuard'],
    ['authenticated', 'authGuard'],
  ] as const)('access = %s 的路由掛了 %s', (access, guardName) => {
    const declared = RoutesCatalog.values.filter((e) => e.access === access);
    expect(declared.length).toBeGreaterThan(0);

    for (const entry of declared) {
      const route = publicChildren.find((r) => r.path === entry.relativePath);
      expect(route, `${entry.absolutePath} 不在公開殼子底下`).toBeDefined();
      expect(guardNamesOf(route!), `${entry.absolutePath}`).toContain(guardName);
    }
  });

  /**
   * **方向二才是會救人的那一個**：有人在 `app.routes.ts` 加了 guard 卻沒改 catalog 時，
   * 方向一照樣全綠（他加的那支不在 `declared` 裡），而地圖會繼續印「公開（未登入可進）」——
   * **正是 #693 的形狀**。fail-closed：掛了 guard 就必須有宣告。
   */
  it('公開殼子裡掛了 guard 的路由，catalog 一定有對應的 access 宣告', () => {
    const expected: Record<string, string> = {
      guestGuard: 'guest-only',
      authGuard: 'authenticated',
    };

    for (const route of publicChildren) {
      const guards = guardNamesOf(route).filter((n) => n in expected);
      const entry = catalogOf(route.path!);
      if (guards.length === 0) {
        expect(entry?.access ?? 'public', `${route.path} 沒掛 guard 卻宣告了 access`).toBe(
          'public',
        );
        continue;
      }
      expect(entry, `${route.path} 不在 RoutesCatalog 裡`).toBeDefined();
      expect(entry!.access, `${route.path} 掛了 ${guards.join()}`).toBe(expected[guards[0]]);
    }
  });
});

/**
 * `/select-role` 是三個 guard 與 LINE 登入 callback 的共同去處
 * （guest.guard、role.guard、auth.service 的 callbackURL）。
 * 它一旦沒有註冊，就會被 `path: '**'` 收去 `/login`，而 guestGuard 又會把
 * 已登入的多角色使用者送回 `/select-role` —— 兩邊互踢。
 */
describe('app.routes —— /select-role 的可達性', () => {
  let router: Router;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter(routes),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: AuthService,
          useValue: {
            // guard 問的是這支（它自己保證等首次載入完成），不是 loading + isAuthenticated
            isAuthenticatedWhenReady: async () => true,
            isAuthenticated: signal(true),
            roles: signal<UserRole[]>(['admin', 'teacher']),
            activeRole: signal<UserRole | null>(null),
            profile: signal({ id: 'u1', display_name: '王主任', branch_id: null }),
            user: signal({ id: 'u1', email: 'a@example.com' }),
            navigateToRoleShell: vi.fn(),
            signOut: vi.fn(),
          },
        },
      ],
    });
    router = TestBed.inject(Router);
  });

  it('已登入時 /select-role 停得住，不會被 wildcard 導走', async () => {
    await router.navigateByUrl('/select-role');

    expect(router.url).toBe('/select-role');
  });
});

/**
 * #2868：機台帳號開 `/kiosk`（或打錯子路徑）整頁卡死 —— guestGuard 把機台送去 `/kiosk`，
 * 那不是路由，wildcard 收回 `/login`，guestGuard 再送去 `/kiosk`……無限轉址，主執行緒不回應。
 */
describe('app.routes —— 機台打錯網址不會卡死', () => {
  let router: Router;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter(routes),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: AuthService,
          useValue: {
            isAuthenticatedWhenReady: async () => true,
            isAuthenticated: signal(true),
            roles: signal<UserRole[]>(['kiosk']),
            activeRole: signal<UserRole | null>('kiosk'),
            profile: signal({ id: 'k1', display_name: '門口平板', branch_id: null }),
            user: signal({ id: 'k1', email: 'k@example.com' }),
            navigateToRoleShell: vi.fn(),
            signOut: vi.fn(),
          },
        },
      ],
    });
    router = TestBed.inject(Router);
  });

  it.each(['/kiosk', '/kiosk/', '/kiosk/nope', '/kiosk/a/b', '/login', '/nope'])(
    '%s 落在打卡頁',
    async (url) => {
      await router.navigateByUrl(url);

      expect(router.url).toBe('/kiosk/checkin');
    },
  );
});

// 擁有者 12-04：手機上公開頁換頁是殼層自己的兩面滑動，換頁 VT 不疊（core/route-transition.ts 讀這個旗標）。
// route-transition.spec 用的是造的路由；這裡守真的路由表有掛。
describe('公開頁殼層（手機換頁不疊 VT）', () => {
  const shell = routes.find((r) =>
    r.children?.some((c) => c.path === RoutesCatalog.PUBLIC_LOGIN.relativePath),
  );

  it('登入、試聽申請、我要報名掛在同一個殼層下', () => {
    const children = shell?.children?.map((c) => c.path);
    expect(children).toContain(RoutesCatalog.PUBLIC_LOGIN.relativePath);
    expect(children).toContain(RoutesCatalog.PUBLIC_TRIAL.relativePath);
    expect(children).toContain(RoutesCatalog.PUBLIC_ENROLLMENT.relativePath);
  });

  it('殼層帶「窄螢幕自己有轉場」的旗標', () => {
    expect(shell?.data?.[NARROW_OWN_TRANSITION]).toBe(true);
  });
});

/**
 * 學生帳號 v1：路由表的接線（不是守衛函式本身 —— 那個在 role.guard.spec）。
 * 審核席 #2878：拿掉任一頁的 parentOnlyGuard、或 /parent 的 roleGuard 拿掉 student，函式 spec 照綠。
 */
describe('app.routes —— 學生身分走家長端，錢與申請只給家長', () => {
  let router: Router;

  // 先載好殼層與家長端各頁，不然整包的首次載入都算在第一條導航頭上，負載高就逾時（#3257）
  beforeAll(
    () =>
      Promise.all([
        import('@shared/components/layout/shell-layout/shell-layout.component'),
        ...PARENT_ROUTES.map((route) => route.loadComponent?.()),
      ]),
    WARM_TIMEOUT,
  );

  function setup(role: UserRole) {
    TestBed.configureTestingModule({
      providers: [
        provideRouter(routes),
        provideHttpClient(),
        provideHttpClientTesting(),
        MessageService,
        {
          provide: AuthService,
          useValue: {
            isAuthenticatedWhenReady: async () => true,
            connectionError: () => false,
            accountDisabled: () => false,
            isAuthenticated: signal(true),
            roles: signal<UserRole[]>([role]),
            activeRole: signal<UserRole | null>(role),
            hasPermission: () => false,
            profile: signal({ id: 'u1', display_name: '張宇軒', branch_id: null }),
            user: signal({ id: 'u1', email: 's@example.com' }),
            navigateToRoleShell: vi.fn(),
            signOut: vi.fn(),
          },
        },
      ],
    });
    router = TestBed.inject(Router);
  }

  it('PARENT_ONLY 不是空的（否則下面是空跑）', () => {
    expect(RoutesCatalog.PARENT_ONLY.length).toBeGreaterThan(0);
  });

  it.each(RoutesCatalog.PARENT_ONLY.map((r) => [r.absolutePath] as const))(
    '學生開 %s：回家長端首頁（不去選身分）',
    async (path) => {
      setup('student');
      await router.navigateByUrl(path);
      expect(router.url).toBe(RoutesCatalog.PARENT_DASHBOARD.absolutePath);
    },
  );

  it.each(RoutesCatalog.PARENT_ONLY.map((r) => [r.absolutePath] as const))(
    '家長開 %s：停得住',
    async (path) => {
      setup('parent');
      await router.navigateByUrl(path);
      expect(router.url).toBe(path);
    },
  );

  it.each([
    RoutesCatalog.PARENT_DASHBOARD.absolutePath,
    RoutesCatalog.PARENT_SCHEDULE.absolutePath,
    RoutesCatalog.PARENT_CONTACT_BOOK.absolutePath,
  ])('學生開 %s：停得住（/parent 的 roleGuard 放行 student）', async (path) => {
    setup('student');
    await router.navigateByUrl(path);
    expect(router.url).toBe(path);
  });
});

/**
 * #3031：initial bundle 不帶角色路由表與 RoutesCatalog。
 * 守兩件事：三個角色根是 loadChildren、載回來的正是那三份；頂層要的路徑（RoutePaths）跟 catalog 同名項目逐欄相同。
 */
describe('app.routes —— 角色子路由 lazy、頂層路徑只有一份來源（#3031）', () => {
  const shell = routes.find((r) => r.path === '' && r.canActivate && r.children);

  it.each([
    [RoutePaths.ADMIN_ROOT.relativePath, ADMIN_ROUTES],
    [RoutePaths.TEACHER_ROOT.relativePath, TEACHER_ROUTES],
    [RoutePaths.PARENT_ROOT.relativePath, PARENT_ROUTES],
  ])('/%s 是 loadChildren，載回來的就是那份路由表', async (root, expected) => {
    const route = shell?.children?.find((c) => c.path === root);
    expect(route?.children).toBeUndefined();
    expect(await (route?.loadChildren as () => Promise<Routes>)()).toBe(expected);
  });

  // 審核席 #3125 R11：catalog 直接讀 RoutePaths，上面那條兩邊一起變＝恆真。這裡對照寫死的期望值
  it('RoutePaths 的路徑是寫死的期望值（改了這裡＝改網址，書籤與 _redirects 都要跟）', () => {
    expect(
      Object.fromEntries(Object.entries(RoutePaths).map(([k, v]) => [k, v.absolutePath])),
    ).toEqual({
      PUBLIC_LOGIN: '/login',
      PUBLIC_TRIAL: '/trial',
      PUBLIC_ENROLLMENT: '/enrollment',
      PUBLIC_JOIN: '/join',
      PUBLIC_LINK_LINE: '/link-line',
      PUBLIC_SELECT_ROLE: '/select-role',
      ADMIN_ROOT: '/admin',
      TEACHER_ROOT: '/teacher',
      PARENT_ROOT: '/parent',
      KIOSK_CHECKIN: '/kiosk/checkin',
    });
    for (const v of Object.values(RoutePaths)) expect(v.absolutePath).toBe(`/${v.relativePath}`);
  });

  it.each([
    ['admin', UserType.ADMIN, RoutePaths.ADMIN_ROOT],
    ['teacher', UserType.TEACHER, RoutePaths.TEACHER_ROOT],
    ['parent', UserType.PARENT, RoutePaths.PARENT_ROOT],
  ] as const)('%s 的每個 catalog 項目都掛在那個角色根底下', (_name, role, root) => {
    const entries = RoutesCatalog.values.filter(
      (e) => e.role === role && e.relativePath !== root.relativePath,
    );
    expect(entries.length).toBeGreaterThan(1);
    for (const e of entries) {
      // 設定子頁是巢狀的（/admin/settings/campuses），所以看前綴與結尾，不看中間
      expect(e.absolutePath.startsWith(`${root.absolutePath}/`)).toBe(true);
      expect(e.absolutePath.endsWith(`/${e.relativePath}`)).toBe(true);
    }
  });

  it.each(Object.keys(RoutePaths) as Array<keyof typeof RoutePaths>)(
    'RoutePaths.%s 跟 RoutesCatalog 同名項目的路徑與進入條件相同',
    (key) => {
      const entry = RoutesCatalog[key];
      expect({
        relativePath: entry.relativePath,
        absolutePath: entry.absolutePath,
        access: entry.access,
      }).toEqual(RoutePaths[key]);
    },
  );
});

/**
 * 審核席 #3125：路由拆檔後 guard 的**落點**要有測試守（guard 本身各有 spec，掛在哪沒有）。
 * - 殼層的 authGuard、儀表板的 setupGuard、開始使用的 gettingStartedGuard 是常數 → 直接比對身分
 * - roleGuard 是工廠（每次呼叫是新函式）→ 用導航驗：別的身分開角色根底下的頁會被擋，本人進得去
 */
describe('app.routes —— guard 掛在對的位置（#3125）', () => {
  const shell = routes.find((r) => r.path === '' && r.canActivate && r.children);

  it('掛 ShellLayout 的殼層有 authGuard', () => {
    expect(shell).toBeDefined();
    // 一定要先轉成陣列：canActivate 整行刪掉時是 undefined，toContain 會改走物件子集合比對，
    // 函式沒有自有屬性 → 恆真（審核席 #3125 R6／R7 刪整行的突變就是這樣存活的）
    expect(shell!.canActivate ?? []).toContain(authGuard);
  });

  it.each([
    [RoutesCatalog.ADMIN_DASHBOARD.relativePath, setupGuard],
    [RoutesCatalog.ADMIN_GETTING_STARTED.relativePath, gettingStartedGuard],
  ])('ADMIN_ROUTES 的 %s 掛著自己的 guard', (path, guard) => {
    const route = ADMIN_ROUTES.find((r) => r.path === path);
    expect(route).toBeDefined();
    // 一定要先轉成陣列：canActivate 整行刪掉時是 undefined，toContain 會改走物件子集合比對，
    // 函式沒有自有屬性 → 恆真（審核席 #3125 R6／R7 刪整行的突變就是這樣存活的）
    expect(route!.canActivate ?? []).toContain(guard);
  });

  let router: Router;
  function setup(role: UserRole) {
    TestBed.configureTestingModule({
      providers: [
        provideRouter(routes),
        provideHttpClient(),
        provideHttpClientTesting(),
        MessageService,
        {
          provide: AuthService,
          useValue: {
            isAuthenticatedWhenReady: async () => true,
            connectionError: () => false,
            accountDisabled: () => false,
            isAuthenticated: signal(true),
            roles: signal<UserRole[]>([role]),
            activeRole: signal<UserRole | null>(role),
            hasPermission: () => true,
            profile: signal({ id: 'u1', display_name: '王小明', branch_id: null }),
            user: signal({ id: 'u1', email: 'u@example.com' }),
            navigateToRoleShell: vi.fn(),
            signOut: vi.fn(),
          },
        },
      ],
    });
    router = TestBed.inject(Router);
  }

  // 各角色根底下一頁「沒有別的 guard」的頁，擋下來就只可能是根上的 roleGuard
  const pages: Array<[UserRole, string]> = [
    ['admin', RoutesCatalog.ADMIN_NOTIFICATIONS.absolutePath],
    ['teacher', RoutesCatalog.TEACHER_SCHEDULE.absolutePath],
    ['parent', RoutesCatalog.PARENT_DASHBOARD.absolutePath],
  ];

  it.each(pages)('%s 本人開 %s：進得去', async (role, path) => {
    setup(role);
    await router.navigateByUrl(path);
    expect(router.url).toBe(path);
  });

  it.each(
    pages.flatMap(([owner, path]) =>
      (['admin', 'teacher', 'parent'] as UserRole[])
        .filter((r) => r !== owner)
        .map((r) => [r, path] as [UserRole, string]),
    ),
  )('%s 身分開 %s：被擋去選身分', async (role, path) => {
    setup(role);
    await router.navigateByUrl(path);
    expect(router.url.split('?')[0]).toBe(RoutePaths.PUBLIC_SELECT_ROLE.absolutePath);
  });
});
