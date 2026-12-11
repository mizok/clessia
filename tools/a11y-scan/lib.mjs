// scan.mjs 與 keyboard.mjs 共用。
// CI 上 web（vite dev）與 API（wrangler dev）都是冷啟動：第一批請求編譯很慢，/api/me 逾時會被導去
// /login?reason=connection-error，lazy 路由的 chunk 也晚到。所以：連線錯誤重載、之後等網路靜止再多留一拍。
export async function gotoReady(page, url, { tries = 5 } = {}) {
  for (let i = 0; i < tries; i++) {
    await page.goto(url);
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(1500);
    if (!page.url().includes('reason=connection-error')) return;
    await page.waitForTimeout(3000 * (i + 1));
  }
}

// 先把 API 與 web 各打熱：用已登入的 context 開一次首頁（不計入結果）
export async function warmUp(browser, states, WEB, route) {
  for (const [role, state] of Object.entries(states)) {
    const ctx = await browser.newContext({ storageState: state });
    await route(ctx);
    const page = await ctx.newPage();
    await gotoReady(page, `${WEB}/${role === 'teacher' ? 'teacher/schedule' : role + '/dashboard'}`);
    await ctx.close();
  }
}
