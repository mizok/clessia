import { moneySplit } from '@clessia/refund-rules';

import type {
  ClassSettleForm,
  ClassSettleFormInvoice,
  ClassSettleInvoice,
  ClassSettleRow,
  ClassSettleUnbilled,
  SettledRow,
} from '@core/class-settlements.service';

export const money = (n: number): string => `${n.toLocaleString('en-US')} 元`;
export const monthDay = (d: string): string => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const days = (list: readonly string[]) => list.map(monthDay).join('、');
export const nextDay = (d: string): string =>
  new Date(Date.parse(d) + 86_400_000).toISOString().slice(0, 10);

/** 「1 月學費」「秋季班學費」「堂數」；看不出哪一期的附帳單編號 */
export function titleOf(
  i: Pick<ClassSettleInvoice, 'months' | 'periodNames' | 'packLeft' | 'invoiceNo'>,
): string {
  const names = [...i.months.map((m) => `${Number(m.slice(5, 7))} 月`), ...i.periodNames];
  if (names.length > 0) return `${names.join('、')}學費`;
  return `${i.packLeft > 0 ? '堂數' : '學費'}${i.invoiceNo ? `（${i.invoiceNo}）` : ''}`;
}

export const unbilledTitle = (u: ClassSettleUnbilled): string =>
  u.periodName ?? (u.periodMonth ? `${Number(u.periodMonth.slice(5, 7))} 月` : '這段');

function paidText({ total, netPaid }: Pick<ClassSettleInvoice, 'total' | 'netPaid'>): string {
  if (netPaid >= total) return `已繳 ${money(netPaid)}`;
  if (netPaid > 0) return `應繳 ${money(total)}，已繳 ${money(netPaid)}`;
  return `還沒繳 ${money(total)}`;
}

/** 這張為什麼要決定；空的＝課都上完、只差繳費 */
export function whyText(i: ClassSettleInvoice): string {
  return [
    i.missed.length > 0 ? `有 ${i.missed.length} 堂沒上到（${days(i.missed)}）` : '',
    i.suspended.length > 0 ? `停權沒來 ${i.suspended.length} 堂（${days(i.suspended)}）` : '',
    i.uncounted ? '之後的課沒排過，數不出幾堂' : '',
    i.packLeft > 0 ? `還剩 ${i.packLeft} 堂` : '',
    i.waived > 0 ? `之前已少收 ${money(i.waived)}` : '',
  ]
    .filter(Boolean)
    .join('，');
}

export function invoiceLine(i: ClassSettleInvoice): string {
  return [`${titleOf(i)}${paidText(i)}`, whyText(i) || (i.asked ? '' : '課都上完了，只差繳費')]
    .filter(Boolean)
    .join('，');
}

export interface MealGroup {
  readonly invoiceId: string;
  readonly text: string;
}

/** 還訂著的餐，照帳單分：到那張帳單按「退費」退 */
export function mealGroups(meals: ClassSettleRow['meals']): MealGroup[] {
  const groups = new Map<string, Array<ClassSettleRow['meals'][number]>>();
  for (const m of meals) groups.set(m.invoiceId, [...(groups.get(m.invoiceId) ?? []), m]);
  return [...groups].map(([invoiceId, list]) => {
    const campuses = [...new Set(list.flatMap((m) => m.campusNames))];
    return {
      invoiceId,
      text: `${days(list.map((m) => m.date))} 的餐還訂著（${money(list.reduce((n, m) => n + m.amount, 0))}）${
        campuses.length > 0 ? `，有幾天${campuses.join('、')}還有課，先確認要不要留` : ''
      }`,
    };
  });
}

export interface ClassGroup {
  readonly classId: string;
  readonly className: string;
  readonly rows: readonly ClassSettleRow[];
}

export function byClass(rows: readonly ClassSettleRow[]): ClassGroup[] {
  const groups = new Map<string, ClassSettleRow[]>();
  for (const r of rows) groups.set(r.classId, [...(groups.get(r.classId) ?? []), r]);
  return [...groups].map(([classId, list]) => ({
    classId,
    className: list[0]!.className,
    rows: list,
  }));
}

export const settledText = (r: SettledRow): string =>
  r.waived > 0 ? `退或少收 ${money(r.waived)}` : '照收';

/** 正整數或 0 的字串才算數；其他（空白、小數、負數）＝還沒填好 */
const wholeOf = (text: string): number | null =>
  /^\d+$/.test(text.trim()) ? Number(text.trim()) : null;

export type Mode = 'waive' | 'full';
export interface Picks {
  readonly modes: Readonly<Record<string, Mode>>;
  readonly amounts: Readonly<Record<string, string>>;
  readonly unbilled: Readonly<Record<string, string>>;
}
export const unbilledKey = (u: ClassSettleUnbilled): string =>
  u.billingPeriodId ?? u.periodMonth ?? '';

/** 改決定：帶出上次填的 */
export function initialPicks(form: ClassSettleForm): Picks {
  const decided = form.invoices.filter((i) => i.asked && i.previous !== null);
  return {
    modes: Object.fromEntries(
      decided.map((i) => [i.id, i.previous!.waive === null ? 'full' : 'waive'] as const),
    ),
    amounts: Object.fromEntries(
      decided.flatMap((i) => (i.previous!.waive === null ? [] : [[i.id, `${i.previous!.waive}`]])),
    ),
    unbilled: {},
  };
}

export interface FormRow {
  readonly invoice: ClassSettleFormInvoice;
  readonly title: string;
  readonly paid: string;
  readonly why: string;
  readonly verb: string;
  readonly waiveLabel: string;
  readonly fullLabel: string;
  readonly hint: string;
  readonly mode: Mode | null;
  readonly text: string;
  readonly error: string | null;
  /** null＝照收；undefined＝還沒填好 */
  readonly waive: number | null | undefined;
  /** 填好後這張會怎樣：少收、退、家長要再繳 */
  readonly result: string | null;
  readonly refund: number;
  readonly due: number;
}

/** 決定前這張的應繳：改決定時把上次少收的加回來 */
const totalBefore = (i: ClassSettleFormInvoice) => i.total + (i.previous?.waive ?? 0);

export function formRow(i: ClassSettleFormInvoice, picks: Picks): FormRow {
  const total = totalBefore(i);
  const pack = i.packLeft > 0;
  // 繳清的是退錢、沒繳的是少收、繳一部分的先少收超過才退（字同退班視窗）
  const verb = i.netPaid <= 0 ? '少收' : i.netPaid >= total ? '退' : '退或少收';
  const mode: Mode | null = i.asked ? (picks.modes[i.id] ?? null) : 'full';
  const text = picks.amounts[i.id] ?? '';
  const typed = wholeOf(text);
  const gone = i.missed.length + i.suspended.length;
  const min = Math.max(1, gone);
  const error =
    mode !== 'waive' || text.trim() === ''
      ? null
      : typed === null || typed < 1
        ? '請填大於 0 的整數'
        : typed > i.feeLeft
          ? `最多 ${money(i.feeLeft)}`
          : typed < min
            ? `有 ${gone} 堂沒上到，每堂至少 1 元，最少 ${money(min)}`
            : null;
  const waive =
    mode === 'full' ? null : mode === 'waive' && typed !== null && !error ? typed : undefined;
  const after = total - (waive ?? 0);
  const { less, refund } = moneySplit({ total, netPaid: i.netPaid }, waive ?? 0);
  const due = Math.max(0, after - i.netPaid);
  const owedAgain = i.previous !== null && i.netPaid >= i.total && due > 0;
  return {
    invoice: i,
    title: titleOf(i),
    paid: paidText({ total, netPaid: i.netPaid }),
    why: whyText(i),
    verb,
    waiveLabel: pack
      ? `不留，剩的 ${i.packLeft} 堂${verb}`
      : verb === '退'
        ? '退錢'
        : verb === '少收'
          ? '少收'
          : '退錢或少收',
    // 繳過錢的寫「不退」（字同退班視窗）
    fullLabel: pack
      ? `保留 ${i.packLeft} 堂，${i.netPaid > 0 ? '不退錢' : '照收'}`
      : i.netPaid > 0
        ? '不退，全部照收'
        : '全部照收',
    hint: `最多 ${money(i.feeLeft)}。${pack ? '剩的堂數會一起收回。' : ''}`,
    mode,
    text,
    error,
    waive,
    result:
      waive === undefined
        ? null
        : [
            waive && less > 0 ? `少收 ${money(less)}` : '',
            waive && refund > 0 ? `要退 ${money(refund)}` : '',
            owedAgain ? `家長要再繳 ${money(due)}，存好會通知家長` : '',
          ]
            .filter(Boolean)
            .join('，') || null,
    refund,
    due,
  };
}

export interface UnbilledRow {
  readonly row: ClassSettleUnbilled;
  readonly key: string;
  readonly title: string;
  readonly text: string;
  readonly amount: number | null;
  readonly error: string | null;
}

export function unbilledRow(row: ClassSettleUnbilled, picks: Picks): UnbilledRow {
  const key = unbilledKey(row);
  const text = picks.unbilled[key] ?? '';
  const amount = wholeOf(text);
  return {
    row,
    key,
    title: `${unbilledTitle(row)}學費`,
    text,
    amount,
    error: text.trim() !== '' && amount === null ? '請填 0 或正整數' : null,
  };
}

/** 有要決定的帳單就要寫原因；只有沒開帳的，填 0 才要 */
export const needsNote = (rows: readonly FormRow[], unbilled: readonly UnbilledRow[]): boolean =>
  rows.some((r) => r.invoice.asked) || unbilled.some((u) => u.amount === 0);

/** 還不能存時寫還差什麼，一次寫第一個；null＝可以存 */
export function blocker(
  rows: readonly FormRow[],
  unbilled: readonly UnbilledRow[],
  note: string,
): string | null {
  for (const r of rows) {
    if (r.waive !== undefined) continue;
    if (r.mode === null) return `還沒選：${r.title}`;
    return r.error ? `${r.title}：${r.error}` : `還沒填：${r.title}${r.verb}多少`;
  }
  for (const u of unbilled) {
    if (u.amount === null) return u.error ? `${u.title}：${u.error}` : `還沒填：${u.title}收多少`;
  }
  return needsNote(rows, unbilled) && note.trim() === '' ? '還沒填：原因' : null;
}

/** 存好之後要做什麼 */
export function afterText(rows: readonly FormRow[], unbilled: readonly UnbilledRow[]): string {
  const refund = rows.reduce((n, r) => n + r.refund, 0);
  const due =
    rows.reduce((n, r) => n + r.due, 0) + unbilled.reduce((n, u) => n + (u.amount ?? 0), 0);
  return (
    [
      due > 0 ? `還要收 ${money(due)}` : '',
      refund > 0 ? `要退 ${money(refund)}，錢不會自動退，請到「帳單」的「多繳待退」退給家長` : '',
    ]
      .filter(Boolean)
      .join('；') || '沒有要再收或要退的錢'
  );
}
