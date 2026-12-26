import type { Pool, PoolClient } from 'pg';

import type { CampusScope } from './campus-scope';
import { withTx } from './pg-tx';
import { currentEnrollmentSql, isPastClassEnd } from './session-roster';
import { getCurrentTaipeiDateString } from './taipei-date';

/**
 * 班級名額：鎖班 → 數名額 → 寫報名，在**同一個交易**裡（#1726 Q9，計畫席 10-21 代裁）。
 *
 * 原本直接報名三條路（`POST /api/enrollments`、`/batch`、`/copy-from-class`）是先用
 * supabase-js 數名額、再另一個請求 insert —— 兩個人同時搶最後一位，兩個都數到「還有一位」。
 * 核准家長的報名申請（#1726）也要搶同一批位子，所以四條路**共用這一支**：
 * `FOR UPDATE` 鎖住班級那一列，別的交易要數名額得等這把鎖到 COMMIT／ROLLBACK。
 *
 * 佔名額 = 目前在班（`session-roster` 的 `currentEnrollmentSql`：在籍／待繳費且結束日還沒過，#3360），
 * 跟 `child-db`、`catalog-class` 同一個定義。規則見 `kb/wiki/architecture/pg-pool-writes.md`。
 */

export type SeatCheck =
  | { readonly status: 'not-found' }
  /** 結束日過了（#3367），或開始日晚於結束日（#3392）；哪一種由 `classEndedError` 講。帶 campusId：呼叫端先判分校範圍，範圍外仍是找不到 */
  | { readonly status: 'class-ended'; readonly campusId: string; readonly endDate: string }
  /** 班級自己停用（#3487） */
  | { readonly status: 'class-inactive'; readonly campusId: string }
  | {
      readonly status: 'over-quota';
      readonly campusId: string;
      readonly quota: number;
      readonly currentActive: number;
      readonly adding: number;
    }
  | { readonly status: 'ok'; readonly campusId: string };

/**
 * 在呼叫端的交易裡鎖班、看班結束或停用了沒、數名額。**必須在 `withTx` 裡呼叫** —— 鎖到交易結束才放，
 * 呼叫端要在同一個交易裡 insert，名額判斷才算數。
 *
 * `adding` = 這批學生裡還沒佔這班名額的人數（已在班上的不重複算），同 `checkEnrollmentPreconditions` 原本的算法。
 */
export async function lockClassSeats(
  db: PoolClient,
  input: {
    readonly orgId: string;
    readonly classId: string;
    readonly studentIds: readonly string[];
    readonly effectiveFrom: string;
  },
): Promise<SeatCheck> {
  const ids = [...new Set(input.studentIds)];
  const { rows: found } = await db.query<{
    max_students: number | null;
    campus_id: string;
    end_date: string | null;
    is_active: boolean;
  }>(
    'SELECT max_students, campus_id, end_date::text, is_active FROM classes WHERE id = $1 AND org_id = $2 FOR UPDATE',
    [input.classId, input.orgId],
  );
  const cls = found[0];
  if (!cls) return { status: 'not-found' };
  if (isPastClassEnd(cls.end_date, input.effectiveFrom, getCurrentTaipeiDateString())) {
    return { status: 'class-ended', campusId: cls.campus_id, endDate: cls.end_date };
  }
  if (!cls.is_active) return { status: 'class-inactive', campusId: cls.campus_id };

  const { rows: counted } = await db.query<{ taken: string; already: string }>(
    `SELECT count(*) AS taken,
            count(*) FILTER (WHERE student_id = ANY($3::uuid[])) AS already
       FROM enrollments
      WHERE class_id = $1 AND org_id = $2 AND ${currentEnrollmentSql('enrollments', '$4::date')}`,
    [input.classId, input.orgId, ids, getCurrentTaipeiDateString()],
  );
  const currentActive = Number(counted[0]?.taken ?? 0);
  const adding = ids.length - Number(counted[0]?.already ?? 0);

  if (cls.max_students !== null && currentActive + adding > cls.max_students) {
    return {
      status: 'over-quota',
      campusId: cls.campus_id,
      quota: cls.max_students,
      currentActive,
      adding,
    };
  }
  return { status: 'ok', campusId: cls.campus_id };
}

export interface NewEnrollment {
  readonly studentId: string;
  readonly status: 'active' | 'pending_payment';
  readonly effectiveFrom: string;
  readonly effectiveTo?: string | null;
  readonly billingMode?: string | null;
  readonly feeTemplateId?: string | null;
  readonly agreedAmount?: number | null;
  readonly adjustmentNote?: string | null;
  readonly notes?: string | null;
  readonly createdBy: string;
}

/**
 * 在呼叫端的交易裡寫報名，一句寫完。已在班上（`enrollments_active_class_student_unique`）的跳過、
 * 不丟例外 —— 23505 會讓整個交易中止，批次裡一個重複就會拖垮其餘的人。
 * 回傳實際寫入的列；呼叫端拿 `studentId` 對回哪些人被跳過。
 */
export async function insertEnrollments(
  db: PoolClient,
  input: {
    readonly orgId: string;
    readonly classId: string;
    readonly rows: readonly NewEnrollment[];
  },
): Promise<Array<{ id: string; studentId: string }>> {
  if (input.rows.length === 0) return [];
  const payload = input.rows.map((r) => ({
    student_id: r.studentId,
    status: r.status,
    effective_from: r.effectiveFrom,
    effective_to: r.effectiveTo ?? null,
    billing_mode: r.billingMode ?? null,
    fee_template_id: r.feeTemplateId ?? null,
    agreed_amount: r.agreedAmount ?? null,
    adjustment_note: r.adjustmentNote ?? null,
    notes: r.notes ?? null,
    created_by: r.createdBy,
  }));
  const { rows } = await db.query<{ id: string; student_id: string }>(
    `INSERT INTO enrollments (org_id, class_id, student_id, status, effective_from, effective_to,
                              billing_mode, fee_template_id, agreed_amount, adjustment_note, notes, created_by)
     SELECT $1, $2, r.student_id, r.status, r.effective_from, r.effective_to,
            r.billing_mode, r.fee_template_id, r.agreed_amount, r.adjustment_note, r.notes, r.created_by
       FROM jsonb_to_recordset($3::jsonb) AS r(
              student_id uuid, status public.enrollment_status, effective_from date, effective_to date,
              billing_mode public.billing_mode, fee_template_id uuid, agreed_amount numeric,
              adjustment_note text, notes text, created_by text)
     ON CONFLICT (class_id, student_id) WHERE status NOT IN ('withdrawal', 'void') DO NOTHING
     RETURNING id, student_id`,
    [input.orgId, input.classId, JSON.stringify(payload)],
  );
  return rows.map((r) => ({ id: r.id, studentId: r.student_id }));
}

export type EnrollOutcome =
  | Exclude<SeatCheck, { status: 'ok' }>
  | { readonly status: 'done'; readonly inserted: Array<{ id: string; studentId: string }> };

/**
 * 直接報名三條路用的：一個交易裡鎖班、數名額、寫報名。
 * 名額不夠整批不寫（同原本的行為：先數、超過就 400，一個都不加）。
 *
 * `scope`（#2443）：班在範圍外**跟不存在一樣**（`not-found`、什麼都不寫），同核准路徑
 * `enrollment-approve.ts`。先判範圍再判名額 —— 範圍外的班不回名額數字。
 */
export async function enrollWithSeatLock(
  pool: Pool,
  input: {
    readonly orgId: string;
    readonly classId: string;
    readonly rows: readonly NewEnrollment[];
    readonly scope: CampusScope;
  },
): Promise<EnrollOutcome> {
  return withTx(pool, async (db) => {
    const seats = await lockClassSeats(db, {
      orgId: input.orgId,
      classId: input.classId,
      studentIds: input.rows.map((r) => r.studentId),
      // 一筆晚於班級結束日就整批不寫（同名額：整批一起判）
      effectiveFrom: input.rows
        .map((r) => r.effectiveFrom)
        .sort()
        .at(-1)!,
    });
    if (seats.status === 'not-found') return seats;
    if (input.scope !== null && !input.scope.includes(seats.campusId)) {
      return { status: 'not-found' } as const;
    }
    if (seats.status !== 'ok') return seats;
    return { status: 'done', inserted: await insertEnrollments(db, input) } as const;
  });
}
