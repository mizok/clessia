import type { PoolClient } from 'pg';

import { invoiceMoney, writeLowerInTx, type InvoiceMoney } from './cancelled-unmade';
import type { Queryable } from './identity-sql';
import { pushFor } from './notify-schedule';
import { billableSessions, forStudent, payableSessions, sessionCounts } from './period-sessions';
import { monthRange, sessionsFee, type DateRange } from './proration';
import { activatePendingOnInvoice, completeRequestsOnInvoice } from './record-payment';
import { ENROLLMENT_PAUSES_SQL, isOnDayRoster, toEnrollmentRange } from './session-roster';
import { classFeeLeft } from './session-waivers';
import { cancelMeals } from './withdraw-settlement';

/**
 * 刪課的課表更正（#3481，擁有者 12-30 定案、反方席 10 點）：照堂數折算的人當場少收、那天的餐、通知家長。
 * 少收多少由系統先算、財務可改（〔改〕）—— 停課、退班那些仍是財務自己填（12-27），這是唯一的例外：
 * 帳單上本來就印著折算的算式，刪掉一堂有固定答案。
 */

export interface FixRow {
  readonly enrollmentId: string;
  readonly studentId: string;
  readonly studentName: string;
  readonly invoiceId: string;
  /** 月繳寫「這個月」、期繳寫「這期」（第 10 點） */
  readonly term: boolean;
  /** 照算式：刪之前、刪之後這人這期的學費 */
  readonly before: number;
  readonly after: number;
  /** 系統建議少收：`before − after`，不超過 `left` */
  readonly suggested: number;
  /** 這張帳單上這班還剩的學費（〔改〕的上限，第 3 點） */
  readonly left: number;
  readonly expected: InvoiceMoney;
}

export interface FixMeal {
  readonly studentId: string;
  readonly name: string;
  /** 已經開進帳單：取消會改帳單金額，要財務權限（第 5 點） */
  readonly invoiced: boolean;
  readonly price: number;
  /** 開在哪張（鎖帳單用） */
  readonly invoiceId: string | null;
}

export interface FixPlan {
  readonly rows: readonly FixRow[];
  readonly meals: readonly FixMeal[];
}

interface FixSession {
  readonly id: string;
  readonly classId: string;
  readonly sessionDate: string;
}

interface EnrollmentRow {
  id: string;
  student_id: string;
  student_name: string;
  billing_mode: 'monthly' | 'period';
  effective_from: string;
  effective_to: string | null;
  last_day_until: string | null;
  created_at: string;
  class_end: string | null;
  full_amount: number | null;
  calendar_id: string | null;
}

/**
 * 誰算「照堂數折算的人」：機構按堂折算、月繳或期繳、不是免收、那期的學費開在沒作廢的帳單上且記了堂數
 * （照天數開的 `billed_sessions` 是 null）、那堂算在他要上的堂裡（同停課名單：`billableSessions` → `payableSessions`）、
 * 開帳時沒因停權扣掉那堂、算出來真的少收、這張還有學費可以減。
 *
 * 少收＝`sessionsFee(全額, P, T) − sessionsFee(全額, P−1, T−1)`，每次照現在的課表重算：同月刪第二堂接著上次的算（第 1 點）。
 * 繳整月的分子分母一起減 1，算出來是 0，自然不列。
 * ponytail: 停權扣過堂的用「P 減扣掉的堂數」一次算，開帳是先折算再扣（兩次四捨五入），差 1 元由財務〔改〕
 */
const rowsOf = async <T>(db: Queryable, sql: string, values: unknown[]): Promise<T[]> =>
  (await db.query(sql, values)).rows as T[];

export async function planFix(db: Queryable, orgId: string, s: FixSession): Promise<FixPlan> {
  return { rows: await planRows(db, orgId, s), meals: await planMeals(db, orgId, s) };
}

async function planRows(db: Queryable, orgId: string, s: FixSession): Promise<FixRow[]> {
  const org = await rowsOf<{ basis: string }>(
    db,
    'select proration_basis::text as basis from public.organizations where id = $1::uuid',
    [orgId],
  );
  if (org[0]?.basis !== 'sessions') return [];
  const ens = await rowsOf<EnrollmentRow>(
    db,
    `select e.id, e.student_id, st.name as student_name, e.billing_mode::text as billing_mode,
            e.effective_from::text as effective_from, e.effective_to::text as effective_to,
            to_char(e.last_day_until, 'HH24:MI') as last_day_until, e.created_at::text as created_at,
            c.end_date::text as class_end, coalesce(e.agreed_amount, ft.amount)::int as full_amount,
            ft.calendar_id
       from public.enrollments e
       join public.students st on st.id = e.student_id
       join public.classes c on c.id = e.class_id
       left join public.fee_templates ft on ft.id = e.fee_template_id
      where e.org_id = $1::uuid and e.class_id = $2::uuid and e.status <> 'void'
        and e.billing_mode in ('monthly', 'period') and e.agreed_amount is distinct from 0
      order by e.id`,
    [orgId, s.classId],
  );
  const out: FixRow[] = [];
  for (const e of ens) {
    if (!e.full_amount || e.full_amount <= 0) continue;
    const found = await tuitionOf(db, orgId, e, s.sessionDate);
    if (!found) continue;
    const { period, item } = found;
    if (item.deducted?.includes(s.id)) continue;
    const billable = (await billableSessions(db, { orgId, classIds: [s.classId], period })).get(
      s.classId,
    );
    if (!billable || billable.openEnded) continue;
    const rows = billable.rows.map((r) => forStudent(r, e.student_id));
    const enrollment = {
      studentId: e.student_id,
      effectiveFrom: e.effective_from,
      effectiveTo: e.effective_to,
      lastDayUntil: e.last_day_until,
      createdAt: new Date(e.created_at).toISOString(),
      classEndDate: e.class_end,
    };
    const own = payableSessions(rows, enrollment, period).find((r) => r.sessionId === s.id);
    if (!own?.payable) continue;
    const missed = rows.filter((r) => r.sessionId && item.deducted?.includes(r.sessionId)).length;
    const fee = (c: { total: number; payable: number }) =>
      c.payable - missed >= c.total
        ? e.full_amount!
        : sessionsFee(e.full_amount!, c.payable - missed, c.total);
    const before = fee(sessionCounts(rows, enrollment, period));
    const after = fee(
      sessionCounts(
        rows.filter((r) => r.sessionId !== s.id),
        enrollment,
        period,
      ),
    );
    if (before - after <= 0) continue;
    const left = await classFeeLeft(db, { orgId, invoiceId: item.invoiceId, enrollmentId: e.id });
    if (left <= 0) continue;
    const money = (await invoiceMoney(db, orgId, [item.invoiceId])).get(item.invoiceId)!;
    out.push({
      enrollmentId: e.id,
      studentId: e.student_id,
      studentName: e.student_name,
      invoiceId: item.invoiceId,
      term: e.billing_mode === 'period',
      before,
      after,
      suggested: Math.min(before - after, left),
      left,
      expected: money,
    });
  }
  return out;
}

/** 那天那期的學費明細（沒作廢、記了堂數）；月繳看那個月、期繳看那堂落在的那期 */
async function tuitionOf(
  db: Queryable,
  orgId: string,
  e: EnrollmentRow,
  date: string,
): Promise<{
  period: DateRange;
  item: { invoiceId: string; deducted: readonly string[] | null };
} | null> {
  let period: DateRange = monthRange(date);
  let bpId: string | null = null;
  if (e.billing_mode === 'period') {
    if (!e.calendar_id) return null;
    const rows = await rowsOf<{ id: string; start_date: string; end_date: string }>(
      db,
      `select id, start_date::text as start_date, end_date::text as end_date from public.billing_periods
        where org_id = $1::uuid and calendar_id = $2::uuid and $3::date between start_date and end_date`,
      [orgId, e.calendar_id, date],
    );
    if (!rows[0]) return null;
    period = { start: rows[0].start_date, end: rows[0].end_date };
    bpId = rows[0].id;
  }
  const rows = await rowsOf<{ invoice_id: string; deducted: string[] | null }>(
    db,
    `select ii.invoice_id, ii.suspended_session_ids as deducted
       from public.invoice_items ii join public.invoices i on i.id = ii.invoice_id
      where i.org_id = $1::uuid and i.voided_at is null and ii.type = 'tuition'
        and ii.enrollment_id = $2::uuid and ii.billed_sessions is not null
        and (case when $3::uuid is null then ii.period_month = $4::date else ii.billing_period_id = $3::uuid end)
      order by i.created_at limit 1`,
    [orgId, e.id, bpId, period.start],
  );
  return rows[0]
    ? { period, item: { invoiceId: rows[0].invoice_id, deducted: rows[0].deducted } }
    : null;
}

/** 那天這班有訂餐、而且那天沒有別的課的孩子（有別的課的餐照舊、不列） */
async function planMeals(db: Queryable, orgId: string, s: FixSession): Promise<FixMeal[]> {
  const rows = await rowsOf<{
    student_id: string;
    name: string;
    invoiced: boolean;
    price: number;
    invoice_id: string | null;
  }>(
    db,
    `select distinct on (st.id) st.id as student_id, st.name, m.invoice_item_id is not null as invoiced,
            m.unit_price::int as price, ii.invoice_id
       from public.meal_records m
       join public.students st on st.id = m.student_id
       left join public.invoice_items ii on ii.id = m.invoice_item_id
      where m.org_id = $1::uuid and m.meal_date = $2::date and m.ordered and m.cancelled_batch_id is null
        and exists (select 1 from public.enrollments en
                     where en.student_id = m.student_id and en.class_id = $3::uuid and en.org_id = m.org_id
                       and en.status <> 'void')
        and not exists (select 1 from public.sessions x
                          join public.enrollments e2 on e2.class_id = x.class_id and e2.org_id = x.org_id
                           and e2.student_id = m.student_id and e2.status <> 'void'
                           and e2.effective_from <= x.session_date
                           and (e2.effective_to is null or e2.effective_to >= x.session_date)
                         where x.org_id = m.org_id and x.session_date = m.meal_date
                           and x.id <> $4::uuid and x.status <> 'cancelled')
      order by st.id, st.name`,
    [orgId, s.sessionDate, s.classId, s.id],
  );
  return rows
    .map((r) => ({
      studentId: r.student_id,
      name: r.name,
      invoiced: r.invoiced,
      price: r.price,
      invoiceId: r.invoice_id,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));
}

/** 送來的決定：少收的人（金額可以〔改〕）、那天的餐取消或保留 */
export interface FixDecision {
  readonly rows: ReadonlyArray<{
    readonly enrollmentId: string;
    readonly amount: number;
    readonly expected: InvoiceMoney;
  }>;
  readonly meals: ReadonlyArray<{ readonly studentId: string; readonly cancel: boolean }>;
}

export type FixProblem =
  /** 名單變了（有人加進來、餐被改了…）或應收、已繳變了：重新載入（第 4 點） */
  | { readonly code: 'STALE' }
  | { readonly code: 'AMOUNT'; readonly enrollmentId: string; readonly left: number }
  /** 要少收、或取消已開帳的餐，卻沒有財務權限（第 5 點） */
  | { readonly code: 'FINANCE_REQUIRED' };

/** 送來的決定跟現在算的對不對得上；對不上回原因（交易內、鎖過之後再判一次） */
export function checkDecision(
  plan: FixPlan,
  d: FixDecision,
  canFinance: boolean,
): FixProblem | null {
  const sameSet = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && [...a].sort().join() === [...b].sort().join();
  if (
    !sameSet(
      plan.rows.map((r) => r.enrollmentId),
      d.rows.map((r) => r.enrollmentId),
    ) ||
    !sameSet(
      plan.meals.map((m) => m.studentId),
      d.meals.map((m) => m.studentId),
    )
  )
    return { code: 'STALE' };
  for (const r of d.rows) {
    const p = plan.rows.find((x) => x.enrollmentId === r.enrollmentId)!;
    if (p.expected.total !== r.expected.total || p.expected.netPaid !== r.expected.netPaid)
      return { code: 'STALE' };
    if (!Number.isInteger(r.amount) || r.amount < 1 || r.amount > p.left)
      return { code: 'AMOUNT', enrollmentId: r.enrollmentId, left: p.left };
  }
  const touchesBill =
    plan.rows.length > 0 ||
    d.meals.some((m) => m.cancel && plan.meals.find((x) => x.studentId === m.studentId)!.invoiced);
  if (touchesBill && !canFinance) return { code: 'FINANCE_REQUIRED' };
  return null;
}

/** 寫進去之後每人的結果，給通知與稽核 */
export interface FixWritten {
  readonly rows: ReadonlyArray<
    FixRow & { readonly amount: number; readonly overpaid: boolean; readonly actionId: string }
  >;
  readonly meals: ReadonlyArray<FixMeal & { readonly lowered: number }>;
}

/**
 * 少收與取消餐（呼叫端已經鎖好帳單、報名、那堂）。少收寫一筆 `schedule_fix` 退費動作＋負明細，
 * 不記成錢已退（已繳的自己出現在待退清單）、**不寫 `session_waivers`**（寫了課刪不掉，課刪了也指向不存在的課）。
 * 少收讓帳單付清的，同收款付清：待繳費的報名轉正式、申請完成。
 * 只取消餐、沒有學費要少收的帳單也記一筆（金額 0、只帶 meals），待退清單才標得出課表更正。
 */
export async function writeFixInTx(
  db: PoolClient,
  input: {
    readonly orgId: string;
    readonly userId: string;
    readonly date: string;
    readonly today: string;
    readonly plan: FixPlan;
    readonly decision: FixDecision;
  },
): Promise<FixWritten> {
  const { orgId, userId, plan, decision } = input;
  const md = `${Number(input.date.slice(5, 7))}/${Number(input.date.slice(8, 10))}`;
  const rows: Array<FixWritten['rows'][number]> = [];
  for (const r of plan.rows) {
    const amount = decision.rows.find((x) => x.enrollmentId === r.enrollmentId)!.amount;
    const { actionId } = await writeLowerInTx(db, {
      orgId,
      userId,
      invoiceId: r.invoiceId,
      enrollmentId: r.enrollmentId,
      reason: 'schedule_fix',
      note: SCHEDULE_FIX_NOTE,
      amount,
      label: `${SCHEDULE_FIX_NOTE}：${md} 多排的課已刪除，少收 ${amount.toLocaleString('en-US')} 元`,
    });
    const now = (await invoiceMoney(db, orgId, [r.invoiceId])).get(r.invoiceId)!;
    if (now.netPaid >= now.total && r.expected.netPaid < r.expected.total) {
      await activatePendingOnInvoice(db, orgId, r.invoiceId, input.today);
      await completeRequestsOnInvoice(db, orgId, r.invoiceId);
    }
    rows.push({ ...r, amount, overpaid: now.netPaid > now.total, actionId });
  }

  const meals: Array<FixWritten['meals'][number]> = [];
  /** 只有餐、沒有學費要少收的帳單：一張記一筆 */
  const mealOnly = new Map<string, string>();
  for (const m of plan.meals) {
    if (!decision.meals.find((x) => x.studentId === m.studentId)!.cancel) continue;
    // 先記下開在哪張、哪一筆，cancelMeals 會把 invoice_item_id 清掉
    const { rows: before } = await db.query<{
      id: string;
      item: string | null;
      invoice_id: string | null;
      price: number;
    }>(
      `select m.id, m.invoice_item_id as item, ii.invoice_id, m.unit_price::int as price
         from public.meal_records m left join public.invoice_items ii on ii.id = m.invoice_item_id
        where m.org_id = $1::uuid and m.student_id = $2::uuid and m.meal_date = $3::date and m.ordered`,
      [orgId, m.studentId, input.date],
    );
    await cancelMeals(db, { orgId, cancelMeals: [input.date] }, m.studentId);
    const billed = before.filter((b) => b.item && b.invoice_id);
    for (const b of billed) {
      // 同一張已經有這次的少收動作就掛上去，沒有就記一筆只有餐的
      const own =
        rows.find((r) => r.invoiceId === b.invoice_id)?.actionId ?? mealOnly.get(b.invoice_id!);
      const actionId =
        own ??
        (
          await writeLowerInTx(db, {
            orgId,
            userId,
            invoiceId: b.invoice_id!,
            enrollmentId: null,
            reason: 'schedule_fix',
            note: SCHEDULE_FIX_NOTE,
            amount: 0,
            label: '',
          })
        ).actionId;
      mealOnly.set(b.invoice_id!, actionId);
      // 跟退餐費同一個形狀（refunds.ts）：撤回時把還沒過的餐訂回去
      await db.query(
        `update public.refund_actions set meals = meals || $2::jsonb where id = $1::uuid`,
        [
          actionId,
          JSON.stringify([{ id: b.id, itemId: b.item, price: b.price, date: input.date }]),
        ],
      );
    }
    meals.push({ ...m, lowered: billed.reduce((n, b) => n + b.price, 0) });
  }
  return { rows, meals };
}

/** 明細與退費動作的 note 開頭；前端看這個寫「課表更正」，不寫「沒上的課」 */
export const SCHEDULE_FIX_NOTE = '課表更正';

const WEEKDAY = '日一二三四五六';

/** 通知第一段（家長、學生本人都有）：「國二數學 12/25（四）沒有課。…」 */
export function fixHeadline(className: string, date: string): string {
  const day = WEEKDAY[new Date(`${date}T00:00:00Z`).getUTCDay()];
  return `${className} ${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}（${day}）沒有課。之前課表多排了這一堂，已經更正，其他課照常。造成不便，不好意思。`;
}

/** 家長那則一個孩子的錢與餐（第 6、9、10 點）；`who` 是兩個孩子以上時加的名字 */
export function fixMoneyLines(
  who: string,
  row: { readonly amount: number; readonly term: boolean; readonly overpaid: boolean } | undefined,
  meal: { readonly lowered: number } | undefined,
): string {
  const out: string[] = [];
  if (row) {
    out.push(
      `${who}${row.term ? '這期' : '這個月'}學費少收 ${row.amount.toLocaleString('en-US')} 元。`,
    );
    // 更正後真的多繳才寫；只繳一部分、還有欠的不寫
    if (row.overpaid) out.push('已繳的會退給您。');
  }
  if (meal) {
    out.push(
      `${who}那天的訂餐已取消${meal.lowered > 0 ? `，餐費少收 ${meal.lowered.toLocaleString('en-US')} 元` : ''}。`,
    );
  }
  return out.join('');
}

/**
 * 通知家長與學生本人：課表更正（已停課的不發，家長收過停課通知）。
 * 在刪課的交易內寫好內容——課刪了，事後查不到誰在那堂。收件人同 `notifyParents`：那天在班上的
 * （`isOnDayRoster`：停權日起、補課名單外的不發），操作的人自己不發。學生本人那則沒有金額（第 8 點）。
 * 回通知到的人數（家長＋學生本人，同 notified_count 的算法）。
 */
export async function writeFixNoticesInTx(
  db: PoolClient,
  input: {
    readonly orgId: string;
    readonly actorUserId: string;
    readonly session: FixSession & {
      readonly className: string;
      readonly startTime: string;
      readonly endTime: string;
    };
    readonly written: FixWritten;
  },
): Promise<number> {
  const { orgId, session: s } = input;
  const { rows: lists } = await db.query<{ ids: string[] | null }>(
    `select attendee_ids as ids from public.sessions
      where org_id = $1::uuid and class_id = $2::uuid and session_date = $3::date and status <> 'cancelled'`,
    [orgId, s.classId, s.sessionDate],
  );
  const { rows: ens } = await db.query<{
    student_id: string;
    name: string;
    user_id: string | null;
    can_login: boolean;
    status: string;
    effective_from: string;
    effective_to: string | null;
    last_day_until: string | null;
    enrollment_pauses: Array<{
      kind: 'suspended' | 'unpaid';
      started_at: string | null;
      ended_at: string | null;
    }>;
    parents: string[];
  }>(
    `select e.student_id, st.name, st.user_id, (st.is_active and st.account_active) as can_login,
            e.status::text as status, e.effective_from::text as effective_from,
            e.effective_to::text as effective_to, to_char(e.last_day_until, 'HH24:MI') as last_day_until,
            ${ENROLLMENT_PAUSES_SQL} as enrollment_pauses,
            array(select p.user_id from public.parent_student_relations r
                    join public.parents p on p.id = r.parent_id
                   where r.student_id = st.id and p.org_id = $1::uuid and p.status = 'active'
                     and p.user_id is not null) as parents
       from public.enrollments e join public.students st on st.id = e.student_id
      where e.org_id = $1::uuid and e.class_id = $2::uuid and e.status <> 'void'
      order by e.id`,
    [orgId, s.classId],
  );
  const children = new Map<string, Map<string, string>>();
  const students = new Set<string>();
  for (const e of ens) {
    const range = toEnrollmentRange(e);
    if (
      !isOnDayRoster(
        range,
        e.student_id,
        s.sessionDate,
        lists.map((l) => l.ids),
      )
    )
      continue;
    if (e.user_id && e.can_login && e.user_id !== input.actorUserId) students.add(e.user_id);
    for (const p of e.parents) {
      if (p === input.actorUserId) continue;
      children.set(p, (children.get(p) ?? new Map()).set(e.student_id, e.name));
    }
  }
  const push = pushFor(
    'cancellation',
    [{ date: s.sessionDate, startTime: s.startTime, endTime: s.endTime }],
    new Date(),
  );
  const head = fixHeadline(s.className, s.sessionDate);
  const title = `${s.className} 課表更正`;
  const payload = (body: string, url: string) =>
    JSON.stringify({ title, body, url, ...(push.night ? { nightPush: true } : {}) });
  const notices: Array<[string, 'parent' | 'student', string]> = [];
  for (const [userId, kids] of children) {
    const ids = [...kids.keys()].sort((a, b) =>
      kids.get(a)!.localeCompare(kids.get(b)!, 'zh-Hant'),
    );
    const many = ids.length > 1;
    const money = ids
      .map((id) =>
        fixMoneyLines(
          many ? kids.get(id)! : '',
          input.written.rows.find((r) => r.studentId === id),
          input.written.meals.find((m) => m.studentId === id),
        ),
      )
      .join('');
    notices.push([
      userId,
      'parent',
      payload(
        `${ids.map((id) => kids.get(id)).join('、')} ${head}${money}`,
        ids.length === 1 ? `/parent/schedule?child=${ids[0]}` : '/parent/schedule',
      ),
    ]);
  }
  for (const userId of students)
    notices.push([userId, 'student', payload(head, '/parent/schedule')]);
  for (const [userId, role, body] of notices) {
    await db.query(
      `insert into public.notifications (org_id, user_id, role, kind, dedupe_key, payload, push_status, push_error)
       values ($1::uuid, $2, $3, 'schedule_change', $4, $5::jsonb, $6, $7)
       on conflict (user_id, dedupe_key) do nothing`,
      [
        orgId,
        userId,
        role,
        `schedule_change:${role}:delete:${s.id}:${s.classId}`,
        body,
        push.status,
        push.error,
      ],
    );
  }
  return children.size + students.size;
}
