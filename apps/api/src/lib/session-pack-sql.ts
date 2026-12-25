import type { AttendanceStatus } from './session-pack';
import type { Queryable } from './identity-sql';

/**
 * 堂數帳「這個學生在這個班、沒停課的課堂上有哪些出勤」，改走 pg（#1928）。
 *
 * 原本兩步：先撈這個班**歷來所有**沒停課課堂的 event_id，再 `.in('event_id', 那一串)` 撈出勤。
 * 班開越久清單越長 → 414 → 錯誤被吞 → 已扣 0、剩餘＝已購；超過 1000 堂還會被 `max_rows` 截斷。
 * 這裡一條 SQL：子查詢挑課堂（條件跟原本一字不差：同班、`status <> 'cancelled'`、有 event），
 * 依狀態數好回傳。**扣不扣的規則不在這裡**：呼叫端照舊交給 `countDeductedSessions`。
 *
 * 用 `event_id in (子查詢)` 而不是 join：跟原本的 `.in()` 同一個語意（同一個 event 被兩堂課指到也只算一次）。
 * 試聽的堂不算（R35，#3231）：這個學生以試聽身分上的堂（`trial_sessions`，申請已排定或已完成，同
 * `lib/trial-roster.ts`）不扣，之後報名同一班也不回頭扣。不能用報名開始日分 —— 可以試聽當天就報名。
 *
 * 失敗一律丟例外，呼叫端回 500。
 */
export async function attendanceStatusesViaSql(
  db: Queryable,
  p: {
    readonly orgId: string;
    readonly classId: string;
    readonly studentId: string;
    /** 改成堂數制的起算日（#3373）：之前照月繳或期繳上的課不扣堂。null＝從頭算 */
    readonly since: string | null;
    /** 只算到這天；`before` 有給時，那天只算這時刻之前開始的課（退班，#3300） */
    readonly until?: { readonly date: string; readonly before: string | null };
  },
): Promise<AttendanceStatus[]> {
  const { rows } = await db.query(
    `select ar.status, count(*)::int as n
       from public.attendance_records ar
      where ar.student_id = $3::uuid
        and ar.event_id in (
          select s.event_id from public.sessions s
           where s.org_id = $1::uuid
             and s.class_id = $2::uuid
             and s.status <> 'cancelled'
             and ($5::date is null or s.session_date < $5::date
                  or (s.session_date = $5::date and ($6::time is null or s.start_time < $6::time)))
             and s.event_id is not null
             and not exists (
               select 1
                 from public.trial_sessions ts
                 join public.trial_requests tr on tr.id = ts.trial_request_id
                where ts.session_id = s.id
                  and tr.org_id = $1::uuid
                  and tr.student_id = $3::uuid
                  and tr.status in ('scheduled', 'completed'))
             and ($4::date is null or s.session_date >= $4::date))
      group by ar.status`,
    [p.orgId, p.classId, p.studentId, p.since, p.until?.date ?? null, p.until?.before ?? null],
  );
  return (rows as Array<{ status: AttendanceStatus; n: number }>).flatMap((r) =>
    Array<AttendanceStatus>(r.n).fill(r.status),
  );
}
