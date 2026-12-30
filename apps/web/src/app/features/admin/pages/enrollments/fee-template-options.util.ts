import { catchError, map, of, type Observable } from 'rxjs';
import type { BillingCalendar } from '@core/billing-calendars.service';
import type { ProrationPreview } from '@core/enrollments.service';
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
 * 第一張帳單的試算結果。擋下時是伺服器寫好的那句：`noPeriod`＝要用的期還沒建（要建哪一期）、
 * `noLessons`＝生效起迄或班結束以前沒有課（#3531），要改日期
 */
export interface FirstInvoicePreview {
  readonly preview: ProrationPreview | null;
  readonly noPeriod: string | null;
  readonly noLessons: string | null;
}

export const NO_PREVIEW: FirstInvoicePreview = { preview: null, noPeriod: null, noLessons: null };

export function firstInvoicePreview(
  call: Observable<ProrationPreview>,
): Observable<FirstInvoicePreview> {
  return call.pipe(
    map((preview) => ({ ...NO_PREVIEW, preview })),
    catchError((err: { error?: { code?: string; error?: string } }) => {
      const said = (code: string) => (err.error?.code === code ? (err.error.error ?? null) : null);
      return of({
        preview: null,
        noPeriod: said('NO_BILLING_PERIOD'),
        noLessons: said('EFFECTIVE_TO_TOO_EARLY') ?? said('NO_LESSONS_LEFT'),
      });
    }),
  );
}

/** 金額後面的說明：算在哪一期、為什麼是那期、怎麼折算（「10–12 月，10/5 開課」「2 月，下一堂課 2/3」） */
export function firstInvoiceDetail(p: ProrationPreview): string {
  const day = (date: string) => date.split('-').slice(1).map(Number).join('/');
  return [
    p.periodLabel,
    p.opensOn && `${day(p.opensOn)} 開課`,
    p.nextLessonOn && `下一堂課 ${day(p.nextLessonOn)}`,
    p.note,
  ]
    .filter(Boolean)
    .join('，');
}

/** 批次報名做完開了什麼單；合計 0＝整批不收費（#3592），當場正式 */
export function batchInvoicedText(count: number, total: number): string {
  return total === 0
    ? `開了 ${count} 張 0 元的帳單，已繳清`
    : `開了 ${count} 張帳單，合計 NT$${total.toLocaleString()}，收到錢才正式`;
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
 * 直接報名預選上次的方案（#2924 A14）：同 `lastUsedTemplate` 由新到舊，但**只留跟這次合得上的**——
 * 那筆報名的班跟這次的班**年級有交集**（國一學生報國二數學不預選「國一月繳」；任一班沒標年級就不算合）。
 * 期繳的還要看期建了沒，由呼叫端問試算。
 */
export function fittingTemplates(
  enrollments: readonly { feeTemplateId: string | null; classId: string }[],
  templates: readonly FeeTemplate[],
  gradesOf: ReadonlyMap<string, readonly string[]>,
  targetClassId: string,
): FeeTemplate[] {
  const target = gradesOf.get(targetClassId) ?? [];
  const ids = enrollments
    .filter((e) => (gradesOf.get(e.classId) ?? []).some((g) => target.includes(g)))
    .map((e) => e.feeTemplateId);
  return [...new Set(ids)].flatMap((id) => templates.find((t) => t.id === id) ?? []);
}
