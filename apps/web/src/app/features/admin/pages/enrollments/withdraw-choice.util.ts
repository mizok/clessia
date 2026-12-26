import type { ConfirmDialogChoice } from '@shared/components/confirm-dialog/confirm-dialog.component';

/** 選了「會上完再走」（#3277） */
export const FINISH_TODAY = 'finish';

/**
 * 退班視窗要不要多問一行（擁有者 2026-12-24 R15，#3277）：今天這班還有沒開始的課才問，預設「不上了」。
 * `upcoming` 是伺服器給的開始時間（`HH:MM`）。
 */
export function withdrawChoice(upcoming: readonly string[]): ConfirmDialogChoice | undefined {
  if (upcoming.length === 0) return undefined;
  return {
    label: `今天 ${upcoming.join('、')} 的課還沒開始`,
    options: [
      {
        value: 'leave',
        label: '不上了',
        hint: '沒上的課不算堂數，今天再刷卡也不收（還有別班或試聽就照收）。',
      },
      {
        value: FINISH_TODAY,
        label: '會上完再走',
        hint: '今天照常刷卡、算堂數，明天起才算退班。',
      },
    ],
  };
}

/** 退班被擋的原因寫成下一步 */
export function withdrawFailure(err: unknown): string {
  const code = (err as { error?: { error?: string } } | null)?.error?.error;
  if (code === 'WITHDRAW_BEFORE_START') {
    return '這筆報名還沒上過課，退班日會早於報名日。請改用「移除」。';
  }
  if (code === 'TERMINAL_STATE') return '這筆報名已經退班或作廢了，請重新整理。';
  return '請稍後再試';
}
