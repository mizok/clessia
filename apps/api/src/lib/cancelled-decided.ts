import type { Queryable } from './identity-sql';
import { checkRevoke, REVOKE_BLOCK_MESSAGE } from './refund-revoke';
import { attendanceStatusesViaSql } from './session-pack-sql';
import { invoiceSessions, type SessionsError } from './session-waivers';
import { addDaysToDateString, taipeiTimeOf } from './taipei-date';

/**
 * 停課頁「已經選過的」與點某位的灰框（#3572；定稿第二十四版 v19-01b、v23-64）。
 *
 * 已經選過＝`session_waivers` 停課來源、有 `decided_at` 的列（停課頁寫的退錢、不退）。退錢的撤回走帳單的
 * `POST /api/invoices/{id}/refunds/{actionId}/revoke`（#3434），能不能撤用同一支 `checkRevoke`（R22：
 * 已經重新收款的不能改）；不退的撤回走 `DELETE /api/cancelled-unmade/keeps`，沒有擋的情況。
 */

export interface DecidedPerson {
  readonly enrollmentId: string;
  readonly studentId: string;
  readonly studentName: string;
  readonly choice: 'refund' | 'keep';
  readonly reason: string;
  readonly decidedBy: string | null;
  /** 台北日期 YYYY-MM-DD */
  readonly decidedOn: string;
  /** 退錢才有：撤回要帶的帳單與退費那筆 */
  readonly invoiceId: string | null;
  readonly actionId: string | null;
  /**
   * 退錢：這筆一共少收多少（同一個 refund_action_id 的 `session_waivers` 加總＝撤回會一起拿掉的金額）。
   * 一筆涵蓋好幾堂時每一列都是同一個總額，畫面照 `actionDates` 寫「連同 1/20、1/22 共少收 1,000 元」，不是每堂各少收。
   * 不退：null（沒少收，不是「少收 0 元」）。沒有財務權限由路由拿掉。
   */
  readonly amount: number | null;
  /** 退錢：這筆涵蓋的堂（日期由舊到新，含這一堂），撤回時一起回到還沒決定；不退：空 */
  readonly actionDates: readonly string[];
  /** 不能改的那句話（null＝可以改） */
  readonly locked: string | null;
}

export interface DecidedSession {
  readonly sessionId: string;
  readonly classId: string;
  readonly className: string;
  readonly sessionDate: string;
  readonly startTime: string;
  readonly people: readonly DecidedPerson[];
}

export async function decidedSessions(
  db: Queryable,
  input: { orgId: string; campusIds: readonly string[] | null },
): Promise<DecidedSession[]> {
  const { rows } = await db.query(
    `select w.session_id, s.class_id, c.name as class_name, s.session_date::text as session_date,
            to_char(s.start_time, 'HH24:MI') as start_time,
            w.enrollment_id, e.student_id, st.name as student_name, w.amount, w.keep_reason, w.reason, w.invoice_id, w.refund_action_id,
            (select u.name from public.ba_user u where u.id = coalesce(w.decided_by, w.created_by)) as decided_by,
            to_char(w.decided_at at time zone 'Asia/Taipei', 'YYYY-MM-DD') as decided_on,
            act.total as action_total, act.dates as action_dates
       from public.session_waivers w
       join public.sessions s on s.id = w.session_id
       join public.classes c on c.id = s.class_id
       join public.enrollments e on e.id = w.enrollment_id
       join public.students st on st.id = e.student_id
       left join lateral (
         select sum(w2.amount)::int as total, array_agg(s2.session_date::text order by s2.session_date, s2.start_time) as dates
           from public.session_waivers w2
           join public.sessions s2 on s2.id = w2.session_id
          where w2.refund_action_id = w.refund_action_id
       ) act on w.refund_action_id is not null
      where w.org_id = $1::uuid and w.source = 'class_cancel' and w.decided_at is not null
        and ($2::uuid[] is null or c.campus_id = any($2::uuid[]))
      order by s.session_date, c.name, s.start_time, s.id, w.enrollment_id`,
    [input.orgId, input.campusIds],
  );
  const raw = rows as Array<{
    session_id: string;
    class_id: string;
    class_name: string;
    session_date: string;
    start_time: string;
    enrollment_id: string;
    student_id: string;
    student_name: string;
    amount: number;
    keep_reason: string | null;
    reason: string | null;
    invoice_id: string | null;
    refund_action_id: string | null;
    decided_by: string | null;
    decided_on: string;
    action_total: number | null;
    action_dates: string[] | null;
  }>;
  // 一筆退費常涵蓋好幾堂：同一筆只查一次
  const locks = new Map<string, string | null>();
  for (const r of raw) {
    if (!r.refund_action_id || !r.invoice_id || locks.has(r.refund_action_id)) continue;
    const c = await checkRevoke(db, {
      orgId: input.orgId,
      invoiceId: r.invoice_id,
      actionId: r.refund_action_id,
      lock: false,
    });
    locks.set(
      r.refund_action_id,
      'block' in c
        ? c.block === 'not-found'
          ? '找不到這筆退費'
          : REVOKE_BLOCK_MESSAGE[c.block]
        : null,
    );
  }
  const out = new Map<string, DecidedSession & { people: DecidedPerson[] }>();
  for (const r of raw) {
    let s = out.get(r.session_id);
    if (!s) {
      s = {
        sessionId: r.session_id,
        classId: r.class_id,
        className: r.class_name,
        sessionDate: r.session_date,
        startTime: r.start_time,
        people: [],
      };
      out.set(r.session_id, s);
    }
    const refund = r.refund_action_id !== null;
    s.people.push({
      enrollmentId: r.enrollment_id,
      studentId: r.student_id,
      studentName: r.student_name,
      choice: refund ? 'refund' : 'keep',
      reason: (refund ? r.reason : r.keep_reason) ?? '',
      decidedBy: r.decided_by,
      decidedOn: r.decided_on,
      invoiceId: refund ? r.invoice_id : null,
      actionId: r.refund_action_id,
      amount: refund ? r.action_total : null,
      actionDates: refund ? (r.action_dates ?? []) : [],
      locked: refund ? (locks.get(r.refund_action_id!) ?? null) : null,
    });
  }
  return [...out.values()];
}

export interface MemberSummary {
  /** 這期排了幾堂（#3480 `periodSessions`，同退費視窗 `invoiceSessions`） */
  readonly sessions: number;
  /** 出缺席照 `attendanceStatusesViaSql`（行政、家長端、退班結算同一個數字） */
  readonly attended: number;
  readonly onLeave: number;
  readonly absent: number;
  /** 停課沒補的那幾天 */
  readonly cancelled: readonly string[];
  readonly future: number;
}

/**
 * 點某位的灰框：一位學生在一張帳單（一期）上的堂數與出缺席。
 *
 * ponytail: 出缺席照實際上課那天落在這期的堂數（`attendanceStatusesViaSql` 用 session_date 圈）；
 * 調課跨期的那一堂期別照原本那天，兩邊可能差一堂。要完全一致得讓那支吃 session id 清單。
 */
export async function memberSummary(
  db: Queryable,
  input: { orgId: string; invoiceId: string; enrollmentId: string; now: Date; today: string },
): Promise<MemberSummary | SessionsError> {
  const list = await invoiceSessions(db, input);
  if (typeof list === 'string') return list;
  const { rows } = await db.query(
    `select class_id, student_id from public.enrollments where org_id = $1::uuid and id = $2::uuid`,
    [input.orgId, input.enrollmentId],
  );
  const e = rows[0] as { class_id: string; student_id: string };
  const dates = list.map((s) => s.date).sort();
  const last = dates[dates.length - 1]!;
  const statuses = await attendanceStatusesViaSql(db, {
    orgId: input.orgId,
    classId: e.class_id,
    studentId: e.student_id,
    enrollmentId: input.enrollmentId,
    since: dates[0]!,
    // 算到現在（這期還沒結束）或這期最後一堂那天為止
    until:
      input.today <= last
        ? { date: input.today, before: taipeiTimeOf(input.now) }
        : { date: addDaysToDateString(last, 1), before: null },
  });
  const count = (k: string) => statuses.filter((s) => s === k).length;
  return {
    sessions: list.length,
    attended: count('present'),
    onLeave: count('on_leave'),
    absent: count('absent'),
    cancelled: list.filter((s) => s.state === 'cancelled').map((s) => s.date),
    future: list.filter((s) => s.state === 'future').length,
  };
}
