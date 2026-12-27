import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { AuthService } from '@core/auth.service';
import { PushService, type PushState } from '@core/push.service';
import { PushSettingsComponent } from './push-settings.component';

/** 設計稿 web-push.md §4 狀態表：每一種狀態的畫面（#1663 要守住的測試） */
describe('PushSettingsComponent', () => {
  function setup(
    state: PushState,
    overrides: Partial<Record<string, unknown>> = {},
    activeRole: 'parent' | 'student' = 'parent',
  ) {
    const push = {
      state: signal<PushState>(state),
      refresh: vi.fn(async () => undefined),
      enable: vi.fn(async () => undefined),
      disableHere: vi.fn(async () => undefined),
      preferences: vi.fn(() =>
        of({
          role: 'parent',
          preferences: [
            { kind: 'invoice_due', enabled: true },
            { kind: 'invoice_overdue', enabled: true },
          ],
        }),
      ),
      savePreferences: vi.fn(),
      devices: vi.fn(() =>
        of({
          data: [
            {
              id: 'd1',
              userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/604.1',
              createdAt: '2026-10-16T02:00:00Z',
              lastSuccessAt: null,
            },
          ],
        }),
      ),
      removeDevice: vi.fn(() => of({ success: true })),
      ...overrides,
    };
    TestBed.configureTestingModule({
      imports: [PushSettingsComponent],
      providers: [
        { provide: PushService, useValue: push },
        { provide: AuthService, useValue: { activeRole: () => activeRole } },
      ],
    });
    const fixture = TestBed.createComponent(PushSettingsComponent);
    fixture.detectChanges();
    return { fixture, push, el: fixture.nativeElement as HTMLElement };
  }
  const settle = async (fixture: {
    whenStable: () => Promise<unknown>;
    detectChanges: () => void;
  }) => {
    // 類型與裝置是 refresh() 的 await 之後才載入的，多讓一輪事件迴圈
    await new Promise((done) => setTimeout(done));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const text = (el: HTMLElement) => el.textContent?.replace(/\s+/g, ' ') ?? '';
  const buttons = (el: HTMLElement) =>
    Array.from(el.querySelectorAll('button')).map((b) => b.textContent?.trim());

  it('裝置開啟日固定寫台灣日期（R34，#3371）', async () => {
    const device = {
      id: 'd1',
      userAgent: '',
      createdAt: '2026-12-31T16:30:00Z',
      lastSuccessAt: null,
    };
    const { fixture, el } = setup('enabled', {
      devices: vi.fn(() => of({ data: [device] })),
    });
    await settle(fixture);
    expect(text(el)).toContain('2027/1/1 開啟');
  });

  it('可安裝（iOS 不是從主畫面開）：加入主畫面三步驟，沒有開啟鈕、沒有開關', async () => {
    const { fixture, el } = setup('installable');
    await settle(fixture);
    expect(el.querySelectorAll('[data-testid="ios-steps"] li').length).toBe(3);
    expect(text(el)).toContain('iOS 16.4 以上');
    expect(buttons(el)).not.toContain('開啟手機通知');
    expect(el.querySelector('[data-testid="push-kinds"]')).toBeNull();
  });

  it('不支援：明講收不到，請改用電話 —— 不藏起來', async () => {
    const { fixture, el } = setup('unsupported');
    await settle(fixture);
    expect(text(el)).toContain('這個瀏覽器收不到手機通知');
    expect(el.querySelector('[data-testid="push-kinds"]')).toBeNull();
  });

  it('部署沒開推播：說明補習班還沒開', async () => {
    const { fixture, el } = setup('not-configured');
    await settle(fixture);
    expect(text(el)).toContain('還沒有開啟手機通知');
  });

  it('尚未決定：一顆「開啟手機通知」，按了才要權限', async () => {
    const { fixture, el, push } = setup('default');
    await settle(fixture);
    expect(push.enable).not.toHaveBeenCalled();
    const btn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('開啟手機通知'),
    )!;
    btn.click();
    expect(push.enable).toHaveBeenCalledTimes(1);
  });

  it('已開啟：寫明這台已開啟、可以關這台；類型開關與裝置列表', async () => {
    const { fixture, el } = setup('enabled');
    await settle(fixture);
    expect(text(el)).toContain('這台裝置已開啟通知');
    expect(buttons(el)).toContain('關閉這台裝置的通知');
    expect(text(el)).toContain('帳單即將到期');
    expect(text(el)).toContain('帳單逾期');
    expect(text(el)).toContain('iPhone · Safari');
    // #1626 Q-a：偏好只管推播，通知中心照樣有、照樣算未讀 —— 文案要講清楚
    expect(el.querySelector('[data-testid="push-kinds-note"]')!.textContent).toContain(
      '通知中心照樣會有、照樣算未讀',
    );
  });

  it('這台關掉了：開啟這台的按鈕', async () => {
    const { fixture, el } = setup('off');
    await settle(fixture);
    expect(buttons(el)).toContain('開啟這台裝置的通知');
    expect(text(el)).toContain('通知中心照樣收得到，也照樣算未讀'); // #1626 Q-a
  });

  it('被拒絕：只說明怎麼去設定打開，沒有按鈕（網頁不能再問）', async () => {
    const { fixture, el } = setup('denied');
    await settle(fixture);
    expect(el.querySelector('[data-testid="denied-how"]')?.textContent).toContain('通知');
    expect(buttons(el).filter((b) => b?.includes('開啟'))).toEqual([]);
  });

  // 實機抓到的（#1679）：推播服務沒開時原本一直停在「讀取…」。Brave 預設關閉 Web Push
  it('推播服務沒開：說明怎麼打開，沒有按鈕；通知中心照樣收得到', async () => {
    const { fixture, el } = setup('push-blocked');
    await settle(fixture);
    expect(el.querySelector('[data-testid="blocked-how"]')).not.toBeNull();
    expect(buttons(el).filter((b) => b?.includes('開啟'))).toEqual([]);
    expect(text(el)).toContain('通知中心照樣收得到');
  });

  it('推播服務沒開、而且是 Brave：寫出 Brave 的設定路徑', async () => {
    Object.defineProperty(navigator, 'brave', { value: {}, configurable: true });
    try {
      const { fixture, el } = setup('push-blocked');
      await settle(fixture);
      expect(el.querySelector('[data-testid="blocked-how"]')!.textContent).toContain(
        'brave://settings/privacy',
      );
    } finally {
      delete (navigator as { brave?: unknown }).brave;
    }
  });

  it('類型開關存不進去：開關放回原本的樣子', async () => {
    const { fixture, push } = setup('enabled', {
      savePreferences: vi.fn(() => throwError(() => new Error('x'))),
    });
    await settle(fixture);
    const cmp = fixture.componentInstance as unknown as {
      togglePreference: (k: string, v: boolean) => void;
      preferences: () => { kind: string; enabled: boolean }[];
    };
    cmp.togglePreference('invoice_due', false);
    expect(push.savePreferences).toHaveBeenCalled();
    expect(cmp.preferences().find((p) => p.kind === 'invoice_due')?.enabled).toBe(true);
  });

  // R46（#3399）：只剩一段，關掉的都只是手機不跳
  describe('手機要跳哪些事', () => {
    const prefs = vi.fn(() =>
      of({
        role: 'parent',
        preferences: [
          { kind: 'contact_book_published', enabled: true },
          { kind: 'arrival_notice', enabled: true },
          { kind: 'invoice_due', enabled: true },
          { kind: 'enrollment_approved', enabled: true },
          { kind: 'enrollment_completed', enabled: false },
          // R25（#3352）
          { kind: 'payment_confirmed', enabled: true },
          { kind: 'payment_dismissed', enabled: true },
          // #3519
          { kind: 'refund_recorded', enabled: true },
          { kind: 'refund_revoked', enabled: true },
          // #3362
          { kind: 'class_ending', enabled: true },
        ],
      }),
    );

    it('API 給的每一種都有開關（含聯絡簿、報名），沒有「站內通知」段；停課調課寫明不能關', async () => {
      const { fixture, el } = setup('enabled', { preferences: prefs });
      await settle(fixture);
      const labels = Array.from(el.querySelectorAll('[data-testid="push-kinds"] label')).map((l) =>
        l.textContent?.trim(),
      );
      expect(labels).toEqual([
        '聯絡簿發布',
        '到班通知',
        '帳單即將到期',
        '報名核准',
        '報名完成',
        '轉帳已收到',
        '轉帳沒有對到',
        '有一筆退費',
        '帳單更正後還要繳錢',
        '班級快結束',
      ]);
      expect(text(el)).not.toContain('站內通知');
      const note = el.querySelector('[data-testid="push-kinds-note"]')!.textContent;
      expect(note).toContain('停課、調課一定會跳，不能關');
      expect(note).toContain('晚上 10 點到早上 7 點不跳');
    });

    it.each(['default', 'off', 'denied', 'push-blocked', 'unsupported'] as const)(
      '推播沒開（%s）：開關不出現（不然看起來是開著的）',
      async (state) => {
        const { fixture, el } = setup(state, { preferences: prefs });
        await settle(fixture);
        expect(el.querySelector('[data-testid="push-kinds"]')).toBeNull();
      },
    );

    it('學生本人：一樣可以開手機通知，說明不提帳單；讀寫 student 那組偏好', async () => {
      const save = vi.fn(() => of({ role: 'student', preferences: [] }));
      const { fixture, el, push } = setup(
        'default',
        {
          preferences: vi.fn(() =>
            of({
              role: 'student',
              preferences: [{ kind: 'contact_book_published', enabled: true }],
            }),
          ),
          savePreferences: save,
        },
        'student',
      );
      await settle(fixture);
      expect(push.refresh).toHaveBeenCalled();
      expect(push.preferences).toHaveBeenCalledWith('student');
      expect(buttons(el)).toContain('開啟手機通知');
      expect(text(el)).toContain('停課、調課');
      expect(text(el)).not.toContain('帳單');
      (
        fixture.componentInstance as unknown as {
          togglePreference: (k: string, v: boolean) => void;
        }
      ).togglePreference('contact_book_published', false);
      expect(save).toHaveBeenCalledWith('student', [
        { kind: 'contact_book_published', enabled: false },
      ]);
    });
  });
});
