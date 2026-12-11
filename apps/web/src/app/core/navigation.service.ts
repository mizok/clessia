import { Injectable, computed, inject, signal } from '@angular/core';
import { AuthService, type UserRole } from './auth.service';
import { SetupProgressService } from './setup-progress.service';
import { NavigationGroup } from './smart-enums/navigation-group';
import { RoutesCatalog, type RouteObj } from './smart-enums/routes-catalog';

/** 「最近去過」列幾頁（擁有者 12-11 裁，取代 #2998 的釘選） */
export const MAX_RECENT = 3;

export interface NavItem {
  readonly label: string;
  readonly icon: string;
  readonly route: string;
  readonly group?: NavigationGroup;
  readonly badge?: number;
}

export interface NavGroup {
  /** 沒有標題的那一組（通知中心）排最後 */
  readonly label?: string;
  readonly items: NavItem[];
}

/**
 * A6 頂欄（#991 殼切片 S2）：每個角色常用的幾項，**順序與短名照設計稿**（`a6.js` 的 NAVS）——
 * 跟 catalog 的宣告順序不同（管理員是「學生」在「課表」前），所以獨立寫一份而不是在 RouteObj 加欄位。
 * 引用 RouteObj 不寫路徑字串：路由改名或刪掉會編不過，不會靜靜腐化（c11）。
 * 儀表板放第一項（字標也連到它），「更多」就不再列。
 */
const TOP_NAV: Record<UserRole, readonly (readonly [RouteObj, string])[]> = {
  // 管理員：最常用的四頁直達，其餘收進「更多」的四段（擁有者 12-11 裁，取代 #2992 的四群下拉）
  admin: [
    [RoutesCatalog.ADMIN_DASHBOARD, '儀表板'],
    [RoutesCatalog.ADMIN_STUDENTS, '學生'],
    [RoutesCatalog.ADMIN_SESSIONS, '課表'],
    [RoutesCatalog.ADMIN_PAYMENTS, '帳單'],
  ],
  teacher: [
    [RoutesCatalog.TEACHER_SCHEDULE, '課表'],
    [RoutesCatalog.TEACHER_STUDENTS, '學生'],
    // A6 這裡有「通知」—— 移到頂欄鈴鐺（#1683，a6-adoption-rules R5），同一個功能不留兩個入口
  ],
  parent: [
    [RoutesCatalog.PARENT_DASHBOARD, '首頁'],
    [RoutesCatalog.PARENT_ATTENDANCE, '到班'],
    [RoutesCatalog.PARENT_GRADES, '成績'],
    [RoutesCatalog.PARENT_PAYMENTS, '繳費'],
  ],
  // 機台不掛 ShellLayout，沒有頂欄（#1127）
  kiosk: [],
  // 學生帳號 v1：沒有繳費；作業／聯絡簿是學生最常看的。
  // 到班也放頂欄（#2924 S6）：拿掉錢與申請後「更多」只剩它一項，還掛著群組標題，像沒做完
  student: [
    [RoutesCatalog.PARENT_DASHBOARD, '首頁'],
    [RoutesCatalog.PARENT_SCHEDULE, '課表'],
    [RoutesCatalog.PARENT_CONTACT_BOOK, '作業'],
    [RoutesCatalog.PARENT_ATTENDANCE, '到班'],
    [RoutesCatalog.PARENT_GRADES, '成績'],
  ],
};

/**
 * 管理端「更多」的四段（擁有者 12-11 裁：頂欄四頁直達，其餘收進一顆「更多」、內部分段有標題；
 * 「課務」段是計畫席 12-11 補的——擁有者的三段清單沒列這三頁，不留就沒入口）。
 * 桌機是一顆「更多」下拉、手機是抽屜（直達四頁在上、四段在下）。順序與短名照裁定；路由不變（c11）。
 * 設定殼的分頁（分校、學校、科目、一般）與「開始使用」`showInMenu` 是 false，所以這裡不從 `navItems` 挑，
 * 而是自己照角色與 `permission` 過濾——跟 `navItems` 同一條規則。
 * 「通知」＝通知中心（發公告），跟鈴鐺同一頁：裁定把它列在設定段，鈴鐺照留。
 */
const ADMIN_MENU: readonly {
  readonly label: string;
  readonly items: readonly (readonly [RouteObj, string])[];
}[] = [
  {
    label: '課務',
    items: [
      // 「出勤」：課堂出勤紀錄已轉址到課表，這裡是到班打卡站
      [RoutesCatalog.ADMIN_CHECKIN, '到班打卡'],
      [RoutesCatalog.ADMIN_LEAVE, '請假'],
      [RoutesCatalog.ADMIN_CHANGES, '課務異動'],
    ],
  },
  {
    label: '學生',
    items: [
      [RoutesCatalog.ADMIN_PARENTS, '家長'],
      [RoutesCatalog.ADMIN_ENROLLMENTS, '報名'],
      [RoutesCatalog.ADMIN_CONTACT_BOOK, '聯絡簿'],
      // 成績是兩頁、彼此沒有分頁列互連：兩項都列，不然成績總覽沒有入口
      [RoutesCatalog.ADMIN_GRADES_EXAMS, '考試'],
      [RoutesCatalog.ADMIN_GRADES_OVERVIEW, '成績'],
      [RoutesCatalog.ADMIN_APPLICATIONS, '申請'],
    ],
  },
  {
    label: '帳務',
    items: [
      [RoutesCatalog.ADMIN_MEALS, '餐費'],
      [RoutesCatalog.ADMIN_FEE_TEMPLATES, '費用方案'],
      [RoutesCatalog.ADMIN_REPORTS, '報表'],
    ],
  },
  {
    label: '設定',
    items: [
      [RoutesCatalog.ADMIN_STAFF, '人員'],
      [RoutesCatalog.ADMIN_CAMPUSES, '分校'],
      [RoutesCatalog.ADMIN_COURSES, '課程'],
      [RoutesCatalog.ADMIN_SCHOOLS, '學校'],
      [RoutesCatalog.ADMIN_SUBJECTS, '科目'],
      [RoutesCatalog.ADMIN_NOTIFICATIONS, '通知'],
      [RoutesCatalog.ADMIN_SETTINGS_GENERAL, '系統'],
      // 只在建置未完成時列（擁有者 12-11），見 menuGroups
      [RoutesCatalog.ADMIN_GETTING_STARTED, '開始使用'],
    ],
  },
];

/**
 * 頂欄鈴鐺導去的頁（#1683，使用者 10-16 裁定通知中心移出「更多」）：管理員是發布公告的通知中心，
 * 老師與家長是各自的收件匣。這幾頁因此不再出現在頂欄導覽與「更多」。
 */
const NOTIFICATIONS: Record<UserRole, RouteObj | null> = {
  admin: RoutesCatalog.ADMIN_NOTIFICATIONS,
  teacher: RoutesCatalog.TEACHER_NOTIFICATIONS,
  parent: RoutesCatalog.PARENT_NOTIFICATIONS,
  kiosk: null,
  student: RoutesCatalog.PARENT_NOTIFICATIONS,
};

@Injectable({
  providedIn: 'root',
})
export class NavigationService {
  private readonly auth = inject(AuthService);
  private readonly setup = inject(SetupProgressService);

  readonly navItems = computed<NavItem[]>(() => {
    const role = this.auth.activeRole();
    if (!role) return [];
    // 學生帳號 v1：學生走家長端那一套頁，錢與申請除外
    const menuRole = role === 'student' ? 'parent' : role;
    const hidden = role === 'student' ? new Set(RoutesCatalog.PARENT_ONLY) : new Set<RouteObj>();

    return (
      RoutesCatalog.values
        .filter((path) => !!path.role && path.role.role === menuRole && path.showInMenu)
        .filter((path) => !hidden.has(path))
        // 細部權限：沒有的話連入口都不顯示。這不是安全邊界（那在 Hono middleware），
        // 只是不要讓人點到必然 403 的按鈕。路由上還有 permissionGuard 擋直接打網址。
        .filter((path) => !path.permission || this.auth.hasPermission(path.permission))
        .map((path) => ({
          label: path.label,
          icon: path.icon,
          route: path.absolutePath,
          group: path.group,
        }))
    );
  });

  /** 頂欄。從 `navItems` 挑，所以沒有權限的項目（例如沒有 manage_finance 的「帳單」）自然不在。 */
  readonly topItems = computed<NavItem[]>(() => {
    const role = this.auth.activeRole();
    if (!role) return [];
    const items = this.navItems();
    return TOP_NAV[role].flatMap(([route, label]) => {
      const item = items.find((i) => i.route === route.absolutePath);
      return item ? [{ ...item, label }] : [];
    });
  });

  /**
   * 管理端「更多」的分段（只有管理員有；其他角色回空陣列）。沒權限的項目不出現，整段都沒有就整段不出現。
   * 「開始使用」只在確定建置未完成時列（還沒讀到進度、或已完成都不列）。
   */
  readonly menuGroups = computed<NavGroup[]>(() => {
    if (this.auth.activeRole() !== 'admin') return [];
    const setupOpen = this.setup.complete() === false;
    return ADMIN_MENU.map((g) => ({
      label: g.label,
      items: g.items
        .filter(([r]) => r !== RoutesCatalog.ADMIN_GETTING_STARTED || setupOpen)
        .filter(([r]) => !r.permission || this.auth.hasPermission(r.permission))
        .map(([r, label]) => ({ label, icon: r.icon, route: r.absolutePath })),
    })).filter((g) => g.items.length > 0);
  });

  /**
   * 「最近去過」（擁有者 12-11 裁，取代 #2998 的釘選）：「更多」裡的頁，最近進過的三頁，新的在前。
   * 存 localStorage、依使用者分開（本人這個瀏覽器，不進 DB、換裝置不跟）；沒有任何設定 UI。
   * 直達四頁不記（本來就一點就到）。每次寫入後 bump 讓 computed 重讀。
   */
  private readonly recentVersion = signal(0);
  private readonly recentKey = computed(() => {
    const id = this.auth.user()?.id;
    return id ? `clessia.recent.${id}` : null;
  });
  private readonly recentRoutes = computed<string[]>(() => {
    this.recentVersion();
    const key = this.recentKey();
    if (!key) return [];
    try {
      const v: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  });

  /** 最近去過的頁，新的在前、最多三頁；只列「更多」裡現在還看得到的（權限拿掉了就不出現） */
  readonly recent = computed<NavItem[]>(() => {
    const visible = new Map(this.menuGroups().flatMap((g) => g.items.map((i) => [i.route, i])));
    return this.recentRoutes()
      .flatMap((r) => visible.get(r) ?? [])
      .slice(0, MAX_RECENT);
  });

  /**
   * 記一次到訪（殼在每次導航後呼叫）。網址落在「更多」裡某一頁（或它的詳情子路徑）才記，
   * 記的是那一頁的入口路由；直達頁、設定外的頁不記。
   */
  recordVisit(url: string): void {
    const key = this.recentKey();
    if (!key) return;
    const path = url.split(/[?#]/)[0];
    const hit = this.menuGroups()
      .flatMap((g) => g.items)
      .find((i) => path === i.route || path.startsWith(i.route + '/'));
    if (!hit) return;
    const cur = this.recentRoutes();
    if (cur[0] === hit.route) return;
    // 不截斷（上限就是「更多」的頁數）：某頁權限被拿掉時，後面那頁遞補，不會只剩兩頁
    const next = [hit.route, ...cur.filter((r) => r !== hit.route)];
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // ponytail: 無痕模式寫不進就算了，這次 session 不記
    }
    this.recentVersion.update((v) => v + 1);
  }

  /** 字標連到哪：頂欄第一項，管理員是儀表板 */
  readonly homeRoute = computed(
    () => this.topItems()[0]?.route ?? this.menuGroups()[0]?.items[0]?.route ?? '/',
  );

  /** 鈴鐺的目的地；掃碼機台沒有（它不走 ShellLayout） */
  readonly notificationsRoute = computed(() => {
    const role = this.auth.activeRole();
    return role ? (NOTIFICATIONS[role]?.absolutePath ?? null) : null;
  });

  /** 「更多」：頂欄與鈴鐺以外的項目，依 NavigationGroup 宣告順序分組；沒有分組的排最後一組。 */
  readonly moreGroups = computed<NavGroup[]>(() => {
    // 管理員的「更多」是 menuGroups（分段＋最近去過），不走這裡
    if (this.menuGroups().length > 0) return [];
    const top = new Set(this.topItems().map((i) => i.route));
    const bell = this.notificationsRoute();
    if (bell) top.add(bell);
    const rest = this.navItems().filter((i) => !top.has(i.route));
    const groups: NavGroup[] = NavigationGroup.values
      .map((g) => ({ label: g.label, items: rest.filter((i) => i.group === g) }))
      .filter((g) => g.items.length > 0);
    const loose = rest.filter((i) => !i.group);
    return loose.length > 0 ? [...groups, { items: loose }] : groups;
  });
}
