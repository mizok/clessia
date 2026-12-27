/**
 * 家長與學生的哪些通知會跳到手機、哪些可以自己關（擁有者 2026-12-25 R46，#3399）。**矩陣只有這一份**：
 * 設定頁的開關（`routes/me-push.ts`）與排程的「這一類關掉了」（`lib/push-run.ts`）都從這裡讀。
 *
 * - 關掉的只是手機跳不跳，通知中心照樣會有
 * - 新增家長通知種類時在這裡加一列；不在這裡的種類沒有開關
 * - 換老師、代課共用 `schedule_change`，不推的在寫入時就標 `skipped`（`lib/notify-schedule.ts`）
 */
export const PUSH_MATRIX = {
  /** 停課、調課、改時間、恢復、加開、補課 */
  schedule_change: { mutable: false, roles: ['parent', 'student'] },
  contact_book_published: { mutable: true, roles: ['parent', 'student'] },
  /** 孩子到班與取消更正（#3276）；寫完直送，不等排程 */
  arrival_notice: { mutable: true, roles: ['parent'] },
  invoice_due: { mutable: true, roles: ['parent'] },
  invoice_overdue: { mutable: true, roles: ['parent'] },
  enrollment_approved: { mutable: true, roles: ['parent'] },
  enrollment_completed: { mutable: true, roles: ['parent'] },
  /** R25（#3352）：櫃檯確認收到轉帳、標沒收到 */
  payment_confirmed: { mutable: true, roles: ['parent'] },
  payment_dismissed: { mutable: true, roles: ['parent'] },
  /** 擁有者 12-27（#3519，改 R25）：退到錢、撤回後又要繳 */
  refund_recorded: { mutable: true, roles: ['parent'] },
  refund_revoked: { mutable: true, roles: ['parent'] },
  /** 班級快結束，行政按「通知家長」才發（#3362）；是告知不是停課，家長可以關 */
  class_ending: { mutable: true, roles: ['parent'] },
} as const satisfies Record<
  string,
  { readonly mutable: boolean; readonly roles: readonly PushRole[] }
>;

export type PushRole = 'parent' | 'student';
type Matrix = typeof PUSH_MATRIX;
/** 可以自己關的種類 */
export type MutableKind = {
  [K in keyof Matrix]: Matrix[K]['mutable'] extends true ? K : never;
}[keyof Matrix];

export const MUTABLE_KINDS = (Object.keys(PUSH_MATRIX) as (keyof Matrix)[]).filter(
  (kind): kind is MutableKind => PUSH_MATRIX[kind].mutable,
);

export const mutableKindsFor = (role: PushRole): MutableKind[] =>
  MUTABLE_KINDS.filter((kind) => (PUSH_MATRIX[kind].roles as readonly PushRole[]).includes(role));

/**
 * 只送出那條 Cron（每分鐘），字串要跟 `wrangler.toml` 的 `crons` 一致。
 * 不放 `src/index.ts`：Workers 的進入點不能匯出 handler 以外的東西
 */
export const SEND_ONLY_CRON = '* * * * *';

const TAIPEI_OFFSET_MS = 8 * 3600_000;
/** 台灣晚上 10 點到早上 7 點不跳，等到 7 點再跳 */
const QUIET_FROM = 22;
const QUIET_UNTIL = 7;
/** 這個時間以前的課有異動，夜間照跳 —— 等到 7 點可能已經出門了 */
const EARLY_CLASS_BEFORE = 9;

const taipei = (now: Date) => new Date(now.getTime() + TAIPEI_OFFSET_MS);

export function isQuietHour(now: Date): boolean {
  const hour = taipei(now).getUTCHours();
  return hour >= QUIET_FROM || hour < QUIET_UNTIL;
}

export interface PushSlot {
  /** `YYYY-MM-DD` */
  readonly date: string;
  /** `HH:mm`（帶秒也可以） */
  readonly startTime: string | null;
}

/**
 * 這堂課是不是在**接下來這個早上 9 點以前**開始（計畫席 12-25）。只看最近的早上：
 * 半夜停下個月 8:30 的課不必吵醒人。沒有開始時間的當整天，日期到了就算。
 */
export function startsBeforeNextMorning(slot: PushSlot, now: Date): boolean {
  const local = taipei(now);
  if (local.getUTCHours() >= EARLY_CLASS_BEFORE) local.setUTCDate(local.getUTCDate() + 1);
  const cutoff = `${local.toISOString().slice(0, 10)}T0${EARLY_CLASS_BEFORE}:00`;
  return `${slot.date}T${(slot.startTime ?? '00:00').slice(0, 5)}` < cutoff;
}
