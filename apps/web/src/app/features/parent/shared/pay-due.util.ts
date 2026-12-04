/**
 * 家長端「待繳」的判準與字（繳費頁重做 Q7／X1，計畫席 12-04）：首頁待繳條、首頁「其他孩子」、
 * 繳費頁色面副行、繳費頁帳單列與其他孩子列，**同一份 meta 說同一句話**。
 * 純函式：`today` 是台北日曆日（`SystemClockService.todayTaipei()`），這裡不碰時鐘。
 * 規格：kb/wiki/specs/parent/payments.md ③「判準」、dashboard.md ③C。
 */

/** 「快到期」：今天起 N 天內（含今天）。首頁與繳費頁同一個門檻 */
export const SOON_DAYS = 3;

const day = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
/** b − a，天 */
export const daysBetween = (a: string, b: string) => Math.round((day(b) - day(a)) / 86_400_000);

/** `2026-10-21` → `三`（A6 `wd`） */
export function weekdayChar(date: string): string {
  return '日一二三四五六'[new Date(day(date)).getUTCDay()];
}

/** `2026-10-21` → `10/21` */
export function monthDay(date: string): string {
  return `${+date.slice(5, 7)}/${+date.slice(8, 10)}`;
}

/** `2026-10-21` → `10/21（三）` */
export function dayLabel(date: string): string {
  return `${monthDay(date)}（${weekdayChar(date)}）`;
}

export const money = (n: number) => n.toLocaleString('en-US');

export interface DueState {
  /** 逾期幾天（> 0）；沒逾期 null */
  readonly overdueDays: number | null;
  /** 下一張（今天或之後）的期限；沒有 null */
  readonly next: string | null;
  /** 下一張還有幾天（0＝今天） */
  readonly nextDays: number | null;
}

/**
 * 逾期與下一張期限（API `meta.overdueSince`／`meta.nextDue`）：
 * - 頁開過午夜沒重讀：伺服器的 nextDue 已經是昨天 → 也算逾期，而且它不能同時當「下一張」。
 * - 伺服器先過午夜、客戶端還沒：overdueSince ≥ 今天 → 不算逾期（不准「逾期 0 天」），當成下一張。
 */
export function dueState(
  m: { readonly overdueSince: string | null; readonly nextDue: string | null },
  today: string,
): DueState {
  let overdue = m.overdueSince !== null && m.overdueSince < today ? m.overdueSince : null;
  let next = m.nextDue;
  if (m.overdueSince !== null && overdue === null && (next === null || m.overdueSince < next)) {
    next = m.overdueSince;
  }
  if (next !== null && next < today) {
    overdue ??= next;
    next = null;
  }
  return {
    overdueDays: overdue === null ? null : daysBetween(overdue, today),
    next,
    nextDays: next === null ? null : daysBetween(today, next),
  };
}

/** 只有 1 張待繳時不寫「最早一張」 */
export const overdueLabel = (days: number, pending: number) =>
  pending > 1 ? `最早一張逾期 ${days} 天` : `逾期 ${days} 天`;

export const soonLabel = (days: number) => (days === 0 ? '今天到期' : `${days} 天後到期`);

export const isSoon = (days: number | null): days is number => days !== null && days <= SOON_DAYS;

/** 中文接數字前空一格（「最近一張 12/15」「最近一張今天」） */
const join = (prefix: string, rest: string) =>
  /^\d/.test(rest) ? `${prefix} ${rest}` : prefix + rest;

/**
 * 繳費頁色面副行（規格 ③A1–A6）。沒待繳時呼叫端不叫它。
 * 逾期：「逾期 40 天」／「最早一張逾期 40 天。下一張 11/20（五）到期」；
 * 沒逾期：「12/15（二）到期」「3 天後到期 · 12/15（二）」「今天到期」，≥ 2 張前面加「最近一張」。
 */
export function dueLine(
  m: { readonly overdueSince: string | null; readonly nextDue: string | null },
  pending: number,
  today: string,
): string {
  const st = dueState(m, today);
  if (st.overdueDays !== null) {
    const head = overdueLabel(st.overdueDays, pending);
    if (st.next === null) return head;
    return `${head}。下一張${st.nextDays === 0 ? '今天到期' : ` ${dayLabel(st.next)}到期`}`;
  }
  if (st.next === null) return '';
  const what =
    st.nextDays === 0
      ? '今天到期'
      : isSoon(st.nextDays)
        ? `${st.nextDays} 天後到期 · ${dayLabel(st.next)}`
        : `${dayLabel(st.next)}到期`;
  return pending > 1 ? join('最近一張', what) : what;
}

/**
 * 其他孩子的帳單那一段（首頁 ③D、繳費頁 ③C 同一句）；`overdue` 給紅字＋圖示。
 * `when`：沒逾期、有期限時的小字（繳費頁用；首頁那一列還要寫今天，不帶）。
 */
export function siblingBill(
  due: {
    readonly totalDue: number;
    readonly overdueSince: string | null;
    readonly nextDue: string | null;
  },
  today: string,
): { text: string; overdue: boolean; when: string | null } {
  if (due.totalDue <= 0) return { text: '沒有待繳', overdue: false, when: null };
  const st = dueState(due, today);
  if (st.overdueDays !== null)
    return {
      text: `${money(due.totalDue)} 元，逾期 ${st.overdueDays} 天`,
      overdue: true,
      when: null,
    };
  const when =
    st.next === null
      ? null
      : isSoon(st.nextDays)
        ? soonLabel(st.nextDays)
        : `${dayLabel(st.next)}到期`;
  return { text: `${money(due.totalDue)} 元待繳`, overdue: false, when };
}
