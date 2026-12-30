import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { OrgSettingsService } from '@core/org-settings.service';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { AuthService } from '@core/auth.service';
import { BillingCalendarsService } from '@core/billing-calendars.service';
import { EnrollmentsService } from '@core/enrollments.service';
import { FeeTemplatesService } from '@core/fee-templates.service';

import { BatchPlanFieldsComponent } from './batch-plan-fields.component';

const SRC_TEXT = '依設定：按堂數折算（算不出堂數時按天數）';
const SRC_LINK = `${SRC_TEXT} · 改設定`;

const TEMPLATES = [
  { id: 'ft-m', name: '國二月繳', billingMode: 'monthly', calendarId: null, amount: 3000 },
  { id: 'ft-0', name: '公益班', billingMode: 'monthly', calendarId: null, amount: 0 },
  { id: 'ft-p', name: '國中期繳', billingMode: 'period', calendarId: 'cal-a', amount: 15000 },
  {
    id: 'ft-s',
    name: '十堂',
    billingMode: 'session_pack',
    calendarId: null,
    sessionCount: 10,
    amount: 6000,
  },
];
const NO_PERIOD = '「學期制」還沒有包含 8/1 的收費期間。請先建立，再報名';

/** 擁有者 12-07 ②：批次／匯入／複製名單整批一個方案，照方案價 */
function setup(effectiveFrom = '2027-03-15', count = 3, permissions: readonly string[] = []) {
  // 後端的樣子：期只建到 6/30，之後的期繳回 409 帶句子
  const prorationPreview = vi.fn((p: { billingMode: string; effectiveFrom: string }) =>
    p.billingMode === 'period' && p.effectiveFrom > '2027-06-30'
      ? throwError(() => ({ error: { code: 'NO_BILLING_PERIOD', error: NO_PERIOD } }))
      : of({
          fullAmount: 3000,
          amount: 1700,
          note: '依剩餘天數折算：30 天中讀 17 天，3,000 × 17 ÷ 30 ＝ 1,700' as string | null,
          periodLabel: '3 月',
          opensOn: null as string | null,
        }),
  );
  TestBed.configureTestingModule({
    imports: [BatchPlanFieldsComponent],
    providers: [
      { provide: FeeTemplatesService, useValue: { list: () => of({ data: TEMPLATES }) } },
      { provide: BillingCalendarsService, useValue: { list: () => of({ data: [] }) } },
      { provide: EnrollmentsService, useValue: { prorationPreview } },
      {
        provide: AuthService,
        useValue: {
          activeRole: signal('admin'),
          hasPermission: (x: string) => permissions.includes(x),
        },
      },
      provideRouter([]),
      // 折算旁的「依設定」（#2991 第 12 列）
      {
        provide: OrgSettingsService,
        useValue: {
          settings: signal({ prorationBasis: 'sessions' }),
          status: signal('ready'),
          load: () => undefined,
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(BatchPlanFieldsComponent);
  fixture.componentRef.setInput('effectiveFrom', effectiveFrom);
  fixture.componentRef.setInput('count', count);
  fixture.componentRef.setInput('classId', 'cls-9');
  fixture.detectChanges();
  const cmp = fixture.componentInstance as any;
  const el = fixture.nativeElement as HTMLElement;
  const pick = (mode: string, id: string) => {
    cmp.onMode(mode);
    cmp.feeTemplateId.set(id);
    fixture.detectChanges();
    fixture.detectChanges();
  };
  const text = (id: string) => el.querySelector(`[data-testid="${id}"]`)?.textContent?.trim();
  return { fixture, cmp, el, pick, text, prorationPreview };
}

describe('BatchPlanFieldsComponent（報名一律開單 ②）', () => {
  it('沒選方案：plan 是 null，寫「還沒填：費用方案」', () => {
    const { cmp, text } = setup();
    expect(cmp.plan()).toBeNull();
    expect(text('batch-plan-missing')).toBe('還沒填：費用方案');
  });

  it('月繳：plan 帶模式與方案；照這班試算，寫每人與合計', () => {
    const { cmp, pick, text, prorationPreview } = setup();
    pick('monthly', 'ft-m');
    expect(cmp.plan()).toEqual({ billingMode: 'monthly', feeTemplateId: 'ft-m' });
    expect(prorationPreview).toHaveBeenLastCalledWith({
      billingMode: 'monthly',
      effectiveFrom: '2027-03-15',
      classId: 'cls-9',
      feeTemplateId: 'ft-m',
    });
    expect(text('batch-plan-first')).toBe(
      '每人第一張帳單 NT$1,700（3 月，依剩餘天數折算：30 天中讀 17 天，3,000 × 17 ÷ 30 ＝ 1,700），3 人共 NT$5,100',
    );
    expect(text('batch-plan-missing')).toBeUndefined();
  });

  // #3489：一個金額代表全部人，試聽過這班的人開出來會比較少
  it('選到的人有試聽過這班的：寫實際金額會比較少；換掉那位就不寫，堂數制不問也不寫', () => {
    const { fixture, pick, text, prorationPreview } = setup();
    prorationPreview.mockImplementation(((p: { studentIds?: string[] }) =>
      of({
        fullAmount: 3000,
        amount: 1333,
        note: null,
        periodLabel: '3 月',
        opensOn: null,
        trialCount: p.studentIds?.includes('tried') ? 1 : 0,
      })) as never);
    const choose = (...ids: string[]) => {
      fixture.componentRef.setInput('studentIds', ids);
      fixture.detectChanges();
      fixture.detectChanges();
    };
    choose('tried', 'plain');
    pick('monthly', 'ft-m');
    expect(prorationPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({ studentIds: ['tried', 'plain'] }),
    );
    expect(text('batch-plan-trial')).toBe(
      '有試聽過這班的人，試聽那堂不收，實際金額會比較少，以帳單為準。',
    );
    choose('plain');
    expect(text('batch-plan-trial')).toBeUndefined();
    choose('tried');
    expect(text('batch-plan-trial')).toBeTruthy();
    prorationPreview.mockClear();
    pick('session_pack', 'ft-s');
    expect(prorationPreview).not.toHaveBeenCalled();
    expect(text('batch-plan-trial')).toBeUndefined();
  });

  it('還沒選班：不試算（算在哪一期要看班哪天開課）', () => {
    const { fixture, pick, text, prorationPreview } = setup();
    fixture.componentRef.setInput('classId', null);
    pick('monthly', 'ft-m');
    expect(prorationPreview).not.toHaveBeenCalled();
    expect(text('batch-plan-first')).toBeUndefined();
  });

  it('一個人不寫合計', () => {
    const { pick, text } = setup('2027-03-15', 1);
    pick('monthly', 'ft-m');
    expect(text('batch-plan-first')).toBe(
      '每人第一張帳單 NT$1,700（3 月，依剩餘天數折算：30 天中讀 17 天，3,000 × 17 ÷ 30 ＝ 1,700）',
    );
  });

  // #2991 第 12 列：算式旁寫折算依據從哪來；有改設定權限才有連結
  it.each([
    [['manage_org_settings', 'manage_finance'], SRC_LINK],
    // #3001：只有 manage_org_settings 改不了帳務設定 → 只有文字
    [['manage_org_settings'], SRC_TEXT],
    [[], SRC_TEXT],
  ])('折算的依據：%j → %s', (permissions, expected) => {
    const { pick, fixture } = setup('2027-03-15', 1, permissions);
    pick('monthly', 'ft-m');
    const source = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="proration-source"]',
    );
    expect(source?.textContent?.replace(/\s+/g, ' ').trim()).toBe(expected);
    expect(source?.querySelector('a')?.getAttribute('href') ?? null).toBe(
      expected === SRC_LINK ? '/admin/settings/general#finance' : null,
    );
  });

  it('堂數制（不按比例）：不寫折算依據', () => {
    const { pick, fixture } = setup();
    pick('session_pack', 'ft-s');
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="proration-source"]'),
    ).toBeNull();
  });

  it('堂數制：要填每人堂數才算填齊，plan 帶 sessionCount；首期＝方案金額', () => {
    const { cmp, pick, text, fixture } = setup();
    pick('session_pack', 'ft-s');
    // #2945：堂數帶入方案的 10 堂，可改；清空就不算填齊
    expect(cmp.sessionCount()).toBe(10);
    cmp.sessionCount.set(null);
    fixture.detectChanges();
    expect(cmp.plan()).toBeNull();
    expect(text('batch-plan-missing')).toBe('還沒填：堂數');
    cmp.sessionCount.set(10);
    fixture.detectChanges();
    expect(cmp.plan()).toEqual({
      billingMode: 'session_pack',
      feeTemplateId: 'ft-s',
      sessionCount: 10,
    });
    expect(text('batch-plan-first')).toBe(
      '每人第一張帳單 NT$6,000（堂數制不按比例），3 人共 NT$18,000',
    );
  });

  it('期繳：要的那期還沒建 → 不算填齊，照後端寫要建哪一期', () => {
    const { cmp, pick, text } = setup('2027-08-01');
    pick('period', 'ft-p');
    expect(cmp.plan()).toBeNull();
    expect(text('batch-plan-missing')).toBe(NO_PERIOD);
  });

  // 易用性第 2 線②：只有「沒涵蓋的期」這句後面、而且有財務權限才給連結
  it('沒涵蓋的期＋財務權限 → 連結；別的提示或沒權限 → 沒連結', () => {
    const link = (el: HTMLElement) => el.querySelector('[data-testid="periods-tab-link"]');
    const a = setup('2027-08-01', 3, ['manage_finance']);
    a.pick('period', 'ft-p');
    expect(link(a.el)?.getAttribute('href')).toBe('/admin/fee-templates?tab=periods');
    a.cmp.onMode('monthly');
    a.fixture.detectChanges();
    expect(a.text('batch-plan-missing')).toBe('還沒填：費用方案');
    expect(link(a.el)).toBeNull();
    TestBed.resetTestingModule();
    const b = setup('2027-08-01');
    b.pick('period', 'ft-p');
    expect(link(b.el)).toBeNull();
  });

  // 開課前先收新生（#3529）：哪一期由後端挑，畫面寫出來
  it('報名比開課早：寫出算在哪一期、哪天開課', () => {
    const { cmp, pick, text, prorationPreview } = setup();
    prorationPreview.mockReturnValue(
      of({
        fullAmount: 6000,
        amount: 6000,
        note: null,
        periodLabel: '10–12 月',
        opensOn: '2027-10-05',
      }),
    );
    pick('period', 'ft-p');
    expect(text('batch-plan-first')).toBe(
      '每人第一張帳單 NT$6,000（10–12 月，10/5 開課），3 人共 NT$18,000',
    );
    expect(cmp.plan()).toEqual({ billingMode: 'period', feeTemplateId: 'ft-p' });
  });

  // 0 元要寫原因，批次沒有原因欄（API 也擋）—— 不能整批開 0 元單
  it('首期 0 元：不算填齊，叫人逐筆報名寫原因', () => {
    const { cmp, pick, text, prorationPreview } = setup();
    prorationPreview.mockReturnValue(
      of({ fullAmount: 0, amount: 0, note: null, periodLabel: '3 月', opensOn: null }),
    );
    pick('monthly', 'ft-0');
    expect(cmp.plan()).toBeNull();
    expect(text('batch-plan-missing')).toBe('這個方案是 0 元（或算到 0 元），要逐筆報名寫原因');
  });

  it('這個月已經沒課（#3531）：寫下一堂課哪天；一期都沒課寫查過的範圍；班結束了照伺服器那句', () => {
    const { cmp, pick, text, prorationPreview } = setup();
    prorationPreview.mockReturnValue(
      of({
        fullAmount: 3000,
        amount: 3000,
        note: null,
        periodLabel: '2 月',
        opensOn: null,
        nextLessonOn: '2027-02-03',
      }),
    );
    pick('monthly', 'ft-m');
    expect(text('batch-plan-first')).toBe(
      '每人第一張帳單 NT$3,000（2 月，下一堂課 2/3），3 人共 NT$9,000',
    );
    expect(cmp.plan()).not.toBeNull();

    prorationPreview.mockReturnValue(
      of({
        fullAmount: 3000,
        amount: 0,
        note: '1/28 到 2/28 沒有課',
        periodLabel: '1 月',
        opensOn: null,
        nextLessonOn: null,
      }),
    );
    pick('monthly', 'ft-0');
    expect(cmp.plan()).toBeNull();
    expect(text('batch-plan-missing')).toBe('1/28 到 2/28 沒有課，算出來是 0 元，要逐筆報名寫原因');

    prorationPreview.mockReturnValue(
      throwError(() => ({
        error: { code: 'NO_LESSONS_LEFT', error: '這班 1/31 結束，1/28 以後沒有課了' },
      })) as never,
    );
    pick('monthly', 'ft-m');
    expect(cmp.plan()).toBeNull();
    expect(text('batch-plan-missing')).toBe('這班 1/31 結束，1/28 以後沒有課了');
  });

  it('換計費模式會清掉方案', () => {
    const { cmp, pick } = setup();
    pick('monthly', 'ft-m');
    cmp.onMode('period');
    expect(cmp.feeTemplateId()).toBeNull();
  });
});
