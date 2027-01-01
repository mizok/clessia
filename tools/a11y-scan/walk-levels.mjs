// 普通與高級各把管理端每一頁走一遍（#3705），印出貼 PR 的對照表。
//   npx tsx tools/a11y-scan/walk-levels.mjs --dry   # 只檢查頁數、期望值與網址比對，不開瀏覽器
//   A11Y_LINKS='{"basic":"<join 連結>","advanced":"…"}' npx tsx tools/a11y-scan/walk-levels.mjs
// 帳號（seed-demo）：普通 teacher0008@demo.clessia.app、高級 teacher0009@demo.clessia.app。A11Y_WEB／A11Y_API 同 scan.mjs。
// 帶編號的頁用畫面上看到的真連結；畫面上找不到的用 WALK_URLS='{"/admin/…/:id":"/admin/…/真的編號"}' 給。
//
// 整支失敗、不印表：登入不成、帳號的權限不是那一級、中途掉登入、有頁沒走到（頁數以路由目錄為準）。
// 印表但 exit 1（格子寫 ✗）：
//   1. 停的地方不對。期望值讀 permission-matrix.md；讀不到寫「沒有期望值」，不算過
//   2. 那一頁自己的內容沒出現（等該頁元件有字、骨架收掉，不是只看網址）
//   3. 畫面上有這一級進不去的站內連結
//   4. API 回 4xx／5xx（403＝這一級的畫面打了自己不能打的 API）
// ponytail: 只收得到 <a href>；按了才換頁的按鈕靠各頁 spec 守，要連它們一起走再加 steps（同 scan.mjs）
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RoutesCatalog } from '../../apps/web/src/app/core/smart-enums/routes-catalog.ts';
import { gotoReady } from './lib.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const WEB = process.env.A11Y_WEB ?? 'http://localhost:4200';
const API = process.env.A11Y_API ?? 'http://localhost:8787';
const OUT = join(ROOT, 'tmp/levels-walk');
const HOME = '/admin/dashboard';
const LEVELS = { advanced: '高級', basic: '普通' }; // 高級先走：帶編號的真連結要靠它
const BASIC = ['basic_operations'];
const ADVANCED = [
  ...BASIC,
  'manage_courses',
  'manage_students',
  'manage_finance',
  'manage_staff',
  'manage_org_settings',
  'view_reports',
  'send_announcements',
];
const PERMISSIONS = { basic: BASIC, advanced: ADVANCED };
// 進去後會換到別的網址；開始使用在建置完成後（demo 已建完）回儀表板
const LANDS_ON = {
  '/admin': HOME,
  '/admin/attendance': '/admin/sessions',
  '/admin/grades': '/admin/grades/exams',
  '/admin/settings': '/admin/settings/general',
  '/admin/getting-started': HOME,
};

const params = (path) => path.split('/').filter((s) => s.startsWith(':')).length;

/** 哪一級進得去：permission-matrix.md 那張表 */
function readMatrix() {
  const text = readFileSync(
    join(ROOT, 'kb/wiki/specs/sitemap/_shared/permission-matrix.md'),
    'utf8',
  );
  const rows = text
    .slice(text.indexOf('generated:admin-levels start'), text.indexOf('generated:admin-levels end'))
    .split('\n')
    .map((line) => line.split('|').map((cell) => cell.trim()))
    .filter((c) => c[2]?.startsWith('`/admin'));
  return new Map(
    rows.map((c) => [c[2].replaceAll('`', ''), { basic: c[4] === '✓', advanced: c[5] === '✓' }]),
  );
}

/** 每一頁自己的元件標籤：admin.routes.ts 載哪個檔 → 那個檔的 selector */
function readTags() {
  const src = readFileSync(join(ROOT, 'apps/web/src/app/features/admin/admin.routes.ts'), 'utf8');
  const starts = [...src.matchAll(/loadComponent:/g)].map((m) => m.index);
  const tags = new Map();
  starts.forEach((from, i) => {
    const chunk = src.slice(from, starts[i + 1]);
    const file = chunk
      .match(/import\('([^']+)'\)/)[1]
      .replace('@features/', 'features/')
      .replace('@shared/', 'shared/');
    const tag = readFileSync(join(ROOT, 'apps/web/src/app', `${file}.ts`), 'utf8').match(
      /selector: '([^']+)'/,
    )?.[1];
    const one = chunk.match(/data: \{ page: RoutesCatalog\.(\w+) \}/)?.[1];
    // `...[A, B].map((page) => ({ … data: { page } }))`：兩頁共用一個元件
    const many = /data: \{ page \}/.test(chunk)
      ? [...src.slice(src.lastIndexOf('...[', from), from).matchAll(/RoutesCatalog\.(\w+)/g)].map(
          (m) => m[1],
        )
      : [];
    for (const name of one ? [one] : many) tags.set(RoutesCatalog[name].absolutePath, tag);
  });
  return tags;
}

const expected = readMatrix();
const tags = readTags();
const PAGES = RoutesCatalog.values
  .filter((r) => r.absolutePath === '/admin' || r.absolutePath.startsWith('/admin/'))
  .map((r) => ({ label: r.label, path: r.absolutePath }));

/** 網址是哪一頁；寫死的先於帶編號的（同 core/page-access.ts） */
function pageOf(url) {
  const parts = url.split(/[?#]/)[0].split('/');
  return PAGES.filter(({ path }) => {
    const want = path.split('/');
    return (
      want.length === parts.length && want.every((w, i) => w.startsWith(':') || w === parts[i])
    );
  }).sort((a, b) => params(a.path) - params(b.path))[0];
}

assert.equal(pageOf('/admin/students/new')?.path, '/admin/students/new');
assert.equal(pageOf('/admin/students/s1?tab=x')?.path, '/admin/students/:id');
assert.equal(pageOf('/teacher/schedule'), undefined);
const noExpect = PAGES.filter((p) => !expected.has(p.path)).map((p) => p.path);
const noTag = PAGES.filter((p) => !tags.get(LANDS_ON[p.path] ?? p.path)).map((p) => p.path);
if (process.argv.includes('--dry')) {
  const n = (level) => [...expected.values()].filter((e) => e[level]).length;
  console.log(
    `目錄裡管理端 ${PAGES.length} 頁；期望值：普通進得去 ${n('basic')}、高級 ${n('advanced')}`,
  );
  console.log(
    `沒有期望值：${noExpect.join('、') || '無'}；不知道元件：${noTag.join('、') || '無'}`,
  );
  console.log(
    `要真的編號：${PAGES.filter((p) => params(p.path))
      .map((p) => p.path)
      .join('、')}`,
  );
  process.exit(noExpect.length || noTag.length ? 1 : 0);
}

const links = JSON.parse(process.env.A11Y_LINKS ?? '{}');
const samples = new Map(Object.entries(JSON.parse(process.env.WALK_URLS ?? '{}')));
const { chromium } = await import('playwright');
const browser = await chromium.launch();
const cells = { basic: new Map(), advanced: new Map() };
/** 頁 → 級別 → 「GET /api/…」→ 回過哪些狀態碼 */
const calls = new Map(PAGES.map((p) => [p.path, { basic: new Map(), advanced: new Map() }]));
const problems = [];
const skipped = [];

/** 那一頁自己的元件有字、骨架都收掉才算出現；等 15 秒 */
const appeared = (page, tag) =>
  page
    .waitForFunction(
      (t) => {
        const el = document.querySelector(`main ${t}`);
        const busy = [
          ...(el?.querySelectorAll('app-skeleton, .skeleton, .p-skeleton, p-skeleton') ?? []),
        ];
        return !!el?.innerText.trim() && !busy.some((b) => b.checkVisibility());
      },
      tag,
      { timeout: 15_000 },
    )
    .then(
      () => true,
      () => false,
    );

for (const level of Object.keys(LEVELS)) {
  if (!links[level]) throw new Error(`缺 A11Y_LINKS.${level}`);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.route('http://localhost:8787/**', (r) =>
    r.continue({ url: r.request().url().replace('http://localhost:8787', API) }),
  );
  await ctx.addInitScript(() => localStorage.setItem('clessia:active-role', 'admin'));
  const token = new URL(links[level]).searchParams.get('t');
  const verify = `${API}/api/auth/magic-link/verify?token=${token}&callbackURL=${encodeURIComponent('http://localhost:4200/link-line')}`;
  const login = await ctx.request.get(verify, { maxRedirects: 0 });
  if (login.status() >= 400)
    throw new Error(`${LEVELS[level]}登入連結換不到登入態（${login.status()}；一次有效）`);
  const me = await ctx.request.get(`${API}/api/me`);
  if (!me.ok()) throw new Error(`${LEVELS[level]}沒登入成功：/api/me 回 ${me.status()}`);
  const has = (await me.json()).permissions.filter((p) => p !== 'all_campuses');
  if ([...has].sort().join() !== [...PERMISSIONS[level]].sort().join())
    throw new Error(`這個帳號不是${LEVELS[level]}：權限是 ${has.join('、') || '（空）'}`);

  const page = await ctx.newPage();
  let seen = [];
  page.on('response', (r) => {
    const { pathname } = new URL(r.url());
    const method = r.request().method();
    if (!pathname.startsWith('/api/') || method === 'OPTIONS') return;
    // 編號收成 :id，同一支只列一次
    const api = pathname.replace(/\/[0-9a-f]{8}-[0-9a-f-]{27}(?=\/|$)/g, '/:id');
    seen.push({ api: `${method} ${api}`, status: r.status() });
  });
  await gotoReady(page, WEB + HOME); // 冷啟動先打熱，不計入

  // 帶編號的排後面：前面的頁走過才有真連結可用
  for (const p of [...PAGES].sort((a, b) => params(a.path) - params(b.path))) {
    const url = params(p.path) ? samples.get(p.path) : p.path;
    if (!url) {
      skipped.push(`${LEVELS[level]} ${p.path}`);
      continue;
    }
    seen = [];
    await gotoReady(page, WEB + url);
    const allowed = expected.get(p.path)?.[level];
    const own = LANDS_ON[p.path] ?? url.split(/[?#]/)[0];
    const want = allowed === false ? HOME : own;
    const tag = tags.get(allowed === false ? HOME : (LANDS_ON[p.path] ?? p.path));
    const ready = tag ? await appeared(page, tag) : false;
    const at = new URL(page.url()).pathname;
    if (at.startsWith('/login'))
      throw new Error(`${LEVELS[level]}走到 ${p.path} 時掉了登入（${page.url()}）`);

    const hrefs = await page
      .locator('a[href^="/admin"]:visible')
      .evaluateAll((els) => [...new Set(els.map((el) => el.getAttribute('href')))]);
    for (const h of hrefs) {
      const hit = pageOf(h);
      if (hit && params(hit.path) && !samples.has(hit.path)) samples.set(hit.path, h);
    }
    const dead = hrefs.filter((h) => pageOf(h) && expected.get(pageOf(h).path)?.[level] !== true);
    const unknown = hrefs.filter((h) => !pageOf(h));
    const failed = [
      ...new Set(seen.filter((c) => c.status >= 400).map((c) => `${c.api} ${c.status}`)),
    ];
    // 被轉走的頁，打的是儀表板的 API，不算在這一頁
    if (at === own && (p.path === HOME || own !== HOME)) {
      const codes = calls.get(p.path)[level];
      for (const c of seen) codes.set(c.api, (codes.get(c.api) ?? new Set()).add(c.status));
    }
    const bad = [
      allowed === undefined && '沒有期望值',
      at !== want && `被轉到 ${at}，應該停在 ${want}`,
      !tag ? '不知道這頁的元件，沒辦法確認內容' : !ready && `等不到 ${tag} 的內容`,
      dead.length && `有進不去的連結：${dead.join('、')}`,
      unknown.length && `連結不在路由目錄：${unknown.join('、')}`,
      failed.length && `API：${failed.join('、')}`,
    ].filter(Boolean);
    if (bad.length) problems.push(`${LEVELS[level]} ${p.path}：${bad.join('；')}`);
    const where =
      at === url.split(/[?#]/)[0] ? `進得去，連結 ${hrefs.length} 條都通` : `被轉到 ${at}`;
    cells[level].set(p.path, bad.length ? `✗ ${bad.join('；')}` : `✓ ${where}`);
  }
  await ctx.close();
}
await browser.close();

if (skipped.length)
  throw new Error(
    `有 ${skipped.length} 次沒走到，不印表。畫面上找不到真的編號，用 WALK_URLS 給：\n  ${skipped.join('\n  ')}`,
  );
for (const level of Object.keys(LEVELS))
  assert.equal(cells[level].size, PAGES.length, `${LEVELS[level]}走到的頁數跟路由目錄不同`);

/** 一頁打了哪些 API：「GET /api/x 普通 200・高級 200」 */
function apiCell(path) {
  const by = calls.get(path);
  const all = [...new Set([...by.basic.keys(), ...by.advanced.keys()])].sort();
  const text = all.map((api) => {
    const codes = ['basic', 'advanced']
      .filter((level) => by[level].has(api))
      .map((level) => `${LEVELS[level]} ${[...by[level].get(api)].join('/')}`);
    return `\`${api}\` ${codes.join('・')}`;
  });
  return text.join('<br>') || '（轉到別頁，見那一頁）';
}
const report = [
  `管理端 ${PAGES.length} 頁（路由目錄全部），普通與高級各走一次，桌機寬。`,
  '',
  'API 那欄只有打開頁面就會打的讀取：**按了才打的、新增、修改、刪除都不在內**，也不等於每支 API 都驗過。被轉走的那一級不列。',
  '',
  '| 頁 | 路由 | 普通 | 高級 | 這頁打了哪些 API、各回幾 |',
  '| --- | --- | --- | --- | --- |',
  ...PAGES.map(
    ({ label, path }) =>
      `| ${label} | \`${path}\` | ${cells.basic.get(path)} | ${cells.advanced.get(path)} | ${apiCell(path)} |`,
  ),
].join('\n');
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'result.md'), report + '\n');
console.log(report);
if (problems.length) {
  console.error(`\n✘ ${problems.length} 處要看：\n  ${problems.join('\n  ')}`);
  process.exitCode = 1;
}
