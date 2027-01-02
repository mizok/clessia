import type { Pool, PoolClient } from 'pg';

import type { CampusScope } from './campus-scope';
import { withTx } from './pg-tx';
import {
  MEAL_TRIAL_SQL,
  planTrialMeals,
  writeSessionMeals,
  type SessionMealChoice,
  type SessionMealPlan,
  type TrialDay,
} from './session-meals';
import { isClassEnded } from './session-roster';
import { getCurrentTaipeiDateString } from './taipei-date';

/**
 * 安排試聽＝掛班、指定幾堂、開試聽單（擁有者 12-07「報名一律開單」提案第二段）。
 *
 * 一個交易：鎖申請 → 鎖班（要屬於申請的課程）→ 鎖那幾堂（要屬於那個班、沒取消、今天以後）
 * → 已有試聽單就作廢（改安排）→ 開一張試聽單（一筆 `trial` 明細）→ 寫 `trial_sessions` → 申請轉 `scheduled`。
 * 驗證全排在第一個寫入之前，不符就回 outcome、什麼都沒寫。
 *
 * 班與堂用 `FOR SHARE`（計畫席 12-08）：classes 沒有 (id, course_id) 的 UNIQUE 掛不了複合 FK，
 * 交易中途被改掉（班換課程、堂被取消或搬班）就會寫出不一致的試聽。
 *
 * **試聽單作廢的例外**（計畫席 12-08，billing-rules）：作廢一般要 `manage_finance`；試聽單是安排試聽
 * 自己開的，**沒收過任何一筆錢**時跟著 `manage_students` 作廢（改安排、取消、退回待處理）。
 * 收過錢（有任何收款紀錄，含已退款）就是財務的事 → `paid`，到帳單頁處理。
 *
 * **那天的便當**（#3765，規則見 meal-rules.md）：試聽拿掉或改日期，那一校那天沒有他的課了就列給行政選，
 * 跟停課同一份清單與寫入（`session-meals.ts`）。有便當沒選、或跟他看到的不一樣，丟 `MealsChangedError`、整筆不動。
 */

/** 那天的便當怎麼處理 */
interface TrialMealInput {
  /** 只列便當：照做一次再整筆退回，看到的就是按下去的結果 */
  readonly preview?: boolean;
  /** 這次異動的批號，記在取消的便當上 */
  readonly batchId?: string;
  readonly mealChoice?: SessionMealChoice;
}

export interface ScheduleTrialInput extends TrialMealInput {
  readonly orgId: string;
  readonly userId: string;
  readonly requestId: string;
  readonly scope: CampusScope;
  readonly classId: string;
  readonly sessionIds: readonly string[];
  /** 試聽費；0 = 免費試聽（試聽單照開，淨額 0 就是繳清） */
  readonly fee: number;
  /** 開帳日（台北今天）；也是「今天以後的堂」的今天 */
  readonly today: string;
}

export interface TrialSessionRow {
  readonly id: string;
  readonly date: string;
  readonly startTime: string;
  readonly endTime: string;
}

export type ScheduleTrialOutcome =
  | { readonly status: 'not-found' }
  /** 已完成或已取消的申請不能再安排 */
  | { readonly status: 'not-schedulable' }
  /** 班不存在、或不屬於申請的那門課 */
  | { readonly status: 'class-mismatch' }
  /** 班的結束日過了（#3367） */
  | { readonly status: 'class-ended'; readonly endDate: string }
  /** 班級自己停用（#3487） */
  | { readonly status: 'class-inactive' }
  /** 有堂不屬於那個班、已取消、或已經過了 */
  | { readonly status: 'session-mismatch' }
  /** 有堂落在他這班的上課期間內：那堂的學費已經算了，不再收試聽費（#3641） */
  | { readonly status: 'already-in-class' }
  /** 改安排時，舊的試聽單收過錢 */
  | { readonly status: 'paid' }
  | {
      readonly status: 'done';
      readonly className: string;
      readonly sessions: readonly TrialSessionRow[];
      readonly invoiceId: string;
      readonly invoiceNo: string | null;
      readonly amount: number;
      readonly dueDate: string;
      /** 改安排時作廢的舊試聽單 */
      readonly voidedInvoiceId: string | null;
      /** 改安排：他已經報名原本那班，學費沒收的那堂要不要改請人看（#3489） */
      readonly enrolled: boolean;
      readonly meals: SessionMealPlan;
    };

export type UnscheduleTrialOutcome =
  | { readonly status: 'not-found' }
  | { readonly status: 'paid' }
  | {
      readonly status: 'done';
      readonly previousStatus: string;
      readonly voidedInvoiceId: string | null;
      /** 他已經報名試聽那班（#3489） */
      readonly enrolled: boolean;
      readonly meals: SessionMealPlan;
    };

const VOID_REASON = '試聽取消';

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 2026-12-09 → 12/9 */
const md = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

/** 試聽單明細的備註：「試聽 2 堂 · 國一數學 A 班 · 12/9、12/11」 */
export function trialItemNote(className: string, dates: readonly string[]): string {
  return `試聽 ${dates.length} 堂 · ${className} · ${dates.map(md).join('、')}`;
}

interface LockedRequest {
  status: string;
  course_id: string;
  student_id: string;
  class_id: string | null;
  invoice_id: string | null;
  campus_id: string;
}

async function lockRequest(
  db: PoolClient,
  orgId: string,
  requestId: string,
  scope: CampusScope,
): Promise<LockedRequest | null> {
  const { rows } = await db.query<LockedRequest>(
    `SELECT tr.status::text, tr.course_id, tr.student_id, tr.class_id, tr.invoice_id, co.campus_id
       FROM trial_requests tr JOIN courses co ON co.id = tr.course_id
      WHERE tr.id = $1 AND tr.org_id = $2
        FOR UPDATE OF tr`,
    [requestId, orgId],
  );
  const req = rows[0];
  // 範圍外跟不存在一樣（c1；分校看課程的 campus_id，同 parent-requests 列表）
  if (!req || (scope !== null && !scope.includes(req.campus_id))) return null;
  return req;
}

/** 試聽單有沒有收過錢（任何一筆收款紀錄，含退款）；先鎖住單，免得驗完到作廢之間有人入帳 */
async function invoicePaid(db: PoolClient, orgId: string, invoiceId: string): Promise<boolean> {
  await db.query('SELECT 1 FROM invoices WHERE id = $1 AND org_id = $2 FOR UPDATE', [
    invoiceId,
    orgId,
  ]);
  const { rows } = await db.query<{ n: string }>(
    'SELECT count(*) n FROM payment_records WHERE invoice_id = $1 AND org_id = $2',
    [invoiceId, orgId],
  );
  return Number(rows[0]?.n ?? 0) > 0;
}

/**
 * 排好的試聽要拿掉時，他是不是已經報名那班（月繳、期繳）：帳單沒收試聽那堂，系統不自動改帳，提示人去看（#3489）。
 * 堂數制不看：扣幾堂照紀錄即時算，沒有開好的金額要改
 */
async function enrolledInTrialClass(
  db: PoolClient,
  orgId: string,
  req: LockedRequest,
): Promise<boolean> {
  if (req.status !== 'scheduled' || !req.class_id) return false;
  const { rows } = await db.query(
    `SELECT 1 FROM enrollments
      WHERE org_id = $1 AND student_id = $2 AND class_id = $3
        AND status IN ('active', 'pending_payment', 'suspended')
        AND billing_mode IN ('monthly', 'period')
      LIMIT 1`,
    [orgId, req.student_id, req.class_id],
  );
  return rows.length > 0;
}

async function voidTrialInvoice(
  db: PoolClient,
  orgId: string,
  userId: string,
  invoiceId: string,
  requestId: string,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE invoices SET voided_at = now(), voided_by = $3, void_reason = $4
      WHERE id = $1 AND org_id = $2 AND voided_at IS NULL`,
    [invoiceId, orgId, userId, VOID_REASON],
  );
  // c1：trial_sessions 沒有 org_id，經申請的 org 收 —— 不只靠 lockRequest 那一道（#2880 二讀 T13）
  await db.query(
    `DELETE FROM trial_sessions ts USING trial_requests tr
      WHERE ts.trial_request_id = tr.id AND tr.id = $1 AND tr.org_id = $2`,
    [requestId, orgId],
  );
  return (rowCount ?? 0) > 0;
}

/** 他這筆試聽現在排在哪幾天；已經停課的不算（停課那時就問過了） */
async function trialDays(
  db: PoolClient,
  orgId: string,
  requestId: string,
): Promise<readonly TrialDay[]> {
  const { rows } = await db.query<TrialDay & Record<string, unknown>>(
    `SELECT tr.student_id, s.session_date::text AS date, c.campus_id, s.class_id
       FROM trial_requests tr
       JOIN trial_sessions ts ON ts.trial_request_id = tr.id
       JOIN sessions s ON s.id = ts.session_id AND s.org_id = tr.org_id AND s.status <> 'cancelled'
       JOIN classes c ON c.id = s.class_id
      WHERE tr.id = $1 AND tr.org_id = $2 AND ${MEAL_TRIAL_SQL}`,
    [requestId, orgId],
  );
  return rows;
}

async function settleMeals(
  db: PoolClient,
  input: TrialMealInput & { readonly orgId: string; readonly requestId: string },
  before: readonly TrialDay[],
): Promise<SessionMealPlan> {
  const { orgId } = input;
  const plan = await planTrialMeals(db, {
    orgId,
    today: getCurrentTaipeiDateString(),
    before,
    after: await trialDays(db, orgId, input.requestId),
  });
  if (!input.preview) {
    await writeSessionMeals(db, {
      orgId,
      batchId: input.batchId ?? crypto.randomUUID(),
      plan,
      choice: input.mealChoice ?? { cancel: [], keep: [], restore: [], drop: [] },
    });
  }
  return plan;
}

class PreviewRollback<T> extends Error {
  constructor(readonly outcome: T) {
    super('preview');
  }
}

/** 預覽照做一次再整筆退回 */
async function inTx<T>(
  pool: Pool,
  preview: boolean | undefined,
  fn: (db: PoolClient) => Promise<T>,
): Promise<T> {
  try {
    return await withTx(pool, async (db) => {
      const outcome = await fn(db);
      if (preview) throw new PreviewRollback(outcome);
      return outcome;
    });
  } catch (err) {
    if (err instanceof PreviewRollback) return err.outcome as T;
    throw err;
  }
}

export async function scheduleTrial(
  pool: Pool,
  input: ScheduleTrialInput,
): Promise<ScheduleTrialOutcome> {
  const { orgId } = input;
  return inTx(pool, input.preview, async (db): Promise<ScheduleTrialOutcome> => {
    const req = await lockRequest(db, orgId, input.requestId, input.scope);
    if (!req) return { status: 'not-found' };
    if (req.status !== 'pending' && req.status !== 'scheduled') {
      return { status: 'not-schedulable' };
    }

    const { rows: classes } = await db.query<{
      name: string;
      course_id: string;
      end_date: string | null;
      is_active: boolean;
    }>(
      'SELECT name, course_id, end_date::text, is_active FROM classes WHERE id = $1 AND org_id = $2 FOR SHARE',
      [input.classId, orgId],
    );
    const cls = classes[0];
    if (!cls || cls.course_id !== req.course_id) return { status: 'class-mismatch' };
    if (cls.end_date && isClassEnded(cls.end_date, input.today)) {
      return { status: 'class-ended', endDate: cls.end_date };
    }
    if (!cls.is_active) return { status: 'class-inactive' };

    const ids = [...new Set(input.sessionIds)];
    const { rows: sessions } = await db.query<{
      id: string;
      date: string;
      start_time: string;
      end_time: string;
    }>(
      `SELECT id, session_date::text AS date, start_time::text, end_time::text
         FROM sessions
        WHERE id = ANY($1::uuid[]) AND org_id = $2 AND class_id = $3
          AND status <> 'cancelled' AND session_date >= $4::date
        ORDER BY session_date, start_time
          FOR SHARE`,
      [ids, orgId, input.classId, input.today],
    );
    if (ids.length === 0 || sessions.length !== ids.length) return { status: 'session-mismatch' };

    const { rows: own } = await db.query(
      `SELECT 1 FROM enrollments e, unnest($4::date[]) AS d
        WHERE e.org_id = $1 AND e.student_id = $2 AND e.class_id = $3
          AND e.status IN ('active', 'pending_payment', 'suspended')
          AND d >= e.effective_from AND (e.effective_to IS NULL OR d <= e.effective_to)
        LIMIT 1`,
      [orgId, req.student_id, input.classId, sessions.map((s) => s.date)],
    );
    if (own.length > 0) return { status: 'already-in-class' };

    // 改安排：舊單收過錢就停（還沒寫任何東西）
    if (req.invoice_id && (await invoicePaid(db, orgId, req.invoice_id))) {
      return { status: 'paid' };
    }

    const before = await trialDays(db, orgId, input.requestId);
    let voidedInvoiceId: string | null = null;
    if (req.invoice_id) {
      const voided = await voidTrialInvoice(
        db,
        orgId,
        input.userId,
        req.invoice_id,
        input.requestId,
      );
      if (voided) voidedInvoiceId = req.invoice_id;
    }

    const { rows: orgs } = await db.query<{ invoice_due_days: number | null }>(
      'SELECT invoice_due_days FROM organizations WHERE id = $1',
      [orgId],
    );
    const dueDate = addDays(input.today, Number(orgs[0]?.invoice_due_days ?? 14));
    const { rows: invs } = await db.query<{ id: string; invoice_no: string | null }>(
      // 試聽單的分校＝試聽那班的分校（#3298）
      `INSERT INTO invoices (org_id, student_id, issued_at, due_date, created_by, campus_id)
       VALUES ($1, $2, $3, $4, $5, (SELECT campus_id FROM classes WHERE id = $6 AND org_id = $1))
       RETURNING id, invoice_no`,
      [orgId, req.student_id, input.today, dueDate, input.userId, input.classId],
    );
    const invoice = invs[0]!;
    await db.query(
      `INSERT INTO invoice_items (invoice_id, type, amount, note) VALUES ($1, 'trial', $2, $3)`,
      [
        invoice.id,
        input.fee,
        trialItemNote(
          cls.name,
          sessions.map((s) => s.date),
        ),
      ],
    );
    await db.query(
      `INSERT INTO trial_sessions (trial_request_id, session_id)
       SELECT $1, unnest($2::uuid[])`,
      [input.requestId, sessions.map((s) => s.id)],
    );
    await db.query(
      `UPDATE trial_requests SET status = 'scheduled', class_id = $3, invoice_id = $4
        WHERE id = $1 AND org_id = $2`,
      [input.requestId, orgId, input.classId, invoice.id],
    );

    return {
      status: 'done',
      className: cls.name,
      sessions: sessions.map((s) => ({
        id: s.id,
        date: s.date,
        startTime: s.start_time.slice(0, 5),
        endTime: s.end_time.slice(0, 5),
      })),
      invoiceId: invoice.id,
      invoiceNo: invoice.invoice_no,
      amount: input.fee,
      dueDate,
      voidedInvoiceId,
      enrolled: await enrolledInTrialClass(db, orgId, req),
      meals: await settleMeals(db, input, before),
    };
  });
}

/**
 * 取消、退回待處理：作廢試聽單＋清掉試聽的堂，同一個交易（計畫席 12-08）。
 * 退回待處理連班與單一起清（回到還沒安排）；取消留著班與作廢的單當紀錄。
 */
export async function unscheduleTrial(
  pool: Pool,
  input: TrialMealInput & {
    readonly orgId: string;
    readonly userId: string;
    readonly requestId: string;
    readonly scope: CampusScope;
    readonly status: 'pending' | 'cancelled';
  },
): Promise<UnscheduleTrialOutcome> {
  const { orgId } = input;
  return inTx(pool, input.preview, async (db): Promise<UnscheduleTrialOutcome> => {
    const req = await lockRequest(db, orgId, input.requestId, input.scope);
    if (!req) return { status: 'not-found' };
    if (req.invoice_id && (await invoicePaid(db, orgId, req.invoice_id))) {
      return { status: 'paid' };
    }
    const before = await trialDays(db, orgId, input.requestId);
    let voidedInvoiceId: string | null = null;
    if (req.invoice_id) {
      const voided = await voidTrialInvoice(
        db,
        orgId,
        input.userId,
        req.invoice_id,
        input.requestId,
      );
      if (voided) voidedInvoiceId = req.invoice_id;
    }
    await db.query(
      input.status === 'pending'
        ? // 退回待處理留著班：班是申請時家長選的（擁有者 12-08），不是安排的產物
          `UPDATE trial_requests SET status = 'pending', invoice_id = NULL
            WHERE id = $1 AND org_id = $2`
        : `UPDATE trial_requests SET status = 'cancelled' WHERE id = $1 AND org_id = $2`,
      [input.requestId, orgId],
    );
    return {
      status: 'done',
      previousStatus: req.status,
      voidedInvoiceId,
      enrolled: await enrolledInTrialClass(db, orgId, req),
      meals: await settleMeals(db, input, before),
    };
  });
}
