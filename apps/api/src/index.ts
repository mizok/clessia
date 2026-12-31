import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { swaggerUI } from '@hono/swagger-ui';
import { cors } from 'hono/cors';
import { createMiddleware } from 'hono/factory';
import { logger } from 'hono/logger';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  authMiddleware,
  campusRequestGuard,
  requireAdminPermission,
  requireRoles,
  writeRequiresAdmin,
} from './middleware/auth';
import type { Permission } from './lib/permissions';
import type { CampusScope } from './lib/campus-scope';
import type { StudentScope } from './lib/child-scope';
import type { ChildDb } from './lib/child-db';
import type { Auth, MagicLinkPayload } from './auth';
import { socialProvidersFromEnv } from './auth';
import { authPoolCleanup, getAuth } from './lib/get-auth';
import { jsonEtag } from './middleware/json-etag';
import internalPushRoute from './routes/internal-push';
import { allowedOrigins, resolveCorsOrigin } from './lib/origins';
import loginLinksRoute from './routes/login-links';
import billingPeriodsRoute from './routes/billing-periods';
import billingCalendarsRoute from './routes/billing-calendars';
import gradePromotionsRoute from './routes/grade-promotions';
import feeTemplatesRoute from './routes/fee-templates';
import publicCaptchaRoute from './routes/public/captcha';
import { publicHandoffRoute } from './routes/auth-handoff';
import publicCatalogRoute from './routes/public/catalog';
import publicOrgRoute from './routes/public/org';
import publicApplicationsRoute from './routes/public-applications';
import parentRequestsRoute from './routes/parent-requests';
import publicEnrollmentApplicationsRoute from './routes/public/enrollment-applications';
import publicTrialApplicationsRoute from './routes/public/trial-applications';
import { publicOrgMiddleware } from './lib/public-org';
import invoicesRoute from './routes/invoices';
import sessionPacksRoute from './routes/session-packs';
import cancelledUnmadeRoute from './routes/cancelled-unmade';
import classSettlementsRoute from './routes/class-settlements';
import mealsRoute from './routes/meals';
import mealsTodayRoute from './routes/meals-today';
import billingRunsRoute from './routes/billing-runs';
import periodMovesRoute from './routes/period-moves';
import reportsRoute from './routes/reports';
import leaveStreaksRoute from './routes/leave-streaks';
import { isPubliclyBlockedAuthPath } from './lib/auth-paths';
import { SEND_ONLY_CRON } from './lib/push-policy';
import campusesRoute from './routes/campuses';
import schoolsRoute from './routes/schools';
import coursesRoute from './routes/courses';
import staffRoute from './routes/staff';
import subjectsRoute from './routes/subjects';
import classesRoute from './routes/classes';
import auditLogsRoute from './routes/audit-logs';
import sessionsRoute from './routes/sessions';
import studentsRoute from './routes/students';
import parentsRoute from './routes/parents';
import enrollmentsRoute from './routes/enrollments';
import meRoute from './routes/me';
import orgSettingsRoute from './routes/org-settings';
import setupProgressRoute from './routes/setup-progress';
import attendanceRoute from './routes/attendance';
import leavesRoute from './routes/leaves';
import dailyCheckinsRoute from './routes/daily-checkins';
import checkinCardsRoute from './routes/checkin-cards';
import workbenchRoute from './routes/workbench';
import contactLogsRoute from './routes/contact-logs';
import teacherSessionChangesRoute from './routes/teacher-session-changes';
import academyExamsRoute from './routes/academy-exams';
import schoolExamsRoute from './routes/school-exams';
import scoresRoute from './routes/scores';
import announcementsRoute from './routes/announcements';
import notificationsRoute from './routes/notifications';
import contactBookRoute from './routes/contact-book';
import classLogsRoute from './routes/class-logs';

// ============================================================
// Types
// ============================================================

export type Bindings = {
  ENVIRONMENT: string;
  SUPABASE_URL: string;
  SUPABASE_SECRET_KEY: string;
  WEB_URL: string;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  DATABASE_URL: string;
  /**
   * Hyperdrive binding（`wrangler.toml` 的 `[[env.production.hyperdrive]]`）。
   *
   * **可選**：本機 `wrangler dev` 與 `server.ts` 的 Node 自架路徑都沒有它，
   * 那些情境退回 `DATABASE_URL`（見 `lib/database-url.ts`）。
   */
  HYPERDRIVE?: Hyperdrive;
  PLACEHOLDER_EMAIL_DOMAIN: string;
  /** 逗號分隔的額外允許來源；WEB_URL 已隱含可信，不必重複列 */
  ALLOWED_ORIGINS: string;
  /** LINE Login channel ID —— 非機密，部署時用 --var 傳 */
  LINE_CLIENT_ID: string;
  /** LINE Login channel secret —— 走 wrangler secret put */
  LINE_CLIENT_SECRET: string;
  /**
   * Google OAuth 用戶端 ID（#1842）—— 非機密，寫進 wrangler.toml 的 `[env.production.vars]`。
   * **選用**：沒設（或沒設 secret）就不掛 Google，登入頁看不到它（c12，每個部署自己申請）
   */
  GOOGLE_CLIENT_ID?: string;
  /** Google OAuth 用戶端密鑰 —— 走 wrangler secret put；選用，同上 */
  GOOGLE_CLIENT_SECRET?: string;
  /**
   * 公開頁（報名、試聽、課程目錄）屬於哪個 org 的 slug（#1125）。c12 下一部署一客戶；
   * **沒設＝公開端點一律 404 `PUBLIC_DISABLED`**（見 `lib/public-org.ts`）。
   */
  PUBLIC_ORG_SLUG?: string;
  /**
   * 公開表單的機器人驗證用哪一家（#1665）：`altcha`（預設，自架 PoW、不連外，c12）或 `turnstile`。
   * 兩種都一律驗，沒有「不驗」的設定（見 `routes/public/application-common.ts` 的 captchaProvider）。
   */
  CAPTCHA_PROVIDER?: string;
  /** ALTCHA 題目的 HMAC 金鑰（走 `wrangler secret put`）；可選，沒設從 BETTER_AUTH_SECRET 衍生 */
  ALTCHA_HMAC_KEY?: string;
  /** `CAPTCHA_PROVIDER=turnstile` 時必填（`wrangler secret put`）；沒設該模式一律 503 拒收 */
  TURNSTILE_SECRET_KEY?: string;
  /** `CAPTCHA_PROVIDER=turnstile` 時給前端 widget 的 site key（非機密，`--var`） */
  TURNSTILE_SITE_KEY?: string;
  /**
   * Web Push 的 VAPID 公鑰（#1659，非機密，`[env.production.vars]`）。**可選**：沒設 = 這份部署沒開推播，
   * `/api/me/push-config` 回 404。產生方式見 `scripts/generate-vapid-keys.ts`（#1657）
   */
  VAPID_PUBLIC_KEY?: string;
  /** VAPID 私鑰（#1661，**機密**，`wrangler secret put`）。沒設＝排程照跑、只不推播（回 `pushSkipped`）*/
  VAPID_PRIVATE_KEY?: string;
  /** VAPID 的 `sub`：`mailto:` 補習班聯絡信箱（#1661，非機密，vars） */
  VAPID_SUBJECT?: string;
  /**
   * 推播排程端點的密鑰（#1661，**機密**，`wrangler secret put`）。**沒設 = `/api/internal/push/run` 一律 404、
   * `scheduled()` 什麼都不做** —— 這份部署沒開推播排程。
   */
  CRON_SECRET?: string;
  /** 每次 run 最多送幾台裝置（#1661）。沒設用 10（#1657 在免費方案實測）；自架可調大 */
  PUSH_BATCH_SIZE?: string;
};

export type Variables = {
  userId: string;
  /** 這個 session 建立的時間（ISO）。#2027 交接要求 session 晚於交接建立 —— 早就登入著的人點別人傳來的連結不算 */
  sessionCreatedAt?: string;
  orgId: string;
  /** 每次請求從 user_roles 查出來的角色，不是 session 快照 */
  roles: string[];
  /** 同上，`user_roles.permissions` 的聯集。`*` 代表全部（見 requireAdminPermission） */
  permissions: string[];
  /**
   * 這個人**全部**可用的角色與權限，不受選定身分縮限（#2694）。`roles`／`permissions` 在選定
   * teacher／parent 時只剩那一個角色 —— 授權一律讀那兩個；只有「我是誰」（/api/me 的身分切換、
   * 推播偏好）讀這兩個。
   */
  allRoles: string[];
  allPermissions: string[];
  /**
   * 這個請求看得到哪些分校。`null` = 不受分校限制（跨分校的管理員，或由更窄的
   * 範圍限制把關的老師與家長）；空陣列 = 一個分校都沒被指派。
   * 見 `lib/campus-scope.ts` 與 kb/wiki/architecture/authorization-scope.md 洞 5。
   */
  campusScope: CampusScope;
  /**
   * 前端目前選定的身分（`X-Active-Role` header，經 `resolveActiveRole` 驗證過）。
   * `null` = 沒帶、或帶的不是這個人的角色之一。身分相關的判斷（如
   * `announcements/visibility.ts` 的 `audienceFor`）一律先看這個，找不到才退回
   * `roles` 陣列的優先序。見 kb/wiki/architecture/parent-data-scope.md 第四節。
   */
  activeRole: string | null;
  /**
   * 這個家長看得到哪些學生。`null` = 不是家長身分（不受限）；空陣列 = 是家長但
   * 沒有任何 `parent_student_relations`（什麼都看不到，不是不受限）。
   * 見 `lib/child-scope.ts`。
   */
  studentScope: StudentScope;
  /**
   * 家長端專用的查詢入口，已綁好 `studentScope`。**家長端 route 不用 `supabase`，
   * 只用這個** —— 見 `lib/child-db.ts`。
   */
  childDb: ChildDb;
  /**
   * 這個人自己的 staff／parents 列（只有顯示用欄位），由 auth middleware 跟身分查詢一起帶出來，
   * 給 `/api/me` 省兩支查詢（#1595 P2a）。每個請求重查，修改下一個請求就看得到。
   */
  selfRows: {
    staff: { display_name?: string | null; birthday?: string | null } | null;
    parent: { name?: string | null } | null;
    /** 這個人在 `staff_campuses` 的分校（跟 campusScope 同一份）；前端挑預設分校用（#1607） */
    assignedCampusIds: string[];
  };
  supabase: SupabaseClient;
  /** 這個請求共用的 Better Auth 實例與連線池，由 `lib/get-auth.ts` 管理 */
  auth: Auth;
  /** magic-link 的每請求攔截槽 —— `mintLoginLinkForRequest` 設好、用完即清 */
  magicLinkCapture?: (payload: MagicLinkPayload) => void;
};

export type AppEnv = {
  Bindings: Bindings;
  Variables: Variables;
};

// ============================================================
// App
// ============================================================

const app = new OpenAPIHono<AppEnv>();

const SystemTimeResponseSchema = z
  .object({
    epochMs: z.number(),
    iso: z.string(),
  })
  .openapi('SystemTimeResponse');

// ============================================================
// Global Middleware
// ============================================================

app.use('*', logger());
app.use(
  '*',
  cors({
    // env 一定要從 c 拿 —— Workers 的環境變數不在 process.env 上
    origin: (origin, c) => resolveCorsOrigin(origin, allowedOrigins(c.env)),
    credentials: true,
    // web 的 etag.interceptor 要讀得到（自動刷新判斷「沒變」）
    exposeHeaders: ['ETag'],
  }),
);

// 連線池的收尾。**掛在所有會用到 auth 的東西之前** —— 它靠 `await next()` 之後才動手，
// 掛得太後面的話 `/api/auth/*` 那條路開的池就收不到。見
// kb/wiki/architecture/auth-pool-lifecycle.md
app.use('*', authPoolCleanup);

// ============================================================
// Public Routes
// ============================================================

app.get('/', (c) => {
  return c.json({
    status: 'ok',
    name: 'Clessia API',
    version: '0.0.1',
    env: c.env.ENVIRONMENT,
    docs: '/docs',
  });
});

app.get('/health', (c) => {
  return c.json({ healthy: true, timestamp: new Date().toISOString() });
});

app.openapi(
  createRoute({
    method: 'get',
    // **`/api/` 前綴是必要的，不是慣例。** 正式站的 Cloudflare 路由只有 `/api/*`
    // 進 Worker，其餘走 Pages —— 掛在 `/system-time` 的話請求根本到不了這裡，
    // 回的是 SPA 的 index.html（485 KB）。`system-clock.service.ts` 會 JSON parse
    // 失敗然後靜靜退回用瀏覽器時間，錯得沒有徵兆。
    //
    // 這一行註冊在 `app.use('/api/*', authMiddleware)` **之前**，所以它仍然是公開的。
    path: '/api/system-time',
    tags: ['System'],
    summary: '取得伺服器時間（公開）',
    responses: {
      200: {
        description: '成功取得伺服器時間',
        content: {
          'application/json': {
            schema: SystemTimeResponseSchema,
          },
        },
      },
    },
  }),
  (c) => {
    const now = new Date();
    return c.json(
      {
        epochMs: now.getTime(),
        iso: now.toISOString(),
      },
      200,
    );
  },
);

// 登入頁在登入前就要知道這個部署掛了哪些 provider（#1842：清單不寫死；c12：沒設憑證就不畫）。
// 跟 createAuth 用同一支函式推出來（c11），只回 id。註冊在 authMiddleware 之前，所以是公開的；
// 不放 `/api/public/*`（那組綁 PUBLIC_ORG_SLUG，登入不能依賴招生頁的開關），也不放 `/api/auth/*`（better-auth 的）
app.get('/api/auth-providers', (c) =>
  c.json({ providers: Object.keys(socialProvidersFromEnv(c.env)) }),
);

// ============================================================
// OpenAPI Documentation
// ============================================================

app.doc('/openapi.json', {
  openapi: '3.0.0',
  info: {
    title: 'Clessia API',
    version: '0.0.1',
    description: '學程管家 - 補習班管理系統 API',
  },
  servers: [
    { url: 'http://localhost:8787', description: 'Local Development' },
    { url: 'https://clessia-api.workers.dev', description: 'Production' },
  ],
});

app.get('/docs', swaggerUI({ url: '/openapi.json' }));

// ============================================================
// Protected API Routes
// ============================================================

// Better Auth handler - must be BEFORE authMiddleware
// magic-link 的產生端點只在伺服器端用（破窗 CLI、管理端 route）——
// 對外開放等於多一個「拿到連結就是拿到帳號」的入口。見 lib/auth-paths.ts
app.on(['POST', 'GET'], '/api/auth/*', async (c, next) => {
  if (isPubliclyBlockedAuthPath(new URL(c.req.url).pathname)) {
    return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  }
  await next();
  return undefined;
});

app.on(['POST', 'GET'], '/api/auth/*', async (c) => {
  return getAuth(c).handler(c.req.raw);
});

// ── Unified login (before authMiddleware) ────────────────────────────────────
// Accepts email or phone. Looks up ba_user, checks status, then delegates sign-in
// to Better Auth for password verification + session creation.
// 原本這裡有 POST /api/login（email / 手機 / username + 密碼）。
//
// 整支移除：密碼驗證用 scrypt，那是刻意設計成昂貴的演算法，而 Cloudflare Workers
// 免費方案每個請求只有 10ms CPU —— 實測並發 1 也會 503。任何安全的密碼雜湊都會
// 超過 10ms，那正是它們存在的意義，所以這無法靠改程式碼修好。
//
// 取而代之：LINE OAuth（日常）+ 一次性登入連結（首次綁定與破窗）。
// 見 kb/wiki/architecture/line-oauth-login.md

// ── 公開端點（免登入，#1125）────────────────────────────────────────────────
// org 從部署設定 `PUBLIC_ORG_SLUG` 解析，沒設一律 404（lib/public-org.ts）。
// **必須在 authMiddleware 之前**：之後掛的每一支都會先被它要 session。
app.use('/api/public/*', publicOrgMiddleware);
app.route('/api/public/catalog', publicCatalogRoute);
app.route('/api/public/org', publicOrgRoute);
app.route('/api/public/captcha', publicCaptchaRoute);
app.route('/api/public/enrollment-applications', publicEnrollmentApplicationsRoute);
app.route('/api/public/trial-applications', publicTrialApplicationsRoute);

// ── 推播排程（#1661）：唯一的門是 CRON_SECRET，見 routes/internal-push.ts ──────────
// **必須在 authMiddleware 之前** —— cron 沒有 session。
app.route('/api/internal/push', internalPushRoute);

// ── iOS PWA 外部登入交接（#2027）：start／redeem 是 PWA 還沒登入時打的，**必須在 authMiddleware 之前**；
// complete 要登入，在 `/api/me/auth-handoff`（routes/me.ts）。見 routes/auth-handoff.ts
app.route('/api/auth-handoff', publicHandoffRoute);

app.use('/api/*', authMiddleware);

// 分校範圍：請求指名了不屬於自己的分校就 403。掛全域而不是各路由自己檢查 ——
// 見 kb/wiki/architecture/authorization-scope.md 洞 5。
app.use('/api/*', campusRequestGuard);

// JSON GET 的 ETag／304：看現況頁的自動刷新靠它判斷「沒變」。在 auth 之後（401 不算）
app.use('/api/*', jsonEtag);

// ============================================================
// Mount routes
//
// 每一支掛載都必須宣告可用角色 —— roles 不是 optional，忘了寫連編譯都過不了。
// 想全開要明寫 ANY_ROLE，那是一個看得見的決定，不是忘記的後果。
// 由 tools/agent-harness 的 gate 守住（見 kb/wiki/architecture/role-authorization.md）。
//
// **只開現在真的有頁面在用的。** 老師端規格提到要看學生與成績，但那些頁面還是空殼；
// 做到那一頁時再連同「只看自己班」的範圍限制一起開。
// ============================================================

const ANY_ROLE = ['admin', 'teacher', 'parent'];
const ADMIN_ONLY = ['admin'];
/** `/api/me`：機台要讀自己的身分才進得了掃碼頁（#2705）；route 內再收窄成只有 GET /。不放進 ANY_ROLE，免得其他掛載連帶放行 */
const ME_ROLES = ['admin', 'teacher', 'parent', 'kiosk', 'student'];

/**
 * 細部權限要擋到什麼程度 —— 兩種形狀，因為真的有兩種。
 *
 * - `all`：**讀也要擋**。資料本身就是機密（金流、營收報表），看得到就是問題。
 * - `write`：**只擋寫**。這些資料被別的頁面當基礎資料讀 —— 出勤頁要班級與課程、
 *   報名頁要分校、課表的指派對話框要人員。整包擋掉的話，一個只有 `basic_operations`
 *   的管理員連出勤頁都打不開，於是實務上大家只好把權限全開，權限系統就失去意義。
 *
 * - `adminWrite`：**寫入只有管理員**（＋這個權限），讀照角色層。`write` 碰到老師會放行（老師的範圍
 *   由各路由的 teacher-scope 把關）；這一種碰到非管理員的寫入直接 403——用在「老師讀得到、但寫入
 *   本來就不是老師的事」的資源（#3206：學生資料，老師原本可以改任何學生、建帳號拿登入連結）
 *
 * 讀寫用同一個權限是最容易寫、也最容易讓人放棄使用權限的做法。
 */
interface WriteException {
  readonly path: RegExp;
  readonly write: Permission | readonly Permission[];
}
type MountPermission =
  | { all: Permission | readonly Permission[] }
  | {
      write: Permission | readonly Permission[];
      /** 這幾條路徑的寫入改看別的權限（不是兩個都要） */
      except?: readonly WriteException[];
    }
  | { adminWrite: Permission };

/** 只對會改資料的方法套權限。GET / HEAD / OPTIONS 交給角色層。 */
const requireAdminPermissionOnWrite = (
  permission: string | readonly string[],
  except: readonly WriteException[] = [],
) =>
  createMiddleware<AppEnv>(async (c, next) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS') {
      return next();
    }
    const needed = except.find((e) => e.path.test(c.req.path))?.write ?? permission;
    return requireAdminPermission(needed)(c, next);
  });

// app.route 有多載，Parameters<> 取不到正確的那一個；掛載的 route 全是 OpenAPIHono
function mount(
  path: string,
  route: OpenAPIHono<AppEnv>,
  roles: string[],
  permission?: MountPermission,
) {
  app.use(path, requireRoles(...roles));
  app.use(`${path}/*`, requireRoles(...roles));
  // 細部權限是 optional 的第四個參數 —— 角色是准入的底線，權限是「這個管理員負責
  // 這一塊嗎」。金流是第一個真的需要它的地方；沒有它的話「有 manage_finance 才能改
  // 價目表」只存在於前端，直接打 API 就繞過去了。
  if (permission) {
    const guard =
      'all' in permission
        ? requireAdminPermission(permission.all)
        : 'adminWrite' in permission
          ? writeRequiresAdmin(permission.adminWrite)
          : requireAdminPermissionOnWrite(permission.write, permission.except);
    app.use(path, guard);
    app.use(`${path}/*`, guard);
  }
  app.route(path, route);
}

mount('/api/me', meRoute, ME_ROLES);
mount('/api/courses', coursesRoute, ADMIN_ONLY, { write: 'manage_courses' });
// 分校與教室的新增、改、停用、刪（#3705）；收款帳戶在路由內另外要 manage_finance
mount('/api/campuses', campusesRoute, ADMIN_ONLY, { write: 'manage_org_settings' });
mount('/api/schools', schoolsRoute, ADMIN_ONLY, { write: 'manage_courses' });
// 只擋寫、不擋讀是刻意的（#1059）：人員管理「頁」要 manage_staff（前端 permissionGuard），
// 但課表的老師下拉也要讀這份清單。沒有 manage_staff 時路由只回老師的精簡欄位（#3705）。
mount('/api/staff', staffRoute, ADMIN_ONLY, { write: 'manage_staff' });
mount('/api/subjects', subjectsRoute, ADMIN_ONLY, { write: 'manage_courses' });
mount('/api/classes', classesRoute, ADMIN_ONLY, { write: 'manage_courses' });
// **稽核日誌是報表類讀取**（#464 裁決）：誰在什麼時候改了誰的資料，
// 不該每個 admin 都看得到，所以是 `all` 不是 `write` —— 看得到就是問題。
mount('/api/audit-logs', auditLogsRoute, ADMIN_ONLY, { all: 'view_reports' });
mount('/api/sessions', sessionsRoute, ADMIN_ONLY, { write: 'manage_courses' });
mount('/api/teacher/session-changes', teacherSessionChangesRoute, ['teacher']); // #1488
// 老師讀得到自己帶的班的學生（route 內 teacherCannotRead），但新增、修改、停用、刪除、建帳號一律是
// 管理員＋manage_students 的事——`write` 會放行老師，所以用 `adminWrite`（#3206）
mount('/api/students', studentsRoute, ['admin', 'teacher'], { adminWrite: 'manage_students' });
mount('/api/parents', parentsRoute, ADMIN_ONLY, { all: 'manage_students' });
// 退班（含定、改、取消預定，#3405）、停權（#3403）、恢復、計費設定只看財務管理（R23、R47、R36）：管錢的人不一定管學生資料
mount('/api/enrollments', enrollmentsRoute, ADMIN_ONLY, {
  write: 'manage_students',
  except: [
    {
      path: /^\/api\/enrollments\/[^/]+\/((scheduled-)?withdrawal|suspension|resume(\/preview)?)$/,
      write: 'manage_finance',
    },
    { path: /^\/api\/enrollments\/[^/]+\/billing(\/preview)?$/, write: 'manage_finance' },
  ],
});
mount('/api/org', orgSettingsRoute, ['admin', 'teacher']);
// 建置進度：讀給所有管理員（數全機構），略過要 manage_org_settings
mount('/api/setup-progress', setupProgressRoute, ADMIN_ONLY, { write: 'manage_org_settings' });
mount('/api/attendance', attendanceRoute, ['admin', 'teacher'], { write: 'basic_operations' });
mount('/api/leaves', leavesRoute, ADMIN_ONLY, { write: 'basic_operations' });
// #1127：掃碼機台（kiosk）只開這一支，而且在 route 內只放行 POST、分校與日期強制
// （`routes/daily-checkins.ts`）。`basic_operations` 只看管理員（auth.ts「不是管理員就不看權限」）。
mount('/api/daily-checkins', dailyCheckinsRoute, ['admin', 'kiosk'], {
  write: 'basic_operations',
});
// 到班卡（#1100 #42）：重印 basic_operations、新開／補發／作廢 manage_students（route 內再分）。
// `all` 不是 `write`：GET 回的是卡上的代碼，那本身就是打卡憑證
mount('/api/checkin-cards', checkinCardsRoute, ADMIN_ONLY, {
  all: ['basic_operations', 'manage_students'],
});
// 作業台是管理端的。老師端的「今天」走 teacher-today-flow 自己的取數 ——
// 不預開，等它真的需要再說（計畫席 2026-09-03 裁定）。
// 它只讀不寫，所以沒有 write 權限
mount('/api/workbench', workbenchRoute, ADMIN_ONLY);
// 聯絡紀錄（#1314 D2）：櫃台（basic_operations）與學生資料管理者（manage_students）**任一**即可記。
// 獨立 mount —— 掛在 /api/students 底下會先被那段的 manage_students 擋
mount('/api/contact-logs', contactLogsRoute, ['admin', 'teacher'], {
  write: ['basic_operations', 'manage_students'],
});
// 成績三支開給老師，但**範圍限制在路由層**（`lib/exam-scope.ts` / `lib/teacher-scope.ts`）：
// 老師只碰自己固定任課的班。單純把角色加上去是不安全的 —— 那會讓任何老師讀寫全校的
// 考試與成績。見 herdr-team/billing-api-p3-grades-scope-design.md
mount('/api/academy-exams', academyExamsRoute, ['admin', 'teacher'], {
  write: 'basic_operations',
});
mount('/api/school-exams', schoolExamsRoute, ['admin', 'teacher'], {
  write: 'basic_operations',
});
// 成績三支跟點名／聯絡簿同一類的日常學務操作（#464 裁決），所以是同一個權限。
// **`write` 不是 `all`** —— 成績要被別的頁面當基礎資料讀。
// 老師不受影響：`requireAdminPermission` 明寫「不是管理員就不看權限」（auth.ts:254）。
mount('/api/scores', scoresRoute, ['admin', 'teacher'], { write: 'basic_operations' });
// 收件匣對 teacher/parent 開放；發布與管理端列表在 route 內另外要求 admin
mount('/api/announcements', announcementsRoute, ANY_ROLE);
// 通知中心的「通知」來源（#1688）：每人自己的；依 active role 過濾，老師／管理員回空清單
// 學生帳號 v1：學生只收自己的課務異動（role student）。**公告不開給學生**（擁有者裁：通知中心只收課務異動）。
// 家長端子路徑在 `/api/me` 底下各自用 canReadAsFamily（唯讀，學生可）／isParentRole（寫入、錢、申請）把關
mount('/api/notifications', notificationsRoute, ['admin', 'teacher', 'parent', 'student']);
// 聯絡簿與教務日誌：admin 與 teacher 都寫得到，老師的範圍在 route 內縮限到
// 自己固定任課的班（lib/teacher-scope）。家長端的簽收與已閱是 P4。
mount('/api/contact-book', contactBookRoute, ['admin', 'teacher'], { write: 'basic_operations' });
mount('/api/class-logs', classLogsRoute, ['admin', 'teacher'], { write: 'basic_operations' });
// 產生登入連結 = 產生一個能登入的憑證。只有 admin，且只能對同組織的人
mount('/api/login-links', loginLinksRoute, ADMIN_ONLY);

// 金流：admin 角色之外還要 manage_finance（見 kb/wiki/rules/billing-rules.md）
// 繳費期、期制：讀放給所有管理員（沒有金額）、寫要財務（報名一律開單 12-07）。
// 價目表讀寫都要財務（#3705）：上面是價錢，會用到它的頁都是高級的
mount('/api/billing-periods', billingPeriodsRoute, ADMIN_ONLY, { write: 'manage_finance' });
mount('/api/billing-calendars', billingCalendarsRoute, ADMIN_ONLY, { write: 'manage_finance' });
// 學年升級（#1820）：讀寫都要 manage_students；受分校範圍限制的管理員在路由內 403（要 all_campuses）
mount('/api/grade-promotions', gradePromotionsRoute, ADMIN_ONLY, { all: 'manage_students' });
mount('/api/fee-templates', feeTemplatesRoute, ADMIN_ONLY, { all: 'manage_finance' });
// #1245：公開表單送進來的申請。讀也擋 —— 陌生人的個資（家長電話、學生學校）
mount('/api/public-applications', publicApplicationsRoute, ADMIN_ONLY, { all: 'manage_students' });
// #1707：家長在 app 送的報名／試聽申請，跟公開申請同一頁、同一套授權（讀也擋：學生與家長聯絡方式）
mount('/api/parent-requests', parentRequestsRoute, ADMIN_ONLY, { all: 'manage_students' });
mount('/api/invoices', invoicesRoute, ADMIN_ONLY, { all: 'manage_finance' });
mount('/api/session-packs', sessionPacksRoute, ADMIN_ONLY, { all: 'manage_finance' });
// #3472 停課沒補課：名單課務或財務都能看（沒有財務權限不回金額）、決定只有財務 —— 權限在路由內分
mount('/api/cancelled-unmade', cancelledUnmadeRoute, ADMIN_ONLY);
// #3404 班結束後要處理的名單：有帳單金額，讀也擋
mount('/api/class-settlements', classSettlementsRoute, ADMIN_ONLY, { all: 'manage_finance' });
mount('/api/meals', mealsRoute, ADMIN_ONLY, { all: 'manage_finance' });
// #3705 D：今天誰訂了便當，唯讀、沒有金額（契約 meals-today-3705）
mount('/api/meals-today', mealsTodayRoute, ADMIN_ONLY, { all: 'basic_operations' });
mount('/api/billing-runs', billingRunsRoute, ADMIN_ONLY, { all: 'manage_finance' });
mount('/api/period-moves', periodMovesRoute, ADMIN_ONLY, { all: 'manage_finance' });
// #1732 連續請假可不收費的提醒：讀寫都是財務的事（明細有餐費單價、計費方式）
mount('/api/leave-streaks', leaveStreaksRoute, ADMIN_ONLY, { all: 'manage_finance' });

// 報表是**唯讀**，用 view_reports 不是 manage_finance —— 老闆可能只給主任看營收
// 而不給動錢（見 kb/wiki/specs/admin/finance/reports.md）
mount('/api/reports', reportsRoute, ADMIN_ONLY, { all: 'view_reports' });

// ============================================================
// Error Handler
// ============================================================

app.onError((err, c) => {
  const orgId = c.get('orgId');
  console.error(`API Error [${c.req.method} ${c.req.path}] orgId=${orgId ?? 'unknown'}:`, err);
  return c.json(
    {
      error: 'Internal Server Error',
      message: c.env.ENVIRONMENT === 'development' ? err.message : undefined,
    },
    500,
  );
});

// ============================================================
// 404 Handler
// ============================================================

app.notFound((c) => {
  return c.json({ error: 'Not Found', path: c.req.path }, 404);
});

/**
 * Workers 的 Cron Trigger（#1661）：在行程內呼叫同一支 `/api/internal/push/run` —— 跟自架的系統 cron
 * 走完全相同的程式碼路徑（c12）。`app` 本身照舊是預設匯出（`server.ts`、測試都用它），只多掛一個 handler。
 * 每分鐘那條只送出排隊中的（#3399），其餘的全做。
 */
async function scheduled(
  event: { readonly cron?: string },
  env: Bindings,
  ctx: ExecutionContext,
): Promise<void> {
  if (!env.CRON_SECRET) return;
  const query = event.cron === SEND_ONLY_CRON ? '?only=send' : '';
  const res = await app.fetch(
    new Request(`https://cron.internal/api/internal/push/run${query}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.CRON_SECRET}` },
    }),
    env,
    ctx,
  );
  if (!res.ok) console.error('[push] scheduled run failed:', res.status);
}

export default Object.assign(app, { scheduled });
