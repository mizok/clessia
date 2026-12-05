import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';

import {
  AppVersionService,
  VERSION_CHECK_INTERVAL_MS,
  VERSION_POLL_MS,
} from './app-version.service';
import { RELOAD_FLAG } from './chunk-recovery';

/**
 * #1718：按鈕或元件裡的 `import()` 撞到舊版 chunk。導覽失敗會自動重載一次，這裡不重載 ——
 * 按鈕觸發的當下畫面上可能有使用者選好的檔案、填好的表單，重載會沒收它們。只亮提示條。
 */
describe('AppVersionService.recoverFromImportFailure（#1718）', () => {
  const chunk = () =>
    new TypeError('Failed to fetch dynamically imported module: https://x/chunk-ABC.js');

  function setup() {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    return TestBed.inject(AppVersionService);
  }

  afterEach(() => vi.restoreAllMocks());

  it('chunk 失敗：亮提示條、回 true（呼叫端不顯示業務錯誤）', () => {
    const version = setup();
    expect(version.recoverFromImportFailure(chunk())).toBe(true);
    expect(version.isStale()).toBe(true);
  });

  it('不自動重載', () => {
    const version = setup();
    const reload = vi.spyOn(version, 'reloadNow');
    version.recoverFromImportFailure(chunk());
    expect(reload).not.toHaveBeenCalled();
  });

  it('其他錯誤：回 false、不動提示條', () => {
    const version = setup();
    expect(version.recoverFromImportFailure(new TypeError('Failed to fetch'))).toBe(false);
    expect(version.recoverFromImportFailure(new Error('檔案讀取失敗'))).toBe(false);
    expect(version.recoverFromImportFailure('Failed to fetch dynamically imported module')).toBe(
      false,
    );
    expect(version.isStale()).toBe(false);
  });
});

/**
 * #1723：部署後提早知道有新版。抓線上的 index.html，比它引用的入口檔名（main-<雜湊>.js）
 * 跟自己載入的；開站一次、回到前景節流 60 秒。讀不到或解析不到就不亮。
 */
describe('AppVersionService.checkForNewVersion（#1723）', () => {
  let script: HTMLScriptElement;
  const page = (main: string) =>
    new Response(
      `<!doctype html><html><body><script src="${main}" type="module"></script></body></html>`,
    );

  function setup(fetchImpl: () => Promise<Response>) {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(fetchImpl);
    const version = TestBed.inject(AppVersionService);
    return { version, fetchMock };
  }
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const foreground = () => document.dispatchEvent(new Event('visibilitychange'));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-23T02:00:00Z'));
    script = document.createElement('script');
    script.setAttribute('src', 'main-OLD111.js');
    document.body.append(script);
  });
  afterEach(() => {
    script.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('開站就比一次：no-store、帶 ?v= 時間戳；同一個入口檔名不亮', async () => {
    const { version, fetchMock } = setup(async () => page('main-OLD111.js'));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(/\/\?v=\d+$/);
    expect(init).toEqual({ cache: 'no-store' });
    expect(version.isStale()).toBe(false);
  });

  it('入口檔名不一樣：亮提示條', async () => {
    const { version } = setup(async () => page('main-NEW222.js'));
    await settle();
    expect(version.isStale()).toBe(true);
  });

  it('解析不到入口檔名（錯誤頁、維護頁）、非 2xx、連不上：都不亮', async () => {
    for (const res of [
      async () => new Response('<html><body>維護中</body></html>'),
      async () => new Response(page('main-NEW222.js').body, { status: 503 }),
      async () => Promise.reject(new TypeError('Failed to fetch')),
    ]) {
      TestBed.resetTestingModule();
      vi.restoreAllMocks();
      const { version, fetchMock } = setup(res);
      await settle();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(version.isStale()).toBe(false);
    }
  });

  it('回到前景：距離上次不到 60 秒不抓，滿 60 秒才抓', async () => {
    const { version, fetchMock } = setup(async () => page('main-OLD111.js'));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + VERSION_CHECK_INTERVAL_MS - 1);
    foreground();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockImplementation(async () => page('main-NEW222.js'));
    vi.setSystemTime(Date.now() + 1);
    foreground();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(version.isStale()).toBe(true);
  });

  it('已經亮了仍繼續比：關掉提示條後再部署一版，提示條再出一次', async () => {
    const { version, fetchMock } = setup(async () => page('main-NEW222.js'));
    await settle();
    expect(version.showBanner()).toBe(true);

    version.dismiss();
    expect(version.showBanner()).toBe(false);

    // 同一版：關了就不再出
    vi.setSystemTime(Date.now() + VERSION_CHECK_INTERVAL_MS);
    foreground();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(version.showBanner()).toBe(false);

    // 下一版：再出
    fetchMock.mockImplementation(async () => page('main-NEW333.js'));
    vi.setSystemTime(Date.now() + VERSION_CHECK_INTERVAL_MS);
    foreground();
    await settle();
    expect(version.showBanner()).toBe(true);
  });

  it('切到背景（hidden）不抓，即使滿 60 秒；回到 visible 才抓', async () => {
    const { fetchMock } = setup(async () => page('main-OLD111.js'));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + VERSION_CHECK_INTERVAL_MS);
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    state.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('自己的入口檔名拿不到（dev server 的 main.js）：完全不抓', async () => {
    script.setAttribute('src', 'main.js');
    const { version, fetchMock } = setup(async () => page('main-NEW222.js'));
    await settle();
    foreground();
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(version.isStale()).toBe(false);
  });
});

/** 12-05：一直開在前景的分頁（手機 App、櫃檯）每 5 分鐘比一次；分頁隱藏時不打 */
describe('AppVersionService 每 5 分鐘輪詢', () => {
  let script: HTMLScriptElement;
  beforeEach(() => {
    vi.useFakeTimers();
    script = document.createElement('script');
    script.setAttribute('src', 'main-OLD111.js');
    document.body.append(script);
  });
  afterEach(() => {
    script.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('前景：5 分鐘到就比、版本不同亮提示；隱藏：不打', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('<script src="main-OLD111.js"></script>'));
    const version = TestBed.inject(AppVersionService);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await vi.advanceTimersByTimeAsync(VERSION_POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    state.mockReturnValue('visible');
    fetchMock.mockImplementation(
      async () => new Response('<script src="main-NEW222.js"></script>'),
    );
    await vi.advanceTimersByTimeAsync(VERSION_POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(version.isStale()).toBe(true);
  });
});

/** 12-05：有新版時，下一次導覽直接整頁載入目的地 —— 但畫面上有對話框就不動 */
describe('AppVersionService.reloadOnNavigation', () => {
  function setup() {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const version = TestBed.inject(AppVersionService);
    const go = vi.spyOn(version, 'hardNavigate').mockImplementation(() => undefined);
    return { version, go };
  }
  beforeEach(() => sessionStorage.clear());
  afterEach(() => {
    vi.restoreAllMocks();
    document.querySelectorAll('dialog').forEach((d) => d.remove());
  });

  it('沒有新版：不動', () => {
    const { version, go } = setup();
    expect(version.reloadOnNavigation('/admin/students')).toBe(false);
    expect(go).not.toHaveBeenCalled();
  });

  it('有新版、沒有對話框：整頁載入要去的網址', () => {
    const { version, go } = setup();
    version.markStale('main-NEW222.js');
    expect(version.reloadOnNavigation('/admin/students?tab=2')).toBe(true);
    expect(go).toHaveBeenCalledWith(new URL('/admin/students?tab=2', document.baseURI).href);
  });

  it('有開著的對話框：不重載；關掉之後下一次導覽才重載', () => {
    const { version, go } = setup();
    version.markStale('main-NEW222.js');
    const dialog = document.createElement('dialog');
    dialog.setAttribute('open', '');
    document.body.append(dialog);

    expect(version.reloadOnNavigation('/a')).toBe(false);
    expect(go).not.toHaveBeenCalled();

    dialog.remove();
    expect(version.reloadOnNavigation('/b')).toBe(true);
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('PrimeNG 對話框（role=dialog）也算開著', () => {
    const { version, go } = setup();
    version.markStale('main-NEW222.js');
    const el = document.createElement('div');
    el.setAttribute('role', 'dialog');
    document.body.append(el);
    expect(version.reloadOnNavigation('/a')).toBe(false);
    el.remove();
    expect(go).not.toHaveBeenCalled();
  });

  it('整頁載入前先蓋防迴圈旗標：載入後若仍是舊版，下一次導覽不再自動重載', () => {
    const { version, go } = setup();
    version.markStale('main-NEW222.js');
    expect(sessionStorage.getItem(RELOAD_FLAG)).toBeNull();

    expect(version.reloadOnNavigation('/a')).toBe(true);
    expect(sessionStorage.getItem(RELOAD_FLAG)).not.toBeNull();

    // jsdom 沒有真的換頁：同一個分頁再導覽一次＝「重載後仍拿到舊版」
    expect(version.reloadOnNavigation('/b')).toBe(false);
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('剛重載過（CDN 還在發舊版）：不再重載，避免迴圈', () => {
    const { version, go } = setup();
    version.markStale('main-NEW222.js');
    sessionStorage.setItem(RELOAD_FLAG, String(Date.now()));
    expect(version.reloadOnNavigation('/a')).toBe(false);
    expect(go).not.toHaveBeenCalled();
  });
});
