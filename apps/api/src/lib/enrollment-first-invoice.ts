import type { Pool, PoolClient } from 'pg';

import type { CampusScope } from './campus-scope';
import { insertEnrollments, lockClassSeats } from './class-seats';
import { classDays } from './class-days';
import {
  billableCounts,
  billableSessions,
  billedSessionsOf,
  billedTotalOf,
  othersInClass,
  payableSessions,
  unscheduledFrom,
  type PayableEnrollment,
} from './period-sessions';
import { withTx } from './pg-tx';
import { monthRange, prorate, type DateRange, type ProrationBasis } from './proration';

/**
 * 建 `pending_payment` 報名＋開第一期帳單 —— 「家長申請核准」與「直接報名＋建立繳費單」（#2296 SD9）
 * **共用這一段**。錢只能有一份算法：兩份「首期怎麼算」只要一邊改了選期規則，同一個學生同一班
 * 同一天從兩個入口進來就會收不一樣的錢。
 *
 * 必須在呼叫端的 `withTx` 裡、**鎖班與範圍／名額檢查之後**呼叫。驗證全排在第一個 INSERT 之前，
 * 不符就回 outcome、什麼都沒寫；寫入後丟例外由 `withTx` 整筆回滾。
 *
 * 首期看「報名開始日與開課日取晚的」那天（開課前先收新生的，算在開課那期，#3529）：月繳 = 那個月；
 * 期繳 = 涵蓋那天的繳費期；堂數制不按比例。按堂的機構，那期已經沒有他要付的課，就算在下一堂課那期（#3531）。
 * 金額 = `agreedAmount ?? 價目表` 依生效起～生效迄比例試算（同 `proration-preview`、月結 run）；
 * 行政可改，改了要寫原因（billing-rules 規則 2、enrollment-rules 5.3）。
 *
 * **0 元單（免收）**：報名一律開單（擁有者 12-07），免費生開 0 元的單留紀錄。金額 0 要有原因
 * （改過的首期金額附 `amountNote`，或談定金額附 `adjustmentNote`），原因寫在明細上；
 * 0 元單沒有收款可觸發「第一筆收款轉正式」（`record-payment.ts`），所以**報名直接建成 `active`**。
 */

export type BillingMode = 'monthly' | 'period' | 'session_pack';

export interface FirstInvoiceInput {
  readonly orgId: string;
  readonly userId: string;
  readonly studentId: string;
  readonly classId: string;
  readonly billingMode: BillingMode;
  readonly feeTemplateId: string;
  readonly agreedAmount: number | null;
  readonly adjustmentNote: string | null;
  readonly effectiveFrom: string;
  /** null = 讀到退班。月結 run 也用它算比例，首期不能不一樣 */
  readonly effectiveTo: string | null;
  /** 行政改過的首期金額；null = 用試算值 */
  readonly amount: number | null;
  /** 第一張帳單金額跟試算不同時必填 */
  readonly amountNote: string | null;
  /** 開帳日（台北今天），由呼叫端給 —— 這裡不碰時鐘 */
  readonly issuedAt: string;
  /** null = 開帳日 + `organizations.invoice_due_days` */
  readonly dueDate: string | null;
  /** 堂數制必填 */
  readonly sessionCount: number | null;
  /** 報名備註（直接報名表單的備註；核准沒有，給 null） */
  readonly notes: string | null;
  /**
   * 有沒有 `manage_finance`：議價、免費、改首期金額是錢的決定（計畫席 12-07）。沒有的話
   * 談定金額只能留白或等於方案金額、不能覆寫首期金額 —— 照方案價開單
   */
  readonly canSetPrice: boolean;
}

/** 方案的期制裡沒有包含那天的期：擋下，不往後挑（可能只是中間那期還沒建，#3529） */
export interface NoBillingPeriod {
  readonly status: 'no-billing-period';
  /** 要被包含的那天 */
  readonly day: string;
  /** 那天是開課日（報名比開課早） */
  readonly beforeOpening: boolean;
  /** 報名那期已經沒課，算在下一堂課那期（#3531）：那堂哪天上 */
  readonly nextLessonOn?: string;
  readonly calendarName: string | null;
}

const monthDay = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8))}`;

/**
 * 生效起～生效迄裡沒有課：填錯日期，不是免收，寫了原因也不收（#3531）。沒問題回 null，否則回要給人看的那句。
 * 直接報名與試算共用。不放 `priceFirstItem`：待繳費改計費方式也用它，排定開課前退班的人改不了。
 */
export async function endsTooEarly(
  db: Pick<PoolClient, 'query'>,
  input: Pick<FirstInvoiceInput, 'orgId' | 'classId' | 'effectiveFrom' | 'effectiveTo'>,
): Promise<string | null> {
  const { orgId, classId, effectiveFrom: from, effectiveTo: to } = input;
  if (to === null) return null;
  if (to < from) return '生效迄不能早於生效起';
  const opensOn = (await classDays(db, { orgId, classIds: [classId] })).get(classId)?.opensOn;
  return opensOn && to < opensOn
    ? `生效迄 ${monthDay(to)} 早於開課日 ${monthDay(opensOn)}，這段期間沒有課，請改生效迄`
    : null;
}

/** 0 元沒寫原因。往後一期都沒課的說查過哪段（#3531），其餘由入口自己說 */
export const zeroAmountMessage = (r: ZeroAmount, otherwise: string, then: string): string =>
  r.noLessons ? `${r.noLessons}，算出來是 0 元，${then}` : otherwise;

/** 說得出哪個期制要建包含哪天的期。`then`＝建好之後要做什麼 */
export function noBillingPeriodMessage(
  r: NoBillingPeriod,
  canOpenPeriods: boolean,
  then = '再報名',
): string {
  const day = monthDay(r.day);
  const calendar = r.calendarName ? `「${r.calendarName}」` : '這個方案的期制';
  const because = r.nextLessonOn
    ? `下一堂課在 ${monthDay(r.nextLessonOn)}，`
    : r.beforeOpening
      ? `這班 ${day} 開課，`
      : '';
  return `${because}${calendar}還沒有包含 ${day} 的收費期間。${
    canOpenPeriods ? '請先建立' : '請有財務管理權限的人先建立'
  }，${then}`;
}

export interface ZeroAmount {
  readonly status: 'zero-amount-note-required';
  /** 往後一期都沒有課才算到 0：查過的範圍，給人看 */
  readonly noLessons?: string;
}

/** 課都排完了，班結束日（生效迄）以前沒有他要上的課：寫了原因也不收（#3531） */
export interface NoLessonsLeft {
  readonly status: 'no-lessons-left';
  readonly message: string;
}

export type FirstInvoiceOutcome =
  | { readonly status: 'already-enrolled' }
  | { readonly status: 'invalid-fee-template' }
  | NoBillingPeriod
  | { readonly status: 'amount-note-required'; readonly suggested: number }
  /** 金額 0 卻沒寫原因；`noLessons`＝因為往後一期都沒有課 */
  | ZeroAmount
  | NoLessonsLeft
  /** 沒有財務權限卻議價（談定 ≠ 方案，含 0）或改首期金額 */
  | { readonly status: 'finance-required' }
  | {
      readonly status: 'done';
      readonly enrollmentId: string;
      /** 0 元單 → `active`（直接正式）；其餘 `pending_payment` */
      readonly enrollmentStatus: 'active' | 'pending_payment';
      readonly invoiceId: string;
      readonly invoiceNo: string | null;
      readonly amount: number;
      readonly dueDate: string;
    };

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * 第一期收多少、算在哪個月（哪一期）。報名開第一張、報名試算、待繳費改計費方式重開（`change-billing.ts`）共用。
 * `currentTemplateId`：停用的方案不能新選，但本來就用它的照算。
 */
export async function priceFirstItem(
  db: Pick<PoolClient, 'query'>,
  input: Pick<
    FirstInvoiceInput,
    | 'orgId'
    | 'classId'
    | 'billingMode'
    | 'feeTemplateId'
    | 'agreedAmount'
    | 'effectiveFrom'
    | 'effectiveTo'
  > & {
    /** 對補課名單（#3471）、試聽（#3489）用；試算還沒有學生給 null＝都沒有他 */
    readonly studentId: string | null;
    readonly currentTemplateId?: string | null;
    /** 已經建好的報名給它的 `created_at`；不給＝現在正要寫進去 */
    readonly createdAt?: string;
  },
) {
  const { orgId } = input;
  const { rows: tpls } = await db.query<{
    amount: string;
    calendar_id: string | null;
    calendar_name: string | null;
  }>(
    `SELECT t.amount, t.calendar_id, cal.name AS calendar_name
       FROM fee_templates t LEFT JOIN billing_calendars cal ON cal.id = t.calendar_id
      WHERE t.id = $1 AND t.org_id = $2 AND (t.is_active OR t.id = $4) AND t.billing_mode::text = $3`,
    [input.feeTemplateId, orgId, input.billingMode, input.currentTemplateId ?? null],
  );
  const tpl = tpls[0];
  if (!tpl) return { status: 'invalid-fee-template' } as const;
  const fullAmount = input.agreedAmount ?? Number(tpl.amount);
  const active = { from: input.effectiveFrom, to: input.effectiveTo };

  // 折算依據（#2961）：按堂＝這期的堂（#3480：停課留在分母、歸期看原本那天、報名前就停的不收）
  const { rows: orgRows } = await db.query<{ proration_basis: ProrationBasis }>(
    'SELECT proration_basis FROM organizations WHERE id = $1',
    [orgId],
  );
  const basis: ProrationBasis = orgRows[0]?.proration_basis === 'days' ? 'days' : 'sessions';
  const cls = (await classDays(db, { orgId, classIds: [input.classId] })).get(input.classId);
  const opensOn = cls?.opensOn && cls.opensOn > input.effectiveFrom ? cls.opensOn : null;
  const base = { status: 'ok', listPrice: Number(tpl.amount), fullAmount } as const;
  if (input.billingMode === 'session_pack') {
    return {
      ...base,
      periodLabel: null,
      opensOn,
      nextLessonOn: null,
      noLessons: null,
      amount: fullAmount,
      note: null,
      periodMonth: null,
      billingPeriodId: null,
      billedSessions: null,
      billedTotalSessions: null,
    } as const;
  }

  const firstDay = opensOn ?? input.effectiveFrom;
  const enrollment: PayableEnrollment = {
    studentId: input.studentId,
    effectiveFrom: input.effectiveFrom,
    effectiveTo: input.effectiveTo,
    lastDayUntil: null,
    createdAt: input.createdAt ?? new Date().toISOString(),
    classEndDate: cls?.end ?? null,
    classEnd: null,
    others: await othersInClass(db, input),
  };
  const sessionsIn = async (range: DateRange) =>
    (await billableSessions(db, { orgId, classIds: [input.classId], period: range })).get(
      input.classId,
    );
  /** 包含那天的那個月（那一期）；期還沒建＝null */
  const periodOn = async (day: string) => {
    if (input.billingMode === 'monthly') {
      const range = monthRange(day);
      return {
        range,
        periodMonth: range.start,
        billingPeriodId: null,
        periodLabel: `${Number(day.slice(5, 7))} 月`,
      };
    }
    // 方案的期制裡、涵蓋那天的那一期（同期制的期不重疊，所以最多一期；billing-rules 規則 1）
    const { rows } = await db.query<{ id: string; name: string; start: string; end: string }>(
      `SELECT id, name, start_date::text AS start, end_date::text AS end FROM billing_periods
        WHERE org_id = $1 AND calendar_id = $3 AND start_date <= $2::date AND end_date >= $2::date
        ORDER BY start_date DESC LIMIT 1`,
      [orgId, day, tpl.calendar_id],
    );
    const p = rows[0];
    return p
      ? {
          range: { start: p.start, end: p.end },
          periodMonth: null,
          billingPeriodId: p.id,
          periodLabel: p.name,
        }
      : null;
  };
  const noPeriod = (day: string, nextLessonOn?: string) =>
    ({
      status: 'no-billing-period',
      day,
      beforeOpening: day === opensOn,
      nextLessonOn,
      calendarName: tpl.calendar_name,
    }) as const;

  let period = await periodOn(firstDay);
  if (!period) return noPeriod(firstDay);
  let counts = billableCounts(await sessionsIn(period.range), enrollment, period.range);
  let nextLessonOn: string | null = null;
  let noLessons: NoLessons | null = null;
  // 這期有課、但他一堂都不用付（月底才報名，按堂）：往後找他要付的第一堂，算在那堂的那期（#3531）
  if (basis === 'sessions' && counts.total > 0 && counts.payable === 0) {
    // 只往後看一期；下一期還沒建的看一個月
    const { rows } = await db.query<{ start: string; end: string }>(
      `SELECT (x.day + 1)::text AS start,
              greatest(x.month, (SELECT max(p.end_date) FROM billing_periods p
                WHERE p.org_id = $1 AND p.calendar_id = $3::uuid
                  AND p.start_date > x.day AND p.start_date <= x.month))::text AS end
         FROM (SELECT $2::date AS day, ($2::date + 1 + interval '1 month - 1 day')::date AS month) x`,
      [orgId, period.range.end, input.billingMode === 'period' ? tpl.calendar_id : null],
    );
    const ahead = rows[0]!;
    const next = payableSessions((await sessionsIn(ahead))?.rows ?? [], enrollment, ahead).find(
      (s) => s.payable,
    );
    if (!next) {
      const classEnd = cls?.end ?? null;
      const unscheduled = await unscheduledFrom(db, {
        orgId,
        classId: input.classId,
        from: firstDay,
        to: classEnd ?? ahead.end,
      });
      noLessons = whyNoLessons(firstDay, ahead.end, input.effectiveTo, classEnd, unscheduled);
    } else if (fullAmount > 0) {
      // 歸期看原本那天（同「這期的堂」），給人看的是真的上課那天。免收生不往後挑：0 元單照舊開在報名那期
      nextLessonOn = next.actualDate ?? next.originalDate;
      period = await periodOn(next.originalDate);
      if (!period) return noPeriod(next.originalDate, nextLessonOn);
      counts = billableCounts(await sessionsIn(period.range), enrollment, period.range);
    }
  }
  const { range, ...where } = period;
  const { amount, note } = prorate(basis, fullAmount, range, active, counts, cls ?? null);
  return {
    ...base,
    ...where,
    opensOn: nextLessonOn ? null : opensOn,
    nextLessonOn,
    noLessons,
    amount,
    note: noLessons?.text ?? note,
    billedSessions: billedSessionsOf(counts),
    billedTotalSessions: billedTotalOf(counts),
  } as const;
}

/**
 * 一個金額代表好幾個人時，裡面有幾位因為試聽過這班、開出來的不一樣（#3489）。
 * 只重算在這班有試聽的那幾位；別機構的學生讀不到
 */
export async function countTrialPriced(
  db: Pick<PoolClient, 'query'>,
  input: Omit<Parameters<typeof priceFirstItem>[1], 'studentId'>,
  studentIds: readonly string[],
  amount: number,
): Promise<number> {
  if (studentIds.length === 0) return 0;
  const { rows } = await db.query<{ student_id: string }>(
    `SELECT DISTINCT tr.student_id FROM trial_requests tr
       JOIN trial_sessions ts ON ts.trial_request_id = tr.id
       JOIN sessions s ON s.id = ts.session_id AND s.org_id = tr.org_id
      WHERE tr.org_id = $1 AND tr.student_id = ANY($2::uuid[]) AND s.class_id = $3
        AND tr.status IN ('scheduled', 'completed')`,
    [input.orgId, [...studentIds], input.classId],
  );
  let n = 0;
  for (const { student_id: studentId } of rows) {
    const priced = await priceFirstItem(db, { ...input, studentId });
    if (priced.status !== 'ok' || priced.amount !== amount) n++;
  }
  return n;
}

/** 報名後查不到他要付的課 */
interface NoLessons {
  readonly text: string;
  /** 課都排完了，班結束日或生效迄以前還是沒有課：寫了原因也不收。false＝往後一期沒有課，或還沒排課 */
  readonly never: boolean;
}

function whyNoLessons(
  from: string,
  until: string,
  effectiveTo: string | null,
  classEnd: string | null,
  unscheduled: string | null,
): NoLessons {
  // 課還沒排不等於沒有課：不擋，之後排了課由整批開帳收（計畫席 12-30）
  const last = [effectiveTo, classEnd, until].filter((x) => x !== null).sort()[0]!;
  if (unscheduled && unscheduled <= last) {
    const since = unscheduled > from ? unscheduled : from;
    return { text: `${monthDay(since)} 到 ${monthDay(last)} 還沒有排課`, never: false };
  }
  if (effectiveTo && effectiveTo <= until && (!classEnd || effectiveTo < classEnd)) {
    return { text: `生效迄 ${monthDay(effectiveTo)} 以前沒有課，請改生效迄`, never: true };
  }
  return classEnd && classEnd <= until
    ? {
        text: `這班 ${monthDay(classEnd)} 結束，${monthDay(from)} 以後沒有課了`,
        never: true,
      }
    : { text: `${monthDay(from)} 到 ${monthDay(until)} 沒有課`, never: false };
}

export async function enrollWithFirstInvoice(
  db: PoolClient,
  input: FirstInvoiceInput,
): Promise<FirstInvoiceOutcome> {
  const { orgId } = input;
  const priced = await priceFirstItem(db, input);
  if (priced.status !== 'ok') return priced;
  const { noLessons } = priced;
  if (noLessons?.never) return { status: 'no-lessons-left', message: noLessons.text };
  const negotiated = input.agreedAmount !== null && input.agreedAmount !== priced.listPrice;
  if (!input.canSetPrice && (negotiated || input.amount !== null)) {
    return { status: 'finance-required' };
  }
  const { amount: suggested, note: suggestedNote, periodMonth, billingPeriodId } = priced;

  const amount = input.amount ?? suggested;
  if (amount !== suggested && !input.amountNote?.trim()) {
    return { status: 'amount-note-required', suggested };
  }
  const reason = input.amountNote?.trim() || input.adjustmentNote?.trim() || null;
  if (amount === 0 && !reason) {
    return { status: 'zero-amount-note-required', noLessons: noLessons?.text };
  }
  const enrollmentStatus = amount === 0 ? 'active' : 'pending_payment';

  const inserted = await insertEnrollments(db, {
    orgId,
    classId: input.classId,
    rows: [
      {
        studentId: input.studentId,
        status: enrollmentStatus,
        effectiveFrom: input.effectiveFrom,
        effectiveTo: input.effectiveTo,
        billingMode: input.billingMode,
        feeTemplateId: input.feeTemplateId,
        agreedAmount: input.agreedAmount,
        adjustmentNote: input.adjustmentNote,
        notes: input.notes,
        createdBy: input.userId,
      },
    ],
  });
  const enrollment = inserted[0];
  if (!enrollment) return { status: 'already-enrolled' };

  let dueDate = input.dueDate;
  if (!dueDate) {
    const { rows: orgs } = await db.query<{ invoice_due_days: number | null }>(
      'SELECT invoice_due_days FROM organizations WHERE id = $1',
      [orgId],
    );
    dueDate = addDays(input.issuedAt, Number(orgs[0]?.invoice_due_days ?? 14));
  }

  const { rows: invs } = await db.query<{ id: string; invoice_no: string | null }>(
    // 帳單的分校＝這班的分校（#3298）
    `INSERT INTO invoices (org_id, student_id, issued_at, due_date, created_by, campus_id)
     VALUES ($1, $2, $3, $4, $5, (SELECT campus_id FROM classes WHERE id = $6 AND org_id = $1))
     RETURNING id, invoice_no`,
    [orgId, input.studentId, input.issuedAt, dueDate, input.userId, input.classId],
  );
  const invoice = invs[0]!;

  const { rows: items } = await db.query<{ id: string }>(
    `INSERT INTO invoice_items (invoice_id, type, enrollment_id, amount, period_month, billing_period_id, note,
                                billed_sessions, billed_total_sessions, priced_at)
     VALUES ($1, $2::invoice_item_type, $3, $4, $5, $6, $7, $8, $9, CASE WHEN $2::invoice_item_type = 'tuition' THEN now() END) RETURNING id`,
    [
      invoice.id,
      input.billingMode === 'session_pack' ? 'session_pack' : 'tuition',
      enrollment.id,
      amount,
      periodMonth,
      billingPeriodId,
      // 0 元單：原因寫在明細上（帳本看得到為什麼不收）
      input.amountNote?.trim() || (amount === 0 ? reason : null) || suggestedNote,
      priced.billedSessions,
      priced.billedTotalSessions,
    ],
  );

  if (input.billingMode === 'session_pack') {
    await db.query(
      `INSERT INTO session_packs (org_id, enrollment_id, purchased_count, purchased_at, invoice_item_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [orgId, enrollment.id, input.sessionCount, input.issuedAt, items[0]!.id, input.userId],
    );
  }

  return {
    status: 'done',
    enrollmentId: enrollment.id,
    enrollmentStatus,
    invoiceId: invoice.id,
    invoiceNo: invoice.invoice_no,
    amount,
    dueDate,
  };
}

export type DirectEnrollInvoiceOutcome =
  | { readonly status: 'not-found' }
  | { readonly status: 'class-ended'; readonly endDate: string }
  | { readonly status: 'class-inactive' }
  | { readonly status: 'over-quota'; readonly quota: number; readonly currentActive: number }
  | { readonly status: 'ends-too-early'; readonly message: string }
  | FirstInvoiceOutcome;

/**
 * 直接報名＋建立繳費單（#2296）：一個交易裡鎖班、數名額、範圍 → 共用段。
 * 範圍外跟不存在一樣回 not-found（c1；同核准），而且在名額之前判，不洩漏別校班的名額。
 */
export async function directEnrollWithFirstInvoice(
  pool: Pool,
  input: FirstInvoiceInput & { readonly scope: CampusScope },
): Promise<DirectEnrollInvoiceOutcome> {
  return withTx(pool, async (db): Promise<DirectEnrollInvoiceOutcome> => {
    const seats = await lockClassSeats(db, {
      orgId: input.orgId,
      classId: input.classId,
      studentIds: [input.studentId],
      effectiveFrom: input.effectiveFrom,
    });
    if (seats.status === 'not-found') return { status: 'not-found' };
    if (input.scope !== null && !input.scope.includes(seats.campusId)) {
      return { status: 'not-found' };
    }
    if (seats.status === 'class-ended') return { status: 'class-ended', endDate: seats.endDate };
    if (seats.status === 'class-inactive') return { status: 'class-inactive' };
    if (seats.status === 'over-quota') {
      return { status: 'over-quota', quota: seats.quota, currentActive: seats.currentActive };
    }
    const message = await endsTooEarly(db, input);
    if (message) return { status: 'ends-too-early', message };
    return enrollWithFirstInvoice(db, input);
  });
}

export interface BatchFirstInvoiceInput {
  readonly orgId: string;
  readonly userId: string;
  readonly classId: string;
  readonly scope: CampusScope;
  readonly studentIds: readonly string[];
  readonly billingMode: FirstInvoiceInput['billingMode'];
  readonly feeTemplateId: string;
  readonly effectiveFrom: string;
  readonly issuedAt: string;
  /** 堂數制必填，整批同一個堂數 */
  readonly sessionCount: number | null;
  /** 這批不收費的原因（#3592）：每位談定金額都是 0，之後每期也是；不給＝照方案價 */
  readonly freeReason?: string;
  /** 有沒有 `manage_finance`；不收費才要 */
  readonly canSetPrice?: boolean;
}

/** 整批的計價：照方案價，或整批不收費。不收費要財務權限，方案本身 0 元也一樣（#3592） */
export function batchTerms({
  freeReason,
  canSetPrice,
}: Pick<BatchFirstInvoiceInput, 'freeReason' | 'canSetPrice'>) {
  if (freeReason === undefined) {
    return { status: 'ok', agreedAmount: null, adjustmentNote: null, canSetPrice: false } as const;
  }
  if (!canSetPrice) return { status: 'finance-required' } as const;
  return {
    status: 'ok',
    // 一定存 0：只免第一張的話，下個月照原價開
    agreedAmount: 0,
    adjustmentNote: freeReason,
    canSetPrice: true,
  } as const;
}

export interface BatchFirstInvoiceRow {
  readonly studentId: string;
  readonly enrollmentId: string;
  readonly invoiceId: string;
  readonly invoiceNo: string | null;
  readonly amount: number;
  readonly dueDate: string;
}

export type BatchFirstInvoiceOutcome =
  | { readonly status: 'not-found' }
  | { readonly status: 'class-ended'; readonly endDate: string }
  | { readonly status: 'class-inactive' }
  | {
      readonly status: 'over-quota';
      readonly quota: number;
      readonly currentActive: number;
      readonly adding: number;
    }
  | { readonly status: 'invalid-fee-template' }
  | NoBillingPeriod
  /** 沒說整批不收費，卻是 0 元（方案 0 元，或往後一期都沒有課） */
  | ZeroAmount
  | NoLessonsLeft
  /** 整批不收費，卻沒有財務權限 */
  | { readonly status: 'finance-required' }
  /** `enrolled` 照送進來的順序；已在班上的不在裡面 */
  | { readonly status: 'done'; readonly enrolled: readonly BatchFirstInvoiceRow[] };

/** 交易中途某人不符 → 丟這個讓 `withTx` 回滾整批，外面再轉回 outcome */
export class BatchAbort extends Error {
  constructor(readonly outcome: BatchFirstInvoiceOutcome) {
    super(outcome.status);
  }
}

/**
 * 批次報名／複製名單（擁有者 12-07 ②）：整批**一個方案**、照方案價或整批不收費（#3592），
 * **同一個交易**每人走一次共用段開第一張。一人不符整批不寫（名額本來就是整批判）。
 * 已在班上的跳過（價格不變）。只有幾位價格不同的，另外單人報名。
 */
export async function batchEnrollWithFirstInvoices(
  pool: Pool,
  input: BatchFirstInvoiceInput,
): Promise<BatchFirstInvoiceOutcome> {
  try {
    return await withTx(pool, async (db) => {
      const r = await batchEnrollInTx(db, input);
      if (r.status !== 'done') throw new BatchAbort(r);
      return r;
    });
  } catch (err) {
    if (err instanceof BatchAbort) return err.outcome;
    throw err;
  }
}

/**
 * 同上，在**呼叫端的交易**裡跑（家長匯入要跟建學生同一個交易，#2849）。
 * 回 `done` 以外時前面幾人可能已經寫入：呼叫端**一定要丟例外回滾**（可丟 `BatchAbort`）。
 */
export async function batchEnrollInTx(
  db: PoolClient,
  input: BatchFirstInvoiceInput,
): Promise<BatchFirstInvoiceOutcome> {
  const terms = batchTerms(input);
  if (terms.status !== 'ok') return terms;
  const ids = [...new Set(input.studentIds)];
  const seats = await lockClassSeats(db, {
    orgId: input.orgId,
    classId: input.classId,
    studentIds: ids,
    effectiveFrom: input.effectiveFrom,
  });
  if (seats.status === 'not-found') return { status: 'not-found' };
  if (input.scope !== null && !input.scope.includes(seats.campusId)) {
    return { status: 'not-found' };
  }
  if (seats.status === 'class-ended') return { status: 'class-ended', endDate: seats.endDate };
  if (seats.status === 'class-inactive') return { status: 'class-inactive' };
  if (seats.status === 'over-quota') {
    const { quota, currentActive, adding } = seats;
    return { status: 'over-quota', quota, currentActive, adding };
  }
  const enrolled: BatchFirstInvoiceRow[] = [];
  for (const studentId of ids) {
    const r = await enrollWithFirstInvoice(db, {
      orgId: input.orgId,
      userId: input.userId,
      studentId,
      classId: input.classId,
      billingMode: input.billingMode,
      feeTemplateId: input.feeTemplateId,
      agreedAmount: terms.agreedAmount,
      adjustmentNote: terms.adjustmentNote,
      effectiveFrom: input.effectiveFrom,
      effectiveTo: null,
      amount: null,
      amountNote: null,
      issuedAt: input.issuedAt,
      dueDate: null,
      sessionCount: input.sessionCount,
      notes: null,
      canSetPrice: terms.canSetPrice,
    });
    if (r.status === 'already-enrolled') continue;
    if (r.status !== 'done') {
      // 不改首期金額、權限上面判過，不會發生
      if (r.status === 'amount-note-required' || r.status === 'finance-required') {
        throw new Error(`batch enroll: ${r.status}`);
      }
      return r;
    }
    const { enrollmentId, invoiceId, invoiceNo, amount, dueDate } = r;
    enrolled.push({ studentId, enrollmentId, invoiceId, invoiceNo, amount, dueDate });
  }
  return { status: 'done', enrolled };
}
