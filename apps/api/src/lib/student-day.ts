import {
  isOnSessionRoster,
  type EnrollmentSpan,
  type RosterSession,
  type SessionSlot,
} from './session-roster';
import { leaveCoversSession, type LeaveWindow } from './leave-covers-session';

/**
 * 「某個學生某一天」的預覽（#964：接到電話 → 不換頁請假）。純函式，不碰 DB。
 *
 * **這是預覽，不是承諾。** 實際把課堂標成請假的是 `POST /api/leaves` 裡的請假連動 ——
 * 那是保留類路徑，只能呼叫不能改，所以這裡**沒有**從 `leaves.ts` 抽任何東西。
 * 在籍與請假覆蓋改用既有的共用 helper（`isOnSessionRoster`：點名名單與課堂列表的在籍規則；
 * `leaveCoversSession`：點名名單判斷「有沒有請假」的規則），讓預覽與點名名單講同一套話。
 * 前端送出後以 `GET /api/attendance` 顯示**實際寫入**的結果，兩者若有差以實際為準。
 */

export interface StudentDayEnrollment extends EnrollmentSpan {
  classId: string;
  className: string;
  campusId: string | null;
  /** 要標在這堂旁邊的校名；null＝不用標（只在一間分校上課） */
  campusName: string | null;
}

export interface StudentDaySessionRow {
  sessionId: string;
  eventId: string | null;
  classId: string;
  startTime: string | null;
  endTime: string | null;
  status: string;
}

export interface StudentDayInput {
  studentId: string;
  /** `YYYY-MM-DD`，台北日 */
  date: string;
  /** 這個學生的 active 報名（還沒依日期過濾） */
  enrollments: StudentDayEnrollment[];
  /** 這些班在 `date` 當天的課堂 */
  sessions: Array<StudentDaySessionRow & Pick<RosterSession, 'attendeeIds'>>;
  /** 他當天試聽的堂，連同班名與分校（櫃台代刷才帶，#3230）；試聽不能請假，不看假單 */
  trialSessions?: Array<StudentDaySessionRow & { className: string; campusId: string | null }>;
  /** 這個學生在 `date` 當天的出勤紀錄 */
  records: Array<{ eventId: string; status: string }>;
  /** 這個學生涵蓋 `date` 的請假單 */
  leaves: LeaveWindow[];
  /** 這些班在 `date` 之後的課堂，依日期、時間遞增（給「那天沒課」時找下一堂） */
  upcoming: Array<
    SessionSlot &
      Pick<RosterSession, 'attendeeIds'> & { classId: string; date: string; status: string }
  >;
}

export interface StudentDay {
  date: string;
  sessions: Array<{
    sessionId: string;
    eventId: string | null;
    startTime: string | null;
    endTime: string | null;
    className: string;
    /** 那堂在哪間分校：儀表板代刷只列這張卡蓋得到的課（#3227） */
    campusId: string | null;
    /** 跨校學生才有（#3279） */
    campusName: string | null;
    /** 停課的那堂照列，但請假連動會跳過它 */
    cancelled: boolean;
    /** 目前的點名狀態；沒點過是 null */
    attendance: string | null;
    /** 已經有請假覆蓋這堂時的區間 —— 前端據此提前擋下重疊，而不是等送出後的 409 */
    existingLeave: { startDate: string; endDate: string } | null;
  }>;
  /** 只在那天沒有任何課時給 —— 家長常把日子說錯，給一個一鍵改日的出口 */
  nextSession: { date: string; startTime: string | null; className: string } | null;
}

const hhmm = (time: string | null) => (time ? time.slice(0, 5) : null);

export function buildStudentDay(input: StudentDayInput): StudentDay {
  const campusNameById = new Map(input.enrollments.map((e) => [e.classId, e.campusName]));
  const classNameById = new Map(input.enrollments.map((e) => [e.classId, e.className]));
  const campusByClass = new Map(input.enrollments.map((e) => [e.classId, e.campusId]));
  // 補課沒排他的不是他的課（#3471）
  const mine = (classId: string, session: RosterSession) =>
    input.enrollments.some(
      (e) => e.classId === classId && isOnSessionRoster(e, input.studentId, session),
    );

  const statusByEvent = new Map(input.records.map((r) => [r.eventId, r.status]));

  const enrolled = input.sessions.filter((s) => mine(s.classId, { ...s, date: input.date }));
  const enrolledIds = new Set(enrolled.map((s) => s.sessionId));
  const sessions = [
    ...enrolled.map((s) => ({
      ...s,
      className: classNameById.get(s.classId) ?? '',
      campusId: campusByClass.get(s.classId) ?? null,
    })),
    ...(input.trialSessions ?? []).filter((s) => !enrolledIds.has(s.sessionId)),
  ]
    .sort((a, b) => (a.startTime ?? '').localeCompare(b.startTime ?? ''))
    .map((s) => {
      const leave = enrolledIds.has(s.sessionId)
        ? input.leaves.find((l) =>
            leaveCoversSession(l, {
              sessionId: s.sessionId,
              date: input.date,
              startTime: s.startTime,
              endTime: s.endTime,
            }),
          )
        : undefined;
      return {
        sessionId: s.sessionId,
        eventId: s.eventId,
        startTime: hhmm(s.startTime),
        endTime: hhmm(s.endTime),
        className: s.className,
        campusId: s.campusId,
        // 試聽的堂只給代刷勾選用，那裡只列一間分校，不標校名
        campusName: campusNameById.get(s.classId) ?? null,
        cancelled: s.status === 'cancelled',
        attendance: (s.eventId && statusByEvent.get(s.eventId)) || null,
        existingLeave: leave ? { startDate: leave.startDate, endDate: leave.endDate } : null,
      };
    });

  const next =
    sessions.length === 0
      ? input.upcoming.find((u) => u.status !== 'cancelled' && mine(u.classId, u))
      : undefined;

  return {
    date: input.date,
    sessions,
    nextSession: next
      ? {
          date: next.date,
          startTime: hhmm(next.startTime),
          className: classNameById.get(next.classId) ?? '',
        }
      : null,
  };
}
