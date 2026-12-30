import { provideRouter } from '@angular/router';
import { OrgSettingsService } from '@core/org-settings.service';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { of, throwError } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuthService } from '@core/auth.service';
import { BillingCalendarsService } from '@core/billing-calendars.service';
import { EnrollmentsService } from '@core/enrollments.service';
import { FeeTemplatesService, type FeeTemplate } from '@core/fee-templates.service';
import { ParentRequestsService, type ParentRequest } from '@core/parent-requests.service';
import { SystemClockService } from '@core/system-clock.service';
import { SelectFieldComponent } from '@shared/components/select-field/select-field.component';
import { ApproveRequestDialogComponent } from './approve-request-dialog.component';

const SRC_TEXT = '依設定：按堂數折算（算不出堂數時按天數）';
const SRC_LINK = `${SRC_TEXT} · 改設定`;

/**
 * #1726 拆單 2：管理端核准對話框（spec approve-request.md §1）。
 * 預選、模式不符的琥珀字、期繳沒有涵蓋的期、改金額要原因、堂數制要堂數、送出 body、撞課「仍要核准」、錯誤碼。
 */

const req = (extra: Partial<ParentRequest> = {}): ParentRequest => ({
  id: 'r1',
  kind: 'enrollment',
  status: 'pending',
  createdAt: '2026-10-05T01:00:00Z',
  student: { id: 'stu-1', name: '林小華' },
  parent: { name: '林媽媽', phone: null },
  target: { name: '國二數學 B', campusName: '大安校' },
  preferredStartDate: '2026-11-11',
  preferredTimes: null,
  note: null,
  rejectReason: null,
  classId: 'cls-1',
  billingMode: 'monthly',
  classEndDate: null,
  defaultFeeTemplateId: null,
  courseId: null,
  trial: null,
  renewalKind: null,
  detail: null,
  resolutionNote: null,
  ...extra,
});

const tpl = (id: string, billingMode: string, amount: number, calendarId = 'cal-term') => ({
  id,
  orgId: 'o1',
  name: id,
  billingMode,
  // 期繳方案指一個期制（billing-rules 規則 1「期制」），其他模式沒有
  calendarId: billingMode === 'period' ? calendarId : null,
  sessionCount: billingMode === 'session_pack' ? 12 : null,
  amount,
  isActive: true,
  createdAt: '',
  updatedAt: '',
  inUseCount: 0,
});

const TEMPLATES = [
  tpl('m1', 'monthly', 3000),
  tpl('m2', 'monthly', 3500),
  tpl('p1', 'period', 20000),
  tpl('s1', 'session_pack', 4000),
];
/** 要的那期還沒建：後端回 409 帶句子 */
const NO_PERIOD = '這班 11/11 開課，「國中部學期制」還沒有包含 11/11 的收費期間。請先建立，再報名';
const missingPeriod = (e: Awaited<ReturnType<typeof setup>>['enrollments']) =>
  e.prorationPreview.mockReturnValue(
    throwError(() => ({ error: { code: 'NO_BILLING_PERIOD', error: NO_PERIOD } })),
  );
const CALENDARS = [
  { id: 'cal-term', name: '國中部學期制', description: null, isActive: true },
  { id: 'cal-exam', name: '會考衝刺制', description: null, isActive: true },
];

/** 預設有財務權限（能議價）；`permissions` 給 [] 是只有 manage_students 的櫃台（12-07） */
async function setup(
  request: ParentRequest = req(),
  periodReady = true,
  history: { feeTemplateId: string | null }[] = [],
  templates: object[] = TEMPLATES,
  permissions: readonly string[] = ['manage_finance'],
) {
  const parents = {
    approve: vi.fn().mockReturnValue(
      of({
        data: {
          enrollmentId: 'e1',
          invoiceId: 'i1',
          invoiceNo: 'INV-1',
          amount: 2000,
          dueDate: '2026-11-04',
        },
      }),
    ),
  };
  const fees = { list: vi.fn().mockReturnValue(of({ data: templates })) };
  const enrollments = {
    // 學生既有的報名（新到舊）：預選上次的方案
    list: vi.fn().mockReturnValue(of({ data: history })),
    prorationPreview: vi.fn().mockReturnValue(
      of({
        fullAmount: 3000,
        amount: 2000,
        note: '當月 30 天，實際 20 天',
        periodLabel: '11 月',
        opensOn: null,
      }),
    ),
  };
  if (!periodReady) missingPeriod(enrollments);
  await TestBed.configureTestingModule({
    imports: [ApproveRequestDialogComponent],
    providers: [
      { provide: ParentRequestsService, useValue: parents },
      { provide: FeeTemplatesService, useValue: fees },
      { provide: BillingCalendarsService, useValue: { list: () => of({ data: CALENDARS }) } },
      { provide: EnrollmentsService, useValue: enrollments },
      { provide: SystemClockService, useValue: { todayTaipei: signal('2026-10-21') } },
      {
        provide: AuthService,
        useValue: {
          activeRole: signal('admin'),
          hasPermission: (p: string) => permissions.includes(p),
        },
      },
      provideRouter([]),
      // 折算旁的「依設定」（#2991 第 12 列）
      {
        provide: OrgSettingsService,
        useValue: {
          settings: signal({ prorationBasis: 'sessions', invoiceDueDays: 14 }),
          status: signal('ready'),
          load: () => undefined,
        },
      },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(ApproveRequestDialogComponent);
  fixture.componentRef.setInput('request', request);
  const closed = vi.fn();
  fixture.componentInstance.closed.subscribe(closed);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const c = fixture.componentInstance as any;
  const el = fixture.nativeElement as HTMLElement;
  const render = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const click = (testid: string) =>
    el.querySelector<HTMLButtonElement>(`[data-testid="${testid}"]`)!.click();
  const hint = () => el.querySelector('[data-testid="hint"]')!.textContent!.trim();
  return { fixture, c, el, parents, fees, enrollments, closed, render, click, hint };
}

describe('ApproveRequestDialogComponent（#1726）', () => {
  // 12-07：核准只要 manage_students；議價、免費、改首期金額要 manage_finance
  it('沒有財務權限：沒有議定金額欄、首期金額唯讀，寫「照價目表開單」', async () => {
    const { el } = await setup(req(), true, [], TEMPLATES, []);
    expect(el.querySelector('#approve-agreed')).toBeNull();
    expect(el.querySelector('[data-testid="price-locked"]')?.textContent?.trim()).toBe(
      '照價目表開單；議價、免費要財務權限',
    );
    expect(el.querySelector<HTMLInputElement>('#approve-amount')!.readOnly).toBe(true);
  });

  it('有財務權限：議定金額欄在、首期金額可改', async () => {
    const { el } = await setup();
    expect(el.querySelector('#approve-agreed')).not.toBeNull();
    expect(el.querySelector('[data-testid="price-locked"]')).toBeNull();
    expect(el.querySelector<HTMLInputElement>('#approve-amount')!.readOnly).toBe(false);
  });

  it('只讀啟用中的價目表；生效起預設家長的希望開始', async () => {
    const { c, fees } = await setup();
    expect(fees.list).toHaveBeenCalledWith({ isActive: true });
    expect(c.effectiveFrom()).toBe('2026-11-11');
  });

  it('沒有希望開始：生效起是今天（台北）', async () => {
    const { c } = await setup(req({ preferredStartDate: null }));
    expect(c.effectiveFrom()).toBe('2026-10-21');
  });

  it('預設模式＝家長選的；該模式有兩張、沒有班級預設 → 價目表不預選', async () => {
    const { c, hint } = await setup();
    expect(c.mode()).toBe('monthly');
    expect(c.templateId()).toBeNull();
    expect(hint()).toBe('還沒填：價目表');
  });

  it('預設價目表＝班級預設（模式相符）；家長沒選模式 → 用班級預設範本的模式', async () => {
    const { c } = await setup(req({ billingMode: null, defaultFeeTemplateId: 'p1' }));
    expect(c.mode()).toBe('period');
    expect(c.templateId()).toBe('p1');
  });

  it('班級預設模式不符 → 該模式唯一一張；都沒有 → 不預選模式', async () => {
    const a = await setup(req({ billingMode: 'session_pack', defaultFeeTemplateId: 'm1' }));
    expect(a.c.templateId()).toBe('s1');
    TestBed.resetTestingModule();
    const b = await setup(req({ billingMode: null, defaultFeeTemplateId: null }));
    expect(b.c.mode()).toBeNull();
    expect(b.hint()).toBe('還沒填：計費模式、價目表');
  });

  it('改選家長沒選的模式：琥珀字「家長選的是月繳」，不擋', async () => {
    const { c, el, render } = await setup(req({ defaultFeeTemplateId: 'm1' }));
    expect(el.querySelector('[data-testid="mode-mismatch"]')).toBeNull();
    c.setMode('period');
    await render();
    expect(el.querySelector('[data-testid="mode-mismatch"]')!.textContent).toContain(
      '家長選的是月繳',
    );
    expect(c.templateId()).toBe('p1');
    expect(c.canSubmit()).toBe(true);
  });

  it('月繳：試算照這班、這天問後端；顯示金額、哪個月與算式', async () => {
    const { c, el, enrollments, render } = await setup(req({ defaultFeeTemplateId: 'm1' }));
    await render();
    expect(enrollments.prorationPreview).toHaveBeenLastCalledWith({
      billingMode: 'monthly',
      effectiveFrom: '2026-11-11',
      feeTemplateId: 'm1',
      classId: 'cls-1',
      // 他在這班試聽的那堂不收（#3489）
      studentId: 'stu-1',
    });
    expect(c.finalAmount()).toBe(2000);
    expect(el.querySelector('[data-testid="suggested"]')!.textContent).toContain('試算 2000 元');
    expect(el.querySelector('[data-testid="suggested"]')!.textContent).toContain(
      '11 月，當月 30 天，實際 20 天',
    );
  });

  // #2991 第 10 列（計畫席 12-11 併入）：繳費期限留白時寫「依設定：開立日起 N 天」
  it.each([
    [['manage_finance', 'manage_org_settings'], '依設定：開立日起 14 天 · 改設定'],
    [['manage_finance'], '依設定：開立日起 14 天'],
  ])('繳費期限的依據：%j → %s', async (permissions, expected) => {
    const { c, el, render } = await setup(
      req({ defaultFeeTemplateId: 'm1' }),
      undefined,
      undefined,
      undefined,
      permissions,
    );
    await render();
    const source = () => el.querySelector('[data-testid="due-source"]');
    expect(source()?.textContent?.replace(/\s+/g, ' ').trim()).toBe(expected);
    expect(source()?.querySelector('a')?.getAttribute('href') ?? null).toBe(
      expected.endsWith('改設定') ? '/admin/settings/general#finance' : null,
    );
    // 自己填了期限：那張照填的，不寫依設定
    (c as unknown as { dueDate: { set(v: string): void } }).dueDate.set('2026-11-30');
    await render();
    expect(source()).toBeNull();
  });

  // F9：整期都在讀（伺服器回 note: null）沒有折算，不寫依據
  it('沒有折算（note 為 null）：試算照寫，不寫折算依據', async () => {
    const { c, el, enrollments, render } = await setup(req({ defaultFeeTemplateId: 'm1' }));
    await render();
    expect(el.querySelector('[data-testid="proration-source"]')).not.toBeNull(); // 前提：有折算時有
    enrollments.prorationPreview.mockReturnValue(
      of({ fullAmount: 3000, amount: 3000, note: null, periodLabel: '11 月', opensOn: null }),
    );
    // 換生效起讓它重算（參數不變不重抓）
    (c as unknown as { effectiveFrom: { set(v: string): void } }).effectiveFrom.set('2026-11-01');
    await render();
    expect(el.querySelector('[data-testid="suggested"]')!.textContent).toContain('試算 3000 元');
    expect(el.querySelector('[data-testid="proration-source"]')).toBeNull();
  });

  // #2991 第 12 列：試算旁寫折算依據從哪來；有改設定權限才有連結
  it.each([
    [['manage_finance', 'manage_org_settings'], SRC_LINK],
    [['manage_finance'], SRC_TEXT],
  ])('折算的依據：%j → %s', async (permissions, expected) => {
    const { el, render } = await setup(
      req({ defaultFeeTemplateId: 'm1' }),
      undefined,
      undefined,
      undefined,
      permissions,
    );
    await render();
    const source = el.querySelector('[data-testid="proration-source"]');
    expect(source?.textContent?.replace(/\s+/g, ' ').trim()).toBe(expected);
    expect(source?.querySelector('a')?.getAttribute('href') ?? null).toBe(
      expected === SRC_LINK ? '/admin/settings/general#finance' : null,
    );
  });

  it('班結束以前沒有課了（#3531）：照後端那句寫、送不出去、不給開期連結', async () => {
    const { c, el, enrollments, parents, render } = await setup(req({ billingMode: 'period' }));
    enrollments.prorationPreview.mockReturnValue(
      throwError(() => ({
        error: { code: 'NO_LESSONS_LEFT', error: '這班 1/31 結束，1/28 以後沒有課了' },
      })) as never,
    );
    c.effectiveFrom.set('2027-01-28');
    await render();
    expect(el.querySelector('[data-testid="no-period"]')!.textContent!.trim()).toBe(
      '這班 1/31 結束，1/28 以後沒有課了',
    );
    expect(el.querySelector('[data-testid="periods-tab-link"]')).toBeNull();
    c.submit();
    expect(parents.approve).not.toHaveBeenCalled();
  });

  it('期繳：寫出算在哪一期、哪天開課；要的那期還沒建 → 照後端寫要建哪一期、送出無效', async () => {
    const a = await setup(req({ billingMode: 'period' }));
    a.enrollments.prorationPreview.mockReturnValue(
      of({
        fullAmount: 6000,
        amount: 6000,
        note: null,
        periodLabel: '10–12 月',
        opensOn: '2026-12-05',
      }),
    );
    (a.c as unknown as { effectiveFrom: { set(v: string): void } }).effectiveFrom.set('2026-11-12');
    await a.render();
    expect(
      a.el.querySelector('[data-testid="suggested"]')!.textContent!.replace(/\s+/g, ' ').trim(),
    ).toBe('試算 6000 元 · 10–12 月，12/5 開課');
    expect(a.enrollments.prorationPreview).toHaveBeenLastCalledWith({
      billingMode: 'period',
      effectiveFrom: '2026-11-12',
      feeTemplateId: 'p1',
      classId: 'cls-1',
      studentId: 'stu-1',
    });

    TestBed.resetTestingModule();
    const b = await setup(req({ billingMode: 'period' }), false);
    await b.render();
    expect(b.el.querySelector('[data-testid="no-period"]')!.textContent).toContain(NO_PERIOD);
    // 易用性第 2 線②：有財務權限才給「開收費期間」連結（沒權限那頁進不去）
    expect(b.el.querySelector('[data-testid="periods-tab-link"]')?.getAttribute('href')).toBe(
      '/admin/fee-templates?tab=periods',
    );
    TestBed.resetTestingModule();
    const noFinance = await setup(req({ billingMode: 'period' }), false, [], TEMPLATES, []);
    await noFinance.render();
    expect(noFinance.el.querySelector('[data-testid="no-period"]')).not.toBeNull();
    expect(noFinance.el.querySelector('[data-testid="periods-tab-link"]')).toBeNull();
    // 手機的「下一步」也要灰掉
    for (const id of ['next', 'submit']) {
      expect(b.el.querySelector(`[data-testid="${id}"]`)!.getAttribute('aria-disabled')).toBe(
        'true',
      );
    }
    b.click('submit');
    expect(b.parents.approve).not.toHaveBeenCalled();
  });

  it('改了首期金額沒寫原因：擋下、提示「修改原因」；寫了才送 amount＋amountNote', async () => {
    const { c, parents, render, click, hint } = await setup(req({ defaultFeeTemplateId: 'm1' }));
    await render();
    c.amountInput.set(1500);
    await render();
    expect(hint()).toBe('還沒填：修改原因');
    click('submit');
    expect(parents.approve).not.toHaveBeenCalled();

    c.amountNote.set(' 少上一週 ');
    await render();
    click('submit');
    expect(parents.approve).toHaveBeenCalledWith('r1', {
      billingMode: 'monthly',
      feeTemplateId: 'm1',
      effectiveFrom: '2026-11-11',
      amount: 1500,
      amountNote: '少上一週',
    });
  });

  it('改回跟試算一樣不算改；0 元擋', async () => {
    const { c, render, hint } = await setup(req({ defaultFeeTemplateId: 'm1' }));
    await render();
    c.amountInput.set(2000);
    expect(c.amountEdited()).toBe(false);
    c.amountInput.set(0);
    c.amountNote.set('免費');
    await render();
    expect(hint()).toBe('第一張帳單金額不能是 0');
    expect(c.canSubmit()).toBe(false);
  });

  it('堂數制：堂數必填（≥1 整數）；試算＝議定價 ?? 價目表金額、不打 preview；body 帶 sessionCount', async () => {
    const { c, parents, enrollments, render, click, hint } = await setup(
      req({ billingMode: 'session_pack' }),
    );
    await render();
    expect(enrollments.prorationPreview).not.toHaveBeenCalled();
    expect(c.suggested()).toBe(4000);
    // #2945：堂數帶入方案的 12 堂，可改；清空就要填
    expect(c.sessionCount()).toBe(12);
    c.sessionCount.set(null);
    await render();
    expect(hint()).toBe('還沒填：堂數');
    c.sessionCount.set(2.5);
    expect(c.canSubmit()).toBe(false);

    c.sessionCount.set(10);
    c.agreedAmount.set(3600);
    c.adjustmentNote.set('舊生');
    c.dueDate.set('2026-11-01');
    await render();
    expect(c.suggested()).toBe(3600);
    click('submit');
    expect(parents.approve).toHaveBeenCalledWith('r1', {
      billingMode: 'session_pack',
      feeTemplateId: 's1',
      effectiveFrom: '2026-11-11',
      agreedAmount: 3600,
      adjustmentNote: '舊生',
      dueDate: '2026-11-01',
      sessionCount: 10,
    });
  });

  it('議定金額要附調整原因；繳費期限不能早於今天', async () => {
    const { c, render, hint } = await setup(req({ defaultFeeTemplateId: 'm1' }));
    c.agreedAmount.set(2800);
    await render();
    expect(hint()).toBe('還沒填：調整原因');
    c.adjustmentNote.set('手足');
    c.dueDate.set('2026-10-20');
    await render();
    expect(hint()).toBe('繳費期限不能早於今天');
  });

  it('成功：帶回帳單編號', async () => {
    const { closed, render, click } = await setup(req({ defaultFeeTemplateId: 'm1' }));
    await render();
    click('submit');
    expect(closed).toHaveBeenCalledWith({ invoiceNo: 'INV-1' });
  });

  it('撞課：列出衝突，「仍要核准」帶 skipConflictCheck 重送', async () => {
    const { parents, el, render, click, closed } = await setup(req({ defaultFeeTemplateId: 'm1' }));
    await render();
    parents.approve.mockReturnValueOnce(
      throwError(() => ({
        status: 409,
        error: {
          code: 'SCHEDULE_CONFLICT',
          details: {
            conflicts: [
              {
                studentId: 'stu-1',
                conflictingClassId: 'c9',
                conflictingClassName: '英文 A',
                conflictingCourseName: '國二英文',
                weekday: 3,
                startTime: '19:00:00',
                endTime: '21:00:00',
              },
            ],
          },
        },
      })),
    );
    click('submit');
    await render();
    const list = el.querySelector('[data-testid="conflicts"]')!.textContent!;
    expect(list).toContain('英文 A');
    expect(list).toContain('週三');
    expect(list).toContain('19:00–21:00');
    expect(closed).not.toHaveBeenCalled();

    click('force-approve');
    expect(parents.approve).toHaveBeenLastCalledWith(
      'r1',
      expect.objectContaining({ skipConflictCheck: true }),
    );
    expect(closed).toHaveBeenCalledWith({ invoiceNo: 'INV-1' });
  });

  it('議定金額：試算帶 agreedAmount，首期＝議定價的比例；沒改首期就不送 amount', async () => {
    const { c, el, parents, enrollments, render, click } = await setup(
      req({ defaultFeeTemplateId: 'm1' }),
    );
    enrollments.prorationPreview.mockImplementation((p: { agreedAmount?: number }) =>
      of({
        fullAmount: p.agreedAmount ?? 3000,
        amount: p.agreedAmount !== undefined ? Math.round((p.agreedAmount * 2) / 3) : 2000,
        note: null,
        periodLabel: '11 月',
        opensOn: null,
      }),
    );
    c.agreedAmount.set(2700);
    c.adjustmentNote.set('手足');
    await render();
    expect(enrollments.prorationPreview).toHaveBeenLastCalledWith({
      billingMode: 'monthly',
      effectiveFrom: '2026-11-11',
      feeTemplateId: 'm1',
      agreedAmount: 2700,
      classId: 'cls-1',
      studentId: 'stu-1',
    });
    expect(c.finalAmount()).toBe(1800);
    expect(el.querySelector('[data-testid="suggested"]')!.textContent).toContain('試算 1800 元');

    click('submit');
    const body = parents.approve.mock.calls[0][1];
    expect(body).toEqual({
      billingMode: 'monthly',
      feeTemplateId: 'm1',
      effectiveFrom: '2026-11-11',
      agreedAmount: 2700,
      adjustmentNote: '手足',
    });
    expect('amount' in body).toBe(false);
  });

  it('價目表選單只列目前模式的啟用中範本；換模式清掉不同模式的已選範本', async () => {
    const { c, render } = await setup(req({ defaultFeeTemplateId: 'm1' }));
    const optionIds = () => c.templateOptions().map((o: { value: string }) => o.value);
    expect(optionIds()).toEqual(['m1', 'm2']);
    expect(c.templateId()).toBe('m1');

    c.setMode('period');
    await render();
    expect(optionIds()).toEqual(['p1']);
    expect(c.templateId()).toBe('p1');

    // 堂數制沒有班級預設、只有一張 → 換成那張，月繳的 m1 不能留著
    c.setMode('session_pack');
    expect(optionIds()).toEqual(['s1']);
    expect(c.templateId()).toBe('s1');
  });

  // #3533：直接用 p-select 掛在原生 dialog 上，手機的選單會開到畫面外、點不到
  it('價目表走共用欄位，選單掛在外面給的 dialog 上；選了就回寫', async () => {
    const { fixture, c, render } = await setup();
    const dialog = document.createElement('dialog');
    fixture.componentRef.setInput('appendTo', dialog);
    c.setMode('monthly');
    await render();
    const field = fixture.debugElement.query(By.directive(SelectFieldComponent))
      .componentInstance as SelectFieldComponent<string>;

    expect(field.label()).toBe('價目表');
    expect(field.appendTo()).toBe(dialog);
    const last = field.options().at(-1)!.value;
    field.value.set(last);
    expect(c.templateId()).toBe(last);
  });

  it('選的計費模式沒有啟用中的價目表：欄位下寫出來；有就不寫', async () => {
    const { c, el, render } = await setup();
    c.setMode('monthly');
    await render();
    expect(el.querySelector('[data-testid="no-templates"]')).toBeNull();

    c.templates.set(c.templates().filter((t: FeeTemplate) => t.billingMode !== 'monthly'));
    await render();
    expect(el.querySelector('[data-testid="no-templates"]')?.textContent?.trim()).toBe(
      '沒有啟用中的月繳價目表',
    );
  });

  it('期繳還沒選方案：不試算、不報期還沒建（期要看方案的期制才知道）', async () => {
    const { c, el, render } = await setup(
      req({ billingMode: 'period' }),
      false,
      [],
      [...TEMPLATES, tpl('p2', 'period', 15000, 'cal-exam')],
    );
    await render();
    expect(c.templateId()).toBeNull();
    expect(el.querySelector('[data-testid="no-period"]')).toBeNull();
  });

  it('期繳方案依期制排、標籤帶期制名（依期制名排，同期制內依金額）', async () => {
    const { c } = await setup(
      req({ billingMode: 'period' }),
      true,
      [],
      [...TEMPLATES, tpl('p2', 'period', 15000, 'cal-exam')],
    );
    expect(c.templateOptions().map((o: { label: string }) => o.label)).toEqual([
      '國中部學期制｜p1（20,000 元）',
      '會考衝刺制｜p2（15,000 元）',
    ]);
  });

  it('學生有既有報名：預選上次的方案與它的模式（家長沒選模式時）；上次的方案停用了就不預選', async () => {
    const { c } = await setup(req({ billingMode: null }), true, [
      { feeTemplateId: null },
      { feeTemplateId: 'p1' },
    ]);
    expect([c.mode(), c.templateId()]).toEqual(['period', 'p1']);

    TestBed.resetTestingModule();
    const gone = await setup(req({ billingMode: null }), true, [{ feeTemplateId: 'retired' }]);
    expect(gone.c.templateId()).toBeNull();
  });

  it('家長選了月繳、上次是月繳 m2：預選 m2（兩張月繳也不用自己挑）', async () => {
    const { c } = await setup(req(), true, [{ feeTemplateId: 'm2' }]);
    expect([c.mode(), c.templateId()]).toEqual(['monthly', 'm2']);
  });

  const conflictError = () =>
    throwError(() => ({
      status: 409,
      error: {
        code: 'SCHEDULE_CONFLICT',
        details: {
          conflicts: [
            {
              studentId: 'stu-1',
              conflictingClassId: 'c9',
              conflictingClassName: '英文 A',
              conflictingCourseName: '國二英文',
              weekday: 3,
              startTime: '19:00:00',
              endTime: '21:00:00',
            },
          ],
        },
      },
    }));

  it('家長的期望開始日晚於班結束日：一打開就在欄位旁說、不能核准；改成結束當天可以（#3392）', async () => {
    const { c, el, parents, render, click, hint } = await setup(
      req({ defaultFeeTemplateId: 'm1', classEndDate: '2026-11-10' }),
    );
    await render();
    const error = () => el.querySelector('[data-testid="approve-from-error"]')?.textContent?.trim();
    expect(el.querySelector('#approve-from')!.getAttribute('max')).toBe('2026-11-10');
    expect(error()).toBe('這班 11/10 結束，開始日不能晚於 11/10');
    expect(hint()).toBe('生效起不能晚於班級結束日');
    expect(el.querySelector('[data-testid="hint-step"]')!.textContent!.trim()).toBe(
      '生效起不能晚於班級結束日',
    );
    click('submit');
    expect(parents.approve).not.toHaveBeenCalled();

    c.effectiveFrom.set('2026-11-10');
    await render();
    expect(error()).toBeUndefined();
    click('submit');
    expect(parents.approve).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['CLASS_ENDED', '這班 2/10 已結束'],
    ['CLASS_INACTIVE', '這班已停用'],
  ])('班已結束（#3367）、已停用（#3487）：照伺服器的話說（%s）', async (code, message) => {
    const { parents, render, click, hint } = await setup(req({ defaultFeeTemplateId: 'm1' }));
    await render();
    parents.approve.mockReturnValueOnce(
      throwError(() => ({
        status: 400,
        error: { code, error: message },
      })),
    );
    click('submit');
    await render();
    expect(hint()).toContain(message);
  });

  it('撞課後「仍要核准」回額滿：收掉撞課清單與「仍要核准」、寫額滿', async () => {
    const { parents, el, render, click, hint } = await setup(req({ defaultFeeTemplateId: 'm1' }));
    await render();
    parents.approve
      .mockReturnValueOnce(conflictError())
      .mockReturnValueOnce(throwError(() => ({ status: 409, error: { code: 'CLASS_FULL' } })));
    click('submit');
    await render();
    expect(el.querySelector('[data-testid="conflicts"]')).not.toBeNull();

    click('force-approve');
    await render();
    expect(el.querySelector('[data-testid="conflicts"]')).toBeNull();
    expect(el.querySelector('[data-testid="force-approve"]')).toBeNull();
    expect(el.querySelector('[data-testid="submit"]')).not.toBeNull();
    expect(hint()).toContain('這班已額滿');
  });

  it.each<[string, (c: any) => void]>([
    ['模式', (c) => c.setMode('period')],
    ['價目表', (c) => c.templateId.set('m2')],
    ['議定金額', (c) => c.agreedAmount.set(2500)],
    ['生效起', (c) => c.effectiveFrom.set('2026-11-18')],
    ['首期金額', (c) => c.amountInput.set(1500)],
    ['繳費期限', (c) => c.dueDate.set('2026-11-30')],
    ['堂數', (c) => c.sessionCount.set(8)],
  ])(
    '撞課後改了%s：收掉撞課清單，主按鈕回到「核准」（不會帶 skipConflictCheck 送沒檢查過的值）',
    async (_label, change) => {
      const { c, parents, el, render, click } = await setup(req({ defaultFeeTemplateId: 'm1' }));
      await render();
      parents.approve.mockReturnValueOnce(conflictError());
      click('submit');
      await render();
      expect(el.querySelector('[data-testid="force-approve"]')).not.toBeNull();

      change(c);
      await render();
      expect(el.querySelector('[data-testid="conflicts"]')).toBeNull();
      expect(el.querySelector('[data-testid="force-approve"]')).toBeNull();
      expect(el.querySelector('[data-testid="submit"]')).not.toBeNull();
      expect(c.errorMessage()).toBeNull();
    },
  );

  it.each([
    [409, 'CLASS_FULL', undefined, '這班已額滿'],
    [409, 'NOT_APPROVABLE', undefined, '這筆申請已經不是待審核（可能已被處理），請重新整理'],
    [409, 'ALREADY_ENROLLED', undefined, '孩子已經在這班了'],
    [409, 'NO_BILLING_PERIOD', NO_PERIOD, NO_PERIOD],
    [
      400,
      'AMOUNT_NOTE_REQUIRED',
      { suggested: 1800 },
      '第一張帳單金額跟試算（1800 元）不同，要寫原因',
    ],
    [403, 'FINANCE_REQUIRED', undefined, '議價、免費或改第一張帳單金額需要財務權限'],
    [400, 'ZERO_AMOUNT_NOTE_REQUIRED', undefined, '0 元要寫原因（為什麼不收）'],
    [0, undefined, undefined, '連線失敗，請檢查網路後再試'],
    [500, 'SERVER_ERROR', undefined, '核准失敗，請稍後再試'],
  ])('%s %s：錯誤寫在表單、不關', async (status, code, details, message) => {
    const { parents, render, click, hint, closed, c } = await setup(
      req({ defaultFeeTemplateId: 'm1' }),
    );
    await render();
    parents.approve.mockReturnValueOnce(
      throwError(() => ({
        status,
        error: code
          ? { code, ...(typeof details === 'string' ? { error: details } : { details }) }
          : null,
      })),
    );
    click('submit');
    await render();
    expect(hint()).toContain(message);
    expect(closed).not.toHaveBeenCalled();
    expect(c.templateId()).toBe('m1');
  });
});

/**
 * #2396 L3：手機分兩步（①計費 ②首期帳單），桌機單頁。送出鈕在殼的底部列：type=submit form="approve-form"，
 * 點鈕與 Enter 都只走 form 的 submit（#2362）。**保留類（開帳單）：分步不改送出內容** —— 手機兩步走完與
 * 桌機一次送出，approve 收到的 body 完全相同。
 */
describe('核准報名：手機分步（#2396）', () => {
  const mobile = (on: boolean) =>
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: on })),
    );
  afterEach(() => vi.unstubAllGlobals());

  const fill = async (s: Awaited<ReturnType<typeof setup>>) => {
    s.c.agreedAmount.set(2500);
    s.c.adjustmentNote.set(' 手足優惠 ');
    s.c.amountInput.set(1500);
    s.c.amountNote.set(' 少上一週 ');
    s.c.dueDate.set('2026-11-20');
    await s.render();
  };
  const form = (el: HTMLElement) => el.querySelector<HTMLFormElement>('#approve-form')!;
  const step = (el: HTMLElement, n: number) => el.querySelector(`[data-step="${n}"]`)!;

  it('手機：第一步沒填完不前進，只列這一步缺的；填完下一步 → 第二步，上一步回來保留值', async () => {
    mobile(true);
    const s = await setup(req({ billingMode: null }));
    await s.render();
    expect(step(s.el, 1).classList).not.toContain('max-wide:hidden');
    expect(step(s.el, 2).classList).toContain('max-wide:hidden');
    expect(s.el.textContent).toContain('第 1／2 步 · 計費');

    s.click('next');
    await s.render();
    expect(s.c.step()).toBe(1);
    expect(s.el.querySelector('[data-testid="hint-step"]')!.textContent).toContain('計費模式');

    s.c.setMode('monthly');
    s.c.templateId.set('m1');
    await s.render();
    s.click('next');
    await s.render();
    expect(s.c.step()).toBe(2);
    expect(step(s.el, 1).classList).toContain('max-wide:hidden');
    expect(step(s.el, 2).classList).not.toContain('max-wide:hidden');
    expect(s.el.textContent).toContain('第 2／2 步 · 第一張帳單');
    expect(s.parents.approve).not.toHaveBeenCalled();

    s.click('back');
    await s.render();
    expect(s.c.step()).toBe(1);
    expect(s.c.templateId()).toBe('m1');
  });

  it('保留類：手機兩步走完與桌機一次送出，送出的 body 完全相同（金額不變）', async () => {
    mobile(true);
    const m = await setup(req({ defaultFeeTemplateId: 'm1' }));
    await fill(m);
    m.click('next');
    await m.render();
    m.click('submit');
    expect(m.parents.approve).toHaveBeenCalledTimes(1);
    const mobileBody = m.parents.approve.mock.calls[0];
    TestBed.resetTestingModule();

    mobile(false);
    const d = await setup(req({ defaultFeeTemplateId: 'm1' }));
    await fill(d);
    d.click('submit');
    expect(d.parents.approve).toHaveBeenCalledTimes(1);
    expect(d.parents.approve.mock.calls[0]).toEqual(mobileBody);
    expect(mobileBody).toEqual([
      'r1',
      {
        billingMode: 'monthly',
        feeTemplateId: 'm1',
        effectiveFrom: '2026-11-11',
        agreedAmount: 2500,
        adjustmentNote: '手足優惠',
        amount: 1500,
        amountNote: '少上一週',
        dueDate: '2026-11-20',
      },
    ]);
  });

  it('Enter（form submit）：桌機＝核准一次；手機第一步＝下一步、不核准', async () => {
    mobile(false);
    const d = await setup(req({ defaultFeeTemplateId: 'm1' }));
    await d.render();
    form(d.el).requestSubmit();
    expect(d.parents.approve).toHaveBeenCalledTimes(1);
    TestBed.resetTestingModule();

    mobile(true);
    const m = await setup(req({ defaultFeeTemplateId: 'm1' }));
    await m.render();
    form(m.el).requestSubmit();
    await m.render();
    expect(m.c.step()).toBe(2);
    expect(m.parents.approve).not.toHaveBeenCalled();
  });

  it('底部鈕是 type=submit form="approve-form"，在殼的 sticky 底部列（不在內容區）', async () => {
    const s = await setup(req({ defaultFeeTemplateId: 'm1' }));
    await s.render();
    const btn = s.el.querySelector('[data-testid="submit"]')!;
    expect(btn.getAttribute('type')).toBe('submit');
    expect(btn.getAttribute('form')).toBe('approve-form');
    expect(btn.closest('.form-dialog__footer')).not.toBeNull();
    expect(form(s.el).contains(btn)).toBe(false);
  });

  // 審核席 #2401 突變 M3b：「下一步」也是 form 外的送出鈕 —— 改回 type=button＋(click) 的話 Enter 跟點鈕又分兩條路
  it('手機第一步的「下一步」也是 type=submit form="approve-form"，不在 form 內、在殼的底部列', async () => {
    mobile(true);
    const s = await setup(req({ defaultFeeTemplateId: 'm1' }));
    await s.render();
    const next = s.el.querySelector('[data-testid="next"]')!;
    expect(next.getAttribute('type')).toBe('submit');
    expect(next.getAttribute('form')).toBe('approve-form');
    expect(next.closest('.form-dialog__footer')).not.toBeNull();
    expect(form(s.el).contains(next)).toBe(false);
  });
});
