import type { Routes } from '@angular/router';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';

/**
 * teacher 端的子路由（#3031）：由 `app.routes.ts` 以 `loadChildren` 載入，不進 initial bundle——
 * 其他角色的人不用下載這張表，多加一頁也不會讓 initial 變大。角色 guard 掛在 app.routes 那一層。
 */
export const TEACHER_ROUTES: Routes = [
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
      import('@shared/components/me-settings/me-settings.page').then((m) => m.MeSettingsPage),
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
    path: RoutesCatalog.TEACHER_GRADES.relativePath,
    loadComponent: () =>
      import('@features/teacher/pages/grades/grades.page').then((m) => m.GradesPage),
    data: { page: RoutesCatalog.TEACHER_GRADES },
  },
  {
    path: RoutesCatalog.TEACHER_CLASS_LOGS.relativePath,
    loadComponent: () =>
      import('@features/teacher/pages/class-logs/class-logs.page').then((m) => m.ClassLogsPage),
    data: { page: RoutesCatalog.TEACHER_CLASS_LOGS },
  },
  {
    // 登分頁跟管理端同一個元件（#3122）；`teacher: true` 經 withComponentInputBinding 進元件的 input，
    // 決定返回連結、只列自己班的學生、不給「加入其他學生」等差異
    path: RoutesCatalog.TEACHER_GRADES_SCORE_ENTRY.relativePath,
    loadComponent: () =>
      import('@shared/components/score-entry/score-entry.component').then(
        (m) => m.ScoreEntryComponent,
      ),
    data: { page: RoutesCatalog.TEACHER_GRADES_SCORE_ENTRY, teacher: true },
    canDeactivate: [
      (component: { canDeactivate: () => boolean | Promise<boolean> }) =>
        component.canDeactivate(),
    ],
  },
  {
    path: '',
    redirectTo: RoutesCatalog.TEACHER_SCHEDULE.relativePath,
    pathMatch: 'full',
  },
];
