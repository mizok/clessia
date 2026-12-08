/**
 * 開帳（billing run）開出的帳單備註。「這一筆跑過沒」只認這條備註（手動開的單不算，計畫席 12-08）：
 * 月繳看「YYYY-MM 帳務作業」；期繳看「〔期名〕帳務作業」＋明細掛這期（`billing_period_id`）。
 */
export const monthRunNote = (periodMonth: string) => `${periodMonth.slice(0, 7)} 帳務作業`;

export const periodRunNote = (periodName: string) => `〔${periodName}〕帳務作業`;

/**
 * 認期 run 的單用 LIKE，不比期名：期改名後舊單的備註還是舊名，比名字會把跑過的期又提醒一次。
 * 哪一期由明細的 `billing_period_id` 決定
 */
export const PERIOD_RUN_NOTE_LIKE = '〔%〕帳務作業';
