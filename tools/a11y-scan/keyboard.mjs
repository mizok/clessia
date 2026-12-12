// 鍵盤走查：只用鍵盤開、關、走過主選單／分校切換／帳戶／鈴鐺／對話框，並確認焦點回到觸發鈕。
//   A11Y_LINKS=… node tools/a11y-scan/keyboard.mjs   （環境變數同 scan.mjs）
import { chromium } from 'playwright';
import { gotoReady } from './lib.mjs';

const WEB = process.env.A11Y_WEB ?? 'http://localhost:4200';
const API = process.env.A11Y_API ?? 'http://localhost:8787';
const links = JSON.parse(process.env.A11Y_LINKS ?? '{}');
const browser = await chromium.launch();
const fails = [];
const ok = (cond, msg) => {
  if (!cond) fails.push(msg);
  console.log(`${cond ? '✔' : '✘'} ${msg}`);
};

const states = {}; // 連結一次有效：每個角色登入一次，之後重用 storageState
async function login(role) {
  const ctx = await browser.newContext();
  const token = new URL(links[role]).searchParams.get('t');
  // callbackURL 要是 API 信任的 origin（本機只信 4200）；不跟 302
  const cb = encodeURIComponent('http://localhost:4200/link-line');
  const r = await ctx.request.get(`${API}/api/auth/magic-link/verify?token=${token}&callbackURL=${cb}`, {
    maxRedirects: 0,
  });
  if (r.status() >= 400) throw new Error(`${role} 登入連結換不到登入態（${r.status()}）`);
  states[role] = await ctx.storageState();
  await ctx.close();
}

async function open(role, path, width = 1280) {
  if (!states[role]) await login(role);
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, storageState: states[role] });
  await ctx.route('http://localhost:8787/**', (r) =>
    r.continue({ url: r.request().url().replace('http://localhost:8787', API) }),
  );
  await ctx.addInitScript((r) => localStorage.setItem('clessia:active-role', r), role);
  const page = await ctx.newPage();
  await gotoReady(page, WEB + path);
  return page;
}

// 用 Tab 走到符合 sel 的元素（上限 80 下）；走不到＝鍵盤到不了
async function tabTo(page, sel) {
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press('Tab');
    if (await page.evaluate((s) => document.activeElement?.matches(s) ?? false, sel)) return true;
  }
  return false;
}
const focusedIs = (page, sel) => page.evaluate((s) => document.activeElement?.matches(s) ?? false, sel);

// ── 彈出式：帳戶、分校（Popover API，Enter 開、Esc 關、焦點回觸發鈕）──
for (const [role, path, target, name] of [
  ['admin', '/admin/dashboard', 'shell-account', '管理端帳戶選單'],
  ['admin', '/admin/dashboard', 'shell-campus', '管理端分校切換'],
  ['teacher', '/teacher/schedule', 'shell-account', '老師帳戶選單'],
  ['parent', '/parent/dashboard', 'shell-account', '家長帳戶選單'],
]) {
  const page = await open(role, path);
  const trig = `[popovertarget="${target}"]`;
  const reached = await tabTo(page, trig);
  ok(reached, `${name}：Tab 走得到觸發鈕`);
  if (reached) {
    await page.keyboard.press('Enter');
    await page.waitForTimeout(400);
    ok(await page.locator(`#${target}:popover-open`).count() === 1, `${name}：Enter 開得起來`);
    // Popover 的內容緊接在觸發鈕之後的焦點順序：再按一下 Tab 要進到選單裡
    await page.keyboard.press('Tab');
    ok(await page.evaluate((id) => document.getElementById(id).contains(document.activeElement), target),
      `${name}：開啟後 Tab 進得到選單項目`);
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    ok(await page.locator(`#${target}:popover-open`).count() === 0, `${name}：Esc 關得掉`);
    ok(await focusedIs(page, trig), `${name}：關閉後焦點回到觸發鈕`);
  }
  await page.context().close();
}

// ── 手機 ☰：底部列最左那格開側邊抽屜（擁有者 12-12 定案 D）──
{
  const page = await open('admin', '/admin/dashboard', 390);
  const trig = '[data-part="drawer-toggle"]';
  const reached = await tabTo(page, trig);
  ok(reached, '手機 ☰：Tab 走得到鈕');
  if (reached) {
    await page.keyboard.press('Enter');
    await page.waitForTimeout(500);
    ok(await page.locator('#shell-drawer:popover-open').count() === 1, '手機 ☰：Enter 開得起來');
    ok(await page.locator(trig).getAttribute('aria-expanded') === 'true', '手機 ☰：開著時 aria-expanded=true');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    ok(await page.locator('#shell-drawer:popover-open').count() === 0, '手機 ☰：Esc 關得掉');
    ok(await focusedIs(page, trig), '手機 ☰：關閉後焦點回到鈕');
  }
  await page.context().close();
}

// ── 通知鈴鐺：連結，Enter 前往 ──
for (const [role, path, dest] of [
  ['admin', '/admin/dashboard', '/admin/notifications'],
  ['teacher', '/teacher/schedule', '/teacher/notifications'],
  ['parent', '/parent/dashboard', '/parent/notifications'],
]) {
  const page = await open(role, path);
  const reached = await tabTo(page, '[data-part="bell"]');
  ok(reached, `${role} 鈴鐺：Tab 走得到`);
  if (reached) {
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1000);
    ok(new URL(page.url()).pathname === dest, `${role} 鈴鐺：Enter 前往通知頁`);
  }
  await page.context().close();
}

// ── 對話框：Enter 開、Esc 關、焦點回到觸發鈕 ──
for (const [path, name] of [
  ['/admin/courses', '新增課程'],
  ['/admin/staff', '新增人員'],
  ['/admin/parents', '新增家長'],
  ['/admin/payments', '手動開一張'],
]) {
  const page = await open('admin', path);
  const label = `${path} 「${name}」對話框`;
  const trig = page.getByRole('button', { name }).first();
  await trig.focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(800);
  const dlg = page.locator('[role="dialog"]');
  ok((await dlg.count()) > 0, `${label}：Enter 開得起來`);
  ok(await page.evaluate(() => !!document.querySelector('[role="dialog"]')?.contains(document.activeElement)),
    `${label}：開啟後焦點進到對話框`);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(800);
  ok((await dlg.count()) === 0, `${label}：Esc 關得掉`);
  ok(await trig.evaluate((e) => e === document.activeElement), `${label}：關閉後焦點回到觸發鈕`);
  await page.context().close();
}

// ── 表格列的主要動作：Tab 走得到「詳情」類動作 ──
{
  const page = await open('admin', '/admin/payments');
  ok(await tabTo(page, '[aria-label^="詳情："]'), '帳單列：Tab 走得到「詳情」');
  await page.context().close();
}

await browser.close();
if (fails.length) {
  console.error(`\n✘ ${fails.length} 項鍵盤走查沒過`);
  process.exit(1);
}
