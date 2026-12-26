import type { Queryable } from './identity-sql';
import { repriceWaivers } from './session-waivers';

/**
 * 整批開帳扣掉「不收」的堂（#3455）：退費、停權恢復、停課……寫進 `session_waivers`、那期還沒開單的列，
 * 開那期時扣。試算與正式開帳共用這支。
 *
 * - 只看 `invoice_id` 空著的（帳單作廢不重開時 #3434 會清空，所以也扣得到）。
 * - 只看這次真的有收錢的堂（`chargedSessionIds`＝`payableSessions` 的 payable）：歸期已照原本那天，
 *   1/27 調到 2/3 的只會扣 1 月；班提早收掉、本來就沒算錢的堂不會再扣一次。
 * - 收班降帳單留下的（`class_end`）不扣：那堂這次有收錢＝班重開、課排回來了，改成照收（0）、指到新帳單。
 */

export interface ChargedTuition {
  readonly enrollmentId: string;
  /** 這次要收的學費（折算後、還沒扣不收的堂） */
  readonly amount: number;
  /** 這筆學費收的是哪幾堂；課表還沒排＝空的 */
  readonly chargedSessionIds: readonly string[];
}

export interface WaiverDeduction {
  /** 要回填帳單的列，含金額 0（問過、決定照收）的 */
  readonly rows: ReadonlyArray<{ readonly id: string; readonly amount: number }>;
  readonly total: number;
}

/** 有還沒開單的「不收」列的那幾筆報名各扣多少。開帳時 `lock`，在交易裡、鎖住報名之後讀 */
export async function waiverDeductions(
  db: Queryable,
  p: {
    readonly orgId: string;
    readonly tuition: readonly ChargedTuition[];
    readonly lock: boolean;
  },
): Promise<Map<string, WaiverDeduction>> {
  const sessionIds = [...new Set(p.tuition.flatMap((t) => t.chargedSessionIds))];
  if (sessionIds.length === 0) return new Map();
  const { rows } = await db.query(
    `select w.id, w.enrollment_id, w.session_id, w.whole,
            case when w.source = 'class_end' then 0 else w.amount end as amount
       from public.session_waivers w
      where w.org_id = $1::uuid and w.enrollment_id = any($2::uuid[])
        and w.session_id = any($3::uuid[]) and w.invoice_id is null
      order by w.id${p.lock ? ' for update' : ''}`,
    [p.orgId, p.tuition.map((t) => t.enrollmentId), sessionIds],
  );
  const all = rows as Array<{
    id: string;
    enrollment_id: string;
    session_id: string;
    amount: number;
    whole: boolean;
  }>;
  const out = new Map<string, WaiverDeduction>();
  for (const t of p.tuition) {
    const charged = new Set(t.chargedSessionIds);
    const mine = all.filter((w) => w.enrollment_id === t.enrollmentId && charged.has(w.session_id));
    if (mine.length > 0) out.set(t.enrollmentId, deduct(t, mine));
  }
  return out;
}

/** 每堂＝這次收的學費 ÷ 收了幾堂；學費改過就跟著重算（同作廢重開，`repriceWaivers`） */
export function deduct(
  t: ChargedTuition,
  waivers: ReadonlyArray<{ id: string; amount: number; whole: boolean }>,
): WaiverDeduction {
  // 每堂四捨五入後可能比學費多 1、2 元（500 元 3 堂，部分免各 167）：從前面扣起，扣到學費為止
  let left = t.amount;
  const rows = repriceWaivers({
    fee: t.amount,
    denominator: t.chargedSessionIds.length,
    rows: waivers,
  }).rows.map((r) => {
    const amount = Math.min(r.amount, left);
    left -= amount;
    return { id: r.id, amount };
  });
  return { rows, total: t.amount - left };
}

/** 整堂都不收＝那筆學費不開（免收生的 0 元照開，那不是扣出來的） */
export function fullyWaived(t: ChargedTuition, d: WaiverDeduction | undefined): boolean {
  return d !== undefined && d.total > 0 && d.total >= t.amount;
}

/** 新帳單上每筆報名一筆負明細＝各堂不收的總和，回填那幾列。只填還沒開單的 */
export async function writeWaiverDeduction(
  db: Queryable,
  p: {
    readonly orgId: string;
    readonly invoiceId: string;
    readonly enrollmentId: string;
    readonly deduction: WaiverDeduction;
  },
): Promise<void> {
  const { rows, total } = p.deduction;
  let itemId: string | null = null;
  if (total > 0) {
    const count = rows.filter((r) => r.amount > 0).length;
    const inserted = await db.query(
      `insert into public.invoice_items (invoice_id, enrollment_id, type, amount, note, waiver_role)
       values ($1::uuid, $2::uuid, 'adjustment', $3, $4, 'waive') returning id`,
      [p.invoiceId, p.enrollmentId, -total, `${count} 堂不收`],
    );
    itemId = (inserted.rows[0] as { id: string }).id;
  }
  const updated = await db.query(
    `update public.session_waivers w
        set invoice_id = $2::uuid, amount = r.amount,
            adjustment_item_id = case when r.amount > 0 then $3::uuid end
       from unnest($4::uuid[], $5::int[]) as r(id, amount)
      where w.org_id = $1::uuid and w.id = r.id and w.invoice_id is null
      returning w.id`,
    [p.orgId, p.invoiceId, itemId, rows.map((r) => r.id), rows.map((r) => r.amount)],
  );
  // 列已經鎖住，數量不對＝程式錯了：整筆退回，不留「扣了錢卻沒回填」
  if (updated.rows.length !== rows.length) throw new Error('WAIVER_BACKFILL_MISMATCH');
}
