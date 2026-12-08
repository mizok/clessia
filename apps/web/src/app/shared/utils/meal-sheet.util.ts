/**
 * 帳單附的訂餐表（擁有者 12-08）：管理端收費單與家長端帳單詳情共用的算法，各自畫自己的版面
 * （收費單在列印視窗裡，沒有 design token）。一天一份，所以小計＝那天的單價。
 */
export interface MealSheetRow {
  readonly date: string;
  /** `11/3（二）` */
  readonly label: string;
  readonly unitPrice: number;
  readonly subtotal: number;
}

export interface MealSheet {
  readonly rows: readonly MealSheetRow[];
  readonly count: number;
  readonly total: number;
}

const WEEKDAYS = '日一二三四五六';

export function mealSheet(records: ReadonlyArray<{ date: string; unitPrice: number }>): MealSheet {
  const rows = [...records]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map(({ date, unitPrice }) => {
      const [y, m, d] = date.split('-').map(Number);
      const wd = WEEKDAYS[new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay()];
      return { date, label: `${m}/${d}（${wd}）`, unitPrice, subtotal: unitPrice };
    });
  return { rows, count: rows.length, total: rows.reduce((sum, r) => sum + r.subtotal, 0) };
}
