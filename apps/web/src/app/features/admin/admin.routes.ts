import type { Routes } from '@angular/router';
import { gettingStartedGuard, setupGuard } from '@core/setup.guard';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { permissionGuard } from '@core/permission.guard';
import { formPageLeaveGuard } from '@shared/utils/form-page-leave.guard';

/**
 * admin 端的子路由（#3031）：由 `app.routes.ts` 以 `loadChildren` 載入，不進 initial bundle——
 * 其他角色的人不用下載這張表，多加一頁也不會讓 initial 變大。角色 guard 掛在 app.routes 那一層。
 */
export const ADMIN_ROUTES: Routes = [
  {
    path: RoutesCatalog.ADMIN_DASHBOARD.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/dashboard/dashboard.component').then(
        (m) => m.DashboardComponent,
      ),
    data: { page: RoutesCatalog.ADMIN_DASHBOARD },
    canActivate: [setupGuard],
  },
  {
    // 只在建置未完成時存在：完成後導回儀表板（擁有者 12-11）
    path: RoutesCatalog.ADMIN_GETTING_STARTED.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/getting-started/getting-started.page').then(
        (m) => m.GettingStartedPage,
      ),
    data: { page: RoutesCatalog.ADMIN_GETTING_STARTED },
    canActivate: [gettingStartedGuard],
  },
  {
    path: RoutesCatalog.ADMIN_SESSIONS.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/sessions/sessions.page').then((m) => m.SessionsPage),
    data: { page: RoutesCatalog.ADMIN_SESSIONS },
  },
  {
    path: RoutesCatalog.ADMIN_CANCELLED_UNMADE.relativePath,
    // ponytail: 先不打開（討論席 12-30，等買堂數 #3589）——打開時拿掉這行，選單的 showInMenu 改 true
    canMatch: [() => false],
    loadComponent: () =>
      import('@features/admin/pages/cancelled-unmade/cancelled-unmade.page').then(
        (m) => m.CancelledUnmadePage,
      ),
    data: { page: RoutesCatalog.ADMIN_CANCELLED_UNMADE },
    canActivate: [permissionGuard(RoutesCatalog.ADMIN_CANCELLED_UNMADE.permission!)],
  },
  {
    path: RoutesCatalog.ADMIN_SESSIONS_WEEK.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/sessions/sessions-week.page').then((m) => m.SessionsWeekPage),
    data: { page: RoutesCatalog.ADMIN_SESSIONS_WEEK },
  },
  {
    path: RoutesCatalog.ADMIN_ATTENDANCE.relativePath,
    redirectTo: RoutesCatalog.ADMIN_SESSIONS.relativePath,
  },
  {
    path: RoutesCatalog.ADMIN_LEAVE.relativePath,
    loadComponent: () => import('@features/admin/pages/leave/leave.page').then((m) => m.LeavePage),
    data: { page: RoutesCatalog.ADMIN_LEAVE },
  },
  {
    path: RoutesCatalog.ADMIN_APPLICATIONS.relativePath,
    canActivate: [permissionGuard('manage_students')],
    loadComponent: () =>
      import('@features/admin/pages/applications/applications.page').then(
        (m) => m.ApplicationsPage,
      ),
    data: { page: RoutesCatalog.ADMIN_APPLICATIONS },
  },
  {
    path: RoutesCatalog.ADMIN_CHECKIN.relativePath,
    canActivate: [permissionGuard('basic_operations')],
    loadComponent: () =>
      import('@features/admin/pages/checkin/checkin.page').then((m) => m.CheckinPage),
    data: { page: RoutesCatalog.ADMIN_CHECKIN },
  },
  {
    path: RoutesCatalog.ADMIN_CONTACT_BOOK.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/contact-book/contact-book.page').then((m) => m.ContactBookPage),
    data: { page: RoutesCatalog.ADMIN_CONTACT_BOOK },
  },
  {
    path: RoutesCatalog.ADMIN_MEALS.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/meals/meals.component').then((m) => m.MealsComponent),
    data: { page: RoutesCatalog.ADMIN_MEALS },
    canActivate: [permissionGuard('manage_finance')],
  },
  {
    path: RoutesCatalog.ADMIN_GRADES.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/grades/grades.component').then((m) => m.GradesComponent),
    children: [
      {
        path: '',
        redirectTo: 'exams',
        pathMatch: 'full',
      },
      {
        path: 'exams',
        loadComponent: () =>
          import('@features/admin/pages/grades/exams/exams.component').then(
            (m) => m.ExamsComponent,
          ),
        data: { page: RoutesCatalog.ADMIN_GRADES_EXAMS },
      },
      {
        path: 'exams/:type/:id/scores',
        loadComponent: () =>
          import('@shared/components/score-entry/score-entry.component').then(
            (m) => m.ScoreEntryComponent,
          ),
        data: { page: RoutesCatalog.ADMIN_GRADES_SCORE_ENTRY },
        canDeactivate: [
          (component: { canDeactivate: () => boolean | Promise<boolean> }) =>
            component.canDeactivate(),
        ],
      },
      {
        path: 'overview',
        children: [
          {
            path: '',
            loadComponent: () =>
              import('@features/admin/pages/grades/overview/overview.component').then(
                (m) => m.OverviewComponent,
              ),
            data: { page: RoutesCatalog.ADMIN_GRADES_OVERVIEW },
          },
          {
            path: 'student',
            loadComponent: () =>
              import('@features/admin/pages/grades/overview/student-view/student-view.component').then(
                (m) => m.StudentViewComponent,
              ),
            data: { page: RoutesCatalog.ADMIN_GRADES_OVERVIEW_STUDENT },
          },
          {
            path: 'class',
            loadComponent: () =>
              import('@features/admin/pages/grades/overview/class-view/class-view.component').then(
                (m) => m.ClassViewComponent,
              ),
            data: { page: RoutesCatalog.ADMIN_GRADES_OVERVIEW_CLASS },
          },
          {
            path: 'exam',
            loadComponent: () =>
              import('@features/admin/pages/grades/overview/exam-view/exam-view.component').then(
                (m) => m.ExamViewComponent,
              ),
            data: { page: RoutesCatalog.ADMIN_GRADES_OVERVIEW_EXAM },
          },
        ],
      },
      // 舊路由 redirect
      { path: 'academy-exams', redirectTo: 'exams', pathMatch: 'full' },
      { path: 'school-exam-entry', redirectTo: 'exams', pathMatch: 'full' },
      { path: 'score-records', redirectTo: 'overview', pathMatch: 'full' },
    ],
  },
  {
    path: RoutesCatalog.ADMIN_CHANGES.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/changes/changes.component').then((m) => m.ChangesComponent),
    data: { page: RoutesCatalog.ADMIN_CHANGES },
  },
  {
    path: RoutesCatalog.ADMIN_NOTIFICATIONS.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/notifications/notifications.component').then(
        (m) => m.NotificationsComponent,
      ),
    data: { page: RoutesCatalog.ADMIN_NOTIFICATIONS },
  },
  {
    path: RoutesCatalog.ADMIN_ME.relativePath,
    loadComponent: () =>
      import('@shared/components/me-settings/me-settings.page').then((m) => m.MeSettingsPage),
    data: { page: RoutesCatalog.ADMIN_ME },
  },
  {
    path: RoutesCatalog.ADMIN_STUDENTS.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/students/students.page').then((m) => m.StudentsPage),
    data: { page: RoutesCatalog.ADMIN_STUDENTS },
  },
  // 手機整頁表單（#2396 L4）：`new` 排在 `:id` 前面，不然被當成學生 id
  ...[RoutesCatalog.ADMIN_STUDENT_NEW, RoutesCatalog.ADMIN_STUDENT_EDIT].map((page) => ({
    path: page.relativePath,
    canDeactivate: [formPageLeaveGuard],
    loadComponent: () =>
      import('@features/admin/pages/students/student-form-page/student-form.page').then(
        (m) => m.StudentFormPage,
      ),
    data: { page },
  })),
  {
    path: RoutesCatalog.ADMIN_STUDENT_DETAIL.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/students/detail/student-detail.page').then(
        (m) => m.StudentDetailPage,
      ),
    data: { page: RoutesCatalog.ADMIN_STUDENT_DETAIL },
  },
  {
    path: RoutesCatalog.ADMIN_PARENTS.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/parents/parents.page').then((m) => m.ParentsPage),
    data: { page: RoutesCatalog.ADMIN_PARENTS },
  },
  {
    path: RoutesCatalog.ADMIN_ENROLLMENTS.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/enrollments/enrollments.page').then((m) => m.EnrollmentsPage),
    data: { page: RoutesCatalog.ADMIN_ENROLLMENTS },
  },
  {
    path: RoutesCatalog.ADMIN_CLASS_SETTLE.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/class-settle/class-settle.page').then((m) => m.ClassSettlePage),
    data: { page: RoutesCatalog.ADMIN_CLASS_SETTLE },
    canActivate: [permissionGuard('manage_finance')],
  },
  {
    path: RoutesCatalog.ADMIN_PAYMENT_REFUNDS.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/payments/refund-log/refund-log.page').then(
        (m) => m.RefundLogPage,
      ),
    data: { page: RoutesCatalog.ADMIN_PAYMENT_REFUNDS },
    canActivate: [permissionGuard('manage_finance')],
  },
  {
    path: RoutesCatalog.ADMIN_PAYMENTS.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/payments/payments.page').then((m) => m.PaymentsPage),
    data: { page: RoutesCatalog.ADMIN_PAYMENTS },
    canActivate: [permissionGuard('manage_finance')],
  },
  {
    path: RoutesCatalog.ADMIN_REPORTS.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/reports/reports.page').then((m) => m.ReportsPage),
    data: { page: RoutesCatalog.ADMIN_REPORTS },
    canActivate: [permissionGuard('view_reports')],
  },
  {
    path: RoutesCatalog.ADMIN_SETTINGS.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/settings/settings-shell/settings-shell.page').then(
        (m) => m.SettingsShellPage,
      ),
    data: { page: RoutesCatalog.ADMIN_SETTINGS },
    children: [
      {
        path: '',
        pathMatch: 'full',
        // A6：直接打開系統設定落在「一般」（第一個分頁）
        redirectTo: RoutesCatalog.ADMIN_SETTINGS_GENERAL.relativePath,
      },
      {
        path: RoutesCatalog.ADMIN_CAMPUSES.relativePath,
        loadComponent: () =>
          import('@features/admin/pages/campuses/campuses.page').then((m) => m.CampusesPage),
        data: { page: RoutesCatalog.ADMIN_CAMPUSES },
      },
      {
        path: RoutesCatalog.ADMIN_SCHOOLS.relativePath,
        loadComponent: () =>
          import('@features/admin/pages/schools/schools.page').then((m) => m.SchoolsPage),
        data: { page: RoutesCatalog.ADMIN_SCHOOLS },
      },
      {
        path: RoutesCatalog.ADMIN_SCHOOL_CALENDAR.relativePath,
        loadComponent: () =>
          import('@features/admin/pages/schools/school-calendar/school-calendar.page').then(
            (m) => m.SchoolCalendarPage,
          ),
        data: { page: RoutesCatalog.ADMIN_SCHOOL_CALENDAR },
      },
      {
        path: RoutesCatalog.ADMIN_SUBJECTS.relativePath,
        loadComponent: () =>
          import('@features/admin/pages/subjects/subjects.page').then((m) => m.SubjectsPage),
        data: { page: RoutesCatalog.ADMIN_SUBJECTS },
      },
      {
        path: RoutesCatalog.ADMIN_SETTINGS_GENERAL.relativePath,
        loadComponent: () =>
          import('@features/admin/pages/settings/settings.page').then((m) => m.SettingsPage),
        data: { page: RoutesCatalog.ADMIN_SETTINGS_GENERAL },
      },
    ],
  },
  // 舊網址：四頁收進 /admin/settings 之前的位置。別人存的書籤與外部連結
  // 不該 404 —— 留著 redirect，不設期限（成本是三行，拿掉的收益是零）。
  { path: 'campuses', redirectTo: 'settings/campuses' },
  { path: 'schools', redirectTo: 'settings/schools' },
  { path: 'subjects', redirectTo: 'settings/subjects' },
  {
    path: RoutesCatalog.ADMIN_COURSES.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/courses/courses.page').then((m) => m.CoursesPage),
    data: { page: RoutesCatalog.ADMIN_COURSES },
  },
  // 手機整頁表單（#2396 L4）：`new` 排在 `:classId` 前面，不然被當成班級 id
  ...[RoutesCatalog.ADMIN_CLASS_NEW, RoutesCatalog.ADMIN_CLASS_EDIT].map((page) => ({
    path: page.relativePath,
    canDeactivate: [formPageLeaveGuard],
    loadComponent: () =>
      import('@features/admin/pages/courses/class-form-page/class-form.page').then(
        (m) => m.ClassFormPage,
      ),
    data: { page },
  })),
  {
    path: RoutesCatalog.ADMIN_CLASS_DETAIL.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/courses/class-detail/class-detail.page').then(
        (m) => m.ClassDetailPage,
      ),
    data: { page: RoutesCatalog.ADMIN_CLASS_DETAIL },
  },

  {
    path: RoutesCatalog.ADMIN_FEE_TEMPLATES.relativePath,
    loadComponent: () =>
      import('@features/admin/pages/fee-templates/fee-templates.component').then(
        (m) => m.FeeTemplatesComponent,
      ),
    data: { page: RoutesCatalog.ADMIN_FEE_TEMPLATES },
    canActivate: [permissionGuard('manage_finance')],
  },
  {
    path: RoutesCatalog.ADMIN_STAFF.relativePath,
    loadComponent: () => import('@features/admin/pages/staff/staff.page').then((m) => m.StaffPage),
    data: { page: RoutesCatalog.ADMIN_STAFF },
    canActivate: [permissionGuard('manage_staff')],
  },
  {
    path: '',
    redirectTo: RoutesCatalog.ADMIN_DASHBOARD.relativePath,
    pathMatch: 'full',
  },
];
