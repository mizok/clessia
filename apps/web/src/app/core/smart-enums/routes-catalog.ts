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
  public static readonly ADMIN_ROOT = this.register(
    RoutePaths.ADMIN_ROOT.relativePath,
    RoutePaths.ADMIN_ROOT.absolutePath,
    '管理員',
    UserType.ADMIN,
    'pi-shield',
    false,
  );
  // Ungrouped
  // Ungrouped
  public static readonly ADMIN_DASHBOARD = this.register(
    'dashboard',
    '/admin/dashboard',
    '儀表板',
    UserType.ADMIN,
    'pi-home',
  );
  public static readonly ADMIN_NOTIFICATIONS = this.register(
    'notifications',
    '/admin/notifications',
    '通知中心',
    UserType.ADMIN,
    'pi-bell',
  );
  /** 個人設定（頭像選單進來，三個身分共用 `MeSettingsPage`，計畫席 12-12）：不進選單 */
  public static readonly ADMIN_ME = this.register(
    'me',
    '/admin/me',
    '個人設定',
    UserType.ADMIN,
    'pi-cog',
    false,
  );
  // Group: 課務管理
  public static readonly ADMIN_COURSES = this.register(
    'courses',
    '/admin/courses',
    '課程管理',
    UserType.ADMIN,
    'pi-users',
    true,
    NavigationGroup.ADMIN_ACADEMICS,
  );
  // 開課班表單的手機整頁（#2396 L4）；桌機照舊是對話框。`classes/new` 要排在詳情前（app.routes）
  public static readonly ADMIN_CLASS_NEW = this.register(
    'courses/:courseId/classes/new',
    '/admin/courses/:courseId/classes/new',
    '新增班級',
    UserType.ADMIN,
    'pi-users',
    false,
    NavigationGroup.ADMIN_ACADEMICS,
  );
  public static readonly ADMIN_CLASS_EDIT = this.register(
    'courses/:courseId/classes/:classId/edit',
    '/admin/courses/:courseId/classes/:classId/edit',
    '編輯班級',
    UserType.ADMIN,
    'pi-users',
    false,
    NavigationGroup.ADMIN_ACADEMICS,
  );
  public static readonly ADMIN_CLASS_DETAIL = this.register(
    'courses/:courseId/classes/:classId',
    '/admin/courses/:courseId/classes/:classId',
    '開課班詳情',
    UserType.ADMIN,
    'pi-users',
    false,
    NavigationGroup.ADMIN_ACADEMICS,
  );
  public static readonly ADMIN_SESSIONS = this.register(
    'sessions',
    '/admin/sessions',
    '課堂管理',
    UserType.ADMIN,
    'pi-list',
    true,
    NavigationGroup.ADMIN_ACADEMICS,
  );
  /**
   * 停課沒補課（#3472）：課程管理（排補課、看不到金額）與財務管理（退錢或不退）都進得來（擁有者 12-27）。
   * 放「課務管理」：只有課程管理的人進不了帳單頁。**先不打開**（討論席 12-30，等買堂數 #3589）：
   * 打開時 showInMenu 改 true、拿掉 admin.routes 那條的 canMatch。
   */
  public static readonly ADMIN_CANCELLED_UNMADE = this.register(
    'cancelled-unmade',
    '/admin/cancelled-unmade',
    '停課沒補課',
    UserType.ADMIN,
    'pi-calendar-times',
    false,
    NavigationGroup.ADMIN_ACADEMICS,
    ['manage_courses', 'manage_finance'],
  );
  /** 週總覽（12-05：從課表的日／週切換獨立成頁；桌機限定，手機導回課表） */
  public static readonly ADMIN_SESSIONS_WEEK = this.register(
    'sessions/week',
    '/admin/sessions/week',
    '週總覽',
    UserType.ADMIN,
    'pi-calendar',
    false,
    NavigationGroup.ADMIN_ACADEMICS,
  );
  public static readonly ADMIN_CHANGES = this.register(
    'changes',
    '/admin/changes',
    '課務異動',
    UserType.ADMIN,
    'pi-history',
    true,
    NavigationGroup.ADMIN_ACADEMICS,
  );
  public static readonly ADMIN_ATTENDANCE = this.register(
    'attendance',
    '/admin/attendance',
    '課堂出勤紀錄',
    UserType.ADMIN,
    'pi-check-circle',
    false,
    NavigationGroup.ADMIN_ACADEMICS,
  );

  // Group: 學務管理
  public static readonly ADMIN_STUDENTS = this.register(
    'students',
    '/admin/students',
    '學生管理',
    UserType.ADMIN,
    'pi-users',
    true,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  // 學生表單的手機整頁（#2396 L4）；桌機照舊是對話框。`students/new` 要排在詳情前（app.routes）
  public static readonly ADMIN_STUDENT_NEW = this.register(
    'students/new',
    '/admin/students/new',
    '新增學生',
    UserType.ADMIN,
    'pi-user',
    false,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  public static readonly ADMIN_STUDENT_EDIT = this.register(
    'students/:id/edit',
    '/admin/students/:id/edit',
    '編輯學生資料',
    UserType.ADMIN,
    'pi-user',
    false,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  public static readonly ADMIN_STUDENT_DETAIL = this.register(
    'students/:id',
    '/admin/students/:id',
    '學生詳情',
    UserType.ADMIN,
    'pi-user',
    false,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  public static readonly ADMIN_PARENTS = this.register(
    'parents',
    '/admin/parents',
    '家長管理',
    UserType.ADMIN,
    'pi-user',
    true,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  // #1245：公開報名／試聽表單送進來、還沒建檔的申請。個資 —— 讀也要 manage_students
  public static readonly ADMIN_APPLICATIONS = this.register(
    'applications',
    '/admin/applications',
    '公開申請',
    UserType.ADMIN,
    'pi-inbox',
    true,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
    'manage_students',
  );
  public static readonly ADMIN_ENROLLMENTS = this.register(
    'enrollments',
    '/admin/enrollments',
    '報名進出',
    UserType.ADMIN,
    'pi-sign-in',
    true,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  public static readonly ADMIN_LEAVE = this.register(
    'leave',
    '/admin/leave',
    '學生請假管理',
    UserType.ADMIN,
    'pi-file',
    true,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  // 沒有 permission：後端的 mount 是 `['admin', 'teacher']`，只有角色沒有 permission
  // （`apps/api/src/index.ts`）。掛一個後端不檢查的 permissionGuard 只會得到
  // 「選單藏起來但直接打網址就進得去」。見 kb/wiki/architecture/admin-contact-book-page.md
  public static readonly ADMIN_CONTACT_BOOK = this.register(
    'contact-book',
    '/admin/contact-book',
    '聯絡簿',
    UserType.ADMIN,
    'pi-book',
    true,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
  );
  // #1127：行政開的到班打卡站（跟門口機台同一個元件）。後端寫入門檻是 basic_operations
  public static readonly ADMIN_CHECKIN = this.register(
    'checkin',
    '/admin/checkin',
    '到班打卡',
    UserType.ADMIN,
    'pi-qrcode',
    true,
    NavigationGroup.ADMIN_STUDENT_AFFAIRS,
    'basic_operations',
  );
  // Group: 考務與成績
  public static readonly ADMIN_GRADES = this.register(
    'grades',
    '/admin/grades',
    '考務與成績',
    UserType.ADMIN,
    'pi-chart-line',
    false,
    NavigationGroup.ADMIN_LEARNING_CENTER,
  );
  public static readonly ADMIN_GRADES_EXAMS = this.register(
    'grades/exams',
    '/admin/grades/exams',
    '考試管理',
    UserType.ADMIN,
    'pi-megaphone',
    true,
    NavigationGroup.ADMIN_LEARNING_CENTER,
  );
  public static readonly ADMIN_GRADES_SCORE_ENTRY = this.register(
    'grades/exams/:type/:id/scores',
    '/admin/grades/exams/:type/:id/scores',
    '成績登錄',
    UserType.ADMIN,
    'pi-pencil',
    false,
    NavigationGroup.ADMIN_LEARNING_CENTER,
  );
  public static readonly ADMIN_GRADES_OVERVIEW = this.register(
    'grades/overview',
    '/admin/grades/overview',
    '成績總覽',
    UserType.ADMIN,
    'pi-table',
    true,
    NavigationGroup.ADMIN_LEARNING_CENTER,
  );
  public static readonly ADMIN_GRADES_OVERVIEW_STUDENT = this.register(
    'grades/overview/student',
    '/admin/grades/overview/student',
    '學生視角',
    UserType.ADMIN,
    'pi-user',
    false,
    NavigationGroup.ADMIN_LEARNING_CENTER,
  );
  public static readonly ADMIN_GRADES_OVERVIEW_CLASS = this.register(
    'grades/overview/class',
    '/admin/grades/overview/class',
    '班級視角',
    UserType.ADMIN,
    'pi-building',
    false,
    NavigationGroup.ADMIN_LEARNING_CENTER,
  );
  public static readonly ADMIN_GRADES_OVERVIEW_EXAM = this.register(
    'grades/overview/exam',
    '/admin/grades/overview/exam',
    '考試視角',
    UserType.ADMIN,
    'pi-file-edit',
    false,
    NavigationGroup.ADMIN_LEARNING_CENTER,
  );

  // Group: 行政財務
  public static readonly ADMIN_FEE_TEMPLATES = this.register(
    'fee-templates',
    '/admin/fee-templates',
    '費用方案管理',
    UserType.ADMIN,
    'pi-wallet',
    true,
    NavigationGroup.ADMIN_FINANCE,
    'manage_finance',
  );
  public static readonly ADMIN_MEALS = this.register(
    'meals',
    '/admin/meals',
    '餐費管理',
    UserType.ADMIN,
    'pi-dollar',
    true,
    NavigationGroup.ADMIN_FINANCE,
    'manage_finance',
  );
  public static readonly ADMIN_PAYMENTS = this.register(
    'payments',
    '/admin/payments',
    '繳費紀錄',
    UserType.ADMIN,
    'pi-credit-card',
    true,
    NavigationGroup.ADMIN_FINANCE,
    'manage_finance',
  );
  /** 班結束後要處理（#3404）：從收費頁待辦、通知、班級頁進來，不放選單 */
  public static readonly ADMIN_CLASS_SETTLE = this.register(
    'payments/class-end',
    '/admin/payments/class-end',
    '班結束後要處理',
    UserType.ADMIN,
    'pi-flag',
    false,
    NavigationGroup.ADMIN_FINANCE,
    'manage_finance',
  );
  /** 退費紀錄（#3560）：帳單頁工具列進來，不進選單；麵包屑「帳單 › 退費紀錄」 */
  public static readonly ADMIN_PAYMENT_REFUNDS = this.register(
    'payments/refunds',
    '/admin/payments/refunds',
    '退費紀錄',
    UserType.ADMIN,
    'pi-replay',
    false,
    NavigationGroup.ADMIN_FINANCE,
    'manage_finance',
  );
  public static readonly ADMIN_REPORTS = this.register(
    'reports',
    '/admin/reports',
    '營收報表',
    UserType.ADMIN,
    'pi-chart-bar',
    true,
    NavigationGroup.ADMIN_FINANCE,
    'view_reports',
  );

  // Group: 人事管理
  public static readonly ADMIN_STAFF = this.register(
    'staff',
    '/admin/staff',
    '人員管理',
    UserType.ADMIN,
    'pi-id-card',
    true,
    NavigationGroup.ADMIN_STAFF,
    // #1059（使用者裁決，推翻 #1027）：只有能管人員的管理員進得了這頁。
    // **API 讀取刻意不鎖**（`mount('/api/staff', …, { write: 'manage_staff' })`）——
    // 排課指派、代課、人員挑選器都要讀人員清單。
    'manage_staff',
  );

  // Group: 系統設定
  //
  // 分校 / 學校 / 科目 / 一般收在 `/admin/settings` 底下當四個 tab，側欄只留一項。
  // 四個子項 `showInMenu = false` —— 它們仍然是有效路由（tab 切換、直接打網址、
  // 書籤都到得了），只是不各自佔一格選單。舊網址在 `app.routes.ts` 有 redirect。
  public static readonly ADMIN_SETTINGS = this.register(
    'settings',
    '/admin/settings',
    '系統設定',
    UserType.ADMIN,
    'pi-cog',
    true,
    NavigationGroup.ADMIN_SETTINGS,
  );
  public static readonly ADMIN_CAMPUSES = this.register(
    'campuses',
    '/admin/settings/campuses',
    '分校設定',
    UserType.ADMIN,
    'pi-building',
    false,
    NavigationGroup.ADMIN_SETTINGS,
  );
  public static readonly ADMIN_SCHOOLS = this.register(
    'schools',
    '/admin/settings/schools',
    '學校管理',
    UserType.ADMIN,
    'pi-building-columns',
    false,
    NavigationGroup.ADMIN_SETTINGS,
  );
  /** 單校整學期行事曆（#1160）：學校分頁的子頁，殼的分頁仍亮「學校」 */
  public static readonly ADMIN_SCHOOL_CALENDAR = this.register(
    'schools/:id/calendar',
    '/admin/settings/schools/:id/calendar',
    '學校行事曆',
    UserType.ADMIN,
    'pi-calendar',
    false,
    NavigationGroup.ADMIN_SETTINGS,
  );
  public static readonly ADMIN_SUBJECTS = this.register(
    'subjects',
    '/admin/settings/subjects',
    '科目管理',
    UserType.ADMIN,
    'pi-tag',
    false,
    NavigationGroup.ADMIN_SETTINGS,
  );
  public static readonly ADMIN_SETTINGS_GENERAL = this.register(
    'general',
    '/admin/settings/general',
    '一般設定',
    UserType.ADMIN,
    'pi-cog',
    false,
    NavigationGroup.ADMIN_SETTINGS,
  );

  /**
   * 開始使用（易用性策略第 1 線；擁有者 12-11 裁從設定中心分頁移出成獨立頁）：新機構從零建到第一筆報名。
   * 只在建置未完成時存在：未完成時管理端首頁導來、「更多」的設定段列它；完成後這個網址導回儀表板。
   * `showInMenu` false：選單列不列看建置狀態，由 `NavigationService` 自己決定。
   */
  public static readonly ADMIN_GETTING_STARTED = this.register(
    'getting-started',
    '/admin/getting-started',
    '開始使用',
    UserType.ADMIN,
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
