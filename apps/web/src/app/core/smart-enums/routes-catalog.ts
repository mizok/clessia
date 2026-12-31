import { UserType } from './user-type';
import { NavigationGroup } from './navigation-group';
import { RoutePaths } from './route-paths';

export class RouteObj {
  constructor(
    public readonly relativePath: string,
    public readonly absolutePath: string,
    public readonly label: string,
    public readonly role: UserType | undefined,
    public readonly icon: string,
    public readonly showInMenu: boolean = true,
    public readonly group?: NavigationGroup,
    /**
     * 這個頁面額外需要的細部權限（`user_roles.permissions` 裡的值）。
     *
     * **每條路由自己的值**，不是一個全域的「財務」開關：金流頁填 `manage_finance`（會寫），
     * 營收報表填 `view_reports`（唯讀）—— 老闆可能只給主任看報表而不給動錢。
     *
     * 填了它有兩個效果，兩個都必要：`NavigationService` 把選單項藏起來（不要讓人點到
     * 必然失敗的按鈕），`app.routes.ts` 掛 `permissionGuard`（藏起入口擋不住直接打網址）。
     * 兩者是否同步由 `app.routes.spec.ts` 斷言。
     *
     * 前端這層**不是安全邊界** —— 真正的把關在 Hono middleware 的 `requirePermission`。
     *
     * 給陣列＝**任一個就看得到、進得來**（`anyPermission`）：停課沒補課頁課程管理與財務管理都要進來，
     * 各自能做什麼再由頁面與 API 分（#3472，擁有者 12-27）。
     */
    public readonly permission?: PagePermission,
    /**
     * 這條路由**誰進得來** —— 只對 `role` 是 `undefined` 的公開殼子路由有意義（#693）。
     *
     * 帶 `role` 的路由不需要填：它們掛在需要登入的 shell 底下，
     * 「要登入 + 限某角色」由 `role` 本身講完了。
     *
     * 填了它有兩個效果，兩個都必要（**跟 `permission` 同一個模式**）：
     * `app.routes.ts` 據此掛 guard，UI 地圖生成器據此寫「誰進得來」那一欄。
     * 兩者是否同步由 `app.routes.spec.ts` 斷言 —— **兩個方向都斷言**：
     * 宣告了要有 guard，掛了 guard 也要有宣告。
     *
     * **為什麼不讓生成器去讀 `app.routes.ts`**：guard 住在那裡，而生成器是
     * `import` 這個類別本人（刻意不 parse 原始碼）。沒有這個欄位的話它看不到 guard，
     * 於是把「沒有角色」翻譯成「公開（未登入可進）」—— **多講了一句它查不到的話**，
     * 而那句話印在「不要手改」的生成區塊裡，讀的人不會去質疑它。
     */
    public readonly access: RouteAccess = 'public',
  ) {}
}

/**
 * 公開殼子路由的進入條件。
 *
 * - `public` —— 誰都進得來（`/trial`、`/enrollment`）
 * - `guest-only` —— **登入著的人進不去**，會被導去自己的角色 shell（`/login`）
 * - `authenticated` —— **未登入進不去**（`/link-line`、`/select-role`）
 */
export type RouteAccess = 'public' | 'guest-only' | 'authenticated';

/** 頁面要的細部權限：一個，或幾個裡任一個（見 `RouteObj.permission`） */
export type PagePermission = string | readonly string[];

/** 管理端每一位都進得來的頁：儀表板（被擋的人導回這裡，擋了會繞圈）、收到的通知、自己的設定 */
const EVERY_ADMIN = null;

export class RoutesCatalog {
  public static readonly values: RouteObj[] = [];

  // Public
  public static readonly PUBLIC_LOGIN = this.register(
    RoutePaths.PUBLIC_LOGIN.relativePath,
    RoutePaths.PUBLIC_LOGIN.absolutePath,
    '登入',
    undefined,
    'pi-sign-in',
    true,
    undefined,
    undefined,
    // 登入著的人不該再看到登入頁 —— `guestGuard` 把他導去自己的角色 shell
    RoutePaths.PUBLIC_LOGIN.access,
  );
  public static readonly PUBLIC_TRIAL = this.register(
    RoutePaths.PUBLIC_TRIAL.relativePath,
    RoutePaths.PUBLIC_TRIAL.absolutePath,
    '試聽申請',
    undefined,
    'pi-headphones',
  );
  public static readonly PUBLIC_ENROLLMENT = this.register(
    RoutePaths.PUBLIC_ENROLLMENT.relativePath,
    RoutePaths.PUBLIC_ENROLLMENT.absolutePath,
    '我要報名',
    undefined,
    'pi-file-edit',
  );
  /**
   * 一次性登入連結的落點頁（QR 指這裡，不指 verify）：誰都進得來 —— 來的人還沒登入，
   * 一般瀏覽器在 guard 就被導去兌換，LINE 內建瀏覽器只看到「即將轉至系統瀏覽器」的卡。
   * **不是一頁**：手機殼層不把它當本頁插進分頁列（public-shell `navItems`，擁有者 12-04）
   */
  public static readonly PUBLIC_JOIN = this.register(
    RoutePaths.PUBLIC_JOIN.relativePath,
    RoutePaths.PUBLIC_JOIN.absolutePath,
    '轉到瀏覽器',
    undefined,
    'pi-link',
    false,
  );
  public static readonly PUBLIC_LINK_LINE = this.register(
    RoutePaths.PUBLIC_LINK_LINE.relativePath,
    RoutePaths.PUBLIC_LINK_LINE.absolutePath,
    '綁定 LINE',
    undefined,
    'pi-link',
    false,
    undefined,
    undefined,
    // 一次性連結兌換完落在這裡 —— 沒登入就沒有帳號可以綁
    RoutePaths.PUBLIC_LINK_LINE.access,
  );
  public static readonly PUBLIC_SELECT_ROLE = this.register(
    RoutePaths.PUBLIC_SELECT_ROLE.relativePath,
    RoutePaths.PUBLIC_SELECT_ROLE.absolutePath,
    '選擇身分',
    undefined,
    'pi-users',
    false,
    undefined,
    undefined,
    // 多重角色的人登入後落在這裡 —— 沒登入就沒有角色可選。
    // guest.guard / role.guard / LINE callbackURL 都指向這條路由。
    RoutePaths.PUBLIC_SELECT_ROLE.access,
  );

  // Admin
  public static readonly ADMIN_ROOT = this.registerAdmin(
    EVERY_ADMIN,
    RoutePaths.ADMIN_ROOT.relativePath,
    RoutePaths.ADMIN_ROOT.absolutePath,
    '管理員',
    'pi-shield',
    false,
  );
  // Ungrouped
  // Ungrouped
  public static readonly ADMIN_DASHBOARD = this.registerAdmin(
    EVERY_ADMIN,
    'dashboard',
    '/admin/dashboard',
    '儀表板',
    'pi-home',
  );
  public static readonly ADMIN_NOTIFICATIONS = this.registerAdmin(
    EVERY_ADMIN,
    'notifications',
    '/admin/notifications',
    '通知中心',
    'pi-bell',
  );
  /** 個人設定（頭像選單進來，三個身分共用 `MeSettingsPage`，計畫席 12-12）：不進選單 */
  public static readonly ADMIN_ME = this.registerAdmin(
    EVERY_ADMIN,
    'me',
    '/admin/me',
    '個人設定',
    'pi-cog',
    false,
  );
  // Group: 課務管理
  public static readonly ADMIN_COURSES = this.registerAdmin(
    'manage_courses',
    'courses',
    '/admin/courses',
    '課程管理',
    'pi-users',
    true,
    NavigationGroup.ADMIN_ACADEMICS,
  );
  // 開課班表單的手機整頁（#2396 L4）；桌機照舊是對話框。`classes/new` 要排在詳情前（app.routes）
  public static readonly ADMIN_CLASS_NEW = this.registerAdmin(
    'manage_courses',
    'courses/:courseId/classes/new',
    '/admin/courses/:courseId/classes/new',
    '新增班級',
    'pi-users',
    false,
    NavigationGroup.ADMIN_ACADEMICS,
  );
  public static readonly ADMIN_CLASS_EDIT = this.registerAdmin(
    'manage_courses',
    'courses/:courseId/classes/:classId/edit',
    '/admin/courses/:courseId/classes/:classId/edit',
    '編輯班級',
    'pi-users',
    false,
    NavigationGroup.ADMIN_ACADEMICS,
  );
  public static readonly ADMIN_CLASS_DETAIL = this.registerAdmin(
    'manage_courses',
    'courses/:courseId/classes/:classId',
    '/admin/courses/:courseId/classes/:classId',
    '開課班詳情',
    'pi-users',
    false,
    NavigationGroup.ADMIN_ACADEMICS,
  );
  public static readonly ADMIN_SESSIONS = this.registerAdmin(
    'basic_operations',
    'sessions',
    '/admin/sessions',
    '課堂管理',
    'pi-list',
    true,
    NavigationGroup.ADMIN_ACADEMICS,
  );
  /**
   * 停課沒補課（#3472）：課程管理（排補課、看不到金額）與財務管理（退錢或不退）都進得來（擁有者 12-27）。
   * 放「課務管理」：只有課程管理的人進不了帳單頁。買堂數的班還沒列（#3572 第 3 項），頁面上方那行寫明。
   */
  public static readonly ADMIN_CANCELLED_UNMADE = this.registerAdmin(
    ['manage_courses', 'manage_finance'],
    'cancelled-unmade',
    '/admin/cancelled-unmade',
    '停課沒補課',
    'pi-calendar-times',
    true,
    NavigationGroup.ADMIN_ACADEMICS,
  );
  /** 週總覽（12-05：從課表的日／週切換獨立成頁；桌機限定，手機導回課表） */
  public static readonly ADMIN_SESSIONS_WEEK = this.registerAdmin(
    'basic_operations',
    'sessions/week',
    '/admin/sessions/week',
    '週總覽',
    'pi-calendar',
    false,
    NavigationGroup.ADMIN_ACADEMICS,
  );
  public static readonly ADMIN_CHANGES = this.registerAdmin(
    'basic_operations',
    'changes',
    '/admin/changes',
    '課務異動',
    'pi-history',
    true,
    NavigationGroup.ADMIN_ACADEMICS,
  );
  public static readonly ADMIN_ATTENDANCE = this.registerAdmin(
    // 只是轉址到課表，轉址的路由掛不了 guard；權限由課表那頁看
    EVERY_ADMIN,
    'attendance',
    '/admin/attendance',
    '課堂出勤紀錄',
    'pi-check-circle',
    false,
    NavigationGroup.ADMIN_ACADEMICS,
  );

  // Group: 學務管理
  public static readonly ADMIN_STUDENTS = this.registerAdmin(
    'basic_operations',
    'students',
    '/admin/students',
    '學生管理',
    'pi-users',
    true,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  // 學生表單的手機整頁（#2396 L4）；桌機照舊是對話框。`students/new` 要排在詳情前（app.routes）
  public static readonly ADMIN_STUDENT_NEW = this.registerAdmin(
    'manage_students',
    'students/new',
    '/admin/students/new',
    '新增學生',
    'pi-user',
    false,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  public static readonly ADMIN_STUDENT_EDIT = this.registerAdmin(
    'manage_students',
    'students/:id/edit',
    '/admin/students/:id/edit',
    '編輯學生資料',
    'pi-user',
    false,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  public static readonly ADMIN_STUDENT_DETAIL = this.registerAdmin(
    'basic_operations',
    'students/:id',
    '/admin/students/:id',
    '學生詳情',
    'pi-user',
    false,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  public static readonly ADMIN_PARENTS = this.registerAdmin(
    'manage_students',
    'parents',
    '/admin/parents',
    '家長管理',
    'pi-user',
    true,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  // #1245：公開報名／試聽表單送進來、還沒建檔的申請。個資 —— 讀也要 manage_students
  public static readonly ADMIN_APPLICATIONS = this.registerAdmin(
    'manage_students',
    'applications',
    '/admin/applications',
    '公開申請',
    'pi-inbox',
    true,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  public static readonly ADMIN_ENROLLMENTS = this.registerAdmin(
    'manage_students',
    'enrollments',
    '/admin/enrollments',
    '報名進出',
    'pi-sign-in',
    true,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  public static readonly ADMIN_LEAVE = this.registerAdmin(
    'basic_operations',
    'leave',
    '/admin/leave',
    '學生請假管理',
    'pi-file',
    true,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  // 沒有 permission：後端的 mount 是 `['admin', 'teacher']`，只有角色沒有 permission
  // （`apps/api/src/index.ts`）。掛一個後端不檢查的 permissionGuard 只會得到
  // 「選單藏起來但直接打網址就進得去」。見 kb/wiki/architecture/admin-contact-book-page.md
  public static readonly ADMIN_CONTACT_BOOK = this.registerAdmin(
    'basic_operations',
    'contact-book',
    '/admin/contact-book',
    '聯絡簿',
    'pi-book',
    true,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  // #1127：行政開的到班打卡站（跟門口機台同一個元件）。後端寫入門檻是 basic_operations
  public static readonly ADMIN_CHECKIN = this.registerAdmin(
    'basic_operations',
    'checkin',
    '/admin/checkin',
    '到班打卡',
    'pi-qrcode',
    true,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  // Group: 考務與成績
  public static readonly ADMIN_GRADES = this.registerAdmin(
    'basic_operations',
    'grades',
    '/admin/grades',
    '考務與成績',
    'pi-chart-line',
    false,
    NavigationGroup.ADMIN_LEARNING_CENTER,
  );
  public static readonly ADMIN_GRADES_EXAMS = this.registerAdmin(
    'basic_operations',
    'grades/exams',
    '/admin/grades/exams',
    '考試管理',
    'pi-megaphone',
    true,
    NavigationGroup.ADMIN_LEARNING_CENTER,
  );
  public static readonly ADMIN_GRADES_SCORE_ENTRY = this.registerAdmin(
    'basic_operations',
    'grades/exams/:type/:id/scores',
    '/admin/grades/exams/:type/:id/scores',
    '成績登錄',
    'pi-pencil',
    false,
    NavigationGroup.ADMIN_LEARNING_CENTER,
  );
  public static readonly ADMIN_GRADES_OVERVIEW = this.registerAdmin(
    'basic_operations',
    'grades/overview',
    '/admin/grades/overview',
    '成績總覽',
    'pi-table',
    true,
    NavigationGroup.ADMIN_LEARNING_CENTER,
  );
  public static readonly ADMIN_GRADES_OVERVIEW_STUDENT = this.registerAdmin(
    'basic_operations',
    'grades/overview/student',
    '/admin/grades/overview/student',
    '學生視角',
    'pi-user',
    false,
    NavigationGroup.ADMIN_LEARNING_CENTER,
  );
  public static readonly ADMIN_GRADES_OVERVIEW_CLASS = this.registerAdmin(
    'basic_operations',
    'grades/overview/class',
    '/admin/grades/overview/class',
    '班級視角',
    'pi-building',
    false,
    NavigationGroup.ADMIN_LEARNING_CENTER,
  );
  public static readonly ADMIN_GRADES_OVERVIEW_EXAM = this.registerAdmin(
    'basic_operations',
    'grades/overview/exam',
    '/admin/grades/overview/exam',
    '考試視角',
    'pi-file-edit',
    false,
    NavigationGroup.ADMIN_LEARNING_CENTER,
  );

  // Group: 行政財務
  public static readonly ADMIN_FEE_TEMPLATES = this.registerAdmin(
    'manage_finance',
    'fee-templates',
    '/admin/fee-templates',
    '費用方案管理',
    'pi-wallet',
    true,
    NavigationGroup.ADMIN_FINANCE,
  );
  public static readonly ADMIN_MEALS = this.registerAdmin(
    'manage_finance',
    'meals',
    '/admin/meals',
    '餐費管理',
    'pi-dollar',
    true,
    NavigationGroup.ADMIN_FINANCE,
  );
  public static readonly ADMIN_PAYMENTS = this.registerAdmin(
    'manage_finance',
    'payments',
    '/admin/payments',
    '繳費紀錄',
    'pi-credit-card',
    true,
    NavigationGroup.ADMIN_FINANCE,
  );
  /** 班結束後要處理（#3404）：從收費頁待辦、通知、班級頁進來，不放選單 */
  public static readonly ADMIN_CLASS_SETTLE = this.registerAdmin(
    'manage_finance',
    'payments/class-end',
    '/admin/payments/class-end',
    '班結束後要處理',
    'pi-flag',
    false,
    NavigationGroup.ADMIN_FINANCE,
  );
  public static readonly ADMIN_REPORTS = this.registerAdmin(
    'view_reports',
    'reports',
    '/admin/reports',
    '營收報表',
    'pi-chart-bar',
    true,
    NavigationGroup.ADMIN_FINANCE,
  );

  // Group: 人事管理
  public static readonly ADMIN_STAFF = this.registerAdmin(
    // #1059（使用者裁決，推翻 #1027）：只有能管人員的管理員進得了這頁。
    // **API 讀取刻意不鎖**（`mount('/api/staff', …, { write: 'manage_staff' })`）——
    // 排課指派、代課、人員挑選器都要讀人員清單。
    'manage_staff',
    'staff',
    '/admin/staff',
    '人員管理',
    'pi-id-card',
    true,
    NavigationGroup.ADMIN_STAFF,
  );

  // Group: 系統設定
  //
  // 分校 / 學校 / 科目 / 一般收在 `/admin/settings` 底下當四個 tab，側欄只留一項。
  // 四個子項 `showInMenu = false` —— 它們仍然是有效路由（tab 切換、直接打網址、
  // 書籤都到得了），只是不各自佔一格選單。舊網址在 `app.routes.ts` 有 redirect。
  public static readonly ADMIN_SETTINGS = this.registerAdmin(
    'manage_org_settings',
    'settings',
    '/admin/settings',
    '系統設定',
    'pi-cog',
    true,
    NavigationGroup.ADMIN_SETTINGS,
  );
  public static readonly ADMIN_CAMPUSES = this.registerAdmin(
    'manage_org_settings',
    'campuses',
    '/admin/settings/campuses',
    '分校設定',
    'pi-building',
    false,
    NavigationGroup.ADMIN_SETTINGS,
  );
  public static readonly ADMIN_SCHOOLS = this.registerAdmin(
    'manage_org_settings',
    'schools',
    '/admin/settings/schools',
    '學校管理',
    'pi-building-columns',
    false,
    NavigationGroup.ADMIN_SETTINGS,
  );
  /** 單校整學期行事曆（#1160）：學校分頁的子頁，殼的分頁仍亮「學校」 */
  public static readonly ADMIN_SCHOOL_CALENDAR = this.registerAdmin(
    'manage_org_settings',
    'schools/:id/calendar',
    '/admin/settings/schools/:id/calendar',
    '學校行事曆',
    'pi-calendar',
    false,
    NavigationGroup.ADMIN_SETTINGS,
  );
  public static readonly ADMIN_SUBJECTS = this.registerAdmin(
    'manage_org_settings',
    'subjects',
    '/admin/settings/subjects',
    '科目管理',
    'pi-tag',
    false,
    NavigationGroup.ADMIN_SETTINGS,
  );
  public static readonly ADMIN_SETTINGS_GENERAL = this.registerAdmin(
    'manage_org_settings',
    'general',
    '/admin/settings/general',
    '一般設定',
    'pi-cog',
    false,
    NavigationGroup.ADMIN_SETTINGS,
  );

  /**
   * 開始使用（易用性策略第 1 線；擁有者 12-11 裁從設定中心分頁移出成獨立頁）：新機構從零建到第一筆報名。
   * 只在建置未完成時存在：未完成時管理端首頁導來、「更多」的設定段列它；完成後這個網址導回儀表板。
   * `showInMenu` false：選單列不列看建置狀態，由 `NavigationService` 自己決定。
   */
  public static readonly ADMIN_GETTING_STARTED = this.registerAdmin(
    'manage_org_settings',
    'getting-started',
    '/admin/getting-started',
    '開始使用',
    'pi-check-square',
    false,
  );

  // Teacher
  public static readonly TEACHER_ROOT = this.register(
    RoutePaths.TEACHER_ROOT.relativePath,
    RoutePaths.TEACHER_ROOT.absolutePath,
    '老師',
    UserType.TEACHER,
    'pi-user',
    false,
  );
  // Ungrouped
  /**
   * 已刪除的頁面，**只留著讓舊書籤 redirect 到課表**（今日流）。
   * `showInMenu: false` —— 選單不再出現它。
   */
  public static readonly TEACHER_DASHBOARD = this.register(
    'dashboard',
    '/teacher/dashboard',
    '儀表板',
    UserType.TEACHER,
    'pi-home',
    false,
  );
  public static readonly TEACHER_NOTIFICATIONS = this.register(
    'notifications',
    '/teacher/notifications',
    '通知中心',
    UserType.TEACHER,
    'pi-bell',
  );
  /** 個人設定（頭像選單進來，三個身分共用 `MeSettingsPage`，計畫席 12-12）：不進選單 */
  public static readonly TEACHER_ME = this.register(
    'me',
    '/teacher/me',
    '個人設定',
    UserType.TEACHER,
    'pi-cog',
    false,
  );

  // Group: 教學課務
  public static readonly TEACHER_SCHEDULE = this.register(
    'schedule',
    '/teacher/schedule',
    '課表',
    UserType.TEACHER,
    'pi-calendar',
    true,
    NavigationGroup.TEACHER_ACADEMICS,
  );
  public static readonly TEACHER_STUDENTS = this.register(
    'students',
    '/teacher/students',
    '學生',
    UserType.TEACHER,
    'pi-users',
    true,
    NavigationGroup.TEACHER_ACADEMICS,
  );
  /** 老師端成績登錄（#3122）：我任課班的補習班考試 → 點一場登分。選單排在「學生」之後 */
  public static readonly TEACHER_GRADES = this.register(
    'grades',
    '/teacher/grades',
    '成績登錄',
    UserType.TEACHER,
    'pi-pencil',
    true,
    NavigationGroup.TEACHER_ACADEMICS,
  );
  /** 登分頁：跟管理端同一個元件（`shared/components/score-entry`），只有補習班考試 */
  public static readonly TEACHER_GRADES_SCORE_ENTRY = this.register(
    'grades/:id',
    '/teacher/grades/:id',
    '成績登錄',
    UserType.TEACHER,
    'pi-pencil',
    false,
    NavigationGroup.TEACHER_ACADEMICS,
  );

  /** 老師端聯絡簿（#3122 第二張）：這段期間我上過的課，哪幾堂還沒寫。issue 叫「課堂日誌」，擁有者 12-19 裁選單叫「聯絡簿」 */
  public static readonly TEACHER_CLASS_LOGS = this.register(
    'class-logs',
    '/teacher/class-logs',
    '聯絡簿',
    UserType.TEACHER,
    'pi-book',
    true,
    NavigationGroup.TEACHER_ACADEMICS,
  );

  // Parent
  public static readonly PARENT_ROOT = this.register(
    RoutePaths.PARENT_ROOT.relativePath,
    RoutePaths.PARENT_ROOT.absolutePath,
    '家長',
    UserType.PARENT,
    'pi-user',
    false,
  );
  // Ungrouped
  public static readonly PARENT_DASHBOARD = this.register(
    'dashboard',
    '/parent/dashboard',
    '儀表板',
    UserType.PARENT,
    'pi-home',
  );
  public static readonly PARENT_NOTIFICATIONS = this.register(
    'notifications',
    '/parent/notifications',
    '通知中心',
    UserType.PARENT,
    'pi-bell',
  );
  /** 個人設定（頭像選單進來，三個身分共用 `MeSettingsPage`，計畫席 12-12）：不進選單 */
  public static readonly PARENT_ME = this.register(
    'me',
    '/parent/me',
    '個人設定',
    UserType.PARENT,
    'pi-cog',
    false,
  );

  // Group: 學習狀況
  public static readonly PARENT_SCHEDULE = this.register(
    'schedule',
    '/parent/schedule',
    '課表查看',
    UserType.PARENT,
    'pi-calendar-plus',
    true,
    NavigationGroup.PARENT_LEARNING,
  );
  public static readonly PARENT_ATTENDANCE = this.register(
    'attendance',
    '/parent/attendance',
    '到班紀錄',
    UserType.PARENT,
    'pi-check-square',
    true,
    NavigationGroup.PARENT_LEARNING,
  );
  public static readonly PARENT_GRADES = this.register(
    'grades',
    '/parent/grades',
    '成績查閱',
    UserType.PARENT,
    'pi-chart-line',
    true,
    NavigationGroup.PARENT_LEARNING,
  );

  // 作業／聯絡簿（學生帳號 v1，計畫席 12-08）：最近 30 天的作業與聯絡簿。學生放主選單、家長在「更多」
  public static readonly PARENT_CONTACT_BOOK = this.register(
    'contact-book',
    '/parent/contact-book',
    '作業／聯絡簿',
    UserType.PARENT,
    'pi-book',
    true,
    NavigationGroup.PARENT_LEARNING,
  );

  // Group: 行政服務
  // 選單順序＝註冊順序：報名申請在試聽申請前面（A6 a6.js 家長「行政服務」，#2016 #6）
  public static readonly PARENT_ENROLLMENT = this.register(
    'enrollment',
    '/parent/enrollment',
    '報名申請',
    UserType.PARENT,
    'pi-user-plus',
    true,
    NavigationGroup.PARENT_SERVICES,
  );
  public static readonly PARENT_TRIAL = this.register(
    'trial',
    '/parent/trial',
    '試聽申請',
    UserType.PARENT,
    'pi-headphones',
    true,
    NavigationGroup.PARENT_SERVICES,
  );
  public static readonly PARENT_ADD_COURSE = this.register(
    'add-course',
    '/parent/add-course',
    '加選課程',
    UserType.PARENT,
    'pi-plus-circle',
    true,
    NavigationGroup.PARENT_SERVICES,
  );
  public static readonly PARENT_RENEWAL = this.register(
    'renewal',
    '/parent/renewal',
    '續課資訊',
    UserType.PARENT,
    'pi-refresh',
    true,
    NavigationGroup.PARENT_SERVICES,
  );

  // Group: 生活與繳費
  public static readonly PARENT_MEALS = this.register(
    'meals',
    '/parent/meals',
    '餐費紀錄',
    UserType.PARENT,
    'pi-dollar',
    true,
    NavigationGroup.PARENT_LIFE_AND_PAYMENTS,
  );
  public static readonly PARENT_PAYMENTS = this.register(
    'payments',
    '/parent/payments',
    '繳費紀錄',
    UserType.PARENT,
    'pi-wallet',
    true,
    NavigationGroup.PARENT_LIFE_AND_PAYMENTS,
  );

  /**
   * 學生帳號 v1（擁有者 12-07 Q2／Q4）：錢與申請只給家長 —— 學生身分選單不出現、路由守衛擋。
   * 請假在到班紀錄頁裡（頁上的鈕依身分收），不在這張表。
   */
  public static readonly PARENT_ONLY: readonly RouteObj[] = [
    RoutesCatalog.PARENT_ENROLLMENT,
    RoutesCatalog.PARENT_TRIAL,
    RoutesCatalog.PARENT_ADD_COURSE,
    RoutesCatalog.PARENT_RENEWAL,
    RoutesCatalog.PARENT_MEALS,
    RoutesCatalog.PARENT_PAYMENTS,
  ];

  // Kiosk（#1127）：不掛 ShellLayout、沒有選單
  public static readonly KIOSK_CHECKIN = this.register(
    RoutePaths.KIOSK_CHECKIN.relativePath,
    RoutePaths.KIOSK_CHECKIN.absolutePath,
    '到班打卡',
    UserType.KIOSK,
    'pi-qrcode',
    false,
  );

  /**
   * 管理端的頁。第一個參數是要什麼權限，**必填**：漏寫就編譯不過，新頁不會忘了決定普通看不看得到（#3705）。
   * 普通只有 `basic_operations`；其餘權限都是高級的（`staff.service.ts` 的 `PERMISSION_LEVEL`）。
   */
  private static registerAdmin(
    permission: PagePermission | typeof EVERY_ADMIN,
    relativePath: string,
    absolutePath: string,
    label: string,
    icon: string,
    showInMenu: boolean = true,
    group?: NavigationGroup,
  ): RouteObj {
    return this.register(
      relativePath,
      absolutePath,
      label,
      UserType.ADMIN,
      icon,
      showInMenu,
      group,
      permission ?? undefined,
    );
  }

  private static register(
    relativePath: string,
    absolutePath: string,
    label: string,
    role: UserType | undefined,
    icon: string,
    showInMenu: boolean = true,
    group?: NavigationGroup,
    permission?: PagePermission,
    access: RouteAccess = 'public',
  ): RouteObj {
    const route = new RouteObj(
      relativePath,
      absolutePath,
      label,
      role,
      icon,
      showInMenu,
      group,
      permission,
      access,
    );
    this.values.push(route);
    return route;
  }

  public static findByAbsolutePath(path: string): RouteObj | undefined {
    return this.values.find((p) => p.absolutePath === path);
  }
}
