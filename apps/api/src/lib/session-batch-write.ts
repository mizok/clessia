import type { Pool, PoolClient } from 'pg';

import { clearKeepsInTx } from './cancelled-unmade';
import {
  findMissedBills,
  missedByMakeups,
  type MissedBill,
  type MissedMakeup,
} from './missed-bill-notice';
import { withTx } from './pg-tx';
import {
  planSessionMeals,
  writeSessionMeals,
  type SessionDayChange,
  type SessionMealChoice,
  type SessionMealPlan,
} from './session-meals';
import { recalcLeaveAttendance, type SessionSlot } from './session-move-attendance';
import { clearClassEndKeepsInTx } from './session-waivers';
import type { AttendanceMark } from './waived-attended';

/**
 * 課堂批次的寫入（#2232）：改課堂＋寫 `schedule_changes` 流水，**同一筆交易**、id 用 `= any($2::uuid[])` 傳，
 * 不放進 URL。六支 `PATCH /sessions/batch-*` 共用。
 *
 * **為什麼走池**（`kb/wiki/architecture/pg-pool-writes.md` 規則 1）：
 * - 原本 `.update().in('id', 勾到的 id)` 把整串 id 放在 URL，~200 堂就 414（#1928）
 * - 勾到的 id 是使用者選的，不是範圍清單，embed 換不掉；分段送 URL 會失去原子性 —— 前幾段改了、
 *   後面失敗，已改的那幾堂沒有流水，重試時又被當成「已經改過」略過，紀錄永遠補不回來
 * - 原本「先改課堂、再寫流水、流水失敗就補償改回」也是兩步非交易；同一筆交易後不用補償
 *
 * 「哪幾堂可以改」照舊在交易外算（REST 查詢分段，`lib/in-chunks.ts`）；這裡只寫。每句帶 `org_id`（c1）。
 * 失敗丟例外（整筆回滾），呼叫端對成 HTTP：`23505`（同班同時段撞堂）→ 409，其他 → 500。
 */

/** 可以改的欄位與型別（白名單：欄名不吃外部字串） */
const CAST = {
  teacher_id: '::uuid',
  assignment_status: '::public.session_assignment_status',
  start_time: '::time',
  end_time: '::time',
  session_date: '::date',
  status: '::text',
} as const;
type SessionColumn = keyof typeof CAST;

/** 跟別人同時改同幾堂課、互相等，資料庫擋掉其中一邊（#3469）：整筆沒寫，重按就好 */
export const SESSIONS_BUSY = {
  error: '有人正在處理這幾堂課，請稍後再試',
  code: 'SESSIONS_BUSY',
};
export const isDeadlock = (err: unknown): boolean =>
  (err as { code?: unknown } | null)?.code === '40P01';

export interface SessionUpdate {
  readonly ids: readonly string[];
  readonly set: Partial<Record<SessionColumn, string | null>>;
}

export interface SessionBatchResult {
  readonly reverted: AttendanceMark[];
  /** 沒帶 `meals` 就是 null */
  readonly meals: SessionMealPlan | null;
  /** 排回來的課裡，開帳時沒算到的（#3697）；不是復課＝空 */
  readonly missedBills: MissedBill[];
  /** 恢復的補課，補的那堂開帳時沒算到（#3743） */
  readonly missedMakeups: MissedMakeup[];
}

/** 排回來的課裡開帳時沒算到的（#3697）。補課另外查（`missedByMakeups`）；有名單的只算名單上的人 */
async function missedInRestored(
  db: PoolClient,
  orgId: string,
  ids: readonly string[],
): Promise<MissedBill[]> {
  const { rows } = await db.query(
    `select s.id as "sessionId", s.attendee_ids as students from public.sessions s
      where s.org_id = $1::uuid and s.id = any($2::uuid[]) and s.makeup_for_session_id is null`,
    [orgId, ids],
  );
  const rosters = rows as Array<{ sessionId: string; students: string[] | null }>;
  return findMissedBills(
    db,
    { orgId, sessionIds: rosters.map((r) => r.sessionId), rosters },
    'back',
  );
}

/** 預覽：丟出來讓交易整筆退回，結果帶在身上 */
class PreviewRollback extends Error {
  constructor(readonly meals: SessionMealPlan) {
    super('preview');
  }
}

/**
 * 停課、調課、恢復上課的預覽（#3479）：真的改一次課、列出那天的餐，再整筆退回。
 * 跟實寫同一段 SQL，看到的就是按下去的結果；撞唯一鍵也會在這裡就丟出來。
 */
export async function previewSessionMeals(
  pool: Pool,
  orgId: string,
  p: {
    readonly updates: readonly SessionUpdate[];
    readonly today: string;
    readonly days: readonly SessionDayChange[];
  },
): Promise<SessionMealPlan> {
  try {
    return await withTx(pool, async (db) => {
      await updateSessions(db, orgId, p.updates);
      throw new PreviewRollback(
        await planSessionMeals(db, { orgId, today: p.today, changes: p.days }),
      );
    });
  } catch (err) {
    if (err instanceof PreviewRollback) return err.meals;
    throw err;
  }
}

async function updateSessions(
  db: PoolClient,
  orgId: string,
  updates: readonly SessionUpdate[],
): Promise<void> {
  for (const u of updates) {
    if (u.ids.length === 0) continue;
    const cols = Object.keys(u.set) as SessionColumn[];
    if (cols.length === 0 || cols.some((col) => !(col in CAST))) {
      throw new Error(`writeSessionBatch：不能改的欄位 ${cols.join(',')}`);
    }
    const sets = cols.map((col, i) => `${col} = $${i + 3}${CAST[col]}`).join(', ');
    await db.query(
      `update public.sessions set ${sets} where org_id = $1::uuid and id = any($2::uuid[])`,
      [orgId, [...u.ids], ...cols.map((col) => u.set[col] ?? null)],
    );
  }
}

export interface SessionBatch {
  /** 依序執行（改到別天要照順序搬，才不會中途撞到同班同時段的唯一鍵） */
  readonly updates: readonly SessionUpdate[];
  /** `schedule_changes` 的列（欄名同表）；不給就不寫 */
  readonly changes?: readonly Record<string, unknown>[];
  /** 有改日期／時間的堂帶改之前的時段，請假蓋到誰照新時段重算（#3238）；別的批次不給 */
  readonly moved?: { readonly recordedBy: string; readonly before: readonly SessionSlot[] };
  /** 這批是復課：這幾堂收班留下的 0 元紀錄、停課選的「不退」一起清（#3469）；別的批次不給 */
  readonly uncancelledBy?: { readonly userId: string; readonly userName: string | null };
  /** 停課、調課、恢復上課那天的餐照行政選的寫（#3479）；沒帶就不動餐 */
  readonly meals?: {
    readonly batchId: string;
    readonly today: string;
    readonly days: readonly SessionDayChange[];
    readonly choice: SessionMealChoice;
  };
}

export function writeSessionBatch(
  pool: Pool,
  orgId: string,
  p: SessionBatch,
): Promise<SessionBatchResult> {
  return withTx(pool, (db) => writeSessionBatchInTx(db, orgId, p));
}

/** 同上，放進呼叫端自己的交易（整班恢復，#3469） */
export async function writeSessionBatchInTx(
  db: PoolClient,
  orgId: string,
  p: SessionBatch,
): Promise<SessionBatchResult> {
  // 財務存決定時也照 id 順序鎖課（`saveDecisionsInTx`）：順序相同才不會互等
  if (p.uncancelledBy) {
    await db.query(
      `select 1 from public.sessions where org_id = $1::uuid and id = any($2::uuid[])
        order by id for no key update`,
      [orgId, p.updates.flatMap((u) => u.ids)],
    );
  }
  const missedBills = p.uncancelledBy
    ? await missedInRestored(
        db,
        orgId,
        p.updates.flatMap((u) => u.ids),
      )
    : [];
  await updateSessions(db, orgId, p.updates);
  const missedMakeups = p.uncancelledBy
    ? await missedByMakeups(db, { orgId, makeupIds: p.updates.flatMap((u) => u.ids) })
    : [];
  if (p.uncancelledBy) {
    const sessionIds = p.updates.flatMap((u) => u.ids);
    await clearClassEndKeepsInTx(db, { orgId, sessionIds, ...p.uncancelledBy });
    await clearKeepsInTx(db, {
      orgId,
      sessionIds,
      audit: { ...p.uncancelledBy, note: '那堂恢復上課' },
    });
  }
  const reverted = p.moved ? await recalcLeaveAttendance(db, { orgId, ...p.moved }) : [];
  const changes = p.changes ?? [];
  if (changes.length > 0) {
    const cols = [...new Set(changes.flatMap((row) => Object.keys(row)))];
    if (cols.some((col) => !/^[a-z_]+$/.test(col))) {
      throw new Error(`writeSessionBatch：流水欄名不合法 ${cols.join(',')}`);
    }
    const list = cols.join(', ');
    // 每列都帶 org_id（流水是每列寫進去的，不是從 $1 推）
    if (changes.some((row) => row['org_id'] !== orgId)) {
      throw new Error('writeSessionBatch：流水的 org_id 跟這次請求不同');
    }
    await db.query(
      `insert into public.schedule_changes (${list})
       select ${list} from json_populate_recordset(null::public.schedule_changes, $1::json)`,
      [JSON.stringify(changes)],
    );
  }
  if (!p.meals) return { reverted, meals: null, missedBills, missedMakeups };
  const { batchId, today, days, choice } = p.meals;
  const plan = await planSessionMeals(db, { orgId, today, changes: days });
  await writeSessionMeals(db, { orgId, batchId, plan, choice });
  return { reverted, meals: plan, missedBills, missedMakeups };
}
