import type { Queryable } from './identity-sql';
import {
  COUNTED_RECORD_SQL,
  ENROLLED_STATUS_SQL,
  ENROLLMENT_END_SQL,
  ENROLLMENT_PAUSES_SQL,
} from './session-roster';

/**
 * `GET /api/sessions` 主查詢之後的三支補充讀取，改走 pg（#1928）。課堂摘要（`lib/session-summary.ts`，
 * 作業台與 `/attendance/sessions`）的出勤、在籍、考試數也走這裡（#2227）。
 *
 * 課表月檢視一次撈 500 堂（前端 `FETCH_LIMIT`），原本把這 500 個 session／event id 塞進 `.in()`：
 * - 網址太長 → 414：異動那支整頁回 400；出勤那支錯誤沒檢查 → 出勤數靜默 0
 * - 就算沒 414，500 堂 × 每堂二十幾筆出勤遠超過 1000 列 → 被 `max_rows` 截斷 → 出勤數算錯
 *
 * pg 的陣列參數走 bind（沒有網址長度），也沒有列數上限。**出勤在 SQL 裡 `count … group by`**，
 * 不把出勤列撈回來數（計畫席 10-23）。
 *
 * **範圍條件不在這裡**：三支都只吃主查詢已經套過分校範圍的 id，外加 `org_id`（c1）。
 * 「某天在不在籍」的規則只有 `lib/session-roster.ts` 的 `isEnrolledOn` 一份，所以在籍這支只撈區間、
 * 照舊在 TS 數，不在 SQL 重寫一份。
 *
 * 結果一律在 Postgres 組成 JSON：`pg` 會把 date／timestamptz 轉成 JS Date，格式跟 PostgREST 回的字串不同。
 * 失敗一律丟例外（呼叫端回 500）。
 */

/** 每堂最新一筆異動，欄位跟原本 REST 那支 select 相同 */
export async function latestChangesViaSql(
  db: Queryable,
  orgId: string,
  sessionIds: readonly string[],
): Promise<Record<string, unknown>[]> {
  if (sessionIds.length === 0) return [];
  const { rows } = await db.query(
    `select coalesce(json_agg(json_build_object(
        'session_id', x.session_id, 'change_type', x.change_type, 'reason', x.reason,
        'original_teacher_name', x.original_teacher_name,
        'original_session_date', x.original_session_date,
        'original_start_time', x.original_start_time, 'original_end_time', x.original_end_time,
        'created_at', x.created_at)), '[]'::json) as result
       from (
         select distinct on (sc.session_id) sc.*
           from public.schedule_changes sc
          where sc.org_id = $1::uuid
            and sc.session_id = any($2::uuid[])
          order by sc.session_id, sc.created_at desc
       ) x`,
    [orgId, sessionIds],
  );
  return expectArray(rows, '異動');
}

/** 每個 event × 出勤狀態有幾筆（在 SQL 裡數，不撈列回來） */
export async function attendanceCountsViaSql(
  db: Queryable,
  orgId: string,
  eventIds: readonly string[],
): Promise<Array<{ eventId: string; status: string; count: number }>> {
  if (eventIds.length === 0) return [];
  const { rows } = await db.query(
    `select coalesce(json_agg(json_build_object(
        'eventId', t.event_id, 'status', t.status, 'count', t.n)), '[]'::json) as result
       from (
         select ar.event_id, ar.status, count(*) as n
           from public.attendance_records ar
          where ar.org_id = $1::uuid
            and ar.event_id = any($2::uuid[])
            and ${COUNTED_RECORD_SQL}
            -- 試聽生的點名不算出勤（④，計畫席 12-08 裁定 1：不算在籍、不稀釋出勤率）
            and not exists (
              select 1
                from public.trial_sessions ts
                join public.trial_requests tr on tr.id = ts.trial_request_id
                join public.sessions se on se.id = ts.session_id
               where tr.org_id = $1::uuid
                 and tr.student_id = ar.student_id
                 and se.event_id = ar.event_id
            )
          group by ar.event_id, ar.status
       ) t`,
    [orgId, eventIds],
  );
  return expectArray(rows, '出勤') as Array<{ eventId: string; status: string; count: number }>;
}

/**
 * 每堂掛了幾個試聽生（④，計畫席 12-08 裁定 1）：不算在籍，另回 `trialCount`。
 * 只算申請已排定、已完成的（同 `lib/trial-roster.ts`）。
 */
export async function trialCountsViaSql(
  db: Queryable,
  orgId: string,
  sessionIds: readonly string[],
): Promise<Map<string, number>> {
  if (sessionIds.length === 0) return new Map();
  const { rows } = await db.query(
    `select coalesce(json_agg(json_build_object('sessionId', t.session_id, 'count', t.n)), '[]'::json) as result
       from (
         select ts.session_id, count(distinct tr.student_id) as n
           from public.trial_sessions ts
           join public.trial_requests tr on tr.id = ts.trial_request_id
          where tr.org_id = $1::uuid
            and ts.session_id = any($2::uuid[])
            and tr.status in ('scheduled', 'completed')
          group by ts.session_id
       ) t`,
    [orgId, sessionIds],
  );
  const list = expectArray(rows, '試聽人數') as Array<{ sessionId: string; count: number }>;
  return new Map(list.map((x) => [x.sessionId, Number(x.count)]));
}

/** 這些班在籍（`ENROLLED_STATUS_SQL`）報名的生效區間（#953；在籍人數由 `countEnrolledOn` 照舊在 TS 數） */
export async function enrollmentRangesViaSql(
  db: Queryable,
  orgId: string,
  classIds: readonly string[],
): Promise<Record<string, unknown>[]> {
  if (classIds.length === 0) return [];
  const { rows } = await db.query(
    `select coalesce(json_agg(json_build_object(
        'class_id', e.class_id, 'student_id', e.student_id, 'effective_from', e.effective_from,
        'effective_to', e.effective_to, 'last_day_until', e.last_day_until,
        'status', e.status, 'enrollment_pauses', ${ENROLLMENT_PAUSES_SQL},
        'enrollment_end_snapshots', ${ENROLLMENT_END_SQL})), '[]'::json) as result
       from public.enrollments e
      where e.org_id = $1::uuid
        and ${ENROLLED_STATUS_SQL}
        and e.class_id = any($2::uuid[])`,
    [orgId, classIds],
  );
  return expectArray(rows, '在籍區間');
}

/**
 * 這些班在 `[from, to]` 內的考試（班 × 考試日各一列），給 `countExamsBySession` 數（#2227）。
 * 口徑同原本的 REST：不看 `status`（理由見 `lib/session-exams.ts`）。
 */
export async function examDatesViaSql(
  db: Queryable,
  orgId: string,
  classIds: readonly string[],
  from: string,
  to: string,
): Promise<Array<{ class_id: string; exam_date: string }>> {
  if (classIds.length === 0) return [];
  const { rows } = await db.query(
    `select coalesce(json_agg(json_build_object(
        'class_id', aec.class_id, 'exam_date', ae.exam_date)), '[]'::json) as result
       from public.academy_exam_classes aec
       join public.academy_exams ae on ae.id = aec.exam_id
      where ae.org_id = $1::uuid
        and aec.class_id = any($2::uuid[])
        and ae.exam_date between $3::date and $4::date`,
    [orgId, classIds, from, to],
  );
  return expectArray(rows, '考試') as Array<{ class_id: string; exam_date: string }>;
}

function expectArray(rows: unknown[], what: string): Record<string, unknown>[] {
  const result = (rows[0] as { result?: unknown } | undefined)?.result;
  if (rows.length !== 1 || !Array.isArray(result)) {
    throw new Error(`[sessions-sql] ${what}的結果形狀不對`);
  }
  return result as Record<string, unknown>[];
}

/**
 * 「請假、不用到」的判定材料（#2962 第 15 列，計畫席 12-10 定 (a)）：跟點名名單同一條規則
 * （`attendance-roster-panel` 的 `hasLeave && !came`）——出缺席是 `on_leave`，**或**有假單蓋到這堂；
 * 但這堂記了 `present`（請假又來了）不算。假單蓋不蓋得到在 TS 用 `leaveCoversSession` 判（規則只有一份）。
 *
 * 回：這些 event 上每位學生的 on_leave／present 紀錄，與這些學生在日期區間內的假單（含綁定堂次）。
 */
export async function excusedMaterialViaSql(
  db: Queryable,
  orgId: string,
  eventIds: readonly string[],
  studentIds: readonly string[],
  dateFrom: string,
  dateTo: string,
): Promise<{
  marks: Array<{ eventId: string; studentId: string; status: 'on_leave' | 'present' }>;
  leaves: Array<{
    studentId: string;
    startDate: string;
    endDate: string;
    startTime: string | null;
    endTime: string | null;
    bound: Array<{ sessionId: string; date: string }>;
  }>;
}> {
  const [marks, leaves] = await Promise.all([
    eventIds.length === 0
      ? Promise.resolve({ rows: [{ result: [] }] })
      : db.query(
          `select coalesce(json_agg(json_build_object(
              'eventId', ar.event_id, 'studentId', ar.student_id, 'status', ar.status)), '[]'::json) as result
             from public.attendance_records ar
            where ar.org_id = $1::uuid
              and ar.event_id = any($2::uuid[])
              and ar.status in ('on_leave', 'present')`,
          [orgId, eventIds],
        ),
    studentIds.length === 0
      ? Promise.resolve({ rows: [{ result: [] }] })
      : db.query(
          `select coalesce(json_agg(json_build_object(
              'studentId', lr.student_id, 'startDate', lr.start_date, 'endDate', lr.end_date,
              'startTime', lr.start_time, 'endTime', lr.end_time,
              'bound', coalesce((
                select json_agg(json_build_object('sessionId', lrs.session_id, 'date', s.session_date))
                  from public.leave_request_sessions lrs
                  join public.sessions s on s.id = lrs.session_id
                 where lrs.leave_request_id = lr.id), '[]'::json))), '[]'::json) as result
             from public.leave_requests lr
            where lr.org_id = $1::uuid
              and lr.student_id = any($2::uuid[])
              and lr.start_date <= $4::date
              and lr.end_date >= $3::date`,
          [orgId, studentIds, dateFrom, dateTo],
        ),
  ]);
  return {
    marks: expectArray(marks.rows, '請假出缺席') as never,
    leaves: expectArray(leaves.rows, '請假單') as never,
  };
}
