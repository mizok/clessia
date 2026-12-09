import { Injectable, computed, inject } from '@angular/core';
import { AuthService, type UserRole } from './auth.service';
import { NavigationGroup } from './smart-enums/navigation-group';
import { RoutesCatalog, type RouteObj } from './smart-enums/routes-catalog';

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

  /** 鈴鐺的目的地；掃碼機台沒有（它不走 ShellLayout） */
  readonly notificationsRoute = computed(() => {
    const role = this.auth.activeRole();
    return role ? (NOTIFICATIONS[role]?.absolutePath ?? null) : null;
  });

  /** 「更多」：頂欄與鈴鐺以外的項目，依 NavigationGroup 宣告順序分組；沒有分組的排最後一組。 */
  readonly moreGroups = computed<NavGroup[]>(() => {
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
