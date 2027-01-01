import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';

import { AuthService, type UserRole } from './auth.service';
import { SetupProgressService } from './setup-progress.service';
import { NavigationService } from './navigation.service';
import { RoutesCatalog } from './smart-enums/routes-catalog';

/**
 * 選單過濾的第二個維度：角色之外還有細部權限。
 *
 * 金流路由在後端是 `mount(..., ADMIN_ONLY, 'manage_finance')` —— 沒有那個權限的管理員
 * 打 API 一定拿 403。前端這層不是安全邊界（真正的把關在 Hono middleware），
 * 它只是**不要讓人點到必然失敗的按鈕**。
 */
function setup(
  permissions: string[],
  role: UserRole = 'admin',
  userId = 'u1',
  setupComplete: boolean | null = null,
) {
  TestBed.configureTestingModule({
    providers: [
      { provide: SetupProgressService, useValue: { complete: signal(setupComplete) } },
      {
        provide: AuthService,
        useValue: {
          user: signal({ id: userId }),
          activeRole: signal<UserRole | null>(role),
          hasPermission: (p: string) => permissions.includes(p) || permissions.includes('*'),
        },
      },
    ],
  });
  return TestBed.inject(NavigationService);
}

const permissioned = RoutesCatalog.values.filter((r) => r.showInMenu && r.permission);

describe('NavigationService —— 細部權限過濾', () => {
  it('有帶 permission 的選單項存在（否則這組測試是空跑）', () => {
    expect(permissioned.length).toBeGreaterThan(0);
  });

  it.each(permissioned.map((r) => [r.label, r.permission!] as const))(
    '沒有 %s 需要的 %s 權限就看不到這個項目',
    (label, _permission) => {
      const nav = setup([]);

      expect(nav.navItems().map((i) => i.label)).not.toContain(label);
    },
  );

  it.each(permissioned.map((r) => [r.label, r.permission!] as const))(
    '有 %s 需要的 %s 權限就看得到',
    (label, permission) => {
      // 要好幾個權限的項目任一個就看得到：給第一個就夠
      const nav = setup([[permission].flat()[0]!]);

      expect(nav.navItems().map((i) => i.label)).toContain(label);
    },
  );

  /** #3472：停課沒補課頁課程或財務任一個就看得到 */
  describe('一項要好幾個權限（任一個就看得到）', () => {
    const labels = (perms: string[]) =>
      setup(perms)
        .navItems()
        .map((i) => i.label);

    it.each([['manage_courses'], ['manage_finance']])('只有 %s 就看得到停課沒補課', (p) => {
      expect(labels([p])).toContain('停課沒補課');
    });
    it('兩個都沒有看不到', () => {
      expect(labels(['manage_staff'])).not.toContain('停課沒補課');
    });
  });

  it('沒有 permission 欄位的項目不受影響 —— 零權限也看得到', () => {
    const nav = setup([]);
    const open = RoutesCatalog.values.filter(
      (r) => r.showInMenu && !r.permission && r.role?.role === 'admin',
    );

    expect(open.length).toBeGreaterThan(0);
    for (const route of open) {
      expect(nav.navItems().map((i) => i.label)).toContain(route.label);
    }
  });

  it('萬用權限 `*` 看得到全部', () => {
    const nav = setup(['*']);

    expect(nav.navItems().length).toBe(
      RoutesCatalog.values.filter((r) => r.showInMenu && r.role?.role === 'admin').length,
    );
  });
});

/**
 * A6 頂欄（#991 殼切片 S2）：選單拆成「頂欄幾項」＋「更多」分組。
 * 順序與短名照設計稿 `a6.js` 的 NAVS／MORE；兩者都從 `navItems` 衍生，所以權限過濾不會掉。
 */
// #3048：抽屜、「更多」、最近去過一律寫 routes-catalog 的全名（#3039 的短名退回）
describe('NavigationService —— 選單用全名', () => {
  it.each(['admin', 'parent', 'student', 'teacher'] as const)(
    '%s：抽屜每一項的字＝routes-catalog 的 label',
    (role) => {
      const nav = setup(['*'], role);
      for (const i of nav.drawerGroups().flatMap((g) => g.items)) {
        expect(i.label).toBe(RoutesCatalog.findByAbsolutePath(i.route)?.label);
      }
    },
  );

  it('管理員「更多」：課程管理、家長管理、考試管理、人員管理、餐費管理，不是兩個字', () => {
    const nav = setup(['*']);
    const labels = nav.moreGroups().flatMap((g) => g.items.map((i) => i.label));
    expect(labels).toEqual(
      expect.arrayContaining(['課程管理', '家長管理', '考試管理', '人員管理', '餐費管理']),
    );
    for (const short of ['課程', '家長', '考試', '人員', '餐費'])
      expect(labels).not.toContain(short);
  });

  it('整群都沒權限就不出那一群：普通管理員，抽屜裡每一群都至少有一項', () => {
    const nav = setup(['basic_operations']);
    expect(nav.drawerGroups().length).toBeGreaterThan(0);
    for (const g of nav.drawerGroups()) expect(g.items.length, g.label).toBeGreaterThan(0);
  });
});

describe('NavigationService —— 頂欄與「更多」', () => {
  const labels = (items: { label: string }[]) => items.map((i) => i.label);
  const groupLabels = (nav: NavigationService) => nav.moreGroups().map((g) => g.label);

  it('管理員：頂欄直達 儀表板／學生／課表／帳單（擁有者 12-11）；「更多」＝menuGroups＝moreGroups；鈴鐺照留', () => {
    const nav = setup(['*']);

    expect(labels(nav.topItems())).toEqual(['儀表板', '學生', '課表', '帳單']);
    expect(nav.menuGroups()).toEqual(nav.moreGroups());
    expect(nav.notificationsRoute()).toBe('/admin/notifications');
    expect(nav.homeRoute()).toBe('/admin/dashboard');
  });

  it('普通管理員：直達只剩 儀表板／學生／課表（帳單照權限藏）', () => {
    expect(labels(setup(['basic_operations']).topItems())).toEqual(['儀表板', '學生', '課表']);
  });

  it('老師、家長、學生沒有管理端主選單（menuGroups 空）', () => {
    for (const role of ['teacher', 'parent', 'student'] as const) {
      expect(setup([], role).menuGroups()).toEqual([]);
      TestBed.resetTestingModule();
    }
  });

  it('老師：頂欄 課表／學生／成績登錄／聯絡簿（「通知」移到鈴鐺，#1683；後兩項 #3122），沒有「更多」', () => {
    const nav = setup([], 'teacher');

    expect(labels(nav.topItems())).toEqual(['課表', '學生', '成績登錄', '聯絡簿']);
    expect(nav.moreGroups()).toEqual([]);
    expect(nav.notificationsRoute()).toBe('/teacher/notifications');
  });

  it('家長：頂欄 首頁／到班／成績／繳費，「更多」是 學習狀況／生活與繳費／行政服務（通知中心移到鈴鐺）', () => {
    const nav = setup([], 'parent');

    expect(labels(nav.topItems())).toEqual(['首頁', '到班', '成績', '繳費']);
    expect(groupLabels(nav)).toEqual(['學習狀況', '生活與繳費', '行政服務']);
    // 照 A6 a6.js 的家長選單：報名申請在試聽申請前面（#2016 #6）
    expect(labels(nav.moreGroups().find((g) => g.label === '行政服務')!.items)).toEqual([
      '報名申請',
      '試聽申請',
      '加選課程',
      '續課資訊',
    ]);
    expect(nav.notificationsRoute()).toBe('/parent/notifications');
  });

  it.each<[UserRole, string[]]>([
    ['teacher', []],
    ['parent', []],
  ])('%s（權限 %j）：頂欄＋「更多」＋鈴鐺＝原本的選單，不多不少不重複', (role, permissions) => {
    const nav = setup(permissions, role);
    const split = [
      ...[...nav.topItems(), ...nav.moreGroups().flatMap((g) => g.items)].map((i) => i.route),
      nav.notificationsRoute()!,
    ];

    expect(split.length).toBe(new Set(split).size);
    expect([...split].sort()).toEqual(
      nav
        .navItems()
        .map((i) => i.route)
        .sort(),
    );
  });
});

describe('NavigationService —— 學生身分（學生帳號 v1）', () => {
  it('頂欄：首頁、課表、作業、到班、成績；沒有繳費', () => {
    const nav = setup([], 'student');
    expect(nav.topItems().map((i) => i.label)).toEqual(['首頁', '課表', '作業', '到班', '成績']);
  });

  // #2924 S6：原本「更多」只剩到班紀錄一項、還掛著群組標題
  it('「更多」沒有東西（所以不出「更多」鈕）', () => {
    expect(setup([], 'student').moreGroups()).toEqual([]);
  });

  it('錢與申請不出現在任何地方（選單＝家長那套去掉 PARENT_ONLY）', () => {
    const nav = setup([], 'student');
    const routes = [...nav.topItems(), ...nav.moreGroups().flatMap((g) => g.items)].map(
      (i) => i.route,
    );
    for (const hidden of RoutesCatalog.PARENT_ONLY) {
      expect(routes).not.toContain(hidden.absolutePath);
    }
    expect(routes).toContain(RoutesCatalog.PARENT_ATTENDANCE.absolutePath);
  });

  it('鈴鐺同家長的通知中心', () => {
    expect(setup([], 'student').notificationsRoute()).toBe(
      RoutesCatalog.PARENT_NOTIFICATIONS.absolutePath,
    );
  });

  it('家長：作業／聯絡簿在「更多」，頂欄不變（首頁 到班 成績 繳費）', () => {
    const nav = setup([], 'parent');
    expect(nav.topItems().map((i) => i.label)).toEqual(['首頁', '到班', '成績', '繳費']);
    expect(nav.moreGroups().flatMap((g) => g.items.map((i) => i.label))).toContain('作業／聯絡簿');
  });
});

/**
 * 管理端「更多」六群（擁有者 12-11：#2992 四群、#3006 四段都不要，回到原本的六群 3×2，用語照 catalog 的頁名）。
 * 數每個權限組合看到的群與項目（字），路由不變。
 */
describe('NavigationService —— 管理端「更多」六群', () => {
  const shape = (nav: NavigationService) =>
    nav.menuGroups().map((g) => [g.label, g.items.map((i) => i.label)]);

  it('全權限：六群的項目與順序', () => {
    expect(shape(setup(['*']))).toEqual([
      ['課務管理', ['課程管理', '停課沒補課', '課務異動']],
      ['學務管理', ['家長管理', '公開申請', '報名進出', '學生請假管理', '聯絡簿', '到班打卡']],
      ['考務與成績', ['考試管理', '成績總覽']],
      ['行政財務', ['費用方案管理', '餐費管理', '營收報表']],
      ['人事管理', ['人員管理']],
      ['系統設定', ['系統設定']],
    ]);
  });

  it('普通管理員（#3705）：只看得到自己做得了的頁，空掉的群整群不出現', () => {
    expect(shape(setup(['basic_operations']))).toEqual([
      ['課務管理', ['課務異動']],
      ['學務管理', ['學生請假管理', '聯絡簿', '到班打卡']],
      ['考務與成績', ['考試管理', '成績總覽']],
    ]);
  });

  it('普通管理員：建置還沒完成也不列開始使用', () => {
    const nav = setup(['basic_operations'], 'admin', 'u1', false);
    expect(nav.menuGroups().flatMap((g) => g.items.map((i) => i.label))).not.toContain('開始使用');
  });

  it('開始使用（原建置進度，#3007）：確定建置未完成才列在系統設定群最後；還沒讀到或已完成都不列', () => {
    const settings = (complete: boolean | null) => {
      TestBed.resetTestingModule();
      return setup(['manage_org_settings'], 'admin', 'u1', complete)
        .menuGroups()
        .find((g) => g.label === '系統設定')!
        .items.map((i) => i.label);
    };
    expect(settings(false).at(-1)).toBe('開始使用');
    expect(settings(null)).not.toContain('開始使用');
    expect(settings(true)).not.toContain('開始使用');
  });

  // 二讀 G3：moreGroups 三個角色共用——多角色先當管理員讀到「未完成」，切老師後「更多」不能冒出開始使用
  it('建置未完成但不是管理員（老師、家長）：「更多」沒有開始使用', () => {
    for (const role of ['teacher', 'parent'] as const) {
      TestBed.resetTestingModule();
      const labels = setup(['*'], role, 'u1', false)
        .moreGroups()
        .flatMap((g) => g.items.map((i) => i.label));
      expect(labels).not.toContain('開始使用');
    }
  });

  it('只有 view_reports：行政財務群只剩營收報表', () => {
    const nav = setup(['view_reports']);
    expect(
      nav
        .menuGroups()
        .find((g) => g.label === '行政財務')!
        .items.map((i) => i.label),
    ).toEqual(['營收報表']);
  });

  it.each([[['*']], [[]], [['manage_finance']], [['view_reports', 'manage_staff']]])(
    '權限 %j：原本選單（navItems）每一項都在直達、「更多」或鈴鐺找得到入口、不重複，路由不變',
    (permissions) => {
      const nav = setup(permissions);
      const routes = [
        nav.notificationsRoute()!,
        ...nav.topItems().map((i) => i.route),
        ...nav.menuGroups().flatMap((g) => g.items.map((i) => i.route)),
      ];
      for (const item of nav.navItems()) expect(routes).toContain(item.route);
      expect(routes.length).toBe(new Set(routes).size);
    },
  );

  it('每一項都是真的管理端路由，帶 permission 的照權限藏', () => {
    const all = RoutesCatalog.values.filter((r) => r.role?.role === 'admin');
    const nav = setup([]);
    for (const item of nav.menuGroups().flatMap((g) => g.items)) {
      const route = all.find((r) => r.absolutePath === item.route)!;
      expect(route).toBeDefined();
      expect(route.permission).toBeUndefined();
    }
  });
});

describe('NavigationService —— 最近去過（擁有者 12-11，取代釘選）', () => {
  beforeEach(() => localStorage.clear());
  const recent = (nav: NavigationService) => nav.recent().map((i) => i.label);

  it('最近三頁、新的在前；同一頁再去一次挪到最前、不重複；存 localStorage 帶 user id', () => {
    const nav = setup(['*']);
    nav.recordVisit('/admin/leave');
    nav.recordVisit('/admin/parents');
    nav.recordVisit('/admin/meals?tab=x');
    nav.recordVisit('/admin/staff');
    expect(recent(nav)).toEqual(['人員管理', '餐費管理', '家長管理']);
    nav.recordVisit('/admin/meals');
    expect(recent(nav)).toEqual(['餐費管理', '人員管理', '家長管理']);
    expect(JSON.parse(localStorage.getItem('clessia.recent.u1')!)[0]).toBe('/admin/meals');

    TestBed.resetTestingModule();
    expect(setup(['*'], 'admin', 'u2').recent()).toEqual([]);
  });

  it('詳情子路徑記成它的入口頁；直達四頁與不在「更多」的網址不記', () => {
    const nav = setup(['*']);
    nav.recordVisit('/admin/parents/abc-123');
    nav.recordVisit('/admin/dashboard');
    nav.recordVisit('/admin/students/xyz');
    nav.recordVisit('/admin/payments');
    nav.recordVisit('/nowhere');
    expect(recent(nav)).toEqual(['家長管理']);
  });

  it('只列看得到的頁：權限拿掉的那頁不出現，後面的遞補，仍是三頁', () => {
    localStorage.setItem(
      'clessia.recent.u1',
      JSON.stringify([
        '/admin/meals',
        '/admin/leave',
        'garbage',
        '/admin/parents',
        '/admin/settings',
      ]),
    );
    const some = ['basic_operations', 'manage_students', 'manage_org_settings'];
    expect(recent(setup(some))).toEqual(['學生請假管理', '家長管理', '系統設定']);
    TestBed.resetTestingModule();
    expect(recent(setup([...some, 'manage_finance']))).toEqual([
      '餐費管理',
      '學生請假管理',
      '家長管理',
    ]);
  });

  it('壞掉的 localStorage 值當成沒去過；老師沒有最近去過', () => {
    localStorage.setItem('clessia.recent.u1', '{oops');
    expect(setup(['*']).recent()).toEqual([]);
    TestBed.resetTestingModule();
    const t = setup([], 'teacher');
    t.recordVisit('/teacher/students');
    expect(t.recent()).toEqual([]);
  });
});

/**
 * 手機底部分頁列＋☰ 側邊抽屜（底部列：擁有者 12-12 定案 D；老師與學生的格由計畫席 12-12 定）。
 * 抽屜：擁有者 12-21 改成管理員、家長列全部，照原本的群排（#3153）。
 */
describe('NavigationService —— 手機底部列與抽屜', () => {
  const labels = (items: { label: string }[]) => items.map((i) => i.label);
  const drawerRoutes = (nav: NavigationService) =>
    nav.drawerGroups().flatMap((g) => g.items.map((i) => i.route));

  it('管理員：底部列儀表板、學生、課表、帳單；抽屜列全部、照六群排，儀表板沒有群排最上', () => {
    const nav = setup(['*']);
    expect(labels(nav.bottomItems())).toEqual(['儀表板', '學生', '課表', '帳單']);
    const groups = nav.drawerGroups();
    expect(groups.map((g) => [g.label, labels(g.items)])).toEqual([
      [undefined, ['儀表板']],
      ['課務管理', ['課程管理', '課堂管理', '停課沒補課', '課務異動']],
      [
        '學務管理',
        ['學生管理', '家長管理', '公開申請', '報名進出', '學生請假管理', '聯絡簿', '到班打卡'],
      ],
      ['考務與成績', ['考試管理', '成績總覽']],
      ['行政財務', ['費用方案管理', '餐費管理', '繳費紀錄', '營收報表']],
      ['人事管理', ['人員管理']],
      ['系統設定', ['系統設定']],
    ]);
    // 鈴鐺那頁照舊不在抽屜；桌機「更多」不受影響（仍扣頂欄）
    expect(drawerRoutes(nav)).not.toContain(RoutesCatalog.ADMIN_NOTIFICATIONS.absolutePath);
    expect(nav.moreGroups().flatMap((g) => labels(g.items))).not.toContain('儀表板');
  });

  it('進不了帳單、進得了報名：帳單那格照舊由「報名」補上；進得了帳單就只有原本四格', () => {
    const bottom = (...more: string[]) =>
      labels(setup(['basic_operations', ...more]).bottomItems());
    expect(bottom('manage_students')).toEqual(['儀表板', '學生', '課表', '報名']);
    TestBed.resetTestingModule();
    expect(bottom('manage_students', 'manage_finance')).toEqual(['儀表板', '學生', '課表', '帳單']);
  });

  it('普通管理員：帳單那格由「請假」補上，抽屜裡請假只出現一次', () => {
    const nav = setup(['basic_operations']);
    expect(labels(nav.bottomItems())).toEqual(['儀表板', '學生', '課表', '請假']);
    const routes = drawerRoutes(nav);
    expect(routes.filter((r) => r === RoutesCatalog.ADMIN_LEAVE.absolutePath)).toHaveLength(1);
    expect(routes).not.toContain(RoutesCatalog.ADMIN_PAYMENTS.absolutePath);
  });

  // #3115（計畫席 12-18）：老師的抽屜整份列出、不扣底部列，依老師的一天排、寫全名；頂欄不變
  // #3122（擁有者 12-19）：成績登錄排在學生之後，三處都是；聯絡簿在頂欄與抽屜，不進底部列
  it('老師：底部列課表、學生、成績登錄、通知；抽屜整份列「課表、學生、成績登錄、聯絡簿、通知中心、個人設定」', () => {
    const nav = setup([], 'teacher');
    expect(labels(nav.bottomItems())).toEqual(['課表', '學生', '成績登錄', '通知']);
    expect(nav.drawerGroups().flatMap((g) => labels(g.items))).toEqual([
      '課表',
      '學生',
      '成績登錄',
      '聯絡簿',
      '通知中心',
      '個人設定',
    ]);
    expect(drawerRoutes(nav)).toEqual([
      '/teacher/schedule',
      '/teacher/students',
      '/teacher/grades',
      '/teacher/class-logs',
      '/teacher/notifications',
      '/teacher/me',
    ]);
    expect(labels(nav.topItems())).toEqual(['課表', '學生', '成績登錄', '聯絡簿']);
  });

  it('家長：首頁、到班、成績、繳費；抽屜列全部（含底部列四頁）', () => {
    const nav = setup([], 'parent');
    expect(labels(nav.bottomItems())).toEqual(['首頁', '到班', '成績', '繳費']);
    const routes = drawerRoutes(nav);
    for (const item of nav.bottomItems()) expect(routes).toContain(item.route);
    expect(routes[0]).toBe(RoutesCatalog.PARENT_DASHBOARD.absolutePath);
    const reach = new Set([...routes, nav.notificationsRoute()]);
    for (const item of nav.navItems()) expect(reach).toContain(item.route);
  });

  it('學生：首頁、課表、作業、到班；成績進抽屜', () => {
    const nav = setup([], 'student');
    expect(labels(nav.bottomItems())).toEqual(['首頁', '課表', '作業', '到班']);
    expect(drawerRoutes(nav)).toEqual([RoutesCatalog.PARENT_GRADES.absolutePath]);
  });

  it('底部列＋抽屜＋鈴鐺涵蓋選單全部項目，一頁不漏', () => {
    for (const role of ['admin', 'teacher', 'parent', 'student'] as const) {
      TestBed.resetTestingModule();
      const nav = setup(['*'], role);
      const reach = new Set([
        ...nav.bottomItems().map((i) => i.route),
        ...drawerRoutes(nav),
        nav.notificationsRoute(),
      ]);
      for (const item of nav.navItems()) expect(reach).toContain(item.route);
    }
  });
});
