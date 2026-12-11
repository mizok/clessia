// axe 掃描：登入頁、管理端（儀表板／學生／帳單／課表）、老師課表、家長首頁、公開試聽頁。
//   node tools/a11y-scan/scan.mjs            # 印表、寫 tmp/a11y/report.json
//   node tools/a11y-scan/scan.mjs --check    # 再對 baseline.json：serious／critical 比帳多就 exit 1
//   node tools/a11y-scan/scan.mjs --write-baseline
// 登入態：A11Y_LINKS='{"admin":"<join 連結>","teacher":"…","parent":"…"}'（login-link.ts 產，一次有效）。
// web 寫死打 8787；API 不在 8787 時（A11Y_API），在瀏覽器層把 8787 的請求轉過去，不改 repo。
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AxeBuilder } from '@axe-core/playwright';
import { chromium } from 'playwright';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = process.env.A11Y_WEB ?? 'http://localhost:4200';
const API = process.env.A11Y_API ?? 'http://localhost:8787';
const OUT = process.env.A11Y_OUT ?? join(HERE, '../../tmp/a11y');
const BASELINE = join(HERE, 'baseline.json');
const WIDTHS = [1280, 390];
const BLOCKING = ['serious', 'critical'];

// ponytail: 頁面清單手列；路由改名時這裡跟著改（掃到 404 會直接報錯，不會安靜放行）
const PAGES = [
  { role: null, path: '/login', name: 'login' },
  { role: null, path: '/trial', name: 'public-trial' },
  { role: 'admin', path: '/admin/dashboard', name: 'admin-dashboard' },
  { role: 'admin', path: '/admin/students', name: 'admin-students' },
  { role: 'admin', path: '/admin/payments', name: 'admin-billing' },
  { role: 'admin', path: '/admin/sessions', name: 'admin-schedule' },
  { role: 'teacher', path: '/teacher/schedule', name: 'teacher-schedule' },
  { role: 'parent', path: '/parent/dashboard', name: 'parent-home' },
];

const links = JSON.parse(process.env.A11Y_LINKS ?? '{}');
const browser = await chromium.launch();

async function newContext(width, role) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 } });
  await ctx.route('http://localhost:8787/**', (r) =>
    r.continue({ url: r.request().url().replace('http://localhost:8787', API) }),
  );
  if (role) await ctx.addInitScript((r) => localStorage.setItem('clessia:active-role', r), role);
  return ctx;
}

// 每個角色登入一次、存 storageState，各寬度重用
const states = {};
for (const role of new Set(PAGES.map((p) => p.role).filter(Boolean))) {
  if (!links[role]) throw new Error(`缺 A11Y_LINKS.${role}`);
  const ctx = await newContext(1280, role);
  // 連結是 web 的 /join?t=<token>；token 直接換給 API 的 verify（同 a6-conformance/login.mjs），Set-Cookie 進 cookie jar
  const token = new URL(links[role]).searchParams.get('t');
  const verify = `${API}/api/auth/magic-link/verify?token=${token}&callbackURL=${encodeURIComponent('http://localhost:4200/link-line')}`; // callbackURL 要是 API 信任的 origin（本機只信 4200）；不跟 302，不會真去那裡
  const r = await ctx.request.get(verify, { maxRedirects: 0 });
  if (r.status() >= 400)
    throw new Error(`${role} 登入連結換不到登入態（${r.status()}；一次有效，過期或用過就重產）`);
  states[role] = await ctx.storageState();
  await ctx.close();
}

const results = [];
for (const width of WIDTHS) {
  for (const p of PAGES) {
    const ctx = p.role
      ? await browser.newContext({ viewport: { width, height: 900 }, storageState: states[p.role] })
      : await newContext(width, null);
    if (p.role) {
      await ctx.route('http://localhost:8787/**', (r) =>
        r.continue({ url: r.request().url().replace('http://localhost:8787', API) }),
      );
      await ctx.addInitScript((r) => localStorage.setItem('clessia:active-role', r), p.role);
    }
    const page = await ctx.newPage();
    await page.goto(WEB + p.path);
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(1500);
    if (new URL(page.url()).pathname !== p.path)
      throw new Error(`${p.name} 被導到 ${page.url()}（登入態失效或路由改了）`);
    const { violations } = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    for (const v of violations)
      results.push({
        page: p.name,
        width,
        rule: v.id,
        impact: v.impact,
        help: v.help,
        nodes: v.nodes.length,
        targets: v.nodes.slice(0, 5).map((n) => n.target.join(' ')),
      });
    await ctx.close();
  }
}
await browser.close();

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'report.json'), JSON.stringify(results, null, 1));

const key = (r) => `${r.page}@${r.width}|${r.rule}`;
const blocking = results.filter((r) => BLOCKING.includes(r.impact));
console.log(`axe：${results.length} 條違規，其中 serious／critical ${blocking.length} 條`);
for (const r of results)
  console.log(
    `${r.impact.padEnd(9)} ${r.page}@${r.width} ${r.rule} ×${r.nodes}  ${r.targets[0] ?? ''}`,
  );

if (process.argv.includes('--write-baseline')) {
  const b = Object.fromEntries(blocking.map((r) => [key(r), r.nodes]));
  writeFileSync(BASELINE, JSON.stringify(b, null, 1) + '\n');
  console.log(`baseline 寫入 ${Object.keys(b).length} 條`);
}
if (process.argv.includes('--check')) {
  const base = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {};
  const worse = blocking.filter((r) => r.nodes > (base[key(r)] ?? 0));
  if (worse.length) {
    console.error(`\n✘ ${worse.length} 條 serious／critical 比 baseline 多：`);
    for (const r of worse) console.error(`  ${key(r)} ×${r.nodes}（帳上 ${base[key(r)] ?? 0}）`);
    process.exit(1);
  }
  console.log('✔ 沒有比 baseline 多的 serious／critical');
}
