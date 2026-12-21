import { Injectable, computed, inject, signal } from '@angular/core';
import { AuthService, type UserRole } from './auth.service';
import { SetupProgressService } from './setup-progress.service';
import { NavigationGroup } from './smart-enums/navigation-group';
import { RoutesCatalog, type RouteObj } from './smart-enums/routes-catalog';

/** 「最近去過」列幾頁（擁有者 12-11 裁，取代 #2998 的釘選） */
export const MAX_RECENT = 3;

/** 手機抽屜最後那個預設收起的群（#3153） */
export const DESKTOP_FIRST_LABEL = '其他功能';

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
  /** 預設收起（手機抽屜的「其他功能」，#3153）：點群標才展開，每次開抽屜都收著 */
  readonly collapsed?: boolean;
}

/**
 * A6 頂欄（#991 殼切片 S2）：每個角色常用的幾項，**順序與短名照設計稿**（`a6.js` 的 NAVS）——
 * 跟 catalog 的宣告順序不同（管理員是「學生」在「課表」前），所以獨立寫一份而不是在 RouteObj 加欄位。
 * 引用 RouteObj 不寫路徑字串：路由改名或刪掉會編不過，不會靜靜腐化（c11）。
 * 儀表板放第一項（字標也連到它），「更多」就不再列。
 */
const TOP_NAV: Record<UserRole, readonly (readonly [RouteObj, string])[]> = {
  // 管理員：最常用的四頁直達，其餘在「更多」的六群（擁有者 12-11：#2992 四群、#3006 四段都不要，回到原本的六群）
  admin: [
    [RoutesCatalog.ADMIN_DASHBOARD, '儀表板'],
    [RoutesCatalog.ADMIN_STUDENTS, '學生'],
    [RoutesCatalog.ADMIN_SESSIONS, '課表'],
    [RoutesCatalog.ADMIN_PAYMENTS, '帳單'],
  ],
  teacher: [
    [RoutesCatalog.TEACHER_SCHEDULE, '課表'],
    [RoutesCatalog.TEACHER_STUDENTS, '學生'],
    // #3122：排在學生之後，寫全名
    [RoutesCatalog.TEACHER_GRADES, '成績登錄'],
    [RoutesCatalog.TEACHER_CLASS_LOGS, '聯絡簿'],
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
 * 手機底部分頁列（擁有者 12-12 裁，定案 D）：☰ 固定在最左，後面最多四格，每角色一套、不照使用頻率換。
 * 沒權限的格不出，依序由後面的候補頂上（管理員沒帳單權限時由「報名」補），再不夠就從「更多」依序補。
 * 老師沒有點名／聯絡簿獨立頁（都在課表裡），所以是課表、學生、通知（計畫席 12-12 選 A）；
 * #3122 起成績登錄插在學生後面（擁有者 12-19 裁）。
 */
const MAX_BOTTOM = 4;
const BOTTOM_NAV: Record<UserRole, readonly (readonly [RouteObj, string])[]> = {
  admin: [...TOP_NAV.admin, [RoutesCatalog.ADMIN_ENROLLMENTS, '報名']],
  // 課表、學生、成績登錄（#3122）、通知 —— 四格滿
  // 聯絡簿不進底部列：每天寫的那篇本來就在課表的課卡上，補寫從抽屜進（#3122 提案）
  teacher: [...TOP_NAV.teacher.slice(0, 3), [RoutesCatalog.TEACHER_NOTIFICATIONS, '通知']],
  parent: TOP_NAV.parent,
  kiosk: [],
  // 頂欄五項取前四，成績進抽屜（計畫席 12-12）
  student: TOP_NAV.student,
};

/**
 * 頂欄鈴鐺導去的頁（#1683，使用者 10-16 裁定通知中心移出「更多」）：管理員是發布公告的通知中心，
 * 老師與家長是各自的收件匣。這幾頁因此不再出現在頂欄導覽與「更多」。
 */
/**
 * 老師的手機抽屜（#3115 計畫席 12-18）：全部列出、不扣掉底部列已有的——老師的項目少，扣完抽屜就空了。
 * 依老師的一天排（課表〔點名、日誌、聯絡簿都在課表裡〕→ 學生 → 通知 → 個人），寫全名；個人設定也從這裡進
 */
const TEACHER_DRAWER: readonly RouteObj[] = [
  RoutesCatalog.TEACHER_SCHEDULE,
  RoutesCatalog.TEACHER_STUDENTS,
  RoutesCatalog.TEACHER_GRADES,
  RoutesCatalog.TEACHER_CLASS_LOGS,
  RoutesCatalog.TEACHER_NOTIFICATIONS,
  RoutesCatalog.TEACHER_ME,
];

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
   * 手機底部分頁列的格（不含 ☰）。跟頂欄一樣從 `navItems` 挑，沒權限的不在；
   * 候補用完還不滿四格就從其餘項目依序補（鈴鐺那頁除外 —— 老師的「通知」是明列在候補裡的）。
   */
  readonly bottomItems = computed<NavItem[]>(() => {
    const role = this.auth.activeRole();
    if (!role) return [];
    const items = this.navItems();
    const preferred = BOTTOM_NAV[role].flatMap(([route, label]) => {
      const item = items.find((i) => i.route === route.absolutePath);
      return item ? [{ ...item, label }] : [];
    });
    const taken = new Set(preferred.map((i) => i.route));
    const bell = this.notificationsRoute();
    const fill = items.filter((i) => !taken.has(i.route) && i.route !== bell);
    return [...preferred, ...fill].slice(0, MAX_BOTTOM);
  });

  /**
   * 管理端的「更多」＝ `moreGroups` 的六群（只有管理員；其他角色回空陣列，「更多」照舊走 moreGroups）。
   * 殼用它決定手機要不要收進抽屜、要不要畫「最近去過」。
   */
  readonly menuGroups = computed<NavGroup[]>(() =>
    this.auth.activeRole() === 'admin' ? this.moreGroups() : [],
  );

  /**
   * 「最近去過」（擁有者 12-11 裁，取代 #2998 的釘選）：「更多」裡的頁（管理員），最近進過的三頁，新的在前。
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

  /**
   * 「更多」：頂欄與鈴鐺以外的項目，依 NavigationGroup 宣告順序分組；沒有分組的排最後一組。
   * 管理員是六群（課務管理／學務管理／考務與成績／行政財務／人事管理／系統設定），用語是 catalog 的頁名。
   * 「開始使用」（原「建置進度」，#3007）`showInMenu` 是 false，只在確定建置未完成時補進系統設定群
   * （還沒讀到進度、或已完成都不列）。
   */
  readonly moreGroups = computed<NavGroup[]>(() => this.groupsWithout(this.topItems()));

  /**
   * 手機側邊抽屜（☰）的分組。
   * - 管理員、家長：**列全部**（擁有者 12-21，推翻 12-12 定案 D；#3153），底部列那幾頁也在，照原本的群分；
   *   沒有群的（儀表板）排最前面。鈴鐺那頁照舊不列。
   * - 管理員另外把 `RoutesCatalog.DESKTOP_FIRST` 收進最後一個預設收起的「其他功能」群
   *   （[[specs/sitemap/_shared/mobile-subtraction]] §3）。
   * - 學生：照舊扣掉底部列（底部列已有四頁，抽屜只剩「成績」）——12-21 的裁定只講管理員、家長。
   * - 老師：整份列出（`TEACHER_DRAWER`，#3115）。
   */
  readonly drawerGroups = computed<NavGroup[]>(() => {
    const role = this.auth.activeRole();
    if (role === 'teacher') {
      return [
        {
          items: TEACHER_DRAWER.map((r) => ({
            label: r.label,
            icon: r.icon,
            route: r.absolutePath,
          })),
        },
      ];
    }
    if (role === 'student') return this.groupsWithout(this.bottomItems());
    const all = this.groupsWithout([]);
    const groups = [...all.filter((g) => !g.label), ...all.filter((g) => g.label)];
    if (role !== 'admin') return groups;
    const desk = new Set(RoutesCatalog.DESKTOP_FIRST.map((r) => r.absolutePath));
    const folded = groups.flatMap((g) => g.items.filter((i) => desk.has(i.route)));
    const kept = groups
      .map((g) => ({ ...g, items: g.items.filter((i) => !desk.has(i.route)) }))
      .filter((g) => g.items.length > 0);
    return folded.length > 0
      ? [...kept, { label: DESKTOP_FIRST_LABEL, items: folded, collapsed: true }]
      : kept;
  });

  private groupsWithout(shown: readonly NavItem[]): NavGroup[] {
    const top = new Set(shown.map((i) => i.route));
    const bell = this.notificationsRoute();
    if (bell) top.add(bell);
    const rest = this.navItems().filter((i) => !top.has(i.route));
    if (this.auth.activeRole() === 'admin' && this.setup.complete() === false) {
      const r = RoutesCatalog.ADMIN_GETTING_STARTED;
      rest.push({
        label: r.label,
        icon: r.icon,
        route: r.absolutePath,
        group: NavigationGroup.ADMIN_SETTINGS,
      });
    }
    const groups: NavGroup[] = NavigationGroup.values
      .map((g) => ({ label: g.label, items: rest.filter((i) => i.group === g) }))
      .filter((g) => g.items.length > 0);
    const loose = rest.filter((i) => !i.group);
    return loose.length > 0 ? [...groups, { items: loose }] : groups;
  }
}
