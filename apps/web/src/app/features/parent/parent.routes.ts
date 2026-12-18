import type { Routes } from '@angular/router';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { parentOnlyGuard } from '@core/parent-only.guard';

/**
 * parent 端的子路由（#3031）：由 `app.routes.ts` 以 `loadChildren` 載入，不進 initial bundle——
 * 其他角色的人不用下載這張表，多加一頁也不會讓 initial 變大。角色 guard 掛在 app.routes 那一層。
 */
export const PARENT_ROUTES: Routes = [
  {
    path: RoutesCatalog.PARENT_DASHBOARD.relativePath,
    loadComponent: () =>
      import('@features/parent/pages/dashboard/dashboard.component').then(
        (m) => m.DashboardComponent,
      ),
    data: { page: RoutesCatalog.PARENT_DASHBOARD },
  },
  {
    path: RoutesCatalog.PARENT_ATTENDANCE.relativePath,
    loadComponent: () =>
      import('@features/parent/pages/attendance/attendance.page').then((m) => m.AttendancePage),
    data: { page: RoutesCatalog.PARENT_ATTENDANCE },
  },
  {
    path: RoutesCatalog.PARENT_SCHEDULE.relativePath,
    loadComponent: () =>
      import('@features/parent/pages/schedule/schedule.component').then((m) => m.ScheduleComponent),
    data: { page: RoutesCatalog.PARENT_SCHEDULE },
  },
  {
    path: RoutesCatalog.PARENT_CONTACT_BOOK.relativePath,
    loadComponent: () =>
      import('@features/parent/pages/contact-book/contact-book.page').then(
        (m) => m.ContactBookPage,
      ),
    data: { page: RoutesCatalog.PARENT_CONTACT_BOOK },
  },
  {
    path: RoutesCatalog.PARENT_GRADES.relativePath,
    loadComponent: () =>
      import('@features/parent/pages/grades/grades.component').then((m) => m.GradesComponent),
    data: { page: RoutesCatalog.PARENT_GRADES },
  },
  {
    path: RoutesCatalog.PARENT_MEALS.relativePath,
    canActivate: [parentOnlyGuard],
    loadComponent: () =>
      import('@features/parent/pages/meals/meals.component').then((m) => m.MealsComponent),
    data: { page: RoutesCatalog.PARENT_MEALS },
  },
  {
    path: RoutesCatalog.PARENT_TRIAL.relativePath,
    canActivate: [parentOnlyGuard],
    loadComponent: () =>
      import('@features/parent/pages/trial/trial.component').then((m) => m.TrialComponent),
    data: { page: RoutesCatalog.PARENT_TRIAL },
  },
  {
    path: RoutesCatalog.PARENT_ENROLLMENT.relativePath,
    canActivate: [parentOnlyGuard],
    loadComponent: () =>
      import('@features/parent/pages/enrollment/enrollment.component').then(
        (m) => m.EnrollmentComponent,
      ),
    data: { page: RoutesCatalog.PARENT_ENROLLMENT },
  },
  {
    path: RoutesCatalog.PARENT_ADD_COURSE.relativePath,
    canActivate: [parentOnlyGuard],
    loadComponent: () =>
      import('@features/parent/pages/add-course/add-course.component').then(
        (m) => m.AddCourseComponent,
      ),
    data: { page: RoutesCatalog.PARENT_ADD_COURSE },
  },
  {
    path: RoutesCatalog.PARENT_PAYMENTS.relativePath,
    canActivate: [parentOnlyGuard],
    loadComponent: () =>
      import('@features/parent/pages/payments/payments.page').then((m) => m.PaymentsPage),
    data: { page: RoutesCatalog.PARENT_PAYMENTS },
  },
  {
    path: RoutesCatalog.PARENT_RENEWAL.relativePath,
    canActivate: [parentOnlyGuard],
    loadComponent: () =>
      import('@features/parent/pages/renewal/renewal.component').then((m) => m.RenewalComponent),
    data: { page: RoutesCatalog.PARENT_RENEWAL },
  },
  {
    path: RoutesCatalog.PARENT_NOTIFICATIONS.relativePath,
    loadComponent: () =>
      import('@features/parent/pages/notifications/notifications.component').then(
        (m) => m.NotificationsComponent,
      ),
    data: { page: RoutesCatalog.PARENT_NOTIFICATIONS },
  },
  {
    path: RoutesCatalog.PARENT_ME.relativePath,
    loadComponent: () =>
      import('@shared/components/me-settings/me-settings.page').then((m) => m.MeSettingsPage),
    data: { page: RoutesCatalog.PARENT_ME },
  },
  {
    path: '',
    redirectTo: RoutesCatalog.PARENT_DASHBOARD.relativePath,
    pathMatch: 'full',
  },
];
