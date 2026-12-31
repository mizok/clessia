import {
  orEndedWithClass,
  WITH_CLASS_EMBED,
  CLASS_END_EMBED,
  classEndOf,
  type ClassEndRow,
} from '../lib/session-roster';
import { dueBeforeIssueError } from '../lib/date-limits';
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { waitUntilFrom } from '../lib/wait-until';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppEnv } from '../index';
import { logAudit } from '../utils/audit';
import { monthRange, type ProrationBasis } from '../lib/proration';
import {
  classEndsWithin,
  detectEnrollmentsWithoutBillingMode,
  detectMealItemAnomalies,
  planBills,
  planTuitionItems,
  type EnrollmentBillingModeCheck,
  type MealItemAnomaly,
  type TuitionCandidate,
} from '../lib/billing-run';
import { openedInPeriod, periodMoves, type PeriodMove } from '../lib/period-moves';
import { DbUuidSchema, YearMonthSchema } from '../lib/validation';
import { campusFilterIds, getCampusScope, type CampusScope } from '../lib/campus-scope';
import { invoiceInScope } from '../lib/invoice-campus-scope';
import { monthRunNote, PERIOD_RUN_NOTE_LIKE, periodRunNote } from '../lib/billing-run-note';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { monthTooFarAhead, periodTooFarAhead } from '../lib/billing-run-window';
import { fetchAllPages } from '../lib/fetch-all-pages';
import { withTx } from '../lib/pg-tx';
import { billStudent, NothingToBill, PausedForRenewal } from '../lib/billing-run-write';
import type { Queryable } from '../lib/identity-sql';
import { classesAwaitingSchedule, classDays } from '../lib/class-days';
import {
  billableCounts,
  billableSessions,
  countableRows,
  otherEnrollments,
  payableSessions,
} from '../lib/period-sessions';
import { countSuspended, everSuspended, type Uncounted } from '../lib/suspension-misses';
import {
  alreadyBilledViaSql,
  billedMealStudentsViaSql,
  paidMealItemsViaSql,
  pendingFirstBilledStudentsViaSql,
  pendingRenewalStudentsViaSql,
  stampedTotalsViaSql,
  unbilledMealTotalsViaSql,
  unbilledMealsViaSql,
} from '../lib/billing-run-sql';

/**
 * 每月／每期帳務作業。
 *
 * ⚠️ **冪等有兩種機制，不能互換**（完整說明在 `lib/billing-run.ts` 檔頭）：
 * 餐費在**來源列**蓋章（`meal_records.invoice_item_id`），學費查**衍生列**
 * （`invoice_items` 有沒有這個報名 × 這個週期）。搞混的後果是重複收費。
 *
 * **run 的參數決定計費對象**：
 *   - 月 run（`periodMonth`）→ `billing_mode = 'monthly'` 的報名 **+ 全體餐費**
 *   - 期 run（`billingPeriodId`）→ `billing_mode = 'period'`、**方案的期制＝這期的期制**、且日期跟這期重疊的報名
 *     （billing-rules 規則 1「期制」：同期制的期不重疊，所以同一筆報名同一天只會被一期收）
 *   - `session_pack` **永遠不進 run** —— 買包時開帳，不是週期性的
 *
 * 餐費跟著**月份**走，跟學費的週期無關（meal-rules 規則 2：月底加總）。所以期繳的
 * 學生在非開帳月份也會收到一張只含餐費的小帳單 —— 收費袋本來就一個月發一次。
 *
 * **按分校拆開（#3298，走查六 R24 B）**：一位學生 × 一間分校一張帳單，學費看班的分校、餐費看訂餐時記的分校。
 * 受限的管理員跑的是「自己分校那一份」（#1393）：學費、餐費都只挑分校在範圍內的，於是開出的每張必然
 * `invoiceInScope`。由總管理者一次開、或兩校各自開，結果一樣。
 * 異常掃描與 repair 也只看、只修範圍內的帳單。`scope === null` 時查詢跟改之前一字不差。
 */

/**
 * **讀取失敗一律中止，不能當成「沒有資料」繼續**（#1934）。
 *
 * 這裡每一段讀取的結果都會直接決定要寫什麼：學費冪等查詢讀成空的 → 已開過的報名整批再開一次
 * （`invoice_items` 沒有 UNIQUE 擋）；蓋章總額讀成空的 → 每筆應收都是 0 → repair 把餐費改成 0。
 * 原本每支只拿 `data`、不看 `error`，`.in()` 帶上千個 id 回 414 時就是走到這兩條。
 * 所以讀取一出錯就丟這個，handler 在**寫入之前**接住、回 500，一筆都不寫。
 */
class ReadFailed extends Error {
  constructor(
    readonly step: string,
    cause: { message?: string; code?: string },
  ) {
    super(`${step}：${cause.message ?? 'unknown'}`);
  }
}

function mustRead<T>(
  step: string,
  res: { data: T; error: { message?: string; code?: string } | null },
): T {
  if (res.error) throw new ReadFailed(step, res.error);
  return res.data;
}

/** 撈到底（`max_rows` 1000 會靜默截斷，#1934）；任一頁失敗同 `mustRead` */
async function mustReadAll(
  step: string,
  page: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: unknown }>,
): Promise<Record<string, unknown>[]> {
  const { rows, error } = await fetchAllPages(page);
  if (error) throw new ReadFailed(step, error as { message?: string; code?: string });
  return rows;
}

/** pg 那條的例外也當成讀取失敗：在寫入之前中止 */
async function sqlRead<T>(step: string, run: Promise<T>): Promise<T> {
  try {
    return await run;
  } catch (err) {
    throw new ReadFailed(step, {
      message: err instanceof Error ? err.message : String(err),
      code: (err as { code?: string })?.code,
    });
  }
}

const READ_FAILED_BODY = {
  error: '讀取帳務資料失敗，這次沒有寫入任何資料，請稍後再試',
  code: 'READ_FAILED',
} as const;

const AnomalySchema = z
  .object({
    invoiceItemId: DbUuidSchema,
    itemAmount: z.number(),
    stampedTotal: z.number(),
    expectedAmount: z.number(),
  })
  .openapi('BillingRunAnomaly');

const EnrollmentWithoutBillingModeSchema = z
  .object({ id: DbUuidSchema, studentId: DbUuidSchema, classId: DbUuidSchema })
  .openapi('EnrollmentWithoutBillingMode');

const FailedStudentSchema = z
  .object({
    studentId: DbUuidSchema,
    /** 讀不到名字時 null（不擋回應） */
    studentName: z.string().nullable(),
    code: z.enum(['WRITE_FAILED']),
  })
  .openapi('BillingRunFailedStudent');

/** 期 run 因為處理中的續課異動略過的學生（#1122）；結案或家長撤回後重跑會補開 */
const PausedStudentSchema = z
  .object({ studentId: DbUuidSchema, studentName: z.string().nullable() })
  .openapi('BillingRunPausedStudent');

/** 沒開成的學生補上名字（畫面要列出來）；讀名字失敗不影響回應，名字留 null */
async function namesOf(
  db: Queryable,
  orgId: string,
  failed: ReadonlyArray<{ studentId: string; code: 'WRITE_FAILED' | string }>,
): Promise<Array<{ studentId: string; studentName: string | null; code: 'WRITE_FAILED' }>> {
  if (failed.length === 0) return [];
  const names = new Map<string, string>();
  try {
    const { rows } = await db.query(
      'select id, name from public.students where org_id = $1::uuid and id = any($2::uuid[])',
      [orgId, failed.map((f) => f.studentId)],
    );
    for (const r of rows as Array<{ id: string; name: string }>) names.set(r.id, r.name);
  } catch (err) {
    console.error(
      '[billing-runs] 讀沒開成學生的名字失敗：',
      err instanceof Error ? err.message : err,
    );
  }
  return failed.map((f) => ({
    studentId: f.studentId,
    studentName: names.get(f.studentId) ?? null,
    code: 'WRITE_FAILED' as const,
  }));
}

const uniqueByStudent = <T extends { studentId: string }>(rows: readonly T[]): T[] => [
  ...new Map(rows.map((row) => [row.studentId, row])).values(),
];

const ErrorSchema = z
  .object({ error: z.string(), code: z.string().optional() })
  .openapi('BillingRunError');

/**
 * 掃出「item 金額對不上已蓋章餐記錄總額」的明細。
 *
 * 三步式月結（開 0 元 item → 蓋章並 RETURNING → 回填金額）死在中間時就會留下這種狀態。
 * **少收、永遠不會重複收**（蓋章才是閘門），而且**查得到** —— 這支就是那個「查得到」，
 * run 每次都會跑一遍，也有獨立端點可以隨時重跑。
 */
async function scanMealAnomalies(
  supabase: SupabaseClient,
  orgId: string,
  scope: CampusScope,
  db: Queryable | undefined,
): Promise<MealItemAnomaly[]> {
  return (await scanMealItems(supabase, orgId, scope, db)).anomalies;
}

/** 同上，另外回這次掃了幾筆（repair 的比例防呆要用） */
async function scanMealItems(
  supabase: SupabaseClient,
  orgId: string,
  scope: CampusScope,
  db: Queryable | undefined,
): Promise<{ anomalies: MealItemAnomaly[]; scanned: number }> {
  const select = 'id, amount, invoices!inner(org_id, campus_id, voided_at)';
  // 餐費明細每生每月一筆、只增不減，撈到底（分校範圍的判準 invoiceInScope 留在 TS）
  const mealItems = await mustReadAll('餐費明細', (from, to) =>
    supabase
      .from('invoice_items')
      .select(select)
      .eq('type', 'meal')
      .eq('invoices.org_id', orgId)
      .order('id')
      .range(from, to),
  );

  // 作廢單不掃（#898）：作廢時章已解，它的 item 必然「對不上」，
  // 放進來的話 repair 會去改一張作廢單（DB trigger 擋下 → 每次都回報一筆修不掉的異常）
  const items = ((mealItems ?? []) as unknown as Record<string, unknown>[]).filter((item) => {
    const invoice = item['invoices'] as Record<string, unknown> | null;
    return !invoice?.['voided_at'] && invoiceInScope(invoice ?? {}, scope);
  });
  if (items.length === 0) return { anomalies: [], scanned: 0 };

  const itemIds = items.map((item) => item['id'] as string);

  // 蓋章總額在 SQL 裡加總：id 走 bind 參數（不會 414），也沒有 1000 列截斷（#1934）。
  // 沒有 pool（單元測試的精簡 app）才走 REST；那條 id 多了照樣 414，但已經會回 500、不會改到錢
  let totals: Map<string, number>;
  if (db) {
    totals = await sqlRead('餐費蓋章總額', stampedTotalsViaSql(db, orgId, itemIds));
  } else {
    const stamped = await mustReadAll('餐費蓋章總額', (from, to) =>
      supabase
        .from('meal_records')
        .select('invoice_item_id, unit_price')
        .in('invoice_item_id', itemIds)
        .order('id')
        .range(from, to),
    );
    totals = new Map<string, number>();
    for (const row of stamped) {
      const key = row['invoice_item_id'] as string;
      totals.set(key, (totals.get(key) ?? 0) + Number(row['unit_price']));
    }
  }

  return {
    anomalies: detectMealItemAnomalies(
      items.map((item) => ({
        invoiceItemId: item['id'] as string,
        itemAmount: Number(item['amount']),
        stampedTotal: totals.get(item['id'] as string) ?? 0,
      })),
    ),
    scanned: items.length,
  };
}

/**
 * repair 的比例防呆（#1934）：**異常多到不像真的就不修**。
 *
 * 正常的異常只來自三步式月結死在中間，一次 run 頂多幾個學生。一大片同時「對不上」，比較可能是
 * 掃描本身讀錯了（#1934 就是蓋章總額讀成空的、整片判成應收 0），這時照修就是把正確的金額改掉。
 * 門檻：多於 3 筆**而且**超過掃描總數的 20%。擋下時回 409、一筆都不改，交給人看。
 * ponytail: 門檻是估的；真的遇到大量合法異常（例：某次 run 整批中斷），要加「確認後強制修補」的參數
 */
export const REPAIR_MAX_ABSOLUTE = 3;
export const REPAIR_MAX_RATIO = 0.2;
/** 已有收款的餐費明細：有 pool 走 SQL（id 走 bind 參數）；沒有 pool（單元測試的精簡 app）走 REST */
async function paidMealItems(
  supabase: SupabaseClient,
  orgId: string,
  itemIds: readonly string[],
  db: Queryable | undefined,
): Promise<Set<string>> {
  if (itemIds.length === 0) return new Set();
  if (db) return sqlRead('已收款的帳單', paidMealItemsViaSql(db, orgId, itemIds));
  const rows = await mustReadAll('已收款的帳單', (from, to) =>
    supabase
      .from('invoice_items')
      .select('id, invoices!inner(org_id, payment_records(amount, kind))')
      .eq('invoices.org_id', orgId)
      .in('id', [...itemIds])
      .order('id')
      .range(from, to),
  );
  const paid = new Set<string>();
  for (const row of rows) {
    const payments = ((row['invoices'] as { payment_records?: unknown } | null)?.payment_records ??
      []) as Array<{ amount: number; kind: string }>;
    const net = payments.reduce(
      (sum, p) => sum + (p.kind === 'refund' ? -Number(p.amount) : Number(p.amount)),
      0,
    );
    if (net !== 0) paid.add(row['id'] as string);
  }
  return paid;
}

export function repairLooksWrong(anomalies: number, scanned: number): boolean {
  return anomalies > REPAIR_MAX_ABSOLUTE && anomalies > scanned * REPAIR_MAX_RATIO;
}

/**
 * 掃出「active 但**沒有計費模式**」的報名 —— 永遠不進任何 run 的那些（issue #638）。
 *
 * 跟 `scanMealAnomalies` 並列：兩者都是**少收、不會重複收、而且查得到**。
 * 差別是餐費那支查「開了但金額不對」，這支查「**根本沒被開過，而且不會被開**」。
 *
 * 範圍跟 run 挑報名的條件對齊（在籍，或跟著班結束、原本在籍的，#3476）—— 掃一個 run 不會碰的母體沒有意義。
 *
 * ⚠️ **不進 `/repair`**：餐費異常修得動（把金額改回蓋章總額，冪等），
 * 而「該用哪一種計費模式」是**人的決定**，沒有正確答案可以自動填。
 */
async function scanEnrollmentsWithoutBillingMode(
  supabase: SupabaseClient,
  orgId: string,
  scope: CampusScope,
): Promise<EnrollmentBillingModeCheck[]> {
  const select: string =
    `id, student_id, class_id, billing_mode, ${WITH_CLASS_EMBED}` +
    (scope === null ? '' : ', classes!inner(campus_id)');
  const data = await mustReadAll('沒有計費模式的報名', (from, to) => {
    let query = supabase
      .from('enrollments')
      .select(select)
      .eq('org_id', orgId)
      .eq('enrollment_end_snapshots.status', 'active')
      .or(orEndedWithClass('active'))
      .is('billing_mode', null);
    if (scope !== null) query = query.in('classes.campus_id', [...scope]);
    return query.order('id').range(from, to);
  });

  return detectEnrollmentsWithoutBillingMode(
    ((data ?? []) as unknown as Array<Record<string, unknown>>).map((row) => ({
      id: row['id'] as string,
      studentId: row['student_id'] as string,
      classId: row['class_id'] as string,
      billingMode: (row['billing_mode'] as string | null) ?? null,
    })),
  );
}

/** 月與期各講各的：月說月份，期說開始日前 45 天內才能開 */
const tooEarlyBody = (body: { periodMonth?: string }) =>
  ({
    error: body.periodMonth
      ? '還沒到可以開帳的月份'
      : '這一期還沒到可以開帳的時候（開始日前 45 天內才能開）',
    code: 'TOO_EARLY',
  }) as const;

interface RunBody {
  readonly periodMonth?: string;
  readonly billingPeriodId?: string;
}

/** 一次 run 要開什麼 —— 開帳（POST /）與預覽（POST /preview）共用同一份，**不會各算各的** */
interface RunPlan {
  readonly isMonthRun: boolean;
  readonly range: { start: string; end: string };
  readonly periodMonth: string | null;
  readonly billingPeriodId: string | null;
  /** 這次開出的帳單備註（`lib/billing-run-note.ts`）；預覽數「開過幾張」也認它 */
  readonly runNote: string;
  readonly plannedTuition: ReturnType<typeof planTuitionItems>;
  /** 有待開餐費的學生 × 分校（已套分校範圍） */
  readonly meals: ReadonlyArray<{ studentId: string; campusId: string }>;
  /** 餐費收到哪一天（含）：月底與開帳日（台北今天）取早的。還沒到的餐可能會改，留到下次（R13 A，#3248） */
  readonly mealThrough: string;
  /** 範圍內、這個週期至少有一筆學費已經開過的學生（預覽的「已開過」用） */
  readonly tuitionBilledStudents: Set<string>;
  readonly dueDays: number;
  /** 班延期、學費還沒改到這段的（#3529）：這次先不開 */
  readonly periodMoves: readonly PeriodMove[];
  /** 延長或重開過、這期要等排課的班（`classesAwaitingSchedule`）：這次不開學費（#3469） */
  readonly heldForSchedule: readonly {
    readonly classId: string;
    readonly className: string;
    readonly enrollments: number;
  }[];
  /** 班級在這期當中結束的報名 → 那班（R26 預覽提醒；照原價開，不折算） */
  readonly endingClassOf: ReadonlyMap<string, EndingClass>;
  /** 停權過、但數不出停幾堂的報名：照開，預覽提醒財務自己看（#3455） */
  readonly suspendedUncounted: ReadonlyMap<
    string,
    { readonly className: string; readonly uncounted: Uncounted }
  >;
  /** 學費用到還沒排的課的報名 → 班（預覽一班一行用，#3501） */
  readonly unscheduledClassOf: ReadonlyMap<
    string,
    { readonly classId: string; readonly className: string }
  >;
}

/** 這期當中結束的班（R26）：預覽寫「這班 2/10 結束，2 月只上 2 堂」 */
interface EndingClass {
  readonly classId: string;
  readonly className: string;
  readonly endDate: string;
  /** 這期開始到結束日（含）沒停課的堂數 */
  readonly sessions: number;
}

/** 沒停掉的課（含調到別天的、停課已補的） */
const LESSON_STATES: ReadonlySet<string> = new Set(['held', 'moved', 'made_up']);

/**
 * 開帳前的讀取與規劃。讀取失敗丟 `ReadFailed`（呼叫端在寫入前中止）；期不存在回 `'NOT_FOUND'`；月／期還沒到可以開帳的時候回 `'TOO_EARLY'`（月最多到下個月、期開始日 45 天內）。
 */
async function planRun(
  supabase: SupabaseClient,
  db: Queryable,
  orgId: string,
  scope: CampusScope,
  body: RunBody,
): Promise<RunPlan | 'NOT_FOUND' | 'TOO_EARLY'> {
  const isMonthRun = Boolean(body.periodMonth);
  let range: { start: string; end: string };
  let billingPeriodId: string | null = null;
  let calendarId: string | null = null;
  let periodMonth: string | null = null;
  let runNote: string;

  const today = getCurrentTaipeiDateString();
  if (isMonthRun) {
    if (monthTooFarAhead(body.periodMonth as string, today)) return 'TOO_EARLY';
    range = monthRange(body.periodMonth as string);
    periodMonth = range.start;
    runNote = monthRunNote(periodMonth);
  } else {
    // 讀不到 ≠ 不存在：錯誤時丟 ReadFailed（500），不是 404
    const period = mustRead(
      '收費期間',
      await supabase
        .from('billing_periods')
        .select('id, calendar_id, name, start_date, end_date')
        .eq('id', body.billingPeriodId as string)
        .eq('org_id', orgId)
        .maybeSingle(),
    );
    if (!period) return 'NOT_FOUND';
    if (periodTooFarAhead((period as Record<string, unknown>)['start_date'] as string, today)) {
      return 'TOO_EARLY';
    }

    const row = period as Record<string, unknown>;
    range = { start: row['start_date'] as string, end: row['end_date'] as string };
    billingPeriodId = row['id'] as string;
    calendarId = row['calendar_id'] as string;
    runNote = periodRunNote(row['name'] as string);
  }

  // ── 學費候選 ────────────────────────────────────────────
  // 受限者只挑班在範圍內的報名（空範圍 → `in.()` 零筆，fail-closed）。
  // 撈到底：大校的 active 報名會超過 1000 筆（#1934），少撈的那些這個月就沒開到
  // 班一律帶：名字與結束日是 R26 要的；受限者另用 campus_id 篩
  const enrollmentSelect =
    'id, status, student_id, class_id, billable_from, effective_to, last_day_until, created_at, agreed_amount, adjustment_note, fee_templates(amount, calendar_id), classes!inner(name, end_date, campus_id)';
  const enrollmentRows = await mustReadAll('學費候選報名', (from, to) => {
    let enrollmentQuery = supabase
      .from('enrollments')
      .select(`${enrollmentSelect}, ${CLASS_END_EMBED}`)
      .eq('org_id', orgId)
      .eq('status', 'active')
      .eq('billing_mode', isMonthRun ? 'monthly' : 'period');
    if (scope !== null) enrollmentQuery = enrollmentQuery.in('classes.campus_id', [...scope]);
    return enrollmentQuery.order('id').range(from, to);
  });
  // 班提前結束跟著改成退班的（#3459）：原本在讀、最後上課日落在這期裡的照收到結束那天（乙：只收上到的）。
  // 只看 active 的話，結束日在月中、當月帳還沒開的那幾天永遠不會收
  const endedWithClassRows = await mustReadAll('隨班結束的報名', (from, to) => {
    let q = supabase
      .from('enrollments')
      .select(
        `${enrollmentSelect}, ${CLASS_END_EMBED.replace('enrollment_end_snapshots(', 'enrollment_end_snapshots!inner(')}`,
      )
      .eq('org_id', orgId)
      .eq('status', 'withdrawal')
      .eq('enrollment_end_snapshots.status', 'active')
      .gte('effective_to', range.start)
      .eq('billing_mode', isMonthRun ? 'monthly' : 'period');
    if (scope !== null) q = q.in('classes.campus_id', [...scope]);
    return q.order('id').range(from, to);
  });
  enrollmentRows.push(...endedWithClassRows);

  // 期 run：只收方案指到這期期制的報名。沒有方案（或方案沒有期制）的期繳報名不屬於任何期制，
  // 不會被任何期 run 開（ponytail: 開帳後的掃描還沒涵蓋這種，見 PR 後續）
  const inThisCalendar = (row: Record<string, unknown>) =>
    isMonthRun ||
    (row['fee_templates'] as { calendar_id?: string | null } | null)?.calendar_id === calendarId;
  // ── 折算依據（#2961）：按堂時撈這段期間全機構沒停課的課堂，依班分組 ──
  // ponytail: 不帶 class_id 過濾（上千個 id 放網址會 414），整個機構一期的課堂翻頁撈完；
  // 大校一學期上萬列時改成 SQL 端依班 count
  const org = mustRead(
    '折算依據與帳單期限設定',
    await supabase
      .from('organizations')
      .select('proration_basis, invoice_due_days')
      .eq('id', orgId)
      .maybeSingle(),
  ) as { proration_basis?: ProrationBasis; invoice_due_days?: number } | null;
  const basis: ProrationBasis = org?.proration_basis === 'days' ? 'days' : 'sessions';
  // 這期的堂（#3480）：停課留在分母、歸期看原本那天。按天的機構也要：堂數記在明細上（#3501）
  const classIds = [...new Set(enrollmentRows.map((row) => row['class_id'] as string))];
  const sessionsOf = await sqlRead(
    '折算用課堂',
    billableSessions(db, { orgId, classIds, period: range }),
  );
  const daysOf = await sqlRead('班的起訖日', classDays(db, { orgId, classIds }));

  const othersOf = await sqlRead(
    '同班的其他報名',
    otherEnrollments(db, { orgId, enrollmentIds: enrollmentRows.map((r) => r['id'] as string) }),
  );

  /** 算這筆報名要付哪幾堂用的 */
  const termsOf = (row: Record<string, unknown>) => ({
    studentId: row['student_id'] as string,
    effectiveFrom: row['billable_from'] as string,
    effectiveTo: (row['effective_to'] as string | null) ?? null,
    lastDayUntil: (row['last_day_until'] as string | null) ?? null,
    createdAt: row['created_at'] as string,
    classEndDate: (row['classes'] as { end_date?: string | null } | null)?.end_date ?? null,
    classEnd: classEndOf(row as unknown as ClassEndRow),
    others: othersOf.get(row['id'] as string) ?? [],
  });

  // ── 停權期間沒來的堂不收（#3455）：跟恢復時補開同一支 ──
  const inScope = enrollmentRows.filter(inThisCalendar);
  const pausedIds = await sqlRead(
    '停權過的報名',
    everSuspended(
      db,
      orgId,
      inScope.map((row) => row['id'] as string),
    ),
  );
  const suspendedOf = await sqlRead(
    '停權沒上的堂',
    countSuspended(
      db,
      orgId,
      inScope
        .filter((row) => pausedIds.has(row['id'] as string))
        .map((row) => {
          const terms = termsOf(row);
          const to = terms.effectiveTo ?? range.end;
          const sessions = sessionsOf.get(row['class_id'] as string);
          return {
            enrollmentId: row['id'] as string,
            sessions,
            payable: payableSessions(countableRows(sessions), terms, range).filter(
              (s) => s.payable,
            ),
            active: {
              start: terms.effectiveFrom > range.start ? terms.effectiveFrom : range.start,
              end: to < range.end ? to : range.end,
            },
          };
        }),
    ),
  );

  const candidates: TuitionCandidate[] = inScope.map((row) => ({
    suspended: suspendedOf.get(row['id'] as string),
    enrollmentId: row['id'] as string,
    sessions: billableCounts(sessionsOf.get(row['class_id'] as string), termsOf(row), range),
    studentId: row['student_id'] as string,
    campusId: (row['classes'] as { campus_id: string }).campus_id,
    // agreed_amount 優先 —— 議價是常態，價目表只是定價（規則 2）
    fullAmount: Number(
      row['agreed_amount'] ?? (row['fee_templates'] as { amount?: number } | null)?.amount ?? 0,
    ),
    // 換過計費方式的從新方式那天起算（#3373），不然另一種方式收過的會再收一次
    effectiveFrom: row['billable_from'] as string,
    effectiveTo: (row['effective_to'] as string | null) ?? null,
    classEndDate: (row['classes'] as { end_date?: string | null } | null)?.end_date ?? null,
    classDays: daysOf.get(row['class_id'] as string) ?? null,
    // 談定 0 元（不是 null）＝免收生，照開 0 元明細；原因寫在明細上
    waivedNote:
      row['agreed_amount'] != null && Number(row['agreed_amount']) === 0
        ? (row['adjustment_note'] as string | null)?.trim() || '免收'
        : null,
  }));

  // ── 班延期（#3529）：學費該改到這段、還沒處理的先不開，不然同一筆會收兩次 ──
  // 只留這次本來會開的人：改成月繳的不寫在期繳那次
  const billable = new Set(candidates.map((x) => x.enrollmentId));
  const moves = (
    await sqlRead('班延期待改期的學費', periodMoves(db, { orgId, classIds, scope, today }))
  ).filter(
    (m) => billable.has(m.enrollmentId) && range.start <= m.startsOn && m.startsOn <= range.end,
  );
  const held = new Set(moves.map((m) => m.enrollmentId));

  // ── 冪等：這個週期已經開過帳的報名 ──────────────────────
  // ⚠️ 這支少看到一筆就是重複開帳（invoice_items 沒有 UNIQUE 擋）。所以：id 不放網址（414）、
  // 列不能被 1000 截斷、讀不到就中止。作廢單上的學費列不算開過（#898 裁決 B）
  let alreadyBilled = new Set<string>();
  if (candidates.length > 0) {
    const enrollmentIds = candidates.map((candidate) => candidate.enrollmentId);
    alreadyBilled = await sqlRead(
      '已開帳的學費（冪等）',
      alreadyBilledViaSql(db, { orgId, enrollmentIds, periodMonth, billingPeriodId }),
    );
  }

  const planned = planTuitionItems(
    candidates.filter((x) => !held.has(x.enrollmentId)),
    alreadyBilled,
    range,
    basis,
  );

  // ── 延長或重開過的班（#3469），這期一堂沒停的課都沒有：先不開，排好課再開一次（哪幾期算見 `classesAwaitingSchedule`）──
  const classOf = new Map(enrollmentRows.map((r) => [r['id'] as string, r['class_id'] as string]));
  const noLesson = (id: string) =>
    !(sessionsOf.get(classOf.get(id)!)?.rows ?? []).some(
      // 沒有 id 的是照固定課表推算、還沒排的（#3501），不算
      (x) => x.sessionId !== null && LESSON_STATES.has(x.state),
    );
  const unscheduledIds = planned.map((t) => t.enrollmentId).filter(noLesson);
  const reopened = await sqlRead(
    '延長或重開過、要等排課的班',
    classesAwaitingSchedule(db, {
      orgId,
      classIds: [...new Set(unscheduledIds.map((id) => classOf.get(id)!))],
      period: range,
    }),
  );
  const waiting = new Set(unscheduledIds.filter((id) => reopened.has(classOf.get(id)!)));
  const plannedTuition = planned.filter((t) => !waiting.has(t.enrollmentId));

  const tuitionBilledStudents = new Set(
    candidates.filter((x) => alreadyBilled.has(x.enrollmentId)).map((x) => x.studentId),
  );

  // ── 餐費：只有月 run 處理，而且跟著月份走 ─────────────────
  let meals: RunPlan['meals'] = [];
  const mealThrough = range.end < today ? range.end : today;
  if (isMonthRun) {
    // 一天一列：全校一個月輕鬆破千，所以在 SQL 取 distinct
    meals = await sqlRead(
      '待開餐費',
      unbilledMealsViaSql(db, { orgId, through: mealThrough, scope }),
    );
  }

  const dueDays = Number(org?.invoice_due_days ?? 14);

  // ── R26：這期當中結束的班（照原價開，預覽提醒只上幾堂）────────────
  const rowById = new Map(enrollmentRows.map((row) => [row['id'] as string, row]));
  const endingRows = plannedTuition
    .map((t) => rowById.get(t.enrollmentId)!)
    .filter((row) =>
      classEndsWithin(
        (row['classes'] as { end_date?: string | null } | null)?.end_date ?? null,
        range,
      ),
    );
  const endingClassOf = new Map<string, EndingClass>();
  if (endingRows.length > 0) {
    for (const row of endingRows) {
      const cls = row['classes'] as { name: string; end_date: string };
      const classId = row['class_id'] as string;
      endingClassOf.set(row['id'] as string, {
        classId,
        className: cls.name,
        endDate: cls.end_date,
        // 「1 月只上 2 堂」：結束日以前、沒停掉的
        sessions: (sessionsOf.get(classId)?.rows ?? []).filter(
          (x) => x.originalDate <= cls.end_date && LESSON_STATES.has(x.state),
        ).length,
      });
    }
  }

  return {
    isMonthRun,
    range,
    periodMonth,
    billingPeriodId,
    runNote,
    plannedTuition,
    meals,
    mealThrough,
    tuitionBilledStudents,
    dueDays,
    periodMoves: moves,
    heldForSchedule: [...reopened].map((classId) => {
      const ids = [...waiting].filter((id) => classOf.get(id) === classId);
      const className = (rowById.get(ids[0]!)!['classes'] as { name: string }).name;
      return { classId, className, enrollments: ids.length };
    }),
    endingClassOf,
    suspendedUncounted: new Map(
      plannedTuition.flatMap(({ enrollmentId }) => {
        const uncounted = suspendedOf.get(enrollmentId)?.uncounted;
        if (!uncounted || uncounted === 'whole') return [];
        const className = (rowById.get(enrollmentId)!['classes'] as { name: string }).name;
        return [[enrollmentId, { className, uncounted }] as const];
      }),
    ),
    unscheduledClassOf: new Map(
      plannedTuition
        .filter((t) => t.unscheduled)
        .map(({ enrollmentId }) => {
          const row = rowById.get(enrollmentId)!;
          const className = (row['classes'] as { name: string }).name;
          return [enrollmentId, { classId: row['class_id'] as string, className }];
        }),
    ),
  };
}

/** 一班一列，算幾位（同一位有兩筆只算一次） */
const movesByClass = (moves: readonly PeriodMove[]) => {
  const byClass = new Map<string, { move: PeriodMove; who: Map<string, PeriodMove['blocked']> }>();
  for (const move of moves) {
    const row = byClass.get(move.classId) ?? { move, who: new Map() };
    row.who.set(move.enrollmentId, move.blocked);
    byClass.set(move.classId, row);
  }
  return [...byClass.values()].map(({ move, who }) => {
    const count = (blocked: string) => [...who.values()].filter((b) => b === blocked).length;
    const billingChanged = count('BILLING_CHANGED');
    const leaving = count('LEAVES_BEFORE_OPENING');
    return {
      classId: move.classId,
      className: move.className,
      opensOn: move.opensOn,
      enrollments: who.size - billingChanged - leaving,
      billingChanged,
      leaving,
    };
  });
};

const RunBodySchema = z
  .object({
    /** 月 run */
    periodMonth: YearMonthSchema.optional(),
    /** 期 run */
    billingPeriodId: DbUuidSchema.optional(),
    dueDate: z.string().date().optional(),
  })
  .refine((v) => Boolean(v.periodMonth) !== Boolean(v.billingPeriodId), {
    message: 'periodMonth 與 billingPeriodId 二擇一',
  });

const app = new OpenAPIHono<AppEnv>();

// ============================================================
// POST /api/billing-runs
// ============================================================
app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['BillingRuns'],
    summary: '執行帳務作業（月或期）',
    request: {
      body: {
        content: {
          'application/json': {
            schema: RunBodySchema,
          },
        },
      },
      // 整批開帳只開頂欄那間分校（#2924 A2，擁有者 12-09 裁）：同 preview，只能縮小權限範圍
      query: z.object({ campusId: DbUuidSchema.optional() }),
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              invoicesCreated: z.number(),
              tuitionItems: z.number(),
              mealItems: z.number(),
              mealRecordsSettled: z.number(),
              /** 這次開出的帳單合計（學費＋餐費） */
              totalAmount: z.number(),
              /** 三步式月結的安全網 —— 非空代表有 item 金額對不上蓋章總額 */
              anomalies: z.array(AnomalySchema),
              /**
               * **active 但沒有計費模式的報名**（#638）—— 非空代表有人永遠收不到錢。
               * 跟 `anomalies` 不同：那些是開了但金額不對，這些是**根本不會被開**。
               */
              enrollmentsWithoutBillingMode: z.array(EnrollmentWithoutBillingModeSchema),
              /**
               * 沒開成的學生（#1943）：那位學生的寫入整筆回滾、沒有留下任何帳單。**重跑 run 會補開**（冪等）。
               * 非空時前端要明顯列出，不能只是一個成功 toast
               */
              failedStudents: z.array(FailedStudentSchema),
              pausedStudents: z.array(PausedStudentSchema),
            }),
          },
        },
      },
      400: { description: '錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      404: {
        description: '收費期間不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: {
        description: '讀取失敗（沒有寫入），或開帳後的異常掃描失敗',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const scope = campusFilterIds(getCampusScope(c), c.req.valid('query').campusId);
    const body = c.req.valid('json');
    // 台北時間，不是 UTC —— 見 lib/taipei-date.ts 檔頭
    const issuedAt = getCurrentTaipeiDateString();
    const dueError = dueBeforeIssueError(body.dueDate, issuedAt);
    if (dueError) return c.json(dueError, 400);

    // 開帳的寫入一律經 pool（每位學生一筆交易，#1943）。pool 不在就 500，**不退回沒有交易的舊寫法**
    // （kb/wiki/architecture/pg-pool-writes.md 規則 6）—— 那條就是這張要修的 bug
    const pool = c.get('auth')?.pool;
    if (!pool) {
      console.error('[billing-runs] 沒有 pg pool，不開帳');
      return c.json({ error: '帳務作業暫時無法執行，請稍後再試', code: 'POOL_UNAVAILABLE' }, 500);
    }
    const db = pool;

    // ── 開帳前的讀取：任何一段失敗都在寫入之前中止（#1934）──────────
    let plan: RunPlan;
    try {
      const planned = await planRun(supabase, db, orgId, scope, body);
      if (planned === 'NOT_FOUND') {
        return c.json({ error: '收費期間不存在', code: 'NOT_FOUND' }, 404);
      }
      if (planned === 'TOO_EARLY') return c.json(tooEarlyBody(body), 400);
      plan = planned;
    } catch (err) {
      if (!(err instanceof ReadFailed)) throw err;
      console.error(`[billing-runs] 開帳前讀取失敗，沒有寫入：${err.message}`);
      return c.json(READ_FAILED_BODY, 500);
    }
    const {
      isMonthRun,
      periodMonth,
      billingPeriodId,
      plannedTuition,
      meals,
      mealThrough,
      dueDays,
    } = plan;

    const bills = planBills(plannedTuition, meals);

    let invoicesCreated = 0;
    let tuitionItems = 0;
    let mealItems = 0;
    let mealRecordsSettled = 0;
    let totalAmount = 0;

    let dueDate = body.dueDate ?? null;
    if (!dueDate) {
      // 純日曆字串運算，跟 addDaysToDateString 同一支邏輯，不要各自重寫一份
      dueDate = addDaysToDateString(issuedAt, dueDays);
    }

    // ── 寫入：每張帳單（學生 × 分校）一筆交易（#1943、#3298）────────────
    // 一張失敗只回滾它自己、記下來繼續下一位；已經 COMMIT 的是真的開好了，所以整體回 200，
    // 沒開成的列在 failedStudents（畫面要明顯列出，重跑會補開，計畫席 10-23）。
    // 原始錯誤只進 log，不放進回應（可能帶 SQL 細節）
    const failed: Array<{ studentId: string; code: string }> = [];
    const paused: Array<{ studentId: string; code: string }> = [];
    for (const { studentId, campusId, tuition, withMeal } of bills) {
      try {
        const result = await withTx(pool, (tx) =>
          billStudent(tx, {
            orgId,
            userId,
            studentId,
            campusId,
            issuedAt,
            dueDate: dueDate as string,
            invoiceNote: plan.runNote,
            periodMonth,
            billingPeriodId,
            tuition,
            withMeal,
            mealThrough,
          }),
        );
        invoicesCreated += 1;
        tuitionItems += result.tuitionItems;
        if (result.mealItem) mealItems += 1;
        mealRecordsSettled += result.mealRecords;
        totalAmount += result.amount;
      } catch (err) {
        // 交易裡重查後沒東西可開（別的 run 先開了）：略過，不算失敗
        if (err instanceof NothingToBill) continue;
        if (err instanceof PausedForRenewal) {
          paused.push({ studentId, code: 'RENEWAL_PENDING' });
          continue;
        }
        const code = (err as { code?: string })?.code;
        console.error(
          `[billing-runs] 學生 ${studentId} 開帳失敗（已回滾）：${code ?? ''} ${err instanceof Error ? err.message : String(err)}`,
        );
        failed.push({ studentId, code: 'WRITE_FAILED' });
      }
    }
    // 兩校各一張都沒開成的學生只列一次
    const failedStudents = await namesOf(db, orgId, uniqueByStudent(failed));
    const pausedStudents = (await namesOf(db, orgId, uniqueByStudent(paused))).map(
      ({ studentId, studentName }) => ({
        studentId,
        studentName,
      }),
    );

    // 開帳已經寫完；這裡失敗不能當成「沒有異常」回 200。重跑 run 是冪等的（學費查衍生列、餐費靠蓋章）
    let anomalies: MealItemAnomaly[];
    let enrollmentsWithoutBillingMode: EnrollmentBillingModeCheck[];
    try {
      anomalies = await scanMealAnomalies(supabase, orgId, scope, c.get('auth')?.pool);
      enrollmentsWithoutBillingMode = await scanEnrollmentsWithoutBillingMode(
        supabase,
        orgId,
        scope,
      );
    } catch (err) {
      if (!(err instanceof ReadFailed)) throw err;
      console.error(`[billing-runs] 開帳後的異常掃描失敗：${err.message}`);
      return c.json(
        {
          error: `帳單已開立 ${invoicesCreated} 張，但異常掃描失敗，請到帳務異常頁重新掃描`,
          code: 'SCAN_FAILED_AFTER_RUN',
        },
        500,
      );
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'billing_run',
        resourceName: isMonthRun ? (periodMonth as string) : (billingPeriodId as string),
        action: 'run',
        details: {
          invoicesCreated,
          tuitionItems,
          mealItems,
          anomalies: anomalies.length,
          enrollmentsWithoutBillingMode: enrollmentsWithoutBillingMode.length,
          failedStudents: failedStudents.length,
          pausedStudents: pausedStudents.length,
        },
      },
      waitUntilFrom(c),
    );

    return c.json(
      {
        invoicesCreated,
        tuitionItems,
        mealItems,
        mealRecordsSettled,
        totalAmount,
        anomalies,
        enrollmentsWithoutBillingMode,
        failedStudents,
        pausedStudents,
      },
      200,
    );
  },
);

// ============================================================
// POST /api/billing-runs/preview —— 按之前先看會開多少錢給誰（不寫入）
//
// 跟 POST / 走同一支 `planRun`：挑誰、算多少一行不另寫。餐費金額是同一組條件在 SQL 裡加總，
// 期 run 的略過也是 `billStudent` 那條「有處理中的續課異動」。交易外的讀取，跟真的按下去之間
// 若有人補登或別人先開了，以按下去那一刻為準（開完的結果畫面會再報一次實際張數與金額）。
// ============================================================
app.openapi(
  createRoute({
    method: 'post',
    path: '/preview',
    tags: ['BillingRuns'],
    summary: '帳務作業預覽（月或期），不寫入',
    request: {
      body: { content: { 'application/json': { schema: RunBodySchema } } },
      // 帳務頁色面「預計約 NT$ X」跟頂欄分校走（色面的開出／已收也是）；只能縮小權限範圍，撐不大
      query: z.object({ campusId: DbUuidSchema.optional() }),
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              /** 幾位學生 */
              students: z.number(),
              /** 會開幾張帳單：一位學生 × 一間分校一張（#3298），跨校學生兩張 */
              invoices: z.number(),
              tuitionEnrollments: z.number(),
              tuitionTotal: z.number(),
              /** 會開進帳單的餐記錄份數（期 run 恆 0） */
              mealRecords: z.number(),
              mealTotal: z.number(),
              /** 這個週期已經開過、這次不會再開的學生數 */
              alreadyBilledStudents: z.number(),
              /** 這一筆（月／期）開帳已經開出的有效帳單張數；手動開的單不算 */
              invoicesAlreadyOpened: z.number(),
              /**
               * 班級在這期當中結束、照原價開的（R26）：一班一列，行政看了決定要不要少收。
               * `sessions`＝這期開始到結束日沒停課的堂數；`enrollments`＝這次會開學費的報名數
               */
              endingClasses: z.array(
                z.object({
                  classId: DbUuidSchema,
                  className: z.string(),
                  endDate: z.string(),
                  sessions: z.number(),
                  enrollments: z.number(),
                }),
              ),
              /** 停權過、數不出停幾堂（`none_scheduled` 這期還沒排課、`open_ended` 後面的課還沒排）：照原價開，財務自己看要不要少收（#3455） */
              suspendedUncounted: z.array(
                z.object({
                  studentName: z.string().nullable(),
                  className: z.string(),
                  uncounted: z.enum(['none_scheduled', 'open_ended']),
                }),
              ),
              /**
               * 有人的學費是用還沒排的課折算的（#3501）：一班一列，行政可以先排好課再開。
               * `sessions`＝這班這期幾堂，`unscheduled`＝其中幾堂還沒排、照固定課表數；
               * `unscheduled` null＝照天數算：`sessions` null 是後面沒有固定課表，0 是這期一堂都沒有。`enrollments`＝受影響的報名數
               */
              unscheduledClasses: z.array(
                z.object({
                  classId: DbUuidSchema,
                  className: z.string(),
                  sessions: z.number().nullable(),
                  unscheduled: z.number().nullable(),
                  enrollments: z.number(),
                }),
              ),
              /** 班延期、學費還沒改到這段的（#3529）：一班一列，這次先不開。`enrollments`＝幾位要改期；`billingChanged`＝改過計費方式、要先處理；`leaving`＝開課前就離開、不用處理 */
              periodMoves: z.array(
                z.object({
                  classId: DbUuidSchema,
                  className: z.string(),
                  opensOn: z.string(),
                  enrollments: z.number(),
                  billingChanged: z.number(),
                  leaving: z.number(),
                }),
              ),
              /** 延長或重開過、這期還沒排課的班（#3469）：一班一列，這次不開學費，排好課再開一次 */
              heldForSchedule: z.array(
                z.object({
                  classId: DbUuidSchema,
                  className: z.string(),
                  enrollments: z.number(),
                }),
              ),
              /** 這次會略過的學生（期 run：續課異動處理中） */
              skipped: z.array(
                z.object({
                  studentId: DbUuidSchema,
                  studentName: z.string().nullable(),
                  reason: z.enum(['RENEWAL_PENDING']),
                }),
              ),
            }),
          },
        },
      },
      400: { description: '錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      404: {
        description: '收費期間不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '讀取失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const scope = campusFilterIds(getCampusScope(c), c.req.valid('query').campusId);
    const body = c.req.valid('json');
    const db = c.get('auth')?.pool;
    if (!db) {
      console.error('[billing-runs] 沒有 pg pool，不預覽');
      return c.json({ error: '帳務作業暫時無法執行，請稍後再試', code: 'POOL_UNAVAILABLE' }, 500);
    }

    try {
      const plan = await planRun(supabase, db, orgId, scope, body);
      if (plan === 'NOT_FOUND') {
        return c.json({ error: '收費期間不存在', code: 'NOT_FOUND' }, 404);
      }
      if (plan === 'TOO_EARLY') return c.json(tooEarlyBody(body), 400);

      // 期 run 有處理中續課異動的學生整位略過（同 billStudent，只擋期 run 的學費）
      const tuitionStudents = [...new Set(plan.plannedTuition.map((t) => t.studentId))];
      const paused = plan.isMonthRun
        ? new Set<string>()
        : await sqlRead('續課異動', pendingRenewalStudentsViaSql(db, orgId, tuitionStudents));
      const tuition = plan.plannedTuition.filter((t) => !paused.has(t.studentId));
      const bills = planBills(tuition, plan.meals);
      const toBill = new Set(bills.map((bill) => bill.studentId));

      const meal = await sqlRead(
        '待開餐費合計',
        // 期 run 不收餐費
        plan.isMonthRun
          ? unbilledMealTotalsViaSql(db, { orgId, through: plan.mealThrough, scope })
          : Promise.resolve({ records: 0, total: 0 }),
      );

      const billed = new Set(plan.tuitionBilledStudents);
      if (!plan.isMonthRun) {
        // #2924 A10：待繳費報名的首期單已掛這期＝這期開過了（只算數，不進候選）
        const pendingFirst = await sqlRead(
          '待繳費報名的首期單',
          pendingFirstBilledStudentsViaSql(db, {
            orgId,
            billingPeriodId: plan.billingPeriodId as string,
            scope,
          }),
        );
        for (const studentId of pendingFirst) billed.add(studentId);
      }
      if (plan.isMonthRun) {
        const mealBilled = await sqlRead(
          '已開餐費',
          billedMealStudentsViaSql(db, {
            orgId,
            start: plan.range.start,
            end: plan.range.end,
            scope,
          }),
        );
        for (const studentId of mealBilled) billed.add(studentId);
      }

      // 手動開的單不算：月只認月 run 的備註；期認期 run 的備註＋明細掛這期（期改名也認得，
      // 見 lib/billing-run-note.ts）。受限者只數自己看得到的（invoiceInScope）
      const opened = await mustReadAll('這一筆開過的帳單', (from, to) => {
        const select: string =
          'id, campus_id' +
          (plan.isMonthRun
            ? ''
            : ', run_items:invoice_items!inner(billing_period_id, original_billing_period_id)');
        const query = supabase
          .from('invoices')
          .select(select)
          .eq('org_id', orgId)
          .is('voided_at', null);
        return (
          plan.isMonthRun
            ? query.eq('note', plan.runNote)
            : query
                .like('note', PERIOD_RUN_NOTE_LIKE)
                .or(openedInPeriod(plan.billingPeriodId as string), {
                  referencedTable: 'run_items',
                })
        )
          .order('id')
          .range(from, to);
      });
      const invoicesAlreadyOpened = opened.filter((row) => invoiceInScope(row, scope)).length;
      for (const studentId of toBill) billed.delete(studentId);

      const skipped = (
        await namesOf(
          db,
          orgId,
          [...paused].map((studentId) => ({ studentId, code: 'RENEWAL_PENDING' })),
        )
      ).map(({ studentId, studentName }) => ({
        studentId,
        studentName,
        reason: 'RENEWAL_PENDING' as const,
      }));

      const uncounted = tuition.filter((t) => plan.suspendedUncounted.has(t.enrollmentId));
      const uncountedNames = new Map(
        (
          await namesOf(
            db,
            orgId,
            uncounted.map(({ studentId }) => ({ studentId, code: 'SUSPENDED' })),
          )
        ).map((s) => [s.studentId, s.studentName]),
      );

      const ending = new Map<string, EndingClass & { enrollments: number }>();
      for (const t of tuition) {
        const cls = plan.endingClassOf.get(t.enrollmentId);
        if (!cls) continue;
        const prev = ending.get(cls.classId);
        ending.set(cls.classId, { ...cls, enrollments: (prev?.enrollments ?? 0) + 1 });
      }
      const endingClasses = [...ending.values()].sort(
        (a, b) => a.endDate.localeCompare(b.endDate) || a.className.localeCompare(b.className),
      );

      const unscheduled = new Map<
        string,
        {
          classId: string;
          className: string;
          sessions: number | null;
          unscheduled: number | null;
          enrollments: number;
        }
      >();
      for (const t of tuition) {
        if (!t.unscheduled) continue;
        const cls = plan.unscheduledClassOf.get(t.enrollmentId)!;
        unscheduled.set(cls.classId, {
          ...cls,
          sessions: t.unscheduled.total,
          unscheduled: t.unscheduled.count,
          enrollments: (unscheduled.get(cls.classId)?.enrollments ?? 0) + 1,
        });
      }

      return c.json(
        {
          students: toBill.size,
          invoices: bills.length,
          tuitionEnrollments: tuition.length,
          tuitionTotal: tuition.reduce((sum, t) => sum + t.amount, 0),
          mealRecords: meal.records,
          mealTotal: meal.total,
          alreadyBilledStudents: billed.size,
          invoicesAlreadyOpened,
          endingClasses,
          suspendedUncounted: uncounted.map((t) => ({
            studentName: uncountedNames.get(t.studentId) ?? null,
            ...plan.suspendedUncounted.get(t.enrollmentId)!,
          })),
          unscheduledClasses: [...unscheduled.values()].sort((a, b) =>
            a.className.localeCompare(b.className),
          ),
          periodMoves: movesByClass(plan.periodMoves),
          heldForSchedule: [...plan.heldForSchedule],
          skipped,
        },
        200,
      );
    } catch (err) {
      if (!(err instanceof ReadFailed)) throw err;
      console.error(`[billing-runs] 預覽讀取失敗：${err.message}`);
      return c.json(READ_FAILED_BODY, 500);
    }
  },
);

// ============================================================
// GET /api/billing-runs/anomalies —— 隨時重掃
// ============================================================
app.openapi(
  createRoute({
    method: 'get',
    path: '/anomalies',
    tags: ['BillingRuns'],
    summary: '少收錢的兩種狀態：餐費金額對不上、以及沒有計費模式的報名',
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              data: z.array(AnomalySchema),
              /** #638 —— 這一支是「查得到」的正主，所以新的偵測放這裡不只放 run 的回應 */
              enrollmentsWithoutBillingMode: z.array(EnrollmentWithoutBillingModeSchema),
            }),
          },
        },
      },
      500: {
        description: '讀取失敗',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const scope = getCampusScope(c);
    try {
      const anomalies = await scanMealAnomalies(supabase, orgId, scope, c.get('auth')?.pool);
      const enrollmentsWithoutBillingMode = await scanEnrollmentsWithoutBillingMode(
        supabase,
        orgId,
        scope,
      );
      return c.json({ data: anomalies, enrollmentsWithoutBillingMode }, 200);
    } catch (err) {
      if (!(err instanceof ReadFailed)) throw err;
      console.error(`[billing-runs] 異常掃描讀取失敗：${err.message}`);
      return c.json(READ_FAILED_BODY, 500);
    }
  },
);

// ============================================================
// POST /api/billing-runs/repair —— 把餐費 item 的金額修回蓋章總額
//
// 可重跑、冪等：金額已經對的不會被動到（`detectMealItemAnomalies` 只回不一致的）。
// ============================================================
app.openapi(
  createRoute({
    method: 'post',
    path: '/repair',
    tags: ['BillingRuns'],
    summary: '修補餐費明細金額',
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              repaired: z.number(),
              /** 帳單已有收款、這次沒改的筆數（仍列在 remaining 裡） */
              skippedPaid: z.number(),
              remaining: z.array(AnomalySchema),
            }),
          },
        },
      },
      409: {
        description: '對不上的筆數比例異常（多於 3 筆且超過掃描總數 20%），沒有修改',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: {
        description: '修補前的掃描讀取失敗（沒有修改），或修補後的重掃失敗',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const scope = getCampusScope(c);

    // 掃描讀不到就一筆都不改：讀成空的蓋章總額會把每筆應收算成 0（#1934）
    let anomalies: MealItemAnomaly[];
    let scanned: number;
    try {
      ({ anomalies, scanned } = await scanMealItems(supabase, orgId, scope, c.get('auth')?.pool));
    } catch (err) {
      if (!(err instanceof ReadFailed)) throw err;
      console.error(`[billing-runs] repair 前的掃描讀取失敗，沒有修改：${err.message}`);
      return c.json(READ_FAILED_BODY, 500);
    }

    if (repairLooksWrong(anomalies.length, scanned)) {
      console.error(
        `[billing-runs] repair 擋下：${anomalies.length}／${scanned} 筆對不上，比例異常，沒有修改`,
      );
      return c.json(
        {
          error: `${scanned} 筆餐費明細裡有 ${anomalies.length} 筆對不上，比例異常，這次沒有修改任何金額。請聯絡系統管理員確認`,
          code: 'REPAIR_RATIO_TOO_HIGH',
        },
        409,
      );
    }

    // 帳單已經有收款的不改金額，只留在 remaining 裡列出（使用者 10-23 裁定）。讀不到就一筆都不改
    let paid: Set<string>;
    try {
      paid = await paidMealItems(
        supabase,
        orgId,
        anomalies.map((a) => a.invoiceItemId),
        c.get('auth')?.pool,
      );
    } catch (err) {
      if (!(err instanceof ReadFailed)) throw err;
      console.error(`[billing-runs] repair 前的收款讀取失敗，沒有修改：${err.message}`);
      return c.json(READ_FAILED_BODY, 500);
    }
    const toRepair = anomalies.filter((a) => !paid.has(a.invoiceItemId));

    for (const anomaly of toRepair) {
      await supabase
        .from('invoice_items')
        .update({ amount: anomaly.expectedAmount })
        .eq('id', anomaly.invoiceItemId);
    }

    if (anomalies.length > 0) {
      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'billing_run',
          action: 'repair',
          details: { repaired: toRepair.length, skippedPaid: paid.size },
        },
        waitUntilFrom(c),
      );
    }

    let remaining: MealItemAnomaly[];
    try {
      remaining = await scanMealAnomalies(supabase, orgId, scope, c.get('auth')?.pool);
    } catch (err) {
      if (!(err instanceof ReadFailed)) throw err;
      console.error(`[billing-runs] repair 後的重掃失敗：${err.message}`);
      return c.json(
        {
          error: `已修補 ${toRepair.length} 筆，但重新掃描失敗，請到帳務異常頁重掃`,
          code: 'SCAN_FAILED_AFTER_REPAIR',
        },
        500,
      );
    }
    return c.json({ repaired: toRepair.length, skippedPaid: paid.size, remaining }, 200);
  },
);

export default app;
