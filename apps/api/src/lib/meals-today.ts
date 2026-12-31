import type { CampusScope } from './campus-scope';
import type { Queryable } from './identity-sql';
import { leaveCoversSession, toLeaveWindow } from './leave-covers-session';
import { MEAL_ENROLLED_ON_SESSION_SQL, MEAL_TRIAL_SQL } from './session-meals';

/**
 * 今天誰訂了便當（#3705 D）：給沒有財務權限的管理員看的唯讀名單。
 *
 * 只回 {@link MealTodayRow} 這幾欄 —— **沒有任何金額、收不收費、結算、備註**；要加欄位先想普通該不該看到
 * （契約 meals-today-3705 斷言整個 key 集合）。
 *
 * - 列誰：`date` 那天有訂、餐記的分校在 `campusIds` 內（`null`＝不篩）
 * - `sessions`：那天沒停、班在 `campusIds` 內、便當算他有課的每一堂 —— 跟停課調課的便當同一句
 *   （`MEAL_ENROLLED_ON_SESSION_SQL`：待繳費算、停權不算；試聽也算，`MEAL_TRIAL_SQL`）
 * - `classElsewhere`：`sessions` 是空的，但他那天在 `campusIds` 外有課 —— 不回那些班名（#2138）
 * - `onLeave`：照堂判（`leaveCoversSession`），一天兩堂只請一堂的只標那堂
 *
 * 任何一段查詢失敗都丟錯（呼叫端回 500），不回空名單：空的會被當成「今天沒人訂」（#2962）
 */
export interface MealTodayRow {
  readonly studentId: string;
  readonly studentName: string;
  readonly campusName: string;
  readonly sessions: Array<{
    readonly className: string;
    readonly startTime: string;
    readonly onLeave: boolean;
  }>;
  readonly classElsewhere: boolean;
}

export async function mealsToday(
  db: Queryable,
  input: { readonly orgId: string; readonly date: string; readonly campusIds: CampusScope },
): Promise<MealTodayRow[]> {
  const { orgId, date } = input;
  const campusIds = input.campusIds ? [...input.campusIds] : null;
  const { rows: meals } = await db.query(
    `select m.student_id, st.name as student_name, cp.name as campus_name
       from public.meal_records m
       join public.students st on st.id = m.student_id
       join public.campuses cp on cp.id = m.campus_id
      where m.org_id = $1::uuid and m.meal_date = $2::date and m.ordered
        and ($3::uuid[] is null or m.campus_id = any($3::uuid[]))`,
    [orgId, date, campusIds],
  );
  if (meals.length === 0) return [];
  const studentIds = (meals as Array<{ student_id: string }>).map((m) => m.student_id);

  const { rows: sessions } = await db.query(
    `select distinct t.student_id, s.id as session_id, c.name as class_name, c.campus_id,
            to_char(s.start_time, 'HH24:MI:SS') as start_time,
            to_char(s.end_time, 'HH24:MI:SS') as end_time
       from (select e.student_id, s.id as session_id
               from public.enrollments e
               join public.sessions s on s.org_id = e.org_id and s.class_id = e.class_id
              where e.org_id = $1::uuid and e.student_id = any($2::uuid[])
                and s.session_date = $3::date and ${MEAL_ENROLLED_ON_SESSION_SQL}
             union
             select tr.student_id, ts.session_id
               from public.trial_requests tr
               join public.trial_sessions ts on ts.trial_request_id = tr.id
              where tr.org_id = $1::uuid and tr.student_id = any($2::uuid[]) and ${MEAL_TRIAL_SQL}) t
       join public.sessions s on s.id = t.session_id and s.org_id = $1::uuid
       join public.classes c on c.id = s.class_id
      where s.session_date = $3::date and s.status <> 'cancelled'`,
    [orgId, studentIds, date],
  );

  const { rows: leaves } = await db.query(
    `select lr.student_id, lr.start_date::text, lr.end_date::text,
            to_char(lr.start_time, 'HH24:MI:SS') as start_time,
            to_char(lr.end_time, 'HH24:MI:SS') as end_time,
            coalesce((select json_agg(json_build_object(
                        'session_id', b.session_id,
                        'sessions', (select json_build_object('session_date', x.session_date::text)
                                       from public.sessions x where x.id = b.session_id)))
                        from public.leave_request_sessions b where b.leave_request_id = lr.id),
                     '[]'::json) as leave_request_sessions
       from public.leave_requests lr
      where lr.org_id = $1::uuid and lr.student_id = any($2::uuid[])
        and lr.start_date <= $3::date and lr.end_date >= $3::date`,
    [orgId, studentIds, date],
  );

  type SessionRow = {
    student_id: string;
    session_id: string;
    class_name: string;
    campus_id: string;
    start_time: string | null;
    end_time: string | null;
  };
  const inScope = (campusId: string) => campusIds === null || campusIds.includes(campusId);
  const leavesOf = (studentId: string) =>
    (leaves as Array<Record<string, unknown>>)
      .filter((l) => l['student_id'] === studentId)
      .map(toLeaveWindow);

  return (meals as Array<{ student_id: string; student_name: string; campus_name: string }>)
    .map((m) => {
      const mine = (sessions as SessionRow[]).filter((s) => s.student_id === m.student_id);
      const here = mine.filter((s) => inScope(s.campus_id));
      const windows = leavesOf(m.student_id);
      return {
        studentId: m.student_id,
        studentName: m.student_name,
        campusName: m.campus_name,
        sessions: here
          .sort((a, b) => (a.start_time ?? '').localeCompare(b.start_time ?? ''))
          .map((s) => ({
            className: s.class_name,
            startTime: (s.start_time ?? '').slice(0, 5),
            onLeave: windows.some((w) =>
              leaveCoversSession(w, {
                sessionId: s.session_id,
                date,
                startTime: s.start_time,
                endTime: s.end_time,
              }),
            ),
          })),
        classElsewhere: here.length === 0 && mine.length > 0,
      };
    })
    .sort((a, b) => a.studentName.localeCompare(b.studentName, 'zh-Hant'));
}
