// axe 掃描：登入頁、管理端（儀表板／學生／帳單／課表）、老師課表、家長首頁、公開試聽頁。
//   node tools/a11y-scan/scan.mjs            # 印表、寫 tmp/a11y/report.json
//   node tools/a11y-scan/scan.mjs --check    # 再對 baseline.json：serious／critical 比帳多就 exit 1
//   node tools/a11y-scan/scan.mjs --write-baseline
//   A11Y_WIDTHS=390 node tools/a11y-scan/scan.mjs --check   # 只掃一寬（CI 照寬度拆兩份平行，#3626）
// 登入態：A11Y_LINKS='{"admin":"<join 連結>","teacher":"…","parent":"…"}'（login-link.ts 產，一次有效）。
// web 寫死打 8787；API 不在 8787 時（A11Y_API），在瀏覽器層把 8787 的請求轉過去，不改 repo。
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AxeBuilder } from '@axe-core/playwright';
import { chromium } from 'playwright';
import { gotoReady, warmUp } from './lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = process.env.A11Y_WEB ?? 'http://localhost:4200';
const API = process.env.A11Y_API ?? 'http://localhost:8787';
const OUT = process.env.A11Y_OUT ?? join(HERE, '../../tmp/a11y');
const BASELINE = join(HERE, 'baseline.json');
const ALL_WIDTHS = [1280, 390];
const WIDTHS = process.env.A11Y_WIDTHS
  ? process.env.A11Y_WIDTHS.split(',').map(Number)
  : ALL_WIDTHS;
if (WIDTHS.some((w) => !ALL_WIDTHS.includes(w)))
  throw new Error(`A11Y_WIDTHS 只能是 ${ALL_WIDTHS.join('、')}（baseline 只有這兩寬的帳）：${process.env.A11Y_WIDTHS}`);
// 只掃一寬時寫 baseline 會把另一寬的帳整個洗掉
if (process.argv.includes('--write-baseline') && WIDTHS.length !== ALL_WIDTHS.length)
  throw new Error('--write-baseline 要兩寬都掃（拿掉 A11Y_WIDTHS）');
const BLOCKING = ['serious', 'critical'];

// ponytail: 頁面清單手列；路由改名時這裡跟著改（掃到 404 會直接報錯，不會安靜放行）
const PAGES = [
  { role: null, path: '/login', name: 'login' },
  { role: null, path: '/trial', name: 'public-trial' },
  { role: 'admin', path: '/admin/dashboard', name: 'admin-dashboard' },
  { role: 'admin', path: '/admin/students', name: 'admin-students' },
  { role: 'admin', path: '/admin/payments', name: 'admin-billing' },
  { role: 'admin', path: '/admin/sessions', name: 'admin-schedule' },
  { role: 'admin', path: '/admin/enrollments', name: 'admin-enrollments' },
  { role: 'admin', path: '/admin/parents', name: 'admin-parents' },
  { role: 'admin', path: '/admin/courses', name: 'admin-courses' },
  { role: 'admin', path: '/admin/fee-templates', name: 'admin-fee-templates' },
  { role: 'admin', path: '/admin/staff', name: 'admin-staff' },
  // 「開始使用」（/admin/getting-started）不掃：只在建置未完成時存在，demo 機構已建完，打過去會被導回儀表板（12-11）
  { role: 'admin', path: '/admin/notifications', name: 'admin-notifications' },
  { role: 'teacher', path: '/teacher/schedule', name: 'teacher-schedule' },
  { role: 'teacher', path: '/teacher/students', name: 'teacher-students' },
  { role: 'teacher', path: '/teacher/notifications', name: 'teacher-notifications' },
  { role: 'parent', path: '/parent/dashboard', name: 'parent-home' },
  { role: 'parent', path: '/parent/schedule', name: 'parent-schedule' },
  { role: 'parent', path: '/parent/attendance', name: 'parent-attendance' },
  { role: 'parent', path: '/parent/contact-book', name: 'parent-contact-book' },
  { role: 'parent', path: '/parent/notifications', name: 'parent-notifications' },
  // 開啟狀態：steps 依序點（css 選擇器或按鈕名稱 regex），找不到就報錯，不會安靜掃到關著的畫面
  ...['admin', 'teacher', 'parent'].flatMap((role) => {
    const path = role === 'teacher' ? '/teacher/schedule' : `/${role}/dashboard`; // 老師的首頁是課表
    return [
      {
        role,
        path,
        name: `${role}-account-menu`,
        steps: [{ css: '[popovertarget="shell-account"]' }],
      },
      {
        role,
        path,
        name: `${role}-bell`,
        steps: [{ css: '[data-part="bell"]' }],
        expectPath: `/${role}/notifications`,
      },
    ];
  }),
  // 開帳單（#3156 盤點表：手機砍）只掃桌機
  {
    role: 'admin',
    path: '/admin/payments',
    name: 'admin-payments-dialog-^開 \\d+',
    onlyWide: true,
    steps: [{ btn: '^開 \\d+ 月的帳單' }],
  },
  // 手動開一張（#3156：手機折進搜尋那一行的 ⋯）；畫面名不變，baseline 照舊
  {
    role: 'admin',
    path: '/admin/payments',
    name: 'admin-payments-dialog-手動開一張',
    steps: [
      { css: '[data-testid="payments-page-menu-mobile"]', onlyNarrow: true },
      { css: '[role="menuitem"]:has-text("手動開一張")', onlyNarrow: true },
      { btn: '手動開一張', onlyWide: true },
    ],
  },
  ...[['payments', '記錄 .* 的收款']].map(([page, btn]) => ({
    role: 'admin',
    path: `/admin/${page}`,
    name: `admin-${page}-dialog-${btn.slice(0, 6)}`,
    steps: [{ btn }],
  })),
  // 新增人員／新增家長（#3155 盤點表：折）、直接報名（#3157）、新增課程／價目表與操作紀錄（#3204）：手機收在 ⋯ 裡；桌機仍是頁面上的鈕。畫面名不變，baseline 照舊
  ...[
    ['staff', '新增人員'],
    ['parents', '新增家長'],
    ['enrollments', '直接報名'],
    ['courses', '新增課程'],
    ['fee-templates', '新增價目表'],
    ['courses', '操作紀錄'],
  ].map(([page, btn]) => ({
    role: 'admin',
    path: `/admin/${page}`,
    name: `admin-${page}-dialog-${btn}`,
    steps: [
      { css: `[data-testid="${page}-page-menu-mobile"]`, onlyNarrow: true },
      { css: `[role="menuitem"]:has-text("${btn}")`, onlyNarrow: true },
      { btn, onlyWide: true },
    ],
  })),
  // 課程頁動作列（#3051）：勾了班才浮上來。點課程列那格（常駐）＝勾這門課全部的班；
  // 班級列預設收合不在畫面上，等 select-class 會一直 timeout
  {
    role: 'admin',
    path: '/admin/courses',
    name: 'admin-courses-batch',
    // 手機的「批次處理」收在 ⋯ 裡（#3204）
    steps: [
      { css: '[data-testid="courses-page-menu-mobile"]', onlyNarrow: true },
      { css: '[role="menuitem"]:has-text("批次處理")', onlyNarrow: true },
      { btn: '^批次處理$', onlyWide: true },
      { css: '[data-part="select-course"]' },
    ],
  },
  // 學生頁篩選（#3082 換共用 app-filter-bar）：手機點「篩選」開 sheet，桌機點「年級」下拉開面板
  {
    role: 'admin',
    path: '/admin/students',
    name: 'admin-students-filter',
    steps: [
      { css: '[data-testid="filter-bar-toggle"]', onlyNarrow: true },
      { css: '[data-testid="filter-bar-grade"]', onlyWide: true },
    ],
  },
  // 學生頁「⋯」（#3108）：發卡並列印、匯入、操作紀錄都收在這裡；手機的入口在搜尋那一行
  {
    role: 'admin',
    path: '/admin/students',
    name: 'admin-students-menu',
    steps: [
      { css: '[data-testid="students-page-menu-mobile"]', onlyNarrow: true },
      { css: '[data-testid="students-page-menu"] button', onlyWide: true },
    ],
  },
  {
    role: 'admin',
    path: '/admin/students',
    name: 'admin-students-dialog-匯入',
    steps: [
      { css: '[data-testid="students-page-menu"] button', onlyWide: true },
      { css: '[role="menuitem"]:has-text("匯入學生與家長")', onlyWide: true },
    ],
  },
  // 主選單：桌機是頂欄「更多」，手機是底部列最左的 ☰ 側邊抽屜（擁有者 12-12 定案 D），同一個畫面名、各寬度點各自的鈕
  {
    role: 'admin',
    path: '/admin/dashboard',
    name: 'admin-nav-more',
    steps: [
      { css: '[popovertarget="shell-more"]', onlyWide: true },
      { css: '[data-part="drawer-toggle"]', onlyNarrow: true },
    ],
  },
  {
    role: 'admin',
    path: '/admin/dashboard',
    name: 'admin-campus-menu',
    steps: [{ css: '[popovertarget="shell-campus"]' }],
  },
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

await warmUp(browser, states, WEB, (ctx) =>
  ctx.route('http://localhost:8787/**', (r) =>
    r.continue({ url: r.request().url().replace('http://localhost:8787', API) }),
  ),
);

const results = [];
const lost = [];
for (const width of WIDTHS) {
  for (const p of PAGES) {
    if (p.onlyWide && width <= 600) continue;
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
    await gotoReady(page, WEB + p.path);
    let skipped = false;
    for (const st of p.steps ?? []) {
      if (st.onlyNarrow && width > 600) continue;
      if (st.onlyWide && width <= 600) continue;
      const loc = st.css
        ? page.locator(st.css)
        : page.getByRole('button', { name: new RegExp(st.btn) });
      const seen = await loc
        .first()
        .waitFor({ state: 'visible', timeout: 15000 })
        .then(
          () => true,
          () => false,
        );
      if (!seen) {
        lost.push(`${p.name}@${width}：找不到要點的 ${st.css ?? st.btn}`);
        skipped = true;
        break;
      }
      await loc.first().click();
      await page.waitForTimeout(800);
    }
    if (skipped) {
      await ctx.close();
      continue;
    }
    if (new URL(page.url()).pathname !== (p.expectPath ?? p.path)) {
      lost.push(`${p.name} 被導到 ${page.url()}`);
      await ctx.close();
      continue;
    }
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

if (lost.length) {
  console.error('✘ 登入態失效或路由改了：\n  ' + lost.join('\n  '));
  process.exitCode = 1;
}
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
