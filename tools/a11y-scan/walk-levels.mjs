// 普通與高級各把管理端每一頁走一遍（#3705），印出貼 PR 的對照表。
//   node tools/a11y-scan/walk-levels.mjs --dry   # 只檢查頁面表與網址比對，不開瀏覽器
//   A11Y_LINKS='{"basic":"<join 連結>","advanced":"…"}' node tools/a11y-scan/walk-levels.mjs
// 帳號（seed-demo）：普通 teacher0008@demo.clessia.app、高級 teacher0009@demo.clessia.app。A11Y_WEB／A11Y_API 同 scan.mjs。
// 只看不按。每一頁對三件事，任一不符就 exit 1：
//   1. 停在哪：期望值讀 permission-matrix.md 那張由路由目錄產生的表；進不去的要回儀表板
//   2. 畫面上看得到的站內連結，每一條都要是這一級進得去的頁
//   3. 有沒有 API 回 4xx／5xx（403＝這一級的畫面打了自己不能打的 API）
// ponytail: 只收得到 <a href>；按了才換頁的按鈕靠各頁 spec 守，要連它們一起走再加 steps（同 scan.mjs）
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gotoReady } from './lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = process.env.A11Y_WEB ?? 'http://localhost:4200';
const API = process.env.A11Y_API ?? 'http://localhost:8787';
const OUT = join(HERE, '../../tmp/levels-walk');
const HOME = '/admin/dashboard';
// 進去後會換到別的網址；開始使用在建置完成後（demo 已建完）回儀表板
const LANDS_ON = {
  '/admin': HOME,
  '/admin/attendance': '/admin/sessions',
  '/admin/grades': '/admin/grades/exams',
  '/admin/settings': '/admin/settings/general',
  '/admin/getting-started': HOME,
};

const matrix = readFileSync(
  join(HERE, '../../kb/wiki/specs/sitemap/_shared/permission-matrix.md'),
  'utf8',
);
const PAGES = matrix
  .slice(
    matrix.indexOf('generated:admin-levels start'),
    matrix.indexOf('generated:admin-levels end'),
  )
  .split('\n')
  .map((line) => line.split('|').map((cell) => cell.trim()))
  .filter((c) => c[2]?.startsWith('`/admin'))
  .map((c) => ({
    label: c[1],
    path: c[2].replaceAll('`', ''),
    basic: c[4] === '✓',
    advanced: c[5] === '✓',
  }));

const params = (path) => path.split('/').filter((s) => s.startsWith(':')).length;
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

assert(PAGES.length > 30, `頁面表只讀到 ${PAGES.length} 頁，permission-matrix.md 的格式變了？`);
assert.equal(pageOf('/admin/students/new')?.path, '/admin/students/new');
assert.equal(pageOf('/admin/students/s1?tab=x')?.path, '/admin/students/:id');
assert.equal(pageOf('/teacher/schedule'), undefined);
if (process.argv.includes('--dry')) {
  const n = (level) => PAGES.filter((p) => p[level]).length;
  console.log(`${PAGES.length} 頁：普通進得去 ${n('basic')}、高級 ${n('advanced')}`);
  console.log(
    `要拿真的編號才走得到：${PAGES.filter((p) => params(p.path))
      .map((p) => p.path)
      .join('、')}`,
  );
  process.exit(0);
}

const links = JSON.parse(process.env.A11Y_LINKS ?? '{}');
const { chromium } = await import('playwright');
const browser = await chromium.launch();
/** 帶編號的網址用畫面上看到的真連結，兩級共用（高級先走，普通才有進不去的頁可試） */
const samples = new Map();
const cells = { basic: new Map(), advanced: new Map() };
const problems = [];

for (const level of ['advanced', 'basic']) {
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
    throw new Error(`${level} 登入連結換不到登入態（${login.status()}；一次有效）`);

  const page = await ctx.newPage();
  let failed = [];
  page.on('response', (r) => {
    const { pathname } = new URL(r.url());
    if (pathname.startsWith('/api/') && r.status() >= 400) failed.push(`${r.status()} ${pathname}`);
  });
  await gotoReady(page, WEB + HOME); // 冷啟動先打熱，不計入

  // 帶編號的排後面：前面的頁走過才有真連結可用
  for (const p of [...PAGES].sort((a, b) => params(a.path) - params(b.path))) {
    const url = params(p.path) ? samples.get(p.path) : p.path;
    if (!url) {
      cells[level].set(p.path, '沒走到（畫面上找不到真的編號）');
      problems.push(`${level} ${p.path}：沒走到，手動補一次`);
      continue;
    }
    failed = [];
    await gotoReady(page, WEB + url);
    const at = new URL(page.url()).pathname;
    const want = p[level] ? (LANDS_ON[p.path] ?? url.split(/[?#]/)[0]) : HOME;
    const hrefs = await page
      .locator('a[href^="/admin"]:visible')
      .evaluateAll((els) => [...new Set(els.map((el) => el.getAttribute('href')))]);
    const dead = hrefs.filter((h) => pageOf(h) && !pageOf(h)[level]);
    const unknown = hrefs.filter((h) => !pageOf(h));
    for (const h of hrefs) {
      const hit = pageOf(h);
      if (hit && params(hit.path) && !samples.has(hit.path)) samples.set(hit.path, h);
    }
    const bad = [
      at !== want && `停在 ${at}，應該是 ${want}`,
      dead.length && `有進不去的連結：${dead.join('、')}`,
      unknown.length && `連結不在頁面表：${unknown.join('、')}`,
      failed.length && `API：${[...new Set(failed)].join('、')}`,
    ].filter(Boolean);
    if (bad.length) problems.push(`${level} ${p.path}：${bad.join('；')}`);
    const where = p[level] ? '進得去' : '回儀表板';
    cells[level].set(
      p.path,
      bad.length ? `✗ ${bad.join('；')}` : `✓ ${where}，連結 ${hrefs.length} 條都通`,
    );
  }
  await ctx.close();
}
await browser.close();

const table = [
  '| 頁 | 路由 | 普通 | 高級 |',
  '| --- | --- | --- | --- |',
  ...PAGES.map(
    (p) =>
      `| ${p.label} | \`${p.path}\` | ${cells.basic.get(p.path)} | ${cells.advanced.get(p.path)} |`,
  ),
].join('\n');
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'result.md'), table + '\n');
console.log(table);
if (problems.length) {
  console.error(`\n✘ ${problems.length} 處要看：\n  ${problems.join('\n  ')}`);
  process.exitCode = 1;
}
