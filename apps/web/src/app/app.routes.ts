import { Routes } from '@angular/router';
import { authGuard } from '@core/auth.guard';
import { parentOnlyGuard, roleGuard } from '@core/role.guard';
import { gettingStartedGuard, setupGuard } from '@core/setup.guard';
import { permissionGuard } from '@core/permission.guard';
import { guestGuard } from '@core/guest.guard';
import { RoutesCatalog, type RouteObj } from '@core/smart-enums/routes-catalog';
import { NARROW_OWN_TRANSITION } from '@core/route-transition';
import { joinRedirectGuard } from '@features/public/pages/join/join.guard';
import { formPageLeaveGuard } from '@shared/utils/form-page-leave.guard';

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
function guardsFor(route: RouteObj) {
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
        path: RoutesCatalog.PUBLIC_LOGIN.relativePath,
        loadComponent: () =>
          import('@features/public/pages/login/login.component').then((m) => m.LoginComponent),
        canActivate: guardsFor(RoutesCatalog.PUBLIC_LOGIN),
      },
      {
        // 一次性登入連結的落點（QR 指這裡）：一般瀏覽器由 joinRedirectGuard 在啟用前導去兌換，
        // 元件只在 LINE 內建瀏覽器／缺 token 時畫出來
        path: RoutesCatalog.PUBLIC_JOIN.relativePath,
        loadComponent: () =>
          import('@features/public/pages/join/join.component').then((m) => m.JoinComponent),
        canActivate: [joinRedirectGuard],
      },
      {
        // 「誰進得來」的理由寫在 `RoutesCatalog.PUBLIC_LINK_LINE` 的宣告旁邊（#693）
        path: RoutesCatalog.PUBLIC_LINK_LINE.relativePath,
        loadComponent: () =>
          import('@features/public/pages/link-line/link-line.component').then(
            (m) => m.LinkLineComponent,
          ),
        canActivate: guardsFor(RoutesCatalog.PUBLIC_LINK_LINE),
      },
      {
        // 同上 —— 理由在 `RoutesCatalog.PUBLIC_SELECT_ROLE` 的宣告旁邊
        path: RoutesCatalog.PUBLIC_SELECT_ROLE.relativePath,
        loadComponent: () =>
          import('@features/select-role/select-role.component').then((m) => m.SelectRoleComponent),
        canActivate: guardsFor(RoutesCatalog.PUBLIC_SELECT_ROLE),
      },
      {
        path: RoutesCatalog.PUBLIC_TRIAL.relativePath,
        loadComponent: () =>
          import('@features/public/pages/trial/trial.component').then((m) => m.TrialComponent),
      },
      {
        path: RoutesCatalog.PUBLIC_ENROLLMENT.relativePath,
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
    path: RoutesCatalog.KIOSK_CHECKIN.relativePath,
    canActivate: [authGuard, roleGuard('kiosk')],
    loadComponent: () =>
      import('@features/kiosk/pages/checkin/kiosk-checkin.page').then((m) => m.KioskCheckinPage),
  },
  // 機台只有打卡一頁：`/kiosk`、打錯的子路徑都回打卡頁，不要掉進最下面的 wildcard（#2868）
  {
    path: 'kiosk',
    children: [{ path: '**', redirectTo: RoutesCatalog.KIOSK_CHECKIN.absolutePath }],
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
        path: RoutesCatalog.ADMIN_ROOT.relativePath,
        canActivate: [roleGuard('admin')],
        children: [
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
            path: RoutesCatalog.ADMIN_SESSIONS_WEEK.relativePath,
            loadComponent: () =>
              import('@features/admin/pages/sessions/sessions-week.page').then(
                (m) => m.SessionsWeekPage,
              ),
            data: { page: RoutesCatalog.ADMIN_SESSIONS_WEEK },
          },
          {
            path: RoutesCatalog.ADMIN_ATTENDANCE.relativePath,
            redirectTo: RoutesCatalog.ADMIN_SESSIONS.relativePath,
          },
          {
            path: RoutesCatalog.ADMIN_LEAVE.relativePath,
            loadComponent: () =>
              import('@features/admin/pages/leave/leave.page').then((m) => m.LeavePage),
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
              import('@features/admin/pages/contact-book/contact-book.page').then(
                (m) => m.ContactBookPage,
              ),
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
              import('@features/admin/pages/grades/grades.component').then(
                (m) => m.GradesComponent,
              ),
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
                  import('@features/admin/pages/grades/exams/score-entry/score-entry.component').then(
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
              import('@features/admin/pages/changes/changes.component').then(
                (m) => m.ChangesComponent,
              ),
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
              import('@shared/components/me-settings/me-settings.page').then(
                (m) => m.MeSettingsPage,
              ),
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
              import('@features/admin/pages/enrollments/enrollments.page').then(
                (m) => m.EnrollmentsPage,
              ),
            data: { page: RoutesCatalog.ADMIN_ENROLLMENTS },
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
                  import('@features/admin/pages/campuses/campuses.page').then(
                    (m) => m.CampusesPage,
                  ),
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
                  import('@features/admin/pages/subjects/subjects.page').then(
                    (m) => m.SubjectsPage,
                  ),
                data: { page: RoutesCatalog.ADMIN_SUBJECTS },
              },
              {
                path: RoutesCatalog.ADMIN_SETTINGS_GENERAL.relativePath,
                loadComponent: () =>
                  import('@features/admin/pages/settings/settings.page').then(
                    (m) => m.SettingsPage,
                  ),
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
            loadComponent: () =>
              import('@features/admin/pages/staff/staff.page').then((m) => m.StaffPage),
            data: { page: RoutesCatalog.ADMIN_STAFF },
            canActivate: [permissionGuard('manage_staff')],
          },
          {
            path: '',
            redirectTo: RoutesCatalog.ADMIN_DASHBOARD.relativePath,
            pathMatch: 'full',
          },
        ],
      },

      // Teacher
      {
        path: RoutesCatalog.TEACHER_ROOT.relativePath,
        canActivate: [roleGuard('teacher')],
        children: [
          {
            // 老師儀表板已刪除（今日流）—— 它獨有的只有四個數字與兩個連結，
            // 而「今日課表」清單跟課表今天那一屏完全重複。
            // **route 留著當 redirect**：老師可能加了書籤，讓它壞掉沒有任何好處。
            path: RoutesCatalog.TEACHER_DASHBOARD.relativePath,
            redirectTo: RoutesCatalog.TEACHER_SCHEDULE.relativePath,
            pathMatch: 'full',
          },
          {
            path: RoutesCatalog.TEACHER_NOTIFICATIONS.relativePath,
            loadComponent: () =>
              import('@features/teacher/pages/notifications/notifications.component').then(
                (m) => m.NotificationsComponent,
              ),
            data: { page: RoutesCatalog.TEACHER_NOTIFICATIONS },
          },
          {
            path: RoutesCatalog.TEACHER_ME.relativePath,
            loadComponent: () =>
              import('@shared/components/me-settings/me-settings.page').then(
                (m) => m.MeSettingsPage,
              ),
            data: { page: RoutesCatalog.TEACHER_ME },
          },
          {
            path: RoutesCatalog.TEACHER_SCHEDULE.relativePath,
            loadComponent: () =>
              import('@features/teacher/pages/schedule/schedule.page').then((m) => m.SchedulePage),
            data: { page: RoutesCatalog.TEACHER_SCHEDULE },
          },
          {
            path: RoutesCatalog.TEACHER_STUDENTS.relativePath,
            loadComponent: () =>
              import('@features/teacher/pages/students/students.page').then((m) => m.StudentsPage),
            data: { page: RoutesCatalog.TEACHER_STUDENTS },
          },
          {
            path: '',
            redirectTo: RoutesCatalog.TEACHER_SCHEDULE.relativePath,
            pathMatch: 'full',
          },
        ],
      },

      // Parent
      {
        path: RoutesCatalog.PARENT_ROOT.relativePath,
        // 學生帳號 v1：學生本人走同一套家長端；錢與申請那幾頁再掛 parentOnlyGuard
        canActivate: [roleGuard('parent', 'student')],
        children: [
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
              import('@features/parent/pages/attendance/attendance.page').then(
                (m) => m.AttendancePage,
              ),
            data: { page: RoutesCatalog.PARENT_ATTENDANCE },
          },
          {
            path: RoutesCatalog.PARENT_SCHEDULE.relativePath,
            loadComponent: () =>
              import('@features/parent/pages/schedule/schedule.component').then(
                (m) => m.ScheduleComponent,
              ),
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
              import('@features/parent/pages/grades/grades.component').then(
                (m) => m.GradesComponent,
              ),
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
              import('@features/parent/pages/renewal/renewal.component').then(
                (m) => m.RenewalComponent,
              ),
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
              import('@shared/components/me-settings/me-settings.page').then(
                (m) => m.MeSettingsPage,
              ),
            data: { page: RoutesCatalog.PARENT_ME },
          },
          {
            path: '',
            redirectTo: RoutesCatalog.PARENT_DASHBOARD.relativePath,
            pathMatch: 'full',
          },
        ],
      },
    ],
  },
  { path: '**', redirectTo: 'login' },
];
