import type { Queryable } from './identity-sql';
import {
  attendanceCountsViaSql,
  enrollmentRangesViaSql,
  examDatesViaSql,
  excusedMaterialViaSql,
  trialCountsViaSql,
} from './session-list-sql';
import {
  countEnrolledOn,
  isOnSessionRoster,
  tallyAttendanceCounts,
  type EnrollmentRange,
  toEnrollmentRange,
  type EnrollmentRangeRow,
} from './session-roster';
import { leaveCoversSession, type LeaveWindow } from './leave-covers-session';
import { countExamsBySession, sessionExamKey } from './session-exams';
import { isSubstituteSession } from './session-substitute';

/**
 * 課堂摘要的**唯一定義** —— select 字串與 row→摘要的映射都在這裡。
 *
 * 有兩個消費者：`/api/attendance/sessions`（分頁列表）與 `/api/workbench/today`
 * （作業台聚合）。**查詢條件可以不一樣，形狀不行** —— 兩邊各長一份的話，
 * 加欄位時會有一邊被忘記，而那一邊不會報錯、只會少一個欄位。
 * 這正是作業台需求單第二個理由要防的事（「兩套取數會各長一份，然後其中一份會忘記更新」）。
 */
/**
 * 需要**只留下有出勤事件的課堂**時用這一份（`events!event_id!inner`）。
 *
 * ⚠️ **對 embed 的欄位下條件，在 left join 上不會篩掉父列。** 本機 PostgREST 實測：
 *
 * | 查詢 | 回傳筆數 |
 * | --- | --- |
 * | 全部課堂 | 19 |
 * | `events!event_id(...)` + `events.attendance_taken_at=is.null` | **19（沒篩到）** |
 * | `events!event_id!inner(...)` + 同一個條件 | **18** |
 *
 * 也就是說少了 `!inner`，「未點名」的篩選會靜靜地什麼都不做 —— 而回傳的筆數
 * 看起來很正常。所以「有沒有點名」這條篩選必須配 inner join。
 *
 * **沒有 event 的課堂（停課）因此被排除，那是對的**：
 * `ensureAttendanceSessionEvents` 會在查詢前替 scheduled / completed 補建 event，
 * 只有停課的刻意不補（#123）—— 而停課本來就不算「忘了點名」。
 */
export function sessionSummarySelect(options: { requireEvent?: boolean } = {}): string {
  return options.requireEvent
    ? SESSION_SUMMARY_SELECT.replace('events!event_id(', 'events!event_id!inner(')
    : SESSION_SUMMARY_SELECT;
}

export const SESSION_SUMMARY_SELECT = `
        id,
        event_id,
        session_date,
        start_time,
        end_time,
        status,
        class_id,
        teacher_id,
        attendee_ids,
        teacher:staff!teacher_id(display_name),
        schedules!schedule_id(teacher_id),
        classes!inner(name, course_id, campus_id, uses_contact_book, campuses(name), courses(name)),
        events!event_id(
          id,
          event_date,
          start_time,
          end_time,
          attendance_taken_at,
          campus_id,
          campuses(name)
        )
`;

export interface SessionSummary {
  sessionId: string;
  eventId: string | null;
  status: 'scheduled' | 'completed' | 'cancelled';
  examCount: number;
  isSubstitute: boolean;
  classId: string;
  className: string;
  /**
   * 這個班用聯絡簿（國小模式）還是教務日誌。老師端要用它分入口 —— `/api/classes`
   * 是 ADMIN_ONLY，老師拿不到，所以跟課堂摘要一起帶。見
   * `classes.uses_contact_book`（`20260829100000_create_contact_book_and_class_logs.sql`）。
   */
  usesContactBook: boolean;
  courseName: string | null;
  teacherName: string | null;
  campusId: string | null;
  campusName: string | null;
  eventDate: string;
  startTime: string | null;
  endTime: string | null;
  enrolledCount: number;
  /** 掛在這堂的試聽生（④）：不算在籍，名單頭寫「在籍 12 · 試聽 1」 */
  trialCount: number;
  presentCount: number;
  onLeaveCount: number;
  absentCount: number;
  /**
   * 請假、這堂不用到的在籍生（#2962 第 15 列）：跟點名名單「N 人請假」同一條規則 —— 出缺席是 on_leave
   * **或**有假單蓋到這堂，且這堂沒記 present。`onLeaveCount` 只數 on_leave 紀錄（跟 present／absent 是三分帳，
   * 先請假、後生成 event 時是 0），老師卡片的「請假 W」「還沒到」讀這個
   */
  excusedCount: number;
  takenAt: string | null;
}

/**
 * 把 `SESSION_SUMMARY_SELECT` 撈回來的列，補上出勤統計、在籍人數與考試數。
 *
 * **三支批次查詢，不隨課堂數成長**（原本是每堂各兩支，見 #111）。
 *
 * **走 pg，不走 PostgREST**（#2227，#1928 A#7，同 #2226 的乙′）：作業台一次是當天範圍內**全部**課堂、
 * `/attendance/sessions` 的 `endedOnly` 是一整個候選集合 —— 原本把這些 event／class id 塞進 `.in()`，
 * 課堂一多就 414；出勤列（堂數 × 人數）動輒破千被 max_rows 1000 **靜默截斷**；錯誤又沒看，全部吞成 0。
 * 課堂列表本身（授權、分校範圍）照舊在呼叫端走 PostgREST，這裡只拿已授權的 id 當參數，`org_id` 只是防呆。
 * 出勤在 SQL 裡 `count … group by`；失敗丟例外（呼叫端由全域 onError 回 500）。
 */
export async function summariseSessions(
  db: Queryable,
  orgId: string,
  sessions: unknown[] | null,
): Promise<SessionSummary[]> {
  const rows = await summariseSessionsWithArrived(db, orgId, sessions);
  return rows.map(({ arrivedCount: _, ...summary }) => summary);
}

/**
 * 同上，另帶「到了幾位」：在籍、這堂紀錄是出席的人（`annotateArrivals` 拿去當日到班的到班數，#3227）。
 * 不用 `presentCount`：那個數的是整堂的紀錄，含試聽生與已經不在籍的人
 */
export async function summariseSessionsWithArrived(
  db: Queryable,
  orgId: string,
  sessions: unknown[] | null,
): Promise<Array<SessionSummary & { arrivedCount: number }>> {
  const sessionRows = (sessions ?? []) as any[];

  // ── 兩支批次查詢取代每堂各兩支 ─────────────────────────────
  //
  // 原本是 `sessions.map(async ...)` 裡各發一支 attendance_records 與一支
  // enrollments count —— 100 堂課就是 200 次往返，而儀表板一次要兩份列表。
  // 空 DB 感覺不到，有資料之後它隨課堂數線性成長。
  const eventIds = Array.from(
    new Set(
      sessionRows
        .map((session) => {
          const eventRow = Array.isArray(session.events) ? session.events[0] : session.events;
          return session.event_id ?? eventRow?.id ?? null;
        })
        .filter((id: string | null): id is string => Boolean(id)),
    ),
  );
  const rosterClassIds = Array.from(
    new Set(
      sessionRows
        .map((session) => session.class_id as string | null)
        .filter((id): id is string => Boolean(id)),
    ),
  );

  // 考試掛在 (班級, 日期) 上，不是掛在 session 上 —— 所以用這一頁實際出現的班級與
  // 日期區間去撈，跟出勤/在籍一樣是一支批次查詢，不隨課堂數成長。
  const sessionDates = sessionRows
    .map((session) => session.session_date as string | null)
    .filter((date): date is string => Boolean(date))
    .sort();

  const sessionIds = sessionRows.map((session) => session.id as string).filter(Boolean);
  const [attendanceCounts, enrollmentRows, examRows, trialCounts] = await Promise.all([
    attendanceCountsViaSql(db, orgId, eventIds),
    enrollmentRangesViaSql(db, orgId, rosterClassIds),
    sessionDates.length > 0
      ? examDatesViaSql(
          db,
          orgId,
          rosterClassIds,
          sessionDates[0]!,
          sessionDates[sessionDates.length - 1]!,
        )
      : Promise.resolve([]),
    trialCountsViaSql(db, orgId, sessionIds),
  ]);

  // 請假（#2962 第 15 列）：這些班在這段日期的在籍生 → 他們的假單與 on_leave／present 紀錄，一支批次
  const studentIds = [...new Set(enrollmentRows.map((row) => row['student_id'] as string))];
  const excusedMaterial =
    sessionDates.length > 0
      ? await excusedMaterialViaSql(
          db,
          orgId,
          eventIds,
          studentIds,
          sessionDates[0]!,
          sessionDates[sessionDates.length - 1]!,
        )
      : { marks: [], leaves: [] };
  const markOf = new Map(
    excusedMaterial.marks.map((m) => [`${m.eventId}|${m.studentId}`, m.status] as const),
  );
  const leavesOf = new Map<string, LeaveWindow[]>();
  for (const l of excusedMaterial.leaves) {
    const list = leavesOf.get(l.studentId) ?? [];
    list.push({
      startDate: l.startDate,
      endDate: l.endDate,
      startTime: l.startTime,
      endTime: l.endTime,
      boundSessions: l.bound,
    });
    leavesOf.set(l.studentId, list);
  }

  const examCounts = countExamsBySession(examRows);
  const tally = tallyAttendanceCounts(attendanceCounts);
  const enrollmentRanges: EnrollmentRange[] = enrollmentRows.map((row) => ({
    classId: row['class_id'] as string,
    studentId: row['student_id'] as string,
    ...toEnrollmentRange(row as unknown as EnrollmentRangeRow),
  }));

  const results = sessionRows.map((session: any) => {
    const classRow = session.classes;
    const courseRow = Array.isArray(classRow?.courses) ? classRow.courses[0] : classRow?.courses;
    const classCampusRow = Array.isArray(classRow?.campuses)
      ? classRow.campuses[0]
      : classRow?.campuses;
    const eventRow = Array.isArray(session.events) ? session.events[0] : session.events;
    const classId = session.class_id ?? null;
    const eventId = session.event_id ?? eventRow?.id ?? null;
    const sessionDate = eventRow?.event_date ?? session.session_date ?? null;
    const rosterSession = {
      date: sessionDate as string | null,
      startTime: (eventRow?.start_time ?? session.start_time ?? null) as string | null,
      endTime: (eventRow?.end_time ?? session.end_time ?? null) as string | null,
      attendeeIds: session.attendee_ids as string[] | null,
    };

    // 沒有出勤記錄的課堂不會出現在 tally 裡 —— 那是「還沒點名」，不是「全缺席」
    const counts = (eventId ? tally.get(eventId) : undefined) ?? {
      presentCount: 0,
      onLeaveCount: 0,
      absentCount: 0,
    };

    const scheduleRow = Array.isArray(session.schedules) ? session.schedules[0] : session.schedules;
    const teacherRow = Array.isArray(session.teacher) ? session.teacher[0] : session.teacher;

    const excusedStudentIds = new Set<string>();
    const arrivedStudentIds = new Set<string>();
    if (classId) {
      const window = {
        sessionId: session.id as string,
        date: sessionDate ?? '',
        startTime: rosterSession.startTime,
        endTime: rosterSession.endTime,
      };
      for (const range of enrollmentRanges) {
        const { studentId } = range;
        if (
          !studentId ||
          range.classId !== classId ||
          !isOnSessionRoster(range, studentId, rosterSession)
        )
          continue;
        const mark = eventId ? markOf.get(`${eventId}|${studentId}`) : undefined;
        if (mark === 'present') {
          arrivedStudentIds.add(studentId);
          continue;
        }
        if (
          mark === 'on_leave' ||
          (leavesOf.get(studentId) ?? []).some((l) => leaveCoversSession(l, window))
        ) {
          excusedStudentIds.add(studentId);
        }
      }
    }

    return {
      sessionId: session.id as string,
      // 停課的課堂沒有出勤事件（ensure 刻意跳過）—— 這裡誠實回 null，
      // 讓前端關掉點名入口，而不是給一個空字串讓它以為點得下去
      eventId: eventId ?? null,
      status: (session.status ?? 'scheduled') as 'scheduled' | 'completed' | 'cancelled',
      examCount:
        examCounts.get(sessionExamKey(classId ?? '', (session.session_date as string) ?? '')) ?? 0,
      isSubstitute: isSubstituteSession({
        sessionTeacherId: (session.teacher_id as string | null) ?? null,
        scheduleTeacherId: (scheduleRow?.teacher_id as string | null) ?? null,
      }),
      classId: classId ?? '',
      className: classRow?.name ?? '',
      usesContactBook: classRow?.uses_contact_book ?? false,
      courseName: courseRow?.name ?? null,
      // 實際上這堂課的老師（代課時就是代課老師）—— 原本寫死 null
      teacherName: (teacherRow?.display_name as string | null) ?? null,
      campusId: eventRow?.campus_id ?? classRow?.campus_id ?? null,
      campusName: eventRow?.campuses?.name ?? classCampusRow?.name ?? null,
      eventDate: sessionDate ?? '',
      startTime: (eventRow?.start_time ?? session.start_time)?.slice(0, 5) ?? null,
      endTime: (eventRow?.end_time ?? session.end_time)?.slice(0, 5) ?? null,
      enrolledCount: classId ? countEnrolledOn(enrollmentRanges, classId, rosterSession) : 0,
      trialCount: trialCounts.get(session.id as string) ?? 0,
      presentCount: counts.presentCount,
      onLeaveCount: counts.onLeaveCount,
      absentCount: counts.absentCount,
      excusedCount: excusedStudentIds.size,
      arrivedCount: arrivedStudentIds.size,
      takenAt: eventRow?.attendance_taken_at ?? null,
    };
  });

  return results;
}
