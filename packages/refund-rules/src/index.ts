/**
 * 退錢的拆法：前後端共用的純函式（#3572；計畫席 12-27「錢的算法兩份遲早漂」）。
 *
 * 未繳的先抵、超過的才是退（#3472 規則；討論席 12-27 對過 v24 稿 `money()`）。
 * 後端退費（`apps/api/src/lib/refunds.ts`）與停課頁（`cancelled-unmade.model.ts`）都呼叫這裡。
 */

export interface InvoiceMoney {
  /** 應收 */
  readonly total: number;
  /** 已繳（收款減退款） */
  readonly netPaid: number;
}

export interface MoneySplit {
  /** 少收：從還沒繳的部分抵掉 */
  readonly less: number;
  /** 退：超過欠的、要還給家長的 */
  readonly refund: number;
}

/** 帳單減掉 lowerBy 之後，已繳超過新應收的部分＝要退給家長的 */
export const refundOf = (m: InvoiceMoney, lowerBy: number): number =>
  Math.max(0, m.netPaid - (m.total - lowerBy));

/**
 * 一位填 amount 時的少收／退。同一張帳單勾好幾列時整張一起算：`before`＝排在前面那幾列已經減掉的。
 */
export function moneySplit(m: InvoiceMoney, amount: number, before = 0): MoneySplit {
  const refund = refundOf(m, before + amount) - refundOf(m, before);
  return { less: amount - refund, refund };
}
