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
    expect(buttons(el)).not.toContain('開啟繳費提醒');
    expect(el.querySelector('[data-testid="push-kinds"]')).toBeNull();
  });

  it('不支援：明講收不到，請改用電話 —— 不藏起來', async () => {
    const { fixture, el } = setup('unsupported');
    await settle(fixture);
    expect(text(el)).toContain('這個瀏覽器收不到通知');
    expect(el.querySelector('[data-testid="push-kinds"]')).toBeNull();
  });

  it('部署沒開推播：說明補習班還沒開', async () => {
    const { fixture, el } = setup('not-configured');
    await settle(fixture);
    expect(text(el)).toContain('還沒有開啟手機通知');
  });

  it('尚未決定：一顆「開啟繳費提醒」，按了才要權限', async () => {
    const { fixture, el, push } = setup('default');
    await settle(fixture);
    expect(push.enable).not.toHaveBeenCalled();
    const btn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('開啟繳費提醒'),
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

  // #2862：聯絡簿發布關掉＝通知中心也不會有 —— 跟推播無關，推播用不了也要看得到、文案講清楚
  describe('聯絡簿發布的開關（#2862）', () => {
    const withBook = (role: 'parent' | 'student', enabled = true) =>
      vi.fn(() =>
        of({
          role,
          preferences: [
            ...(role === 'parent'
              ? [
                  { kind: 'invoice_due', enabled: true },
                  { kind: 'invoice_overdue', enabled: true },
                ]
              : []),
            { kind: 'contact_book_published', enabled },
          ],
        }),
      );

    it('推播用不了（不支援）也顯示，寫明關掉就完全收不到；推播類開關照舊不顯示', async () => {
      const { fixture, el } = setup('unsupported', { preferences: withBook('parent') });
      await settle(fixture);
      expect(el.querySelector('[data-testid="inbox-kinds"]')).not.toBeNull();
      expect(text(el)).toContain('聯絡簿發布');
      expect(el.querySelector('[data-testid="inbox-kinds-note"]')!.textContent).toContain(
        '關掉就完全收不到：通知中心也不會有',
      );
      expect(el.querySelector('[data-testid="push-kinds"]')).toBeNull();
    });

    it('推播開著：聯絡簿發布不混進「只是手機不跳」那組', async () => {
      const { fixture, el } = setup('enabled', { preferences: withBook('parent') });
      await settle(fixture);
      const pushKinds = el.querySelector('[data-testid="push-kinds"]')!;
      expect(pushKinds.textContent).toContain('帳單即將到期');
      expect(pushKinds.textContent).not.toContain('聯絡簿發布');
    });

    it('學生本人：讀寫 student 那組偏好', async () => {
      const save = vi.fn(() =>
        of({ role: 'student', preferences: [{ kind: 'contact_book_published', enabled: false }] }),
      );
      const { fixture, el, push } = setup(
        'unsupported',
        { preferences: withBook('student'), savePreferences: save },
        'student',
      );
      await settle(fixture);
      expect(push.preferences).toHaveBeenCalledWith('student');
      (
        fixture.componentInstance as unknown as {
          togglePreference: (k: string, v: boolean) => void;
        }
      ).togglePreference('contact_book_published', false);
      expect(save).toHaveBeenCalledWith('student', [
        { kind: 'contact_book_published', enabled: false },
      ]);
      expect(el.querySelector('[data-testid="inbox-kinds"]')).not.toBeNull();
    });

    // #2924 S11：學生沒有會推播的種類 —— 只有站內那段，不問裝置、不放推播段
    it('學生本人：只有「站內通知」一段，沒有「手機推播」、不讀裝置狀態', async () => {
      const { fixture, el, push } = setup(
        'default',
        { preferences: withBook('student') },
        'student',
      );
      await settle(fixture);
      expect(el.querySelector('[data-testid="inbox-section"] h3')?.textContent).toBe('站內通知');
      expect(el.querySelector('[data-testid="push-section"]')).toBeNull();
      expect(buttons(el)).not.toContain('開啟繳費提醒');
      expect(push.refresh).not.toHaveBeenCalled();
    });
  });

  // #3276：到班通知跟聯絡簿同一種意思——關掉＝完全收不到，所以放「站內通知」段、各自一句說明
  it('家長：「到班通知」在站內通知段、說明寫關掉去哪裡看；不混進手機推播那組', async () => {
    const { fixture, el } = setup('enabled', {
      preferences: vi.fn(() =>
        of({
          role: 'parent',
          preferences: [
            { kind: 'invoice_due', enabled: true },
            { kind: 'contact_book_published', enabled: true },
            { kind: 'arrival_notice', enabled: true },
          ],
        }),
      ),
    });
    await settle(fixture);
    const rows = Array.from(el.querySelectorAll('[data-testid="inbox-kinds"]'));
    expect(rows.map((r) => r.querySelector('label')?.textContent?.trim())).toEqual([
      '聯絡簿發布',
      '到班通知',
    ]);
    expect(rows[1]!.querySelector('[data-testid="inbox-kinds-note"]')!.textContent).toContain(
      '孩子刷卡或老師標記到班時通知你。關掉就完全收不到：通知中心也不會有，要自己到到班紀錄看。',
    );
    expect(rows[0]!.querySelector('[data-testid="inbox-kinds-note"]')!.textContent).toContain(
      '要自己到聯絡簿看',
    );
    expect(el.querySelector('[data-testid="push-kinds"]')!.textContent).not.toContain('到班通知');
  });

  // #2924 P3：一個彈窗兩種意思，分兩段寫；推播還沒開時不擺看起來「開著」的開關
  describe('站內通知／手機推播分兩段', () => {
    const both = vi.fn(() =>
      of({
        role: 'parent',
        preferences: [
          { kind: 'invoice_due', enabled: true },
          { kind: 'invoice_overdue', enabled: true },
          { kind: 'contact_book_published', enabled: true },
        ],
      }),
    );

    it('家長：先「站內通知」（聯絡簿發布）、再「手機推播」（帳單）', async () => {
      const { fixture, el } = setup('enabled', { preferences: both });
      await settle(fixture);
      const heads = Array.from(el.querySelectorAll('h3')).map((h) => h.textContent?.trim());
      expect(heads.slice(0, 2)).toEqual(['站內通知', '手機推播']);
      expect(el.querySelector('[data-testid="inbox-section"]')!.textContent).toContain(
        '聯絡簿發布',
      );
      expect(el.querySelector('[data-testid="push-section"]')!.textContent).toContain(
        '帳單即將到期',
      );
    });

    it.each(['default', 'off', 'denied', 'push-blocked'] as const)(
      '推播沒開（%s）：帳單開關不出現（不然看起來是開著的）',
      async (state) => {
        const { fixture, el } = setup(state, { preferences: both });
        await settle(fixture);
        expect(el.querySelector('[data-testid="push-kinds"]')).toBeNull();
        expect(el.querySelector('[data-testid="inbox-kinds"]')).not.toBeNull();
      },
    );
  });
});
