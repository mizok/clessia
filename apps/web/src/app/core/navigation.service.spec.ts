import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';

import { AuthService, type UserRole } from './auth.service';
import { NavigationService } from './navigation.service';
import { RoutesCatalog } from './smart-enums/routes-catalog';

/**
 * 選單過濾的第二個維度：角色之外還有細部權限。
 *
 * 金流路由在後端是 `mount(..., ADMIN_ONLY, 'manage_finance')` —— 沒有那個權限的管理員
 * 打 API 一定拿 403。前端這層不是安全邊界（真正的把關在 Hono middleware），
 * 它只是**不要讓人點到必然失敗的按鈕**。
 */
function setup(permissions: string[], role: UserRole = 'admin', userId = 'u1') {
  TestBed.configureTestingModule({
    providers: [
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
      const nav = setup([permission]);

      expect(nav.navItems().map((i) => i.label)).toContain(label);
    },
  );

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
describe('NavigationService —— 頂欄與「更多」', () => {
  const labels = (items: { label: string }[]) => items.map((i) => i.label);
  const groupLabels = (nav: NavigationService) => nav.moreGroups().map((g) => g.label);

  it('管理員：沒有頂欄單項、沒有「更多」，全部在四群（易用性 F）；鈴鐺照留', () => {
    const nav = setup(['*']);

    expect(nav.topItems()).toEqual([]);
    expect(nav.moreGroups()).toEqual([]);
    expect(nav.notificationsRoute()).toBe('/admin/notifications');
    expect(nav.homeRoute()).toBe('/admin/dashboard');
  });

  it('老師、家長、學生沒有四群', () => {
    for (const role of ['teacher', 'parent', 'student'] as const) {
      expect(setup([], role).menuGroups()).toEqual([]);
      TestBed.resetTestingModule();
    }
  });

  it('老師：頂欄 課表／學生（「通知」移到鈴鐺，#1683），沒有「更多」', () => {
    const nav = setup([], 'teacher');

    expect(labels(nav.topItems())).toEqual(['課表', '學生']);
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
 * 管理端主選單四群（擁有者 12-10 批准的易用性策略第 7 線＋F）：今天／學生／帳務／設定，「更多」取消。
 * 數每個權限組合看到的群與項目（字），路由不變。
 */
describe('NavigationService —— 管理端四群', () => {
  const shape = (nav: NavigationService) =>
    nav.menuGroups().map((g) => [g.label, g.items.map((i) => i.label)]);

  it('全權限：四群、每群的項目與順序', () => {
    expect(shape(setup(['*']))).toEqual([
      ['今天', ['儀表板', '課表', '到班打卡', '請假', '課務異動']],
      ['學生', ['學生', '家長', '報名', '聯絡簿', '考試', '成績', '申請']],
      ['帳務', ['帳單', '餐費', '費用方案', '報表']],
      ['設定', ['人員', '分校', '課程', '學校', '科目', '通知', '系統', '建置進度']],
    ]);
  });

  it('零權限：沒有到班打卡、申請、人員；整個帳務群不出現', () => {
    expect(shape(setup([]))).toEqual([
      ['今天', ['儀表板', '課表', '請假', '課務異動']],
      ['學生', ['學生', '家長', '報名', '聯絡簿', '考試', '成績']],
      ['設定', ['分校', '課程', '學校', '科目', '通知', '系統', '建置進度']],
    ]);
  });

  it('只有 view_reports：帳務群只剩報表', () => {
    const nav = setup(['view_reports']);
    expect(
      nav
        .menuGroups()
        .find((g) => g.label === '帳務')!
        .items.map((i) => i.label),
    ).toEqual(['報表']);
  });

  it.each([[['*']], [[]], [['manage_finance']], [['view_reports', 'manage_staff']]])(
    '權限 %j：原本選單（navItems）每一項都在四群裡找得到入口，路由不變',
    (permissions) => {
      const nav = setup(permissions);
      const routes = nav.menuGroups().flatMap((g) => g.items.map((i) => i.route));
      for (const item of nav.navItems()) {
        // 系統設定殼本身沒有內容，直接落在「一般」分頁（＝「系統」）
        const target =
          item.route === RoutesCatalog.ADMIN_SETTINGS.absolutePath
            ? RoutesCatalog.ADMIN_SETTINGS_GENERAL.absolutePath
            : item.route;
        expect(routes).toContain(target);
      }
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

describe('NavigationService —— 常用頁釘選（易用性第 7 線⑤）', () => {
  beforeEach(() => localStorage.clear());
  const paths = (nav: NavigationService) => nav.pinned().map((i) => i.label);
  const all = (nav: NavigationService) => nav.menuGroups().flatMap((g) => g.items);

  it('照釘的順序列；再按一次拿掉；存在 localStorage、依使用者分開', () => {
    const nav = setup(['*']);
    const [a, b] = all(nav);
    nav.togglePin(b.route);
    nav.togglePin(a.route);
    expect(paths(nav)).toEqual([b.label, a.label]);
    expect(nav.isPinned(a.route)).toBe(true);
    expect(JSON.parse(localStorage.getItem('clessia.pins.u1')!)).toEqual([b.route, a.route]);
    nav.togglePin(b.route);
    expect(paths(nav)).toEqual([a.label]);

    TestBed.resetTestingModule();
    const other = setup(['*'], 'admin', 'u2');
    expect(other.pinned()).toEqual([]);
  });

  it('最多 5 個：滿了釘不上、pinsFull 為真；拿掉一個又能釘', () => {
    const nav = setup(['*']);
    const items = all(nav);
    for (const i of items.slice(0, 6)) nav.togglePin(i.route);
    expect(nav.pinned()).toHaveLength(5);
    expect(nav.pinsFull()).toBe(true);
    expect(nav.isPinned(items[5].route)).toBe(false);
    nav.togglePin(items[0].route);
    expect(nav.pinsFull()).toBe(false);
  });

  it('沒權限看的頁不出現（存著也不列、不佔名額）', () => {
    const route = RoutesCatalog.ADMIN_PAYMENTS.absolutePath;
    localStorage.setItem('clessia.pins.u1', JSON.stringify([route, 'garbage']));
    expect(setup([]).pinned()).toEqual([]);
    TestBed.resetTestingModule();
    expect(
      setup(['manage_finance'])
        .pinned()
        .map((i) => i.route),
    ).toEqual([route]);
  });

  it('壞掉的 localStorage 值當成沒釘；老師沒有釘選', () => {
    localStorage.setItem('clessia.pins.u1', '{oops');
    expect(setup(['*']).pinned()).toEqual([]);
    TestBed.resetTestingModule();
    localStorage.setItem('clessia.pins.u1', JSON.stringify(['/teacher/schedule']));
    expect(setup([], 'teacher').pinned()).toEqual([]);
  });
});
