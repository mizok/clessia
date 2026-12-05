import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { vi } from 'vitest';

import { AppVersionService } from '@core/app-version.service';
import { UpdatePillComponent } from './update-pill.component';

describe('UpdatePillComponent（有新版本藥丸）', () => {
  beforeEach(() =>
    TestBed.configureTestingModule({
      imports: [UpdatePillComponent],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    }),
  );
  const setup = () => {
    const version = TestBed.inject(AppVersionService);
    const fixture = TestBed.createComponent(UpdatePillComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    return { version, fixture, el };
  };

  it('沒有新版：什麼都不畫（元素是空的，殼層用 empty:hidden 收掉）', () => {
    const { el } = setup();
    expect(el.textContent?.trim()).toBe('');
    expect(el.querySelector('button')).toBeNull();
  });

  it('有新版：「有新版本 · 更新」藥丸＋✕；按更新重載、按 ✕ 收起不再出現', () => {
    const { version, fixture, el } = setup();
    const reload = vi.spyOn(version, 'reloadNow').mockImplementation(() => undefined);
    version.markStale('main-NEW222.js');
    fixture.detectChanges();
    expect(el.textContent).toContain('有新版本 · 更新');
    el.querySelector<HTMLButtonElement>('[data-testid="update-reload"]')!.click();
    expect(reload).toHaveBeenCalledTimes(1);
    el.querySelector<HTMLButtonElement>('button[aria-label="關閉"]')!.click();
    fixture.detectChanges();
    expect(el.textContent).not.toContain('有新版本');
    expect(el.querySelector('button')).toBeNull();
  });

  it('重載後仍是舊版：只講要手動重新整理，沒有按鈕', () => {
    const { version, fixture, el } = setup();
    version.markStale('main-NEW222.js');
    version.recoveryFailed.set(true);
    fixture.detectChanges();
    expect(el.textContent).toContain('請手動重新整理');
    expect(el.querySelector('button')).toBeNull();
  });
});
