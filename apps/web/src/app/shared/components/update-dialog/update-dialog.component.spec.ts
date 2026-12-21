import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppVersionService } from '@core/app-version.service';
import { UPDATE_DIALOG_RETRY_MS, UpdateDialogComponent } from './update-dialog.component';

describe('UpdateDialogComponent（#3086 手機的「有新版本」）', () => {
  let wide = false;

  beforeEach(() => {
    wide = false;
    vi.stubGlobal('matchMedia', () => ({ matches: wide }));
    // jsdom 沒有 showModal；close() 照瀏覽器拿掉 open、發 close 事件（open 等它才收，#3175）
    const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
    proto['showModal'] = function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    proto['close'] = function (this: HTMLDialogElement) {
      if (!this.hasAttribute('open')) return;
      this.removeAttribute('open');
      this.dispatchEvent(new Event('close'));
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    document.querySelectorAll('[data-test-overlay]').forEach((e) => e.remove());
  });

  function setup() {
    const version = TestBed.inject(AppVersionService);
    const reload = vi.spyOn(version, 'reloadNow').mockImplementation(() => undefined);
    const fixture = TestBed.createComponent(UpdateDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const dialog = () => el.querySelector('dialog')!;
    const q = (id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const tick = () => {
      TestBed.flushEffects();
      fixture.detectChanges();
    };
    return { version, reload, fixture, el, dialog, q, tick };
  }

  it('沒有新版：不開', () => {
    const { dialog } = setup();
    expect(dialog().hasAttribute('open')).toBe(false);
  });

  it('有新版：開，圖＋標題＋提醒會重新整理，鈕是〔稍後〕〔立即更新〕', () => {
    const { version, dialog, q, el, tick } = setup();
    version.markStale('main-NEW.js');
    tick();
    expect(dialog().hasAttribute('open')).toBe(true);
    expect(q('update-dialog-illustration')!.getAttribute('src')).toBe(
      '/illustrations/empty/update-ready-256.png',
    );
    expect(el.querySelector('h2')!.textContent!.trim()).toBe('有新版本');
    expect(q('update-dialog-text')!.textContent!.trim()).toBe(
      '更新後會重新整理這一頁，填到一半的內容會不見。',
    );
    expect(q('update-dialog-later')!.textContent!.trim()).toBe('稍後');
    expect(q('update-dialog-reload')!.textContent!.trim()).toBe('立即更新');
  });

  it('〔立即更新〕＝reloadNow', () => {
    const { version, reload, q, tick } = setup();
    version.markStale('main-NEW.js');
    tick();
    q('update-dialog-reload')!.click();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('#3175 〔稍後〕先退場：退場中內容還在，退完才收', async () => {
    const { version, dialog, q, tick } = setup();
    version.markStale('main-NEW.js');
    tick();
    let finish!: () => void;
    Object.assign(dialog(), {
      getAnimations: () => [{ finished: new Promise<void>((r) => (finish = r)) }],
    });
    q('update-dialog-later')!.click();
    tick();
    expect(dialog().classList.contains('overlay-motion--leaving')).toBe(true);
    expect(q('update-dialog-later')).not.toBeNull();
    finish();
    await vi.waitFor(() => expect(dialog().hasAttribute('open')).toBe(false));
    tick();
    expect(q('update-dialog-later')).toBeNull();
  });

  it('〔稍後〕＝這一版不再問：關掉、showBanner 變 false；下一版再開', () => {
    const { version, dialog, q, tick } = setup();
    version.markStale('main-NEW.js');
    tick();
    q('update-dialog-later')!.click();
    tick();
    expect(dialog().hasAttribute('open')).toBe(false);
    expect(version.showBanner()).toBe(false);

    version.markStale('main-NEWER.js');
    tick();
    expect(dialog().hasAttribute('open')).toBe(true);
  });

  it('Esc（cancel）也是稍後', () => {
    const { version, dialog, tick } = setup();
    version.markStale('main-NEW.js');
    tick();
    const cancel = new Event('cancel', { cancelable: true });
    dialog().dispatchEvent(cancel);
    tick();
    expect(cancel.defaultPrevented).toBe(true);
    expect(dialog().hasAttribute('open')).toBe(false);
    expect(version.showBanner()).toBe(false);
  });

  it('別的對話框開著：先不開，等它關了才開', () => {
    vi.useFakeTimers();
    const other = document.createElement('div');
    other.setAttribute('role', 'dialog');
    other.setAttribute('data-test-overlay', '');
    document.body.appendChild(other);
    const { version, dialog, tick } = setup();
    version.markStale('main-NEW.js');
    tick();
    expect(dialog().hasAttribute('open')).toBe(false);

    vi.advanceTimersByTime(UPDATE_DIALOG_RETRY_MS);
    expect(dialog().hasAttribute('open')).toBe(false);

    other.remove();
    vi.advanceTimersByTime(UPDATE_DIALOG_RETRY_MS);
    expect(dialog().hasAttribute('open')).toBe(true);
  });

  it('桌機（≥861）不開：頂欄有藥丸', () => {
    wide = true;
    const { version, dialog, tick } = setup();
    version.markStale('main-NEW.js');
    tick();
    expect(dialog().hasAttribute('open')).toBe(false);
  });

  it('仍是舊版本（recoveryFailed）：同圖、請手動重新整理、只有〔知道了〕，按了不再開', () => {
    const { version, dialog, q, el, tick } = setup();
    version.recoveryFailed.set(true);
    tick();
    expect(dialog().hasAttribute('open')).toBe(true);
    expect(q('update-dialog-illustration')).not.toBeNull();
    expect(el.querySelector('h2')!.textContent!.trim()).toBe('仍是舊版本');
    expect(q('update-dialog-text')!.textContent!.trim()).toBe(
      '請手動重新整理（Cmd/Ctrl + Shift + R）',
    );
    expect(q('update-dialog-later')).toBeNull();
    expect(q('update-dialog-reload')).toBeNull();

    q('update-dialog-ok')!.click();
    tick();
    expect(dialog().hasAttribute('open')).toBe(false);
    version.markStale('main-NEW.js');
    tick();
    expect(dialog().hasAttribute('open')).toBe(false);
  });
});
