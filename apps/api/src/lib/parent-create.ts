import type { Pool, PoolClient } from 'pg';

import type { CampusScope } from './campus-scope';
import { lockClassSeats } from './class-seats';
import {
  batchTerms,
  enrollWithFirstInvoice,
  type FirstInvoiceOutcome,
} from './enrollment-first-invoice';
import { withTx } from './pg-tx';
import { isClassEnded } from './session-roster';
import { getCurrentTaipeiDateString } from './taipei-date';

/**
 * 建家長的寫入段（#2899）：家長列、parent 角色、（選填）新學生、關聯、（選填）新學生的報名＋第一張或試聽申請，
 * **一個交易**。「新增家長」（新帳號）與「把教職員設為家長」（#1844）共用。
 *
 * 公開申請一鍵轉入：報名類帶 `enroll`（申請指到的班＋整批同款方案，照方案價，同 #2870／#2849），
 * 試聽類帶 `trial`（建一筆 pending 的 trial_requests，requested_by＝這位家長，之後走「安排試聽」）。
 */

/** 與學生的關係：存進 `parent_student_relations.relation`，跟既有資料同一組字 */
export const PARENT_RELATIONS = ['父', '母', '其他'] as const;
export type ParentRelation = (typeof PARENT_RELATIONS)[number];

export interface NewStudentInput {
  readonly name: string;
  readonly grade: string;
  /** 不屬於本機構的學校當作沒填 */
  readonly schoolId?: string | null;
}

export interface NewStudentEnroll {
  readonly classId: string;
  readonly billingMode: 'monthly' | 'period' | 'session_pack';
  readonly feeTemplateId: string;
  readonly sessionCount?: number;
  /** 不收費的原因（#3592）；不給＝照方案價 */
  readonly freeReason?: string;
}

export interface NewStudentTrial {
  readonly courseId: string;
  readonly classId?: string | null;
  readonly preferredTimes?: string | null;
  readonly note?: string | null;
}

export interface ParentRowsInput {
  readonly orgId: string;
  /** 家長的帳號（ba_user.id） */
  readonly userId: string;
  /** 操作的人（報名、帳單的 created_by）；有 `enroll` 才用到 */
  readonly actorId?: string;
  /** 操作的人有沒有 `manage_finance`；`enroll` 不收費才用到 */
  readonly canSetPrice?: boolean;
  readonly name: string;
  readonly notes: string | null;
  readonly studentIds: readonly string[];
  readonly relation?: ParentRelation | null;
  readonly newStudent?: NewStudentInput | null;
  /**
   * 同名名單裡選了「就是這位」（#3762）：不建新學生，`newStudent` 不用；報名、試聽做在這位身上。
   * 呼叫端要先驗過（同機構、看得到、在名單裡）
   */
  readonly existingStudentId?: string | null;
  readonly enroll?: NewStudentEnroll | null;
  readonly trial?: NewStudentTrial | null;
  readonly scope: CampusScope;
  /** 台北今天：報名生效起＝開帳日；有 `enroll` 才用到 */
  readonly today?: string;
}

export type EnrollFailure =
  | { readonly status: 'class-not-found' }
  | { readonly status: 'class-ended'; readonly endDate: string }
  | { readonly status: 'class-inactive' }
  | {
      readonly status: 'over-quota';
      readonly quota: number;
      readonly currentActive: number;
      readonly adding: number;
    }
  | Exclude<FirstInvoiceOutcome, { status: 'done' }>;

export type ParentRowsOutcome =
  | {
      readonly status: 'done';
      readonly parent: Record<string, unknown>;
      readonly newStudentId: string | null;
      readonly invoice: { readonly invoiceNo: string | null; readonly amount: number } | null;
      readonly trialRequestId: string | null;
      /** 選了既有的學生、他已經在那班（#3762）：不重複報名、不重複開帳單 */
      readonly alreadyEnrolled: boolean;
    }
  | { readonly status: 'course-not-found' }
  | EnrollFailure;

/** 不是 done → 丟這個讓 `withTx` 回滾，外面再轉回 outcome */
export class ParentRowsAbort extends Error {
  constructor(readonly outcome: Exclude<ParentRowsOutcome, { status: 'done' }>) {
    super(outcome.status);
  }
}

async function insertStudent(db: PoolClient, orgId: string, s: NewStudentInput): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO students (org_id, name, grade, school_id, is_active)
     VALUES ($1, $2, $3, (SELECT id FROM schools WHERE id = $4 AND org_id = $1), true)
     RETURNING id`,
    [orgId, s.name, s.grade, s.schoolId ?? null],
  );
  return rows[0]!.id;
}

/** 鎖班、範圍、名額 → 共用開單段（照方案價或不收費，同批次）。範圍外跟不存在一樣（c1） */
async function enrollStudent(
  db: PoolClient,
  input: ParentRowsInput,
  enroll: NewStudentEnroll,
  studentId: string,
): Promise<EnrollFailure | { status: 'done'; invoiceNo: string | null; amount: number }> {
  const terms = batchTerms({
    freeReason: enroll.freeReason,
    canSetPrice: input.canSetPrice,
  });
  if (terms.status !== 'ok') return terms;
  const seats = await lockClassSeats(db, {
    orgId: input.orgId,
    classId: enroll.classId,
    studentIds: [studentId],
    effectiveFrom: input.today!,
  });
  if (seats.status === 'not-found') return { status: 'class-not-found' };
  if (input.scope !== null && !input.scope.includes(seats.campusId)) {
    return { status: 'class-not-found' };
  }
  if (seats.status === 'class-ended') return { status: 'class-ended', endDate: seats.endDate };
  if (seats.status === 'class-inactive') return { status: 'class-inactive' };
  if (seats.status === 'over-quota') {
    const { quota, currentActive, adding } = seats;
    return { status: 'over-quota', quota, currentActive, adding };
  }
  const r = await enrollWithFirstInvoice(db, {
    orgId: input.orgId,
    userId: input.actorId!,
    studentId,
    classId: enroll.classId,
    billingMode: enroll.billingMode,
    feeTemplateId: enroll.feeTemplateId,
    agreedAmount: terms.agreedAmount,
    adjustmentNote: terms.adjustmentNote,
    effectiveFrom: input.today!,
    effectiveTo: null,
    amount: null,
    amountNote: null,
    issuedAt: input.today!,
    dueDate: null,
    sessionCount: enroll.sessionCount ?? null,
    notes: null,
    canSetPrice: terms.canSetPrice,
  });
  return r.status === 'done' ? { status: 'done', invoiceNo: r.invoiceNo, amount: r.amount } : r;
}

/** 既有學生已經在那班（跟報名的唯一條件同一組：退班、作廢的不算） */
async function alreadyInClass(
  db: Pick<PoolClient, 'query'>,
  orgId: string,
  studentId: string,
  classId: string,
): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM enrollments
      WHERE org_id = $1 AND student_id = $2 AND class_id = $3 AND status NOT IN ('withdrawal', 'void')`,
    [orgId, studentId, classId],
  );
  return rows.length > 0;
}

/**
 * 報名試跑（建帳號之前）：新學生＋報名＋第一張在交易裡跑一次再整個回滾（單號是計數表，回滾不跳號）。
 * 家長帳號建了收不回（`removeUser` 在本專案必定 403，見 `lib/orphan-auth-user.ts`），所以名額、方案、
 * 期、0 元、班在範圍外都要在建帳號前擋
 */
export async function dryRunNewStudentEnroll(
  pool: Pool,
  input: ParentRowsInput,
): Promise<EnrollFailure | { status: 'ok' }> {
  const existing = input.existingStudentId ?? null;
  if (existing && (await alreadyInClass(pool, input.orgId, existing, input.enroll!.classId)))
    return { status: 'ok' };
  try {
    await withTx(pool, async (db) => {
      const id = existing ?? (await insertStudent(db, input.orgId, input.newStudent!));
      // 不管成不成都丟出去：丟例外才會回滾
      throw new DryRunResult(await enrollStudent(db, input, input.enroll!, id));
    });
  } catch (err) {
    if (!(err instanceof DryRunResult)) throw err;
    return err.result.status === 'done' ? { status: 'ok' } : err.result;
  }
  return { status: 'ok' };
}

class DryRunResult extends Error {
  constructor(readonly result: Awaited<ReturnType<typeof enrollStudent>>) {
    super('dry-run');
  }
}

/** 在呼叫端的交易裡寫；不是 done 時呼叫端要丟 `ParentRowsAbort` 回滾 */
export async function writeParentRows(
  db: PoolClient,
  input: ParentRowsInput,
): Promise<ParentRowsOutcome> {
  const { rows } = await db.query<Record<string, unknown>>(
    `INSERT INTO parents (user_id, org_id, name, notes, status)
     VALUES ($1, $2, $3, $4, 'active') RETURNING *`,
    [input.userId, input.orgId, input.name, input.notes],
  );
  const parent = rows[0]!;
  await db.query(
    `INSERT INTO user_roles (user_id, role, permissions) VALUES ($1, 'parent', '[]'::jsonb)
     ON CONFLICT (user_id, role) DO NOTHING`,
    [input.userId],
  );
  const newStudentId =
    input.existingStudentId ??
    (input.newStudent ? await insertStudent(db, input.orgId, input.newStudent) : null);
  const studentIds = [...new Set([...input.studentIds, ...(newStudentId ? [newStudentId] : [])])];
  if (studentIds.length > 0) {
    await db.query(
      `INSERT INTO parent_student_relations (parent_id, student_id, is_primary, relation)
       SELECT $1, unnest($2::uuid[]), false, $3`,
      [parent['id'], studentIds, input.relation ?? null],
    );
  }

  let invoice: { invoiceNo: string | null; amount: number } | null = null;
  const alreadyEnrolled =
    !!input.existingStudentId &&
    !!input.enroll &&
    (await alreadyInClass(db, input.orgId, input.existingStudentId, input.enroll.classId));
  if (newStudentId && input.enroll && !alreadyEnrolled) {
    const r = await enrollStudent(db, input, input.enroll, newStudentId);
    if (r.status !== 'done') return r;
    invoice = { invoiceNo: r.invoiceNo, amount: r.amount };
  }

  let trialRequestId: string | null = null;
  if (newStudentId && input.trial) {
    const t = input.trial;
    // 已結束（#3367）或停用（#3487）的班不排試聽。鎖住，免得驗完到寫入之間被改
    const { rows: cls } = await db.query<{ end_date: string | null; is_active: boolean }>(
      `SELECT end_date::text, is_active FROM classes
        WHERE id = $1 AND course_id = $2 AND org_id = $3 FOR SHARE`,
      [t.classId ?? null, t.courseId, input.orgId],
    );
    const endDate = cls[0]?.end_date;
    if (endDate && isClassEnded(endDate, getCurrentTaipeiDateString())) {
      return { status: 'class-ended', endDate };
    }
    if (cls[0] && !cls[0].is_active) return { status: 'class-inactive' };
    const { rows: tr } = await db.query<{ id: string }>(
      `INSERT INTO trial_requests (org_id, student_id, course_id, class_id, preferred_times, note, requested_by)
       SELECT $1, $2, c.id, (SELECT id FROM classes WHERE id = $4 AND course_id = c.id), $5, $6, $7
         FROM courses c WHERE c.id = $3 AND c.org_id = $1
       RETURNING id`,
      [
        input.orgId,
        newStudentId,
        t.courseId,
        t.classId ?? null,
        t.preferredTimes ?? null,
        t.note ?? null,
        input.userId,
      ],
    );
    if (!tr[0]) return { status: 'course-not-found' };
    trialRequestId = tr[0].id;
  }

  return { status: 'done', parent, newStudentId, invoice, trialRequestId, alreadyEnrolled };
}
