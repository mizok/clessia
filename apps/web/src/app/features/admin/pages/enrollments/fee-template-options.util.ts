import type { BillingCalendar } from '@core/billing-calendars.service';
import type { BillingPeriod } from '@core/billing-periods.service';
import type { BillingMode, FeeTemplate } from '@core/fee-templates.service';

/**
 * 直接報名與核准申請兩個對話框共用的方案邏輯（billing-rules 規則 1「期制」）。
 *
 * 期繳方案依期制排在一起，標籤前面寫期制名（「國中部學期制｜國二英文期繳（…）」）：
 * 報名的期制＝它方案的期制，選方案就是選這筆報名照哪一組期收。
 * ponytail: 用標籤前綴分組，沒用下拉的群組標頭 —— 那要改全站共用的 select-field；期制多到難找再加。
 */
export function feeTemplateOptions(
  templates: readonly FeeTemplate[],
  calendars: readonly BillingCalendar[],
  mode: BillingMode | null,
  price: (amount: number) => string,
): { label: string; value: string }[] {
  const calendarName = (id: string | null) => calendars.find((c) => c.id === id)?.name ?? '';
  return templates
    .filter((t) => t.billingMode === mode)
    .map((t) => ({ t, cal: calendarName(t.calendarId) }))
    .sort((a, b) => a.cal.localeCompare(b.cal, 'zh-Hant') || a.t.amount - b.t.amount)
    .map(({ t, cal }) => ({
      label: `${cal ? `${cal}｜` : ''}${t.name}（${price(t.amount)}）`,
      value: t.id,
    }));
}

/**
 * 首期的期：**這個方案的期制裡**涵蓋生效起的那一期（同 API `enrollment-first-invoice`）。
 * 同期制的期不重疊，所以最多一期；別的期制的期就算涵蓋這天也不算。
 */
export function coveringPeriod(
  periods: readonly BillingPeriod[],
  template: Pick<FeeTemplate, 'calendarId'> | undefined,
  day: string,
): BillingPeriod | null {
  if (!day || !template?.calendarId) return null;
  return (
    periods.find(
      (p) => p.calendarId === template.calendarId && p.startDate <= day && day <= p.endDate,
    ) ?? null
  );
}

/**
 * 學生上次用的方案：最新一筆有方案的報名（列表依建立時間新到舊），而且那個方案還在用（啟用清單裡有）。
 * 沒有就 null —— 不預選。
 */
export function lastUsedTemplate(
  enrollments: readonly { feeTemplateId: string | null }[],
  templates: readonly FeeTemplate[],
): FeeTemplate | null {
  for (const e of enrollments) {
    const t = e.feeTemplateId ? templates.find((x) => x.id === e.feeTemplateId) : undefined;
    if (t) return t;
  }
  return null;
}

/**
 * 直接報名預選上次的方案（#2924 A14）：同 `lastUsedTemplate` 取最新一筆，但**只拿跟這次合得上的**——
 * ①那筆報名的班跟這次的班**年級有交集**（國一學生報國二數學不預選「國一月繳」；任一班沒標年級就不算合）；
 * ②期繳方案的期制裡要有涵蓋生效起的期（「走查寒假期繳」過了寒假就不預選；選了也送不出）。
 * 都不合就 null，方案留空。
 */
export function lastFittingTemplate(
  enrollments: readonly { feeTemplateId: string | null; classId: string }[],
  templates: readonly FeeTemplate[],
  gradesOf: ReadonlyMap<string, readonly string[]>,
  targetClassId: string,
  periods: readonly BillingPeriod[],
  day: string,
): FeeTemplate | null {
  const target = gradesOf.get(targetClassId) ?? [];
  for (const e of enrollments) {
    const t = e.feeTemplateId ? templates.find((x) => x.id === e.feeTemplateId) : undefined;
    if (!t) continue;
    if (!(gradesOf.get(e.classId) ?? []).some((g) => target.includes(g))) continue;
    if (t.billingMode === 'period' && !coveringPeriod(periods, t, day)) continue;
    return t;
  }
  return null;
}
