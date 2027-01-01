import { stubViewTransition } from '../../../../../testing/stub-view-transition';
import { AuthService } from '@core/auth.service';
import { Router, provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NEVER, Subject, of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { signal } from '@angular/core';
import { OverlayContainerService } from '@core/overlay-container.service';
import { SystemClockService } from '@core/system-clock.service';
import {
  FeeTemplatesService,
  type FeeTemplate,
  type FeeTemplateListItem,
} from '@core/fee-templates.service';
import {
  BillingPeriodsService,
  type BillingPeriod,
  type BillingPeriodListItem,
} from '@core/billing-periods.service';
import { BillingCalendarsService, type BillingCalendar } from '@core/billing-calendars.service';

import { FeeTemplatesComponent } from './fee-templates.component';

const template = (overrides?: Partial<FeeTemplateListItem>): FeeTemplateListItem => ({
  id: 'ft-1',
  orgId: 'org-1',
  name: '國中主科月繳',
  billingMode: 'monthly',
  calendarId: null,
  sessionCount: null,
  amount: 4500,
  isActive: true,
  inUseCount: 0,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
  ...overrides,
});

const CAL: BillingCalendar = {
  id: 'cal-1',
  name: '國中部學期制',
  description: null,
  isActive: true,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
};

const period = (overrides?: Partial<BillingPeriodListItem>): BillingPeriodListItem => ({
  id: 'bp-1',
  orgId: 'org-1',
  calendarId: CAL.id,
  name: '2026 上學期 + 暑假',
  startDate: '2026-02-01',
  endDate: '2026-08-31',
  overlappingEnrollmentCount: 0,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
  ...overrides,
});

// jsdom 沒有 ResizeObserver，而 p-tablist 在 ngAfterViewInit 就會 new 一個（同 settings-shell 的 spec）；
// 價目表／收費期間的分頁列永遠在（易用性第 2 線②）
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as never;
});

describe('FeeTemplatesComponent', () => {
  let component: FeeTemplatesComponent;
  let fixture: ComponentFixture<FeeTemplatesComponent>;

  const feeTemplates = {
    list: vi.fn(() => of({ data: [] as FeeTemplate[] })),
    create: vi.fn(),
    update: vi.fn(() => of({ data: template() })),
    delete: vi.fn(() => of({ success: true })),
  };
  const billingPeriods = {
    list: vi.fn(() => of({ data: [] as BillingPeriod[] })),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(() => of({ success: true })),
  };

  const billingCalendars = {
    list: vi.fn(() => of({ data: [CAL] })),
    create: vi.fn(),
    update: vi.fn(),
  };

  beforeEach(async () => {
    billingCalendars.list.mockReset().mockReturnValue(of({ data: [CAL] }));
    billingCalendars.update.mockReset();
    feeTemplates.list.mockReset().mockReturnValue(of({ data: [] }));
    feeTemplates.delete.mockReset().mockReturnValue(of({ success: true }));
    feeTemplates.update.mockReset().mockReturnValue(of({ data: template() }));
    billingPeriods.list.mockReset().mockReturnValue(of({ data: [] }));
    billingPeriods.create.mockReset();

    await TestBed.configureTestingModule({
      imports: [FeeTemplatesComponent],
      providers: [
        MessageService,
        { provide: FeeTemplatesService, useValue: feeTemplates },
        { provide: BillingPeriodsService, useValue: billingPeriods },
        { provide: BillingCalendarsService, useValue: billingCalendars },
        { provide: OverlayContainerService, useValue: { getContainer: () => null } },
        // 模板預覽照「下一個學年」算：10/23 → 116 學年（2027-09 起）
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-10-23') } },
        provideRouter([]),
      ],
    }).compileComponents();

    TestBed.inject(AuthService)['_permissions'].set(['view_reports']); // 看得到操作紀錄（#3394）
    fixture = TestBed.createComponent(FeeTemplatesComponent);
    fixture.componentRef.setInput('page', { label: '費用方案管理' });
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  type Internals = {
    templates: { set: (v: FeeTemplateListItem[]) => void; (): FeeTemplateListItem[] };
    periods: { set: (v: BillingPeriodListItem[]) => void; (): BillingPeriodListItem[] };
    loading: { set: (v: boolean) => void };
    templatesLoading: () => boolean;
    deleteTemplate: (t: FeeTemplate) => void;
  };
  const internals = () => component as unknown as Internals;

  // #1314 F3（A6 fee-templates：停用／啟用 → toast 可復原）
  describe('停用／啟用的 toast 可復原（#1314 F3）', () => {
    const setActive = (t: FeeTemplate, v: boolean) =>
      (
        component as unknown as { setTemplateActive: (t: FeeTemplate, v: boolean) => void }
      ).setTemplateActive(t, v);

    it.each([false, true])('改成 isActive=%s 後按復原：打反向的 PATCH、重抓', (isActive) => {
      const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
      const target = template({ id: 't1', name: '月繳', isActive: !isActive });
      setActive(target, isActive);
      expect(feeTemplates.update).toHaveBeenLastCalledWith('t1', { isActive });

      const undo = (toast.mock.calls.at(-1)![0] as { data: { undo: () => void } }).data.undo;
      const listCalls = feeTemplates.list.mock.calls.length;
      undo();
      expect(feeTemplates.update).toHaveBeenLastCalledWith('t1', { isActive: !isActive });
      expect(feeTemplates.list.mock.calls.length).toBe(listCalls + 1);
    });

    it('復原失敗：報錯', () => {
      const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
      setActive(template({ id: 't1', isActive: true }), false);
      const undo = (toast.mock.calls.at(-1)![0] as { data: { undo: () => void } }).data.undo;
      feeTemplates.update.mockReturnValueOnce(throwError(() => new Error('boom')) as never);
      undo();
      expect(toast).toHaveBeenLastCalledWith(
        expect.objectContaining({ severity: 'error', summary: '復原失敗，請再試一次' }),
      );
    });
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('色面沒有說明副行；定價那句併進價目表章頭（#3078）', () => {
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('app-page-open h1 + p')!.textContent!.trim()).toBe('');
    expect(el.querySelector('#h-ft')!.parentElement!.textContent).toContain(
      '這裡只給定價，實際談定的金額寫在每筆報名上；停用的方案不會出現在報名選單',
    );
  });

  const emptyWith = (perms: string[]) => {
    vi.spyOn(TestBed.inject(AuthService), 'hasPermission').mockImplementation((p) =>
      perms.includes(p),
    );
    const f = TestBed.createComponent(FeeTemplatesComponent);
    f.componentRef.setInput('page', { label: '費用方案管理' });
    f.detectChanges();
    (f.componentInstance as unknown as Internals).templates.set([]);
    f.detectChanges();
    const el = (f.nativeElement as HTMLElement).querySelector(
      'app-empty-state[illustration="no-fee-plan"]',
    )!;
    return { f, el };
  };

  it('沒有價目表、沒有「財務管理」：不放鈕，寫誰可以做', () => {
    const { el } = emptyWith([]);
    expect(el.querySelector('button')).toBeNull();
    expect(el.querySelector('[data-testid="empty-who"]')!.textContent).toContain(
      '需要「財務管理」權限的管理員才能新增價目表',
    );
    vi.restoreAllMocks();
  });

  it('沒有價目表：說報名要選方案、期繳先排期，給〔新增價目表〕（同工具列的新增）與「看建置順序」', () => {
    const { f, el } = emptyWith(['manage_finance']);
    const open = vi
      .spyOn(
        f.componentInstance as unknown as { openTemplateDialog: () => void },
        'openTemplateDialog',
      )
      .mockImplementation(() => {});
    expect(el.textContent).toContain('還沒有價目表');
    expect(el.textContent).toContain('期繳要先在「期制」排好期');
    expect(el.querySelector('button')!.textContent!.trim()).toBe('新增價目表');
    el.querySelector('button')!.click();
    expect(open).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[data-testid="empty-prev"]')!.getAttribute('href')).toBe(
      '/admin/getting-started',
    );
    vi.restoreAllMocks();
  });

  it('兩個區塊各自取數 —— 價目表與收費期間都會載入', () => {
    expect(feeTemplates.list).toHaveBeenCalled();
    expect(billingPeriods.list).toHaveBeenCalled();
  });

  /**
   * FK 是 RESTRICT：被報名引用過的價目表刪不掉，後端回 409 `IN_USE`。
   * 這一頁是悲觀刪除（計畫席 10-16 裁定，全站樂觀刪除的例外）—— `IN_USE` 太常見，
   * 樂觀版會常常「先淡出又回來」。所以失敗時那一列**從頭到尾都在**，它其實還在資料庫裡。
   */
  it('刪除被引用的價目表失敗時，那一列不會從畫面上消失', () => {
    const existing = template();
    internals().templates.set([existing]);
    feeTemplates.delete.mockReturnValue(
      throwError(() => ({
        error: { error: '這份價目表已被報名引用，請改為停用', code: 'IN_USE' },
      })),
    );

    internals().deleteTemplate(existing);

    expect(internals().templates()).toEqual([existing]);
  });

  it('刪除：伺服器確認之前那一列還在；成功才拿掉，並在背景重新取數（不回到骨架、不變淡）', () => {
    const existing = template();
    internals().templates.set([existing]);
    const pending = new Subject<{ success: boolean }>();
    feeTemplates.delete.mockReturnValue(pending);
    feeTemplates.list.mockReturnValue(NEVER);
    feeTemplates.list.mockClear();

    internals().deleteTemplate(existing);
    expect(internals().templates()).toEqual([existing]);

    pending.next({ success: true });
    pending.complete();
    expect(internals().templates()).toEqual([]);
    expect(feeTemplates.list).toHaveBeenCalled();
    expect(internals().templatesLoading()).toBe(false);
  });

  it('收費期間依起始日新到舊排序 —— 後端已排好，前端不重排', () => {
    const older = period({ id: 'bp-2', startDate: '2025-02-01' });
    const newer = period({ id: 'bp-1', startDate: '2026-02-01' });
    internals().periods.set([newer, older]);

    expect(
      internals()
        .periods()
        .map((p) => p.id),
    ).toEqual(['bp-1', 'bp-2']);
  });

  describe('A6 價目表與收費期間（#1314 F0／F2／F5）', () => {
    const root = () => fixture.nativeElement as HTMLElement;
    const load = (templates: FeeTemplateListItem[], periods: BillingPeriodListItem[] = []) => {
      feeTemplates.list.mockReturnValue(of({ data: templates }));
      billingPeriods.list.mockReturnValue(of({ data: periods }));
      (component as unknown as { loadTemplates: () => void }).loadTemplates();
      (component as unknown as { loadPeriods: () => void }).loadPeriods();
      fixture.detectChanges();
    };
    const mixed = () => [
      template({ id: 'a', name: '月繳新', billingMode: 'monthly', amount: 3600 }),
      template({ id: 'b', name: '月繳舊', billingMode: 'monthly', amount: 4500, isActive: false }),
      template({ id: 'c', name: '月繳便宜', billingMode: 'monthly', amount: 2400 }),
      template({ id: 'd', name: '期繳', billingMode: 'period', amount: 19800, inUseCount: 3 }),
      template({ id: 'e', name: '十堂', billingMode: 'session_pack', amount: 4500 }),
    ];
    const names = (mode: string) =>
      [...root().querySelectorAll(`[data-chapter="${mode}"] [data-template]`)].map((el) =>
        el.querySelector('button')!.textContent!.trim(),
      );

    it('「N 筆報名在用」連到報名進出、只看這個方案；沒人用的是字（#1314 F1b）', () => {
      load(mixed());
      const link = root().querySelector<HTMLAnchorElement>(
        '[data-chapter="period"] a[href*="feeTemplateId"]',
      );
      expect(link!.textContent!.trim()).toBe('3 筆報名在用');
      expect(link!.getAttribute('href')).toBe('/admin/enrollments?feeTemplateId=d');
      expect(root().querySelector('[data-chapter="monthly"] a[href*="feeTemplateId"]')).toBeNull();
    });

    // #3049：方案狀態是 pill；停用的另寫「不出現在報名選單」
    it('方案狀態是 pill：啟用／停用', () => {
      (component as unknown as { showInactive: { set: (v: boolean) => void } }).showInactive.set(
        true,
      );
      load(mixed());
      const row = (id: string) => root().querySelector(`[data-template="${id}"]`)!;
      expect(row('a').querySelector('app-status-pill')!.textContent!.trim()).toBe('啟用');
      expect(row('a').textContent).not.toContain('不出現在報名選單');
      expect(row('b').querySelector('app-status-pill')!.textContent!.trim()).toBe('停用');
      expect(row('b').textContent).toContain('不出現在報名選單');
    });

    it('色面數字句含停用的數字：N 種價目、M 種開放報名', () => {
      load(mixed());
      const title = root().querySelector('app-page-open')!.textContent!.replace(/\s+/g, '');
      expect(title).toContain('5種價目，4種開放報名。');
    });

    it('依計費模式分三章，沒有列的章不顯示；預設不列停用', () => {
      load(mixed());
      expect(
        [...root().querySelectorAll('[data-chapter]')].map((c) => c.getAttribute('data-chapter')),
      ).toEqual(['monthly', 'period', 'session_pack']);
      expect(names('monthly')).toEqual(['月繳便宜', '月繳新']);

      load([template({ id: 'x', billingMode: 'period' })]);
      expect(
        [...root().querySelectorAll('[data-chapter]')].map((c) => c.getAttribute('data-chapter')),
      ).toEqual(['period']);
    });

    // #1698：A6 fee-templates.html 在 ≤860 覆寫 `.chap`＝橫排、章名 28px（listRow）
    it('章頭用 listRow：手機章名 28px', () => {
      load(mixed());
      const name = root().querySelector('[data-chapter] .chapter-head__name');
      expect(name?.classList).toContain('text-3xl');
      // A6 `.chap` 內距畫在章上（手機照 fee-templates.html 覆寫 24／8）
      const chap = name!.closest('[data-chapter]')!;
      expect(chap.classList).toContain('pt-6');
      expect(chap.classList).toContain('pb-2');
      expect(chap.classList).toContain('wide:py-8');
    });

    it('顯示停用方案：停用的排在章內最後、不重新打 API；鈕上寫停用數', () => {
      load(mixed());
      const calls = feeTemplates.list.mock.calls.length;
      expect(root().textContent).toContain('顯示停用方案（1）');
      (component as unknown as { toggleShowInactive: () => void }).toggleShowInactive();
      fixture.detectChanges();
      expect(names('monthly')).toEqual(['月繳便宜', '月繳新', '月繳舊']);
      expect(feeTemplates.list.mock.calls.length).toBe(calls);
    });

    describe('次要鈕與篩選列（A6：白底 zinc-300 框）', () => {
      const btn = (id: string) =>
        root().querySelector(`[data-testid="${id}"]`) as HTMLButtonElement;
      const chip = () => btn('filter-bar-inactive');
      const component_ = () =>
        component as unknown as {
          openAuditLog: () => void;
          openPeriodDialog: () => void;
          toggleShowInactive: () => void;
        };

      it('操作紀錄是全站共用的時鐘鈕（#2006）：白底＋zinc-300 框、高 tbar-control（#1903 手機 44／桌機 40）、帶字（#2651 H10）、點了開操作紀錄', () => {
        load(mixed());
        const b = btn('audit-log-button');
        expect(b.tagName).toBe('BUTTON');
        expect([...b.classList]).toEqual(
          expect.arrayContaining(['border-zinc-300', 'bg-white', 'tbar-control']),
        );
        expect(b.getAttribute('aria-label')).toBe('操作紀錄');
        expect(b.textContent).toContain('紀錄');
        expect(b.querySelector('i')!.className).toContain('pi-clock');
        const spy = vi.spyOn(component_(), 'openAuditLog').mockImplementation(() => undefined);
        b.click();
        expect(spy).toHaveBeenCalledTimes(1);
      });

      it('「新增期間」在期制章節裡、是純按鈕、白底框，點了開「這個期制」的期間表單', () => {
        load(mixed());
        const b = btn('new-period-btn');
        expect(b.tagName).toBe('BUTTON');
        expect(b.closest(`[data-calendar="${CAL.id}"]`)).not.toBeNull();
        expect([...b.classList]).toEqual(
          expect.arrayContaining(['border-zinc-300', 'bg-white', 'h-11', 'wide:h-[30px]']),
        );
        expect(b.querySelector('i')!.className).toContain('pi-plus');
        const spy = vi.spyOn(component_(), 'openPeriodDialog').mockImplementation(() => undefined);
        b.click();
        expect(spy).toHaveBeenCalledExactlyOnceWith(undefined, CAL);
      });

      it('「顯示停用方案」是篩選列的開關（#3598）：按了列出停用的、篩選寫 1；再按收回', () => {
        load(mixed());
        const count = () => root().querySelector('[data-testid="filter-bar-count"]');
        expect(chip().getAttribute('aria-pressed')).toBe('false');
        expect(count()).toBeNull();
        chip().click();
        fixture.detectChanges();
        expect(chip().getAttribute('aria-pressed')).toBe('true');
        expect(count()!.textContent!.trim()).toBe('1');
        expect(names('monthly')).toContain('月繳舊');
        chip().click();
        fixture.detectChanges();
        expect(count()).toBeNull();
        expect(names('monthly')).not.toContain('月繳舊');
      });

      it('切到收費期間：整條篩選列收起來，新增與操作紀錄照留；切回來搜尋還在', () => {
        load(mixed());
        (component as unknown as { onSearchChange: (v: string) => void }).onSearchChange('月繳');
        fixture.componentRef.setInput('tab', 'periods');
        fixture.detectChanges();
        expect(root().querySelector('app-filter-bar')).toBeNull();
        expect(root().querySelector('input[type="search"]')).toBeNull();
        expect(btn('audit-log-button')).not.toBeNull();
        fixture.componentRef.setInput('tab', undefined);
        fixture.detectChanges();
        expect((root().querySelector('input[type="search"]') as HTMLInputElement).value).toBe(
          '月繳',
        );
      });

      it('停用數 0／1／2：鈕上的數字跟著變（門檻 ±1）', () => {
        const withInactive = (n: number) =>
          Array.from({ length: n }, (_, i) =>
            template({ id: `x${i}`, name: `停${i}`, isActive: false }),
          );
        for (const n of [0, 1, 2]) {
          load([template({ id: 'on' }), ...withInactive(n)]);
          expect(chip().textContent).toContain(`顯示停用方案（${n}）`);
        }
      });
    });

    it('搜尋在前端過濾，不送請求', () => {
      load(mixed());
      const calls = feeTemplates.list.mock.calls.length;
      (component as unknown as { onSearchChange: (v: string) => void }).onSearchChange('十堂');
      fixture.detectChanges();
      expect(names('session_pack')).toEqual(['十堂']);
      expect(root().querySelector('[data-chapter="monthly"]')).toBeNull();
      expect(feeTemplates.list.mock.calls.length).toBe(calls);
    });

    it('價格寫「NT$ 3,600／月」，堂數制沒有單位', () => {
      load(mixed());
      const price = (id: string) =>
        root().querySelector(`[data-template="${id}"]`)!.textContent!.replace(/\s+/g, '');
      expect(price('a')).toContain('NT$3,600／月');
      expect(price('d')).toContain('NT$19,800／期');
      expect(price('e')).toContain('NT$4,500');
      expect(price('e')).not.toContain('／');
    });

    it('F2 選單：有人在用 → 「N 筆報名在用，無法刪除」且沒有可按的刪除；沒人用 → 刪除', () => {
      const menu = (item: FeeTemplateListItem) => {
        (
          component as unknown as { selectedTemplate: { set: (v: unknown) => void } }
        ).selectedTemplate.set(item);
        return (
          component as unknown as {
            actionMenuItems: () => { label?: string; disabled?: boolean; command?: unknown }[];
          }
        ).actionMenuItems();
      };
      const inUse = menu(template({ inUseCount: 3 }));
      const blocked = inUse.find((i) => i.label === '3 筆報名在用，無法刪除');
      expect(blocked?.disabled).toBe(true);
      expect(inUse.map((i) => i.label)).not.toContain('刪除');
      expect(inUse.map((i) => i.label)).toContain('停用');

      expect(menu(template({ inUseCount: 0 })).map((i) => i.label)).toContain('刪除');
    });

    it('刪除類項目上危險色（#1360）：價目表、收費期間的「刪除」有 danger', () => {
      const page = component as unknown as {
        selectedTemplate: { set: (v: unknown) => void };
        actionMenuItems: () => { label?: string; danger?: boolean }[];
        selectedPeriod: { set: (v: unknown) => void };
        periodMenuItems: () => { label?: string; danger?: boolean }[];
      };
      page.selectedTemplate.set(template({ inUseCount: 0 }));
      expect(page.actionMenuItems().find((i) => i.label === '刪除')?.danger).toBe(true);
      page.selectedPeriod.set(period());
      expect(page.periodMenuItems().find((i) => i.label === '刪除')?.danger).toBe(true);
    });

    it('期制兩層：每個期制一個章節、期掛在自己期制底下；寫明「同一期制裡的期不重疊；不同期制預設也不重疊（系統設定可打開）」（易用性第 2 線④）', () => {
      const exam = { ...CAL, id: 'cal-2', name: '會考衝刺制' };
      billingCalendars.list.mockReturnValue(of({ data: [CAL, exam] }));
      load(
        [],
        [
          period({ id: 'p1', name: '上學期', startDate: '2026-09-01', endDate: '2027-01-31' }),
          period({ id: 'p2', calendarId: exam.id, name: '衝刺', startDate: '2026-11-01' }),
        ],
      );
      const r = root();
      expect(r.querySelector('[data-testid="period-rule"]')!.textContent).toContain(
        '同一期制裡的期不重疊；不同期制預設也不重疊（系統設定可打開）',
      );
      const chapter = (id: string) => r.querySelector(`[data-calendar="${id}"]`)!;
      expect(chapter(CAL.id).querySelector('[data-period="p1"]')).not.toBeNull();
      expect(chapter(CAL.id).querySelector('[data-period="p2"]')).toBeNull();
      expect(chapter(exam.id).querySelector('[data-period="p2"]')).not.toBeNull();
      expect(chapter(CAL.id).textContent).toContain('2026/09/01 — 2027/01/31');
      // 重疊提示拿掉了：同期制 API 擋、跨期制本來就可以
      expect(r.textContent).not.toContain('重疊」');
    });

    it('停用的期制：寫明不能再新增期，沒有新增期間／用模板建立鈕', () => {
      billingCalendars.list.mockReturnValue(of({ data: [{ ...CAL, isActive: false }] }));
      load([], [period({ id: 'p1' })]);
      const ch = root().querySelector(`[data-calendar="${CAL.id}"]`)!;
      expect(ch.querySelector('app-status-pill')!.textContent!.trim()).toBe('停用');
      expect(ch.textContent).toContain('不能再新增期、不能被新方案選');
      expect(ch.querySelector('[data-testid="new-period-btn"]')).toBeNull();
      expect(ch.querySelector('[data-testid="open-period-template"]')).toBeNull();
    });

    // #2924 A23：期制名在 13rem 左欄配 44px 會在詞中斷行 → 桌機章名 32px（jsdom 量不到排版，只能看字級）
    it('期制章頭桌機 32px，不用 44px', () => {
      load([], [period({ id: 'p1' })]);
      const name = root().querySelector(`[data-calendar="${CAL.id}"] .chapter-head__name`)!;
      expect(name.classList).toContain('wide:text-[32px]');
      expect(name.classList).not.toContain('wide:text-[44px]');
    });

    it('還沒有期制：空狀態「尚未建立期制」', () => {
      billingCalendars.list.mockReturnValue(of({ data: [] }));
      load([], []);
      expect(root().textContent).toContain('尚未建立期制');
      // 頁上同時有價目表分頁的空狀態（no-fee-plan），只看期制那一個
      expect(
        [...root().querySelectorAll('[data-testid="empty-state-illustration"]')].map((i) =>
          i.getAttribute('src'),
        ),
      ).toContain('/illustrations/empty/no-calendar-256.png');
      expect(root().querySelector('[data-testid="new-period-btn"]')).toBeNull();
    });
  });

  /**
   * **#788：取數失敗時畫面不能渲染成「尚未有資料」。**
   * 斷言**畫面主體**而不是某個 signal —— 使用者看到的是畫面。
   */
  it('取數失敗時渲染「載入失敗」', () => {
    feeTemplates.list.mockReturnValueOnce(throwError(() => new Error('boom')));
    (component as unknown as { loadTemplates: () => void }).loadTemplates();
    if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('載入失敗');
  });

  /**
   * 用模板建立（#1100 #35③）：使用者 11-02 從系統設定搬來，而且「一選就建太危險」——
   * radio 選模板（附預覽）、按「建立這 N 個期間」才送（R5）。
   */
  describe('用模板建立（使用者 11-02）', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const radio = (key: string) =>
      document.querySelector<HTMLInputElement>(`[data-template="${key}"] input[type="radio"]`)!;
    const submit = () =>
      document.querySelector<HTMLButtonElement>('[data-testid="create-from-template"]')!;
    const choose = (key: string) => {
      radio(key).click();
      fixture.detectChanges();
    };
    const openers = () => [
      ...el().querySelectorAll<HTMLButtonElement>('[data-testid="open-period-template"]'),
    ];
    const dialogOpen = () => !!document.querySelector('[data-testid="period-template"]');
    const load = async (existing: BillingPeriodListItem[]) => {
      billingPeriods.list.mockReturnValue(of({ data: existing }));
      internals().periods.set(existing);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    // 使用者 11-04（#2235）：卡片收進彈窗，先按「用模板建立」才看得到
    const boot = async (existing: BillingPeriodListItem[] = []) => {
      await load(existing);
      openers()[0].click();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };

    it('頁面只留一顆「用模板建立」：卡片收在彈窗裡，按了才出現（#2235）', async () => {
      await load([period({ id: 'p1' })]);
      expect(dialogOpen()).toBe(false);
      expect(openers()).toHaveLength(1);
      expect(openers()[0].textContent).toContain('用模板建立');
      openers()[0].click();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(dialogOpen()).toBe(true);
      const dlg = document.querySelector<HTMLElement>('[role="dialog"]')!;
      // appendTo="body"（#3075）：留在元件裡的話，手機貼底抽屜的底部列被底部導覽蓋住
      expect(el().contains(dlg)).toBe(false);
      expect(dlg.closest('app-admin-fee-templates')).toBeNull();
      const labelled = dlg.getAttribute('aria-labelledby')!;
      // 標題帶期制名：建出來的期都在這個期制裡
      expect(document.getElementById(labelled)?.textContent?.trim()).toBe(
        '用模板建立 · 國中部學期制',
      );
      expect(dlg.querySelectorAll('[data-template]')).toHaveLength(3);
    });

    it('期制還沒有期：寫「這個期制還沒有期」，同一顆鈕就在旁邊（第一次設定的人找得到，#2235）', async () => {
      await load([]);
      const ch = el().querySelector(`[data-calendar="${CAL.id}"]`)!;
      expect(ch.textContent).toContain('這個期制還沒有期');
      expect(
        (ch as HTMLElement)
          .querySelector('[data-testid="empty-state-illustration"]')
          ?.getAttribute('src'),
      ).toBe('/illustrations/empty/no-calendar-256.png');
      expect(ch.querySelector('[data-testid="open-period-template"]')).not.toBeNull();
    });

    it('三個模板各附預覽：建出哪幾個期間、哪幾天（照下一個學年）', async () => {
      await boot();
      const preview = document.querySelector('[data-template="two-terms"]')!.textContent!;
      expect(preview).toContain('傳統二學期制');
      expect(preview).toContain('116 上學期');
      expect(preview).toContain('2027/09/01 — 2028/01/31');
      expect(preview).toContain('116 下學期');
      expect(document.querySelectorAll('[data-template]')).toHaveLength(3);
    });

    it('選了不會建；沒選時送出鈕不能按，選了才寫「建立這 N 個期間」', async () => {
      await boot();
      expect(submit().disabled).toBe(true);
      choose('terms-and-breaks');
      expect(billingPeriods.create).not.toHaveBeenCalled();
      expect(submit().disabled).toBe(false);
      expect(submit().textContent).toContain('建立這 4 個期間');
    });

    it('按下才照順序建；同名的略過並在預覽標出來；建中鈕停用寫「建立中…」；成功提示建了幾個', async () => {
      await boot([
        period({ id: 'p1', name: '116 上學期', startDate: '2027-09-01', endDate: '2028-01-31' }),
      ]);
      const pending = new Subject<{ data: BillingPeriod }>();
      billingPeriods.create.mockReturnValue(pending);
      const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
      choose('two-terms');
      expect(document.querySelector('[data-template="two-terms"]')!.textContent).toContain(
        '已經有了，會略過',
      );
      expect(submit().textContent).toContain('建立這 1 個期間');

      submit().click();
      fixture.detectChanges();
      expect(billingPeriods.create.mock.calls.map((c) => c[0])).toEqual([
        { calendarId: CAL.id, name: '116 下學期', startDate: '2028-02-01', endDate: '2028-06-30' },
      ]);
      expect(submit().disabled).toBe(true);
      expect(submit().textContent).toContain('建立中…');

      pending.next({ data: period({ id: 'n' }) });
      pending.complete();
      fixture.detectChanges();
      expect(toast).toHaveBeenCalledWith({
        severity: 'success',
        summary: '已建立 1 個期間，日期可以再改',
        detail: '略過 1 個同名的',
      });
      await fixture.whenStable();
      fixture.detectChanges();
      expect(dialogOpen()).toBe(false);
    });

    it('建到一半失敗：停下、提示原因與已建幾個、重讀清單', async () => {
      await boot();
      billingPeriods.create
        .mockReturnValueOnce(of({ data: period({ id: 'a' }) }))
        .mockReturnValueOnce(throwError(() => ({ error: { error: '名稱重複' } })));
      const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
      billingPeriods.list.mockClear();
      choose('terms-and-breaks');
      submit().click();
      fixture.detectChanges();

      expect(billingPeriods.create).toHaveBeenCalledTimes(2);
      expect(toast).toHaveBeenCalledWith({
        severity: 'error',
        summary: '建立失敗',
        detail: '名稱重複。已經建好 1 個，請看清單再決定要不要重試',
      });
      expect(billingPeriods.list).toHaveBeenCalledTimes(1);
      expect(submit().textContent).not.toContain('建立中…');
      // 失敗留在彈窗裡：清單已重讀，預覽會標出建好的那幾個（#2235）
      expect(dialogOpen()).toBe(true);
    });

    // #2238 二讀：p-dialog 的 close() 先改內部 visible 再發 visibleChange —— 擋 signal 擋不住關，
    // 只會讓 signal 停在 true、之後再也打不開。所以建立中照樣可以關，請求照跑完
    it('建立中關掉彈窗、建立失敗之後，再按「用模板建立」要打得開（#2238）', async () => {
      await boot();
      const pending = new Subject<{ data: BillingPeriod }>();
      billingPeriods.create.mockReturnValue(pending);
      choose('two-terms');
      submit().click();
      fixture.detectChanges();
      // 換殼後 ✕ 是共用殼的（#2290）
      document
        .querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="關閉"]')!
        .click();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(dialogOpen()).toBe(false);

      pending.error({ error: { error: '名稱重複' } });
      fixture.detectChanges();
      openers()[0].click();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(dialogOpen()).toBe(true);
    });

    it('模板的期間都已經有了：鈕停用並說明，不送', async () => {
      await boot([
        period({ id: 'p1', name: '116 上學期＋暑假' }),
        period({ id: 'p2', name: '116 下學期＋寒假' }),
      ]);
      choose('terms-with-breaks');
      expect(submit().disabled).toBe(true);
      expect(submit().textContent).toContain('這個模板的期間都已經有了');
    });
  });

  // 易用性第 2 線②（擁有者 12-10）三種繳費制說明＋價目表／收費期間兩個分頁；
  // #3075（擁有者 12-17）說明不固定放頁上，色面下一顆鈕開對話框
  describe('繳費制說明與分頁', () => {
    const host = () => fixture.nativeElement as HTMLElement;
    const opener = () =>
      host().querySelector<HTMLButtonElement>('[data-testid="billing-guide-open"]');
    const guide = () => document.querySelector<HTMLElement>('[data-testid="billing-guide"]');
    const norm = (e: Element | null | undefined) => e?.textContent?.replace(/\s+/g, ' ').trim();
    const openGuide = async () => {
      opener()!.click();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };

    it('頁上沒有說明塊，只有一顆「三種繳費制怎麼開帳」', () => {
      fixture.detectChanges();
      expect(guide()).toBeNull();
      expect(norm(opener())).toBe('三種繳費制怎麼開帳');
    });

    // #3064：三張並排卡＋時間軸，同一個例子套三張
    it('按了開對話框：標題、例子那句；三張卡各一句規則、一句「共 N 張」的例子', async () => {
      fixture.detectChanges();
      await openGuide();
      const dlg = document.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(norm(dlg.querySelector('h2'))).toBe('三種繳費制，帳單各怎麼開');
      expect(norm(guide()!.querySelector('[data-testid="billing-guide-example"]'))).toBe(
        '例：小明 9/15 報名，讀到 1 月底',
      );
      const cards = [...guide()!.querySelectorAll('[data-part="guide-card"]')];
      expect(cards.map((c) => norm(c.querySelector('[data-part="guide-title"]')))).toEqual([
        '月繳',
        '期繳',
        '堂數制',
      ]);
      expect(cards.map((c) => norm(c.querySelector('[data-part="guide-rule"]')))).toEqual([
        '每個月一張。報名時開第一張（加入的那個月按剩下的部分折算），之後每月在帳單頁按「開 12 月的帳單」。',
        '每一期一張。期由「收費期間」分頁的期制決定；報名時開當期那張（按剩下的部分折算），下一期在帳單頁按「開〔期名〕的帳單」。',
        '買一包堂數開一張，不跟月份或期走。報名時開，上完要續買時再開下一張。',
      ]);
      expect(cards.map((c) => norm(c.querySelector('[data-part="guide-example"]')))).toEqual([
        '共 5 張：9 月那張折算，10、11、12、1 月各一張。',
        '共 1 張：報名時開上學期那張（折算）。',
        '共 2 張：報名時 1 張；20 堂上完續買再 1 張。',
      ]);
    });

    it('對話框掛在 body 上、不在元件裡（appendTo="body"：手機底部列不被底部導覽蓋住）', async () => {
      fixture.detectChanges();
      await openGuide();
      const dlg = guide()!.closest<HTMLElement>('[role="dialog"]')!;
      expect(host().contains(dlg)).toBe(false);
      expect(dlg.closest('app-admin-fee-templates')).toBeNull();
    });

    it('開著按 Esc 會關；再按鈕打得開', async () => {
      fixture.detectChanges();
      await openGuide();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(guide()).toBeNull();
      await openGuide();
      expect(guide()).not.toBeNull();
    });

    it('只有「關閉」一顆；按了關掉，再按鈕打得開', async () => {
      fixture.detectChanges();
      await openGuide();
      const foot = [
        ...document.querySelectorAll<HTMLButtonElement>(
          '[role="dialog"] .form-dialog__footer button',
        ),
      ];
      expect(foot.map((b) => norm(b))).toEqual(['關閉']);
      foot[0].click();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(guide()).toBeNull();
      await openGuide();
      expect(guide()).not.toBeNull();
    });

    it('預設是價目表分頁；?tab=periods 直連收費期間分頁', () => {
      fixture.detectChanges();
      const ft = () => host().querySelector<HTMLElement>('section[aria-labelledby="h-ft"]')!;
      const bp = () => host().querySelector<HTMLElement>('section[aria-labelledby="h-bp"]')!;
      expect([ft().hidden, bp().hidden]).toEqual([false, true]);
      fixture.componentRef.setInput('tab', 'periods');
      fixture.detectChanges();
      expect([ft().hidden, bp().hidden]).toEqual([true, false]);
      const selected = host().querySelector('[role="tab"][aria-selected="true"]');
      expect(selected?.textContent?.trim()).toBe('收費期間');
    });

    // #3665：網址換了才切、包在頁內淡入淡出裡；剛進頁不播
    it('切分頁走一次頁內淡入淡出，播的那一刻才換內容；剛進頁不播', async () => {
      const vt = stubViewTransition();
      const updates: (() => void)[] = [];
      vt.start.mockImplementation((update) => {
        updates.push(update); // 瀏覽器先拍舊畫面，之後才呼叫 update
        return { finished: Promise.resolve() } as unknown as ViewTransition;
      });
      try {
        const f = TestBed.createComponent(FeeTemplatesComponent);
        f.componentRef.setInput('page', { label: '費用方案管理' });
        f.componentRef.setInput('tab', 'periods');
        f.detectChanges();
        const bp = () =>
          (f.nativeElement as HTMLElement).querySelector<HTMLElement>(
            'section[aria-labelledby="h-bp"]',
          )!;
        expect(bp().hidden).toBe(false); // 沒等動畫就是對的那一頁
        // 資料套上也走同一支：等它播完（下一個會排在後面），只看切分頁這一次
        await new Promise((r) => setTimeout(r));
        const before = updates.length;
        f.componentRef.setInput('tab', undefined);
        f.detectChanges();
        expect(updates.length - before).toBe(1);
        expect(bp().hidden).toBe(false);
        updates.at(-1)!();
        f.detectChanges();
        expect(bp().hidden).toBe(true);
      } finally {
        vt.restore();
      }
    });

    it('上一段沒播完就連切：最後畫面跟網址一致', async () => {
      const vt = stubViewTransition();
      let finish = () => {};
      vt.start.mockImplementation((update) => {
        queueMicrotask(update); // 瀏覽器也是稍後才呼叫
        return { finished: new Promise<void>((r) => (finish = r)) } as unknown as ViewTransition;
      });
      const settle = async () => {
        finish();
        await new Promise((r) => setTimeout(r));
        fixture.detectChanges();
      };
      const to = async (tab: string | undefined) => {
        fixture.componentRef.setInput('tab', tab);
        await fixture.whenStable();
      };
      try {
        await to('periods'); // 開始播
        await to(undefined); // 排隊
        await to('periods'); // 又切回來
        const started = vt.start.mock.calls.length;
        await settle();
        expect(vt.start.mock.calls.length).toBe(started + 1); // 排隊的那次真的輪到了
        await settle();
        const shown = host().querySelector<HTMLElement>('section[aria-labelledby="h-bp"]')!;
        expect(shown.hidden).toBe(false);
        expect(
          host().querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim(),
        ).toBe('收費期間');
      } finally {
        vt.restore();
      }
    });

    it('每個分頁的 aria-controls 都指到頁面上真的有的面板（axe aria-valid-attr-value）', () => {
      fixture.detectChanges();
      const tabs = [...host().querySelectorAll<HTMLElement>('[role="tab"]')];
      expect(tabs.map((t) => t.textContent?.trim())).toEqual(['價目表', '收費期間']);
      for (const t of tabs) {
        const panel = host().querySelector(`#${t.getAttribute('aria-controls')}`);
        expect(panel?.getAttribute('role')).toBe('tabpanel');
      }
    });

    it('點分頁改網址（?tab=periods；回價目表拿掉參數），不另開歷史紀錄', () => {
      const router = TestBed.inject(Router);
      const nav = vi.spyOn(router, 'navigate').mockResolvedValue(true);
      (component as unknown as { selectTab: (v: string) => void }).selectTab('periods');
      expect(nav).toHaveBeenLastCalledWith([], {
        queryParams: { tab: 'periods' },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
      (component as unknown as { selectTab: (v: string) => void }).selectTab('prices');
      expect(nav.mock.lastCall?.[1]?.queryParams).toEqual({ tab: null });
    });

    it('收費期間分頁上方有時間軸，每個期制一條軌', () => {
      billingPeriods.list.mockReturnValue(of({ data: [period()] }));
      (component as unknown as { loadPeriods: () => void }).loadPeriods();
      fixture.componentRef.setInput('tab', 'periods');
      fixture.detectChanges();
      expect(host().querySelectorAll('[data-testid="timeline-lane"]')).toHaveLength(1);
      expect(host().querySelector('[data-testid="timeline-bar"]')?.textContent?.trim()).toBe(
        '2026 上學期 + 暑假',
      );
    });
  });

  // #3204 手機減法：手機沒有貼底欄，動作收進 ⋯；桌機照舊
  describe('手機減法（#3204）', () => {
    it('手機沒有底部主動作，⋯ 裡是新增價目表、新增期制、操作紀錄；桌機照舊', () => {
      fixture.detectChanges();
      const root = fixture.nativeElement as HTMLElement;
      expect(root.querySelector('.page-actions__dock')).toBeNull();
      const more = root.querySelector('[data-testid="fee-templates-page-menu-mobile"]')!;
      expect(more.classList).toContain('min-[640.02px]:hidden');
      expect(more.querySelector('button')!.getAttribute('aria-label')).toBe('更多動作');
      const items = component['mobileMenuItems'] as { label: string }[];
      expect(items.map((i) => i.label)).toEqual(['新增價目表', '新增期制', '操作紀錄']);
      expect(root.querySelector('.page-actions__header-primary')?.textContent).toContain(
        '新增價目表',
      );
      expect(root.querySelector('app-audit-log-button')!.classList).toContain(
        'max-[640.02px]:[&_button]:hidden',
      );
    });
  });

  it('沒有權限看操作紀錄：工具列沒有那顆鈕，⋯ 裡也沒有（#3394）', () => {
    TestBed.inject(AuthService)['_permissions'].set([]);
    const f = TestBed.createComponent(FeeTemplatesComponent);
    f.componentRef.setInput('page', { label: 'Test', relativePath: '', absolutePath: '' });
    f.detectChanges();
    expect((f.nativeElement as HTMLElement).querySelector('[data-testid="audit-log-button"]')).toBe(
      null,
    );
    const items = (f.componentInstance as any).mobileMenuItems as { label?: string }[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.map((i) => i.label)).not.toContain('操作紀錄');
    f.destroy();
  });
});
