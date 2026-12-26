import type { SupabaseClient } from '@supabase/supabase-js';

import { CARD_ON_DAY_SQL, SESSION_ENDED_SQL } from './card-days';
import type { Queryable } from './identity-sql';
import {
  LEAVE_WINDOW_COLUMNS,
  leaveCoversSession,
  toLeaveWindow,
  type LeaveWindow,
} from './leave-covers-session';
import type { AttendanceStatus } from './session-pack';
import { ENROLLED_STATUS_SQL } from './session-roster';

/**
 * `s` 這堂不是這個學生（`$3`，機構 `$1`）的試聽（R35，#3231）：以試聽身分上的堂（`trial_sessions`，
 * 申請已排定或已完成，同 `lib/trial-roster.ts`）不扣堂，之後報名同一班也不回頭扣。
 * 不能用報名開始日分 —— 可以試聽當天就報名。有紀錄、沒紀錄的兩支都要帶
 */
const NOT_OWN_TRIAL_SQL = `not exists (
  select 1
    from public.trial_sessions ts
    join public.trial_requests tr on tr.id = ts.trial_request_id
   where ts.session_id = s.id
     and tr.org_id = $1::uuid
     and tr.student_id = $3::uuid
     and tr.status in ('scheduled', 'completed'))`;

/**
 * 堂數帳「這個學生在這個班、沒停課的課堂上有哪些出勤」，改走 pg（#1928）。
 *
 * 原本兩步：先撈這個班**歷來所有**沒停課課堂的 event_id，再 `.in('event_id', 那一串)` 撈出勤。
 * 班開越久清單越長 → 414 → 錯誤被吞 → 已扣 0、剩餘＝已購；超過 1000 堂還會被 `max_rows` 截斷。
 * 這裡一條 SQL：子查詢挑課堂（條件跟原本一字不差：同班、`status <> 'cancelled'`、有 event），
 * 依狀態數好回傳。**扣不扣的規則不在這裡**：呼叫端照舊交給 `countDeductedSessions`。
 *
 * 用 `event_id in (子查詢)` 而不是 join：跟原本的 `.in()` 同一個語意（同一個 event 被兩堂課指到也只算一次）。
 * 試聽的堂不算（`NOT_OWN_TRIAL_SQL`）。
 *
 * 失敗一律丟例外，呼叫端回 500。
 */
export async function attendanceStatusesViaSql(
  db: Queryable,
  p: { readonly orgId: string; readonly classId: string; readonly studentId: string },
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
             and s.event_id is not null
             and ${NOT_OWN_TRIAL_SQL})
      group by ar.status`,
    [p.orgId, p.classId, p.studentId],
  );
  return (rows as Array<{ status: AttendanceStatus; n: number }>).flatMap((r) =>
    Array<AttendanceStatus>(r.n).fill(r.status),
  );
}

/**
 * 日到班的課上完了、他在籍、沒有紀錄也沒請假 → 缺席，照扣一堂（擁有者 2026-12-24 裁 R8 補充，#3281）。
 * 那天整間分校沒有任何一張卡就不算（`CARD_ON_DAY_SQL`）。跟學生頁、家長端寫「沒到」的那幾堂是同一批；
 * 不寫 `absent` 進 `attendance_records`，補登成出席後改由紀錄扣那一堂。
 *
 * `leaves` 是他所有的假單：蓋到這堂的不在這裡扣（請假扣不扣看班級設定，由出勤紀錄的 `on_leave` 算）。
 */
export async function unrecordedAbsences(
  db: Queryable,
  p: { readonly orgId: string; readonly classId: string; readonly studentId: string },
  leaves: readonly LeaveWindow[],
): Promise<AttendanceStatus[]> {
  const { rows } = await db.query(
    `select s.id as "sessionId", s.session_date::text as date,
            to_char(s.start_time, 'HH24:MI') as "startTime", to_char(s.end_time, 'HH24:MI') as "endTime"
       from public.sessions s
       join public.classes c on c.id = s.class_id
       join public.campuses ca on ca.id = c.campus_id and ca.attendance_mode = 'daily_checkin'
      where s.org_id = $1::uuid
        and s.class_id = $2::uuid
        and s.status <> 'cancelled'
        and ${SESSION_ENDED_SQL}
        and ${CARD_ON_DAY_SQL}
        and ${NOT_OWN_TRIAL_SQL}
        and exists (
          select 1 from public.enrollments e
           where e.class_id = s.class_id
             and e.student_id = $3::uuid
             and ${ENROLLED_STATUS_SQL}
             and e.effective_from <= s.session_date
             and (e.effective_to is null or e.effective_to >= s.session_date))
        and not exists (
          select 1 from public.attendance_records ar
           where ar.event_id = s.event_id and ar.student_id = $3::uuid)`,
    [p.orgId, p.classId, p.studentId],
  );
  return (
    rows as Array<{
      sessionId: string;
      date: string;
      startTime: string | null;
      endTime: string | null;
    }>
  )
    .filter((s) => !leaves.some((leave) => leaveCoversSession(leave, s)))
    .map(() => 'absent');
}

/**
 * 算「剩幾堂」要數的全部狀態：有紀錄的＋日到班沒來、沒有紀錄的（#3281）。
 * 管理端堂數帳與家長繳費頁都讀這一支，兩邊才不會對不上（#3383）。失敗一律丟例外：
 * 假單讀不到不能當成沒請假，那會把請假的堂當沒來扣掉。呼叫端要先確認這個學生在自己的範圍內。
 */
export async function packStatusesViaSql(
  supabase: SupabaseClient,
  db: Queryable,
  who: { readonly orgId: string; readonly classId: string; readonly studentId: string },
): Promise<AttendanceStatus[]> {
  const { data, error } = await supabase
    .from('leave_requests')
    .select(LEAVE_WINDOW_COLUMNS)
    .eq('org_id', who.orgId)
    .eq('student_id', who.studentId);
  if (error) throw new Error(`請假讀取失敗：${error.message}`);
  return [
    ...(await attendanceStatusesViaSql(db, who)),
    ...(await unrecordedAbsences(
      db,
      who,
      ((data ?? []) as Array<Record<string, unknown>>).map(toLeaveWindow),
    )),
  ];
}
