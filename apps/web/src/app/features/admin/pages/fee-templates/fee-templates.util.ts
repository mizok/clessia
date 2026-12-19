/** 價目表列的用量（#1314 F1，A6 文案）：引用它的報名數；沒有就說「還沒有報名用它」 */
export function inUseLabel(count: number): string {
  return count > 0 ? `${count} 筆報名在用` : '還沒有報名用它';
}

/**
 * 收費期間「報名」欄（#1314 F4）：這期會收到的在讀期繳報名數（方案期制＝這期期制、日期重疊）。
 * **文案不暗示能不能刪** —— 擋刪除的是已開的帳單明細，不是這個數字。
 */
export function periodUsageLabel(count: number): string {
  return count > 0 ? `${count} 筆報名在此期間` : '沒有報名在此期間';
}

/** 價格後面的單位（A6）：月繳「／月」、期繳「／期」、堂數包「／12 堂」（#2945，同公開頁） */
export function amountUnit(
  mode: 'monthly' | 'period' | 'session_pack',
  sessionCount: number | null,
): string {
  if (mode === 'monthly') return '／月';
  if (mode === 'period') return '／期';
  return sessionCount ? `／${sessionCount} 堂` : '';
}
