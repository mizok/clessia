import { Routes } from '@angular/router';
import { authGuard } from '@core/auth.guard';
import { roleGuard } from '@core/role.guard';
import { guestGuard } from '@core/guest.guard';
import { RoutePaths } from '@core/smart-enums/route-paths';
import type { RouteAccess } from '@core/smart-enums/routes-catalog';
import { NARROW_OWN_TRANSITION } from '@core/route-transition';
import { joinRedirectGuard } from '@features/public/pages/join/join.guard';

/**
 * 公開殼子路由的 guard —— **從 `RouteObj.access` 推，不在這裡各寫一份**（#693）。
 *
 * 原本 guard 只住在這個檔案，而 UI 地圖生成器是 `import RoutesCatalog` 本人、
 * 看不到這裡，於是它把「沒有角色」印成「公開（未登入可進）」——
 * `/login`、`/link-line`、`/select-role` 三頁的生成區塊因此是錯的。
 *
 * 收進 catalog 之後兩邊讀同一個來源，而**同步由 `app.routes.spec.ts` 兩個方向斷言**：
 * 宣告了要有 guard，掛了 guard 也要有宣告。跟 `permission` 完全同一個模式。
 */
function guardsFor(route: { access: RouteAccess }) {
  switch (route.access) {
    case 'guest-only':
      return [guestGuard];
    case 'authenticated':
      return [authGuard];
    case 'public':
      return [];
  }
}

export const routes: Routes = [
  {
    path: '',
    loadComponent: () =>
      import('@features/public/public-shell.component').then((m) => m.PublicShellComponent),
    // 手機上換頁是殼層自己的兩面滑動，換頁 VT 不疊（core/route-transition.ts）
    data: { [NARROW_OWN_TRANSITION]: true },
    children: [
      {
        path: RoutePaths.PUBLIC_LOGIN.relativePath,
        loadComponent: () =>
          import('@features/public/pages/login/login.component').then((m) => m.LoginComponent),
        canActivate: guardsFor(RoutePaths.PUBLIC_LOGIN),
      },
      {
        // 一次性登入連結的落點（QR 指這裡）：一般瀏覽器由 joinRedirectGuard 在啟用前導去兌換，
        // 元件只在 LINE 內建瀏覽器／缺 token 時畫出來
        path: RoutePaths.PUBLIC_JOIN.relativePath,
        loadComponent: () =>
          import('@features/public/pages/join/join.component').then((m) => m.JoinComponent),
        canActivate: [joinRedirectGuard],
      },
      {
        // 「誰進得來」的理由寫在 `RoutePaths.PUBLIC_LINK_LINE` 的宣告旁邊（#693）
        path: RoutePaths.PUBLIC_LINK_LINE.relativePath,
        loadComponent: () =>
          import('@features/public/pages/link-line/link-line.component').then(
            (m) => m.LinkLineComponent,
          ),
        canActivate: guardsFor(RoutePaths.PUBLIC_LINK_LINE),
      },
      {
        // 同上 —— 理由在 `RoutePaths.PUBLIC_SELECT_ROLE` 的宣告旁邊
        path: RoutePaths.PUBLIC_SELECT_ROLE.relativePath,
        loadComponent: () =>
          import('@features/select-role/select-role.component').then((m) => m.SelectRoleComponent),
        canActivate: guardsFor(RoutePaths.PUBLIC_SELECT_ROLE),
      },
      {
        path: RoutePaths.PUBLIC_TRIAL.relativePath,
        loadComponent: () =>
          import('@features/public/pages/trial/trial.component').then((m) => m.TrialComponent),
      },
      {
        path: RoutePaths.PUBLIC_ENROLLMENT.relativePath,
        loadComponent: () =>
          import('@features/public/pages/enrollment/enrollment.component').then(
            (m) => m.EnrollmentComponent,
          ),
      },
      // 到班打卡搬到登入後（#1127）：門口機台用 kiosk 帳號、行政用 /admin/checkin。舊網址可能被存成書籤
      { path: 'qr-checkin', redirectTo: 'login', pathMatch: 'full' },
      { path: '', redirectTo: 'login', pathMatch: 'full' },
    ],
  },
  // 掃碼機台（#1127）：全螢幕、不走 ShellLayout
  {
    path: RoutePaths.KIOSK_CHECKIN.relativePath,
    canActivate: [authGuard, roleGuard('kiosk')],
    loadComponent: () =>
      import('@features/kiosk/pages/checkin/kiosk-checkin.page').then((m) => m.KioskCheckinPage),
  },
  // 機台只有打卡一頁：`/kiosk`、打錯的子路徑都回打卡頁，不要掉進最下面的 wildcard（#2868）
  {
    path: 'kiosk',
    children: [{ path: '**', redirectTo: RoutePaths.KIOSK_CHECKIN.absolutePath }],
  },
  // Authenticated Shell (Admin / Teacher / Parent)
  {
    path: '',
    canActivate: [authGuard],
    loadComponent: () =>
      import('@shared/components/layout/shell-layout/shell-layout.component').then(
        (m) => m.ShellLayoutComponent,
      ),
    children: [
      // Admin
      {
        path: RoutePaths.ADMIN_ROOT.relativePath,
        canActivate: [roleGuard('admin')],
        loadChildren: () => import('@features/admin/admin.routes').then((m) => m.ADMIN_ROUTES),
      },

      // Teacher
      {
        path: RoutePaths.TEACHER_ROOT.relativePath,
        canActivate: [roleGuard('teacher')],
        loadChildren: () =>
          import('@features/teacher/teacher.routes').then((m) => m.TEACHER_ROUTES),
      },

      // Parent
      {
        path: RoutePaths.PARENT_ROOT.relativePath,
        // 學生帳號 v1：學生本人走同一套家長端；錢與申請那幾頁再掛 parentOnlyGuard
        canActivate: [roleGuard('parent', 'student')],
        loadChildren: () => import('@features/parent/parent.routes').then((m) => m.PARENT_ROUTES),
      },
    ],
  },
  { path: '**', redirectTo: 'login' },
];
