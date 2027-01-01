import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import { ADVANCED_PERMISSIONS, BASIC_PERMISSIONS, PERMISSIONS } from './lib/permissions';

/**
 * #1730：`index.ts` 每一個 `mount()` 的授權（角色＋細部權限）。
 *
 * **期望值是手寫的，不從 index.ts 抽** —— 抽出來再比，驗的只是「index.ts 等於 index.ts」，
 * 拿掉一個權限兩邊一起變，照樣綠（#1728、#1739 二讀都抓到這個形狀）。
 * 改 mount 的權限 = 有意識地改這張表；新增 mount 忘了列進來 = 下面「數量對得上」紅。
 *
 * 走整個 app、只換掉 authMiddleware；打的是 `<mount>/__mount_probe__`（不存在的子路徑）：
 * mount 的守衛掛在 `<path>/*`，所以擋不擋只看 mount；過了守衛就是 404，不會撞到路由自己的檢查。
 * 每一列驗：缺角色 403、（admin 的）缺權限 403、齊了不是 403；`write` 型另驗沒權限照樣讀得到。
 */

type Role = 'admin' | 'teacher' | 'parent' | 'kiosk' | 'student';
interface Expected {
  readonly roles: readonly Role[];
  /** 讀寫都要（`{ all }`）；陣列＝任一即可 */
  readonly all?: string | readonly string[];
  /** 只擋寫（`{ write }`）；陣列＝任一即可 */
  readonly write?: string | readonly string[];
  /** 寫入只有管理員＋這個權限（`{ adminWrite }`）：其他角色讀得到、寫一律 403（#3206） */
  readonly adminWrite?: string;
}

const ANY: readonly Role[] = ['admin', 'teacher', 'parent'];
const ADMIN: readonly Role[] = ['admin'];
const STAFF: readonly Role[] = ['admin', 'teacher'];

const EXPECTED: Record<string, Expected> = {
  // #2705：機台讀自己的身分；route 內收窄成只有 GET /（見 me.spec.ts）
  // 學生帳號 v1：家長端子路徑在 route 內各自判斷（canReadAsFamily／isParentRole，見 parent/student-access.spec.ts）
  '/api/me': { roles: [...ANY, 'kiosk', 'student'] },
  '/api/courses': { roles: ADMIN, write: 'manage_courses' },
  '/api/campuses': { roles: ADMIN, write: 'manage_org_settings' },
  '/api/schools': { roles: ADMIN, write: 'manage_courses' },
  '/api/staff': { roles: ADMIN, write: 'manage_staff' },
  '/api/subjects': { roles: ADMIN, write: 'manage_courses' },
  '/api/classes': { roles: ADMIN, write: 'manage_courses' },
  '/api/audit-logs': { roles: ADMIN, all: 'view_reports' },
  '/api/sessions': { roles: ADMIN, write: 'manage_courses' },
  '/api/teacher/session-changes': { roles: ['teacher'] },
  // #3206：老師讀得到自己帶的學生，但新增／修改／停用／刪除／建帳號都不是老師的事
  '/api/students': { roles: STAFF, adminWrite: 'manage_students' },
  // #3705：家長的 Email、電話、地址。讀也擋
  '/api/parents': { roles: ADMIN, all: 'manage_students' },
  '/api/enrollments': { roles: ADMIN, write: 'manage_students' },
  '/api/org': { roles: STAFF },
  '/api/setup-progress': { roles: ADMIN, write: 'manage_org_settings' },
  '/api/attendance': { roles: STAFF, write: 'basic_operations' },
  '/api/leaves': { roles: ADMIN, write: 'basic_operations' },
  '/api/daily-checkins': { roles: ['admin', 'kiosk'], write: 'basic_operations' },
  '/api/checkin-cards': { roles: ADMIN, all: ['basic_operations', 'manage_students'] },
  '/api/workbench': { roles: ADMIN },
  '/api/contact-logs': { roles: STAFF, write: ['basic_operations', 'manage_students'] },
  '/api/academy-exams': { roles: STAFF, write: 'basic_operations' },
  '/api/school-exams': { roles: STAFF, write: 'basic_operations' },
  '/api/scores': { roles: STAFF, write: 'basic_operations' },
  '/api/announcements': { roles: ANY },
  // 學生帳號 v1：只收自己的課務異動（role student）；公告不開給學生
  '/api/notifications': { roles: [...ANY, 'student'] },
  '/api/contact-book': { roles: STAFF, write: 'basic_operations' },
  '/api/class-logs': { roles: STAFF, write: 'basic_operations' },
  '/api/login-links': { roles: ADMIN },
  // 期別、期制沒有金額：讀放給所有管理員，寫要財務
  '/api/billing-periods': { roles: ADMIN, write: 'manage_finance' },
  '/api/billing-calendars': { roles: ADMIN, write: 'manage_finance' },
  // #1820：讀寫都要 manage_students；all_campuses 在路由內擋
  '/api/grade-promotions': { roles: ADMIN, all: 'manage_students' },
  // #3705：價目表。讀也擋
  '/api/fee-templates': { roles: ADMIN, all: 'manage_finance' },
  '/api/public-applications': { roles: ADMIN, all: 'manage_students' },
  '/api/parent-requests': { roles: ADMIN, all: 'manage_students' },
  '/api/invoices': { roles: ADMIN, all: 'manage_finance' },
  '/api/session-packs': { roles: ADMIN, all: 'manage_finance' },
  // #3472：名單課務或財務都能看、決定只有財務 —— 權限在路由內分（契約 cancelled-unmade-3472 守）
  '/api/cancelled-unmade': { roles: ADMIN },
  '/api/class-settlements': { roles: ADMIN, all: 'manage_finance' },
  '/api/meals': { roles: ADMIN, all: 'manage_finance' },
  '/api/meals-today': { roles: ADMIN, all: 'basic_operations' },
  '/api/billing-runs': { roles: ADMIN, all: 'manage_finance' },
  '/api/period-moves': { roles: ADMIN, all: 'manage_finance' },
  // #1732：連續請假可不收費的明細有餐費單價、計費方式，讀也擋
  '/api/leave-streaks': { roles: ADMIN, all: 'manage_finance' },
  '/api/reports': { roles: ADMIN, all: 'view_reports' },
};

/**
 * **不經過 mount 守衛**、直接 `app.route()` 掛的路由（手寫白名單）。它們沒有角色門：
 * 公開表單走 `publicOrgMiddleware`（`/api/public/*`），推播排程走自己的 token（`internal-push.ts`）。
 * 有人用 `app.route` 掛新路由 = 那支完全沒有授權 → 下面對帳紅，逼人決定它該不該進 mount。
 */
const UNMOUNTED = [
  '/api/public/catalog',
  '/api/public/org',
  '/api/public/captcha',
  '/api/public/enrollment-applications',
  '/api/public/trial-applications',
  '/api/internal/push',
  // #2027 iOS PWA 外部登入交接的 start／redeem：PWA 還沒登入時打的，門是 secret（只存雜湊、一次性、10 分鐘）
  '/api/auth-handoff',
];

/**
 * 執行期 `app.routes` 裡，**不在任何 mount／白名單前綴底下**、允許存在的註冊（`方法 路徑`，手寫）。
 * **照實際註冊次數列，比的是多重集合**：同一個「方法＋路徑」再多掛一次（例如再一個 `ALL /api/*`
 * 的後門 middleware）也要紅（#1751 四讀 N12／N13）。
 */
const OUTSIDE_MOUNTS = [
  // 全域：logger、cors、authPoolCleanup
  'ALL /*',
  'ALL /*',
  'ALL /*',
  // authMiddleware、campusRequestGuard、jsonEtag（JSON GET 的 ETag／304，不做授權）
  'ALL /api/*',
  'ALL /api/*',
  'ALL /api/*',
  'ALL /api/public/*', // publicOrgMiddleware
  'GET /',
  'GET /health',
  'GET /openapi.json',
  'GET /docs',
  'GET /api/system-time', // 註冊在 authMiddleware 之前，刻意公開
  'GET /api/auth-providers', // #1842 登入頁要的 provider 清單，同上
  // Better Auth：兩次 app.on(['POST', 'GET'], '/api/auth/*')
  'GET /api/auth/*',
  'GET /api/auth/*',
  'POST /api/auth/*',
  'POST /api/auth/*',
];

const ALL_ROLES: readonly Role[] = ['admin', 'teacher', 'parent', 'kiosk', 'student'];

const ctx: { roles: string[]; permissions: string[]; supabase: unknown } = {
  roles: [],
  permissions: [],
  supabase: undefined,
};

/** 任何查詢都回「沒有資料」：掃全部路由時不碰 DB，也不留下沒接住的例外 */
const emptyDb: unknown = new Proxy(() => undefined, {
  get: (_t, key) =>
    key === 'then'
      ? (resolve: (v: unknown) => void) => resolve({ data: null, count: 0, error: null })
      : emptyDb,
  apply: () => emptyDb,
});

vi.mock('./middleware/auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('./middleware/auth')>();
  const { createMiddleware } = await import('hono/factory');
  return {
    ...original,
    authMiddleware: createMiddleware(async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('orgId', 'org-a');
      set('userId', 'u-1');
      if (ctx.supabase) set('supabase', ctx.supabase);
      set('roles', ctx.roles);
      set('permissions', ctx.permissions);
      set('activeRole', ctx.roles[0]);
      set('studentScope', null);
      // 機台帳號綁一個分校（auth.ts 的 resolveCampusScope 對 kiosk 回指派的分校）
      set(
        'campusScope',
        ctx.roles.includes('kiosk') && !ctx.roles.includes('admin') ? ['campus-1'] : null,
      );
      await next();
    }),
  };
});

const env = { ENVIRONMENT: 'test', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };

type TestApp = {
  request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response>;
  routes: ReadonlyArray<{ method: string; path: string }>;
};
let app: TestApp;
// #1580：整個 app 的動態 import（transform 幾秒）放在 hook、逾時另計 ——
// 放在第一條測試裡會算進那條的 5 秒，機器忙時前幾條逾時、吃到模組快取的後面幾條又過
beforeAll(async () => {
  app = (await import('./index')).default as unknown as TestApp;
}, 30_000);

async function probe(
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  roles: Role[],
  permissions: string[],
  sub = '/__mount_probe__',
) {
  ctx.roles = roles;
  ctx.permissions = permissions;
  // POST 帶一個驗證不過的空物件：過了 mount 就停在路由的 400，不會真的寫進任何東西
  const init: RequestInit =
    method !== 'GET'
      ? { method, headers: { 'content-type': 'application/json' }, body: '{}' }
      : { method };
  return (await app.request(`${path}${sub}`, init, env)).status;
}

describe('mount() 的授權（#1730）', () => {
  // 只抽「路徑」做數量對帳；期望的角色與權限一律手寫在表上
  const source = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf8');

  it('index.ts 的 mount 跟這張表一一對得上（新路由忘了列進來就紅）', () => {
    // `\s*`：Prettier 會把超過 100 字的呼叫折成 `mount(⏎  '/api/…',`
    const mounted = [...source.matchAll(/^mount\(\s*'([^']+)'/gm)].map((m) => m[1]).sort();
    expect(mounted).toEqual(Object.keys(EXPECTED).sort());
  });

  // 路徑用變數或模板字串寫（`mount(SNEAKY, …)`、``app.route(`/api/x`, …)``）時，上面兩條抽路徑的 regex
  // 抓不到 → 多一道「呼叫次數」對帳，不管參數怎麼寫（#1751 二讀）
  // 文字對帳寫法再多也補不完（`app['route'](…)`、`app.get('/api/x', …)` 都繞得過）——
  // 直接看執行期 Hono 實際註冊了什麼（#1751 二讀）。上面的文字對帳留著當第二道
  it('執行期：每一條註冊的路由都在 mount／白名單前綴底下，或是明列的例外', async () => {
    const prefixes = [...Object.keys(EXPECTED), ...UNMOUNTED];
    // 不去重：重複註冊也算一條
    const stray = app.routes
      .filter((r) => !prefixes.some((p) => r.path === p || r.path.startsWith(`${p}/`)))
      .map((r) => `${r.method} ${r.path}`)
      .sort();
    expect(stray).toEqual([...OUTSIDE_MOUNTS].sort());
  });

  // Hono 照註冊順序跑：同一個前綴底下，若有 handler 比 mount 的守衛早註冊，它就跑在角色檢查之前
  it('執行期：每個 mount 前綴底下，第一條註冊的就是 mount 的守衛', async () => {
    const early = Object.keys(EXPECTED).flatMap((prefix) => {
      const first = app.routes.find((r) => r.path === prefix || r.path.startsWith(`${prefix}/`));
      return first && first.method === 'ALL' && first.path === prefix
        ? []
        : [`${prefix}：第一條是 ${first?.method} ${first?.path}`];
    });
    expect(early).toEqual([]);
  });

  it('呼叫次數也對得上：mount( 的次數＝表的筆數、app.route( 的次數＝白名單＋mount() 裡那一行', () => {
    // 排除 `function mount(` 定義本身；縮排在區塊裡的呼叫也算
    const mountCalls = source.match(/(?<![\w.$])(?<!function\s+)mount\(/g) ?? [];
    expect(mountCalls).toHaveLength(Object.keys(EXPECTED).length);
    // 任何 `.route(`（含把 app 換個名字再掛）都算
    const routeCalls = source.match(/\.route\(/g) ?? [];
    expect(routeCalls).toHaveLength(UNMOUNTED.length + 1);
  });

  it('直接 app.route 掛的（不經過 mount 守衛）只有白名單那幾支', () => {
    // mount() 函式裡那行是 `app.route(path, route)`，第一個參數不是字串字面值，不會被抓到
    const direct = [...source.matchAll(/app\.route\(\s*'([^']+)'/g)].map((m) => m[1]).sort();
    expect(direct).toEqual([...UNMOUNTED].sort());
  });

  it('報名的計費設定只看 manage_finance，其他寫入照舊看 manage_students（#3373）', async () => {
    const status = (method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', sub: string, perm: string) =>
      probe('/api/enrollments', method, ['admin'], [perm], sub);
    for (const [method, sub] of [
      ['PUT', '/e-1/billing'],
      ['POST', '/e-1/billing/preview'],
    ] as const) {
      expect(await status(method, sub, 'manage_finance'), sub).not.toBe(403);
      expect(await status(method, sub, 'manage_students'), sub).toBe(403);
    }
    for (const [method, sub] of [
      ['POST', ''],
      ['PATCH', '/e-1'],
      ['DELETE', '/e-1'],
      ['POST', '/billing'],
      ['POST', '/e-1/billing/other'],
    ] as const) {
      expect(await status(method, sub, 'manage_finance'), sub).toBe(403);
    }
  });

  it('班結束名單的決定與取消報名只看 manage_finance；移除報名照舊看 manage_students（#3404）', async () => {
    for (const sub of ['/e-1', '/e-1/cancel']) {
      const status = (perm: string) =>
        probe('/api/class-settlements', 'POST', ['admin'], [perm], sub);
      expect(await status('manage_finance'), sub).not.toBe(403);
      expect(await status('manage_students'), sub).toBe(403);
    }
    expect(await probe('/api/enrollments', 'DELETE', ['admin'], ['manage_finance'], '/e-1')).toBe(
      403,
    );
  });

  it('退班、停權、恢復只看 manage_finance；/status（標失效）與其他寫入看 manage_students（#3300、#3455）', async () => {
    const status = (method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', sub: string, perm: string) =>
      probe('/api/enrollments', method, ['admin'], [perm], sub);
    expect(await status('POST', '/e-1/withdrawal', 'manage_finance')).not.toBe(403);
    expect(await status('POST', '/e-1/withdrawal', 'manage_students')).toBe(403);
    expect(await status('POST', '/e-1/suspension', 'manage_finance')).not.toBe(403);
    expect(await status('POST', '/e-1/suspension', 'manage_students')).toBe(403);
    for (const sub of ['/e-1/resume', '/e-1/resume/preview']) {
      expect(await status('POST', sub, 'manage_finance'), sub).not.toBe(403);
      expect(await status('POST', sub, 'manage_students'), sub).toBe(403);
    }
    // 定、改、取消預定退班也是（#3405）
    for (const method of ['PUT', 'DELETE'] as const) {
      expect(await status(method, '/e-1/scheduled-withdrawal', 'manage_finance')).not.toBe(403);
      expect(await status(method, '/e-1/scheduled-withdrawal', 'manage_students')).toBe(403);
    }
    expect(await status('PATCH', '/e-1/status', 'manage_students')).not.toBe(403);
    expect(await status('PATCH', '/e-1/status', 'manage_finance')).toBe(403);
    for (const [method, sub] of [
      ['POST', ''],
      ['PATCH', '/e-1'],
      ['DELETE', '/e-1'],
      ['POST', '/withdrawal'],
      ['POST', '/e-1/withdrawal/other'],
    ] as const) {
      expect(await status(method, sub, 'manage_finance'), sub).toBe(403);
    }
  });

  describe.each(Object.entries(EXPECTED))('%s', (path, exp) => {
    const writePerms = [exp.write ?? [], exp.adminWrite ?? []].flat();
    const allPerms = exp.all === undefined ? [] : [exp.all].flat();
    const needed = allPerms[0] ?? writePerms[0];

    it('缺角色：讀寫都 403', async () => {
      for (const role of ALL_ROLES.filter((r) => !exp.roles.includes(r))) {
        expect(await probe(path, 'GET', [role], ['*']), `${role} GET`).toBe(403);
        expect(await probe(path, 'POST', [role], ['*']), `${role} POST`).toBe(403);
        // mount 在 `<path>` 與 `<path>/*` 各掛一次守衛，根也要擋
        expect(await probe(path, 'GET', [role], ['*'], ''), `${role} GET 根`).toBe(403);
      }
      expect(await probe(path, 'GET', [], ['*']), '沒有角色').toBe(403);
    });

    it('角色與權限都齊：讀寫都不是 403', async () => {
      for (const role of exp.roles) {
        const perms = role === 'admin' && needed ? [needed] : [];
        // 掃碼機台過了 mount 之後，daily-checkins 路由自己只放行「POST 到根」（#1127）——
        // 那是路由的事，不是 mount 的：只打那一個（空物件 → 400，過了 mount）。
        // `/api/me` 是例外：機台只放行 GET /（#2705）
        if (role === 'kiosk') {
          const method = path === '/api/me' ? 'GET' : 'POST';
          expect(await probe(path, method, [role], perms, ''), `kiosk ${method} /`).not.toBe(403);
          continue;
        }
        expect(await probe(path, 'GET', [role], perms), `${role} GET`).not.toBe(403);
        if (exp.adminWrite && role !== 'admin') continue; // 下面那條驗它的寫入是 403
        expect(await probe(path, 'POST', [role], perms), `${role} POST`).not.toBe(403);
      }
    });

    const adminWrite = exp.adminWrite;
    if (adminWrite) {
      it(`非管理員：讀得到，新增／修改／刪除一律 403（${adminWrite} 也沒用）`, async () => {
        for (const role of exp.roles.filter((r) => r !== 'admin')) {
          expect(await probe(path, 'GET', [role], ['*']), `${role} GET`).not.toBe(403);
          for (const m of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
            expect(await probe(path, m, [role], ['*']), `${role} ${m}`).toBe(403);
            expect(await probe(path, m, [role], ['*'], '/s-1'), `${role} ${m} /:id`).toBe(403);
          }
        }
      });
      it('管理員齊權限：PUT／PATCH／DELETE 也不是 403', async () => {
        for (const m of ['PUT', 'PATCH', 'DELETE'] as const) {
          expect(await probe(path, m, ['admin'], [adminWrite]), m).not.toBe(403);
        }
      });
    }

    if (exp.roles.includes('admin')) {
      // 其他權限都給，只缺要的那一個（`*` 不給）
      const others = PERMISSIONS.filter((p) => !allPerms.includes(p) && !writePerms.includes(p));

      if (allPerms.length > 0) {
        it(`管理員缺 ${allPerms.join('／')}：讀寫都 403`, async () => {
          expect(await probe(path, 'GET', ['admin'], others)).toBe(403);
          expect(await probe(path, 'POST', ['admin'], others)).toBe(403);
        });
        if (allPerms.length > 1) {
          it('任一個權限就夠（讀寫）', async () => {
            for (const p of allPerms) {
              expect(await probe(path, 'GET', ['admin'], [p]), p).not.toBe(403);
              expect(await probe(path, 'POST', ['admin'], [p]), p).not.toBe(403);
            }
          });
        }
      } else if (writePerms.length > 0) {
        it(`管理員缺 ${writePerms.join('／')}：寫 403、讀照樣不是 403`, async () => {
          expect(await probe(path, 'POST', ['admin'], others)).toBe(403);
          expect(await probe(path, 'GET', ['admin'], others)).not.toBe(403);
        });
        if (writePerms.length > 1) {
          it('任一個權限就夠', async () => {
            for (const p of writePerms) {
              expect(await probe(path, 'POST', ['admin'], [p]), p).not.toBe(403);
            }
          });
        }
      } else {
        it('沒有細部權限：管理員什麼權限都沒有也不是 403', async () => {
          expect(await probe(path, 'GET', ['admin'], [])).not.toBe(403);
          expect(await probe(path, 'POST', ['admin'], [])).not.toBe(403);
        });
      }
    }
  });
});

/**
 * 普通與高級各跑一遍每一支管理端路由（#3705）。**清單手寫**，跟執行期 `app.routes` 逐支比：
 * 讀的每一支都要列在「讀得到」或「讀不到」，寫的列普通寫得進去的（其餘都要 403）——新路由沒列進來就紅。清單同時產生 permission-matrix.md 的 API 區塊
 * （`UPDATE_MATRIX=1 npx vitest run src/mount-authz.spec.ts` 重寫）。
 * `/api/me` 是每個人自己的資料，不分級，不列。
 */
const BASIC_CAN_WRITE = [
  'POST /api/attendance',
  'PATCH /api/attendance/batch',
  'PATCH /api/attendance/:id',
  'POST /api/attendance/roster/:eventId/check-in',
  'DELETE /api/attendance/roster/:eventId/check-in/:studentId',
  'POST /api/leaves',
  'PATCH /api/leaves/:id',
  'DELETE /api/leaves/:id',
  'POST /api/daily-checkins',
  'DELETE /api/daily-checkins/:id',
  // 重印；新開、補發、作廢要 manage_students
  'POST /api/checkin-cards/print',
  'POST /api/contact-logs',
  'POST /api/academy-exams',
  'PUT /api/academy-exams/:id',
  'DELETE /api/academy-exams/:id',
  'POST /api/academy-exams/:id/scores',
  'PATCH /api/academy-exams/:id/close',
  'PATCH /api/academy-exams/:id/reopen',
  'POST /api/school-exams',
  'PUT /api/school-exams/:id',
  'DELETE /api/school-exams/:id',
  'POST /api/school-exams/:id/scores',
  'PATCH /api/school-exams/:id/close',
  'PATCH /api/school-exams/:id/reopen',
  'POST /api/scores/export',
  'PUT /api/contact-book',
  'POST /api/contact-book/remind',
  'PUT /api/class-logs',
  'POST /api/class-logs/:id/publish',
  // 自己的收件匣標已讀
  'POST /api/announcements/:id/read',
  'POST /api/notifications/read-all',
  'POST /api/notifications/:id/read',
];

/** 空資料打進去會先回 400／500，看不出擋不擋：在路由裡才判權限，由右邊那支測試守 */
const JUDGED_IN_ROUTE: Record<string, string> = {
  'POST /api/login-links': '看對象要什麼權限（`login-links/permission.spec.ts`）',
  'POST /api/cancelled-unmade/decisions': '要財務（`cancelled-unmade-3472.contract.ts`）',
  'DELETE /api/cancelled-unmade/keeps': '要財務（`cancelled-unmade-3472.contract.ts`）',
  'GET /api/cancelled-unmade/member': '要課務或財務（`cancelled-unmade-3472.contract.ts`）',
};

const BASIC_CAN_READ = [
  'GET /api/courses',
  'GET /api/courses/:id',
  'GET /api/campuses',
  'GET /api/campuses/:id',
  'GET /api/campuses/:id/classrooms',
  'GET /api/schools',
  'GET /api/schools/:id/calendar-events',
  'GET /api/staff',
  'GET /api/subjects',
  'GET /api/classes',
  'GET /api/classes/:id',
  'GET /api/classes/:id/sessions/preview',
  'GET /api/classes/:id/school-calendar',
  'GET /api/classes/:id/ending-notice',
  'GET /api/sessions',
  'GET /api/sessions/teacher-availability',
  'GET /api/sessions/substituted-away',
  'GET /api/sessions/changes',
  'GET /api/sessions/:id/changes',
  'GET /api/sessions/:id/makeup-candidates',
  'GET /api/students',
  'GET /api/students/:id',
  'GET /api/students/:id/attendance-days',
  'GET /api/enrollments',
  'GET /api/enrollments/event-counts',
  'GET /api/org/settings',
  'GET /api/setup-progress',
  'GET /api/attendance',
  'GET /api/attendance/sessions',
  'GET /api/attendance/student-day',
  'GET /api/attendance/roster/:eventId',
  'GET /api/leaves',
  'GET /api/leaves/preview',
  'GET /api/leaves/:id/impact',
  'GET /api/checkin-cards/students/:studentId',
  'GET /api/workbench/today',
  'GET /api/contact-logs',
  'GET /api/academy-exams',
  'GET /api/academy-exams/todo-count',
  'GET /api/academy-exams/todo-by-class',
  'GET /api/academy-exams/:id',
  'GET /api/academy-exams/:id/scores',
  'GET /api/school-exams',
  'GET /api/school-exams/todo-count',
  'GET /api/school-exams/:id',
  'GET /api/school-exams/:id/scores',
  'GET /api/school-exams/:id/recent-students',
  'GET /api/school-exams/:id/students',
  'GET /api/school-exams/by-student/:studentId',
  'GET /api/scores',
  'GET /api/scores/students',
  'GET /api/scores/student/:studentId/summary',
  'GET /api/scores/class/:classId/exam/:examId',
  'GET /api/scores/exams',
  'GET /api/scores/overview',
  'GET /api/announcements',
  'GET /api/notifications/inbox',
  'GET /api/notifications/:id/schedule-change',
  'GET /api/contact-book',
  'GET /api/contact-book/missing',
  'GET /api/contact-book/missing/summary',
  'GET /api/class-logs',
  'GET /api/billing-periods',
  'GET /api/billing-calendars',
  // #3705 D：今天的便當名單（只有名字、班、分校、請假，沒有金額）
  'GET /api/meals-today',
];

const BASIC_CANNOT_READ = [
  'GET /api/campuses/:id/attendance-mode',
  'GET /api/staff/:id',
  'GET /api/audit-logs',
  'GET /api/parents',
  'GET /api/parents/:id',
  'GET /api/parents/:id/deactivate-check',
  'GET /api/classes/:id/end-preview',
  'GET /api/classes/:id/reopen-preview',
  'GET /api/sessions/:id/makeup-attendees',
  // 刪課預覽要課程管理＋財務管理（路由裡擋，#3481）
  'GET /api/sessions/:id/delete-check',
  'GET /api/sessions/:id/attendees',
  'GET /api/enrollments/:id/withdrawal',
  'GET /api/enrollments/:id/suspension',
  'GET /api/enrollments/:id/removal',
  'GET /api/billing-periods/upcoming-unbilled',
  'GET /api/grade-promotions/preview',
  'GET /api/grade-promotions',
  'GET /api/fee-templates',
  'GET /api/public-applications',
  'GET /api/parent-requests',
  'GET /api/invoices',
  'GET /api/invoices/by-student',
  'GET /api/invoices/student/:studentId',
  'GET /api/invoices/summary',
  'GET /api/invoices/overpaid-queue',
  'GET /api/invoices/:id/meal-records',
  'GET /api/invoices/:id',
  'GET /api/invoices/:id/void-preview',
  'GET /api/invoices/:id/refund-options',
  'GET /api/invoices/:id/refund-proofs/:paymentId',
  'GET /api/session-packs',
  'GET /api/cancelled-unmade',
  'GET /api/cancelled-unmade/decided',
  'GET /api/class-settlements',
  'GET /api/class-settlements/settled',
  'GET /api/class-settlements/:enrollmentId',
  'GET /api/meals',
  'GET /api/billing-runs/anomalies',
  'GET /api/period-moves',
  'GET /api/leave-streaks',
  'GET /api/leave-streaks/students/:id',
  'GET /api/reports/revenue',
  'GET /api/reports/revenue.csv',
];

/** 老師與家長自己的公告收件匣，管理員本來就不走這兩支 */
const NOT_FOR_ADMIN = ['GET /api/announcements/inbox', 'POST /api/announcements/read-all'];

/** 讀得到、但內容有分的（同一支路由裡判，契約 `permission-levels-3705.contract.ts` 守；機構設定由 `org-settings.spec.ts` 守、通知由收件人條件守） */
const BASIC_READS_LESS: Record<string, string> = {
  'GET /api/staff': '只有老師；只給姓名、狀態、分校、科目；搜尋只比姓名',
  'GET /api/students': '學生的 Email、地址是空的',
  'GET /api/students/:id': '學生的 Email、地址、登入帳號，家長的 Email 是空的',
  'GET /api/enrollments': '談定金額、調整原因、停權與退班的原因是空的（預定退班的日期照給）',
  'GET /api/campuses': '收款帳戶是空的',
  'GET /api/campuses/:id': '收款帳戶是空的',
  'GET /api/org/settings': '沒有帳單、餐費、收款帳戶那幾欄',
  'GET /api/notifications/inbox':
    '只有發給自己的。收費類通知（內文可能有金額）發送時只挑有 manage_finance 的人，由收件人條件守（`notify.contract.ts`、`staff-digests.contract.ts`、`payment-report-notify-3352.contract.ts`）',
};

describe('普通與高級各跑一遍每一支管理端路由（#3705）', () => {
  const blocked: Record<'basic' | 'advanced', string[]> = { basic: [], advanced: [] };
  let all: string[] = [];

  beforeAll(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    all = [
      ...new Set(
        app.routes
          .filter((r) => r.method !== 'ALL')
          .filter((r) =>
            Object.entries(EXPECTED).some(
              ([p, e]) =>
                p !== '/api/me' &&
                e.roles.includes('admin') &&
                (r.path === p || r.path.startsWith(`${p}/`)),
            ),
          )
          .map((r) => `${r.method} ${r.path}`),
      ),
    ].filter((key) => !NOT_FOR_ADMIN.includes(key));
    ctx.supabase = emptyDb;
    for (const key of all) {
      const [method, path] = key.split(' ') as ['GET', string];
      const url = path.replace(/:[A-Za-z]+(\{[^}]*\})?/g, '00000000-0000-4000-8000-000000000001');
      if ((await probe(url, method, ['admin'], [...BASIC_PERMISSIONS], '')) === 403)
        blocked.basic.push(key);
      if ((await probe(url, method, ['admin'], [...ADVANCED_PERMISSIONS], '')) === 403)
        blocked.advanced.push(key);
    }
    ctx.supabase = undefined;
    vi.restoreAllMocks();
  }, 60_000);

  const isRead = (key: string) => key.startsWith('GET ');

  it('掃得到東西（不是空清單對空清單）', () => {
    expect(all.length).toBeGreaterThan(200);
  });

  it('普通：寫得進去的只有這些，其餘寫入都 403', () => {
    const open = all.filter((k) => !isRead(k) && !blocked.basic.includes(k));
    const judged = Object.keys(JUDGED_IN_ROUTE).filter((k) => !isRead(k));
    expect(open.sort()).toEqual([...BASIC_CAN_WRITE, ...judged].sort());
  });

  it('普通：每一支讀取不是列在讀得到、就是列在讀不到', () => {
    expect(blocked.basic.filter(isRead).sort()).toEqual([...BASIC_CANNOT_READ].sort());
    const open = all.filter((k) => isRead(k) && !blocked.basic.includes(k));
    const judged = Object.keys(JUDGED_IN_ROUTE).filter(isRead);
    expect(open.sort()).toEqual([...BASIC_CAN_READ, ...judged].sort());
  });

  it('高級：沒有一支被擋', () => {
    expect(blocked.advanced).toEqual([]);
  });

  it('清單裡的每一支都真的存在（改名或拆掉了要跟著改）', () => {
    const listed = [...Object.keys(JUDGED_IN_ROUTE), ...Object.keys(BASIC_READS_LESS)];
    expect(listed.filter((k) => !all.includes(k))).toEqual([]);
  });

  it('permission-matrix.md 的 API 區塊跟清單一致', () => {
    const file = fileURLToPath(
      new URL('../../../kb/wiki/specs/sitemap/_shared/permission-matrix.md', import.meta.url),
    );
    const list = (keys: readonly string[]) => keys.map((k) => `- \`${k}\``).join('\n');
    const notes = (o: Record<string, string>) =>
      Object.entries(o)
        .map(([k, why]) => `- \`${k}\`：${why}`)
        .join('\n');
    const reads = all.filter(isRead).length;
    const block = [
      // tools/a11y-scan/walk-api.mjs 拿這個數字核對「真的打過幾支」
      `管理端共 ${all.length} 支（讀 ${reads}、寫 ${all.length - reads}），高級每一支都進得去。`,
      '### 普通寫得進去的（其餘寫入一律 403）',
      list(BASIC_CAN_WRITE),
      '### 普通讀得到的',
      list(BASIC_CAN_READ),
      '### 普通讀不到的',
      list(BASIC_CANNOT_READ),
      '### 普通讀得到、但內容有分的',
      notes(BASIC_READS_LESS),
      '### 在路由裡才判權限的',
      notes(JUDGED_IN_ROUTE),
    ].join('\n\n');
    const [start, end] = ['<!-- api-levels:start -->', '<!-- api-levels:end -->'];
    const text = readFileSync(file, 'utf8');
    const from = text.indexOf(start) + start.length;
    const to = text.indexOf(end);
    expect(from).toBeGreaterThan(start.length);
    expect(to).toBeGreaterThan(from);
    if (process.env['UPDATE_MATRIX']) {
      writeFileSync(file, `${text.slice(0, from)}\n\n${block}\n\n${text.slice(to)}`);
      return;
    }
    expect(text.slice(from, to).trim()).toBe(block);
  });
});
