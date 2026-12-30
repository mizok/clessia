import type { AttendanceModes } from './attendance-mode';
import {
  isEnrolledStatus,
  rosterStateOf,
  type EnrollmentSpan,
  type PauseKind,
} from './session-roster';
import type { HasCards } from './card-days';
import { leaveCoversSession, type LeaveWindow } from './leave-covers-session';

/**
 * 家長出缺席「列出還沒點名的堂」（#1810，設計見 kb/wiki/specs/parent/attendance.md 同名一節）。
 *
 * 路由把資料庫的列整理成下面這幾種平的輸入，組列的規則全在這裡 —— 兩條不變式
 * （窗內每筆出勤紀錄恰好出現一次，停著的缺席、請假除外；每一列都落在窗內）由這支的 spec 釘住。
 */

export interface DaysEnrollment extends EnrollmentSpan {
  classId: string;
  status: string;
}

export interface DaysSession {
  sessionId: string;
  eventId: string | null;
  classId: string;
  date: string;
  startTime: string | null;
  endTime: string | null;
  status: 'scheduled' | 'completed' | 'cancelled';
  /** 補課名單（#3471）；一般課堂沒有 */
  attendeeIds?: readonly string[] | null;
  className: string | null;
  campusId: string | null;
  campusName: string | null;
  teacherName: string | null;
  classroomName: string | null;
}

export interface DaysRecord {
  id: string;
  eventId: string;
  status: 'present' | 'absent' | 'on_leave';
  note: string | null;
  /** 以下給「沒被課堂收到的紀錄」自己組列用 */
  date: string;
  startTime: string | null;
  endTime: string | null;
  sessionId: string | null;
  sessionStatus: 'scheduled' | 'completed' | 'cancelled' | null;
  className: string | null;
  campusId: string | null;
  campusName: string | null;
}

export interface DaysLeave {
  window: LeaveWindow;
  submittedByRole: string | null;
  reason: string | null;
}

export interface AttendanceDayRow {
  /** 列的穩定鍵：有課堂用課堂 id，沒有（非課堂事件）用出勤紀錄 id */
  id: string;
  sessionId: string | null;
  eventId: string | null;
  eventDate: string;
  startTime: string | null;
  endTime: string | null;
  campusId: string | null;
  campusName: string | null;
  /** 刷卡的課（看這堂的下課時刻，#3493） */
  dailyCheckin: boolean;
  className: string | null;
  sessionStatus: 'scheduled' | 'completed' | 'cancelled' | null;
  /** 出勤紀錄上寫的；`null`＝沒有紀錄（永遠不等於缺席，rules §6） */
  status: 'present' | 'absent' | 'on_leave' | null;
  /**
   * 沒紀錄時的推導（計畫席 10-22 裁定 2、3）：
   * `leave`＝有假單蓋到這堂；
   * `unconfirmed`＝日到班分校的試聽堂沒有紀錄（擁有者 12-24，#3230：沒人按「他到了」不算沒來）；
   * `no_checkin`＝日到班分校、這堂沒有紀錄（#2863 甲：刷卡會替他寫紀錄，沒寫到就是沒到，同管理端出勤章）。
   * 不看卡（#3227，擁有者 R1）：晚到的人有卡，但刷卡前就下課的那堂沒上到。
   * `no_data`＝同上，但那天整間分校一張卡都沒有（#3281，`markNoCardData`）：不知道他有沒有來，不算缺席。
   * 隨堂分校沒點名照舊 null（§6：老師沒點名不寫成缺席）。
   * `suspended`／`unpaid`＝停權期間、繳費前（R47，#3402）：只列上完的，不算缺席、不扣堂。
   * 有紀錄時一律 null。其他的時間到了沒（上完才算沒到）由呼叫端判
   */
  derived: 'leave' | 'no_checkin' | 'no_data' | 'unconfirmed' | PauseKind | null;
  /** 這堂是孩子的試聽（沒在籍；在籍又試聽同一堂照在籍算） */
  trial: boolean;
  note: string | null;
  leaveSubmittedBy: 'parent' | 'school' | null;
  leaveReason: string | null;
  teacherName: string | null;
  classroomName: string | null;
}

/** 這筆報名看不看（裁定 1）：跟點名名單同一條。待繳費的整段都是繳費前（`toEnrollmentRange`） */
const onRoster = (e: DaysEnrollment) =>
  e.status === 'pending_payment' || isEnrolledStatus(e.status, e.effectiveTo);

export function buildAttendanceDays(input: {
  dateFrom: string;
  dateTo: string;
  /** 這些報名是誰的（對補課名單用，#3471） */
  studentId: string;
  enrollments: readonly DaysEnrollment[];
  sessions: readonly DaysSession[];
  /** `sessions` 裡哪幾堂是試聽（#3230） */
  trialSessionIds: ReadonlySet<string>;
  records: readonly DaysRecord[];
  leaves: readonly DaysLeave[];
  /** 每堂課照哪一種點名方式 */
  modes: Pick<AttendanceModes, 'ofSession'>;
  /** 現在（台北）：停權、繳費前的堂上完才列 */
  now: { date: string; time: string };
}): AttendanceDayRow[] {
  const inWindow = (d: string) => d >= input.dateFrom && d <= input.dateTo;
  const recordByEvent = new Map(input.records.map((r) => [r.eventId, r]));
  const used = new Set<string>();

  const leaveFor = (w: {
    sessionId: string | null;
    date: string;
    startTime: string | null;
    endTime: string | null;
  }) => input.leaves.find((l) => leaveCoversSession(l.window, w)) ?? null;
  const leaveFields = (leave: DaysLeave | null) => {
    const byParent = leave?.submittedByRole === 'parent';
    return {
      leaveSubmittedBy: leave ? (byParent ? ('parent' as const) : ('school' as const)) : null,
      // 補習班登記的不回原因（#1742、計畫席 10-19 裁 A）
      leaveReason: byParent ? (leave?.reason ?? null) : null,
    };
  };

  const isDaily = (campusId: string | null, date: string, endTime: string | null) =>
    input.modes.ofSession(campusId, { date, endTime }) === 'daily_checkin';

  const rows: AttendanceDayRow[] = [];

  for (const s of input.sessions) {
    if (!inWindow(s.date)) continue;
    // 一筆紀錄只給第一堂：`sessions.event_id` 沒有唯一約束，萬一兩堂掛同一個 event，不讓同一筆紀錄出現兩次
    const hit = s.eventId ? recordByEvent.get(s.eventId) : undefined;
    const state = rosterStateOf(
      input.enrollments.filter((e) => e.classId === s.classId && onRoster(e)),
      input.studentId,
      { ...s, attendeeIds: s.attendeeIds },
    );
    const over = sessionEnded(
      { eventDate: s.date, endTime: s.endTime },
      input.now.date,
      input.now.time,
    );
    const paused = state && !input.trialSessionIds.has(s.sessionId) ? state : null;
    const pause = over ? paused : null;
    // 停著的堂只有出席算數（同 `studentPausedSql`）：停之前寫好的缺席、請假當作沒有，也不在下面併回
    if (paused && hit && hit.status !== 'present') used.add(hit.id);
    const record = hit && !used.has(hit.id) ? hit : undefined;
    const enrolled = state === null || pause !== null;
    const trial = !enrolled && input.trialSessionIds.has(s.sessionId);
    // 不在籍、不是試聽又沒紀錄 → 不列；不在籍但有紀錄 → 照列（判準錯了也只多列、不吃紀錄）
    if (!enrolled && !trial && !record) continue;
    if (record) used.add(record.id);

    const window = {
      sessionId: s.sessionId,
      date: s.date,
      startTime: s.startTime,
      endTime: s.endTime,
    };
    const dailyCheckin = isDaily(s.campusId, s.date, s.endTime);
    let derived: AttendanceDayRow['derived'] = null;
    let leave: DaysLeave | null = null;
    if (record) {
      if (record.status === 'on_leave') leave = leaveFor(window);
    } else if (pause && s.status !== 'cancelled') {
      derived = pause;
    } else if (s.status !== 'cancelled') {
      // 試聽不能請假，不看假單
      leave = trial ? null : leaveFor(window);
      if (leave) {
        derived = 'leave';
      } else if (dailyCheckin) {
        derived = trial ? 'unconfirmed' : 'no_checkin';
      }
    }

    rows.push({
      id: s.sessionId,
      sessionId: s.sessionId,
      eventId: s.eventId,
      eventDate: s.date,
      startTime: s.startTime,
      endTime: s.endTime,
      campusId: s.campusId,
      campusName: s.campusName,
      dailyCheckin,
      className: s.className,
      sessionStatus: s.status,
      status: record?.status ?? null,
      derived,
      trial,
      note: record?.note ?? null,
      ...leaveFields(leave),
      teacherName: s.teacherName,
      classroomName: s.classroomName,
    });
  }

  // 併回：窗內沒被課堂收到的紀錄（非課堂事件、課堂查詢收不到的）—— 保證每筆紀錄恰好一次
  for (const r of input.records) {
    if (used.has(r.id) || !inWindow(r.date)) continue;
    used.add(r.id);
    const leave =
      r.status === 'on_leave'
        ? leaveFor({
            sessionId: r.sessionId,
            date: r.date,
            startTime: r.startTime,
            endTime: r.endTime,
          })
        : null;
    rows.push({
      id: r.sessionId ?? r.id,
      sessionId: r.sessionId,
      eventId: r.eventId,
      eventDate: r.date,
      startTime: r.startTime,
      endTime: r.endTime,
      campusId: r.campusId,
      campusName: r.campusName,
      dailyCheckin: isDaily(r.campusId, r.date, r.endTime),
      className: r.className,
      sessionStatus: r.sessionStatus,
      status: r.status,
      derived: null,
      trial: false,
      note: r.note,
      ...leaveFields(leave),
      // ponytail: 併回的列不帶老師與教室（要多一支查詢）；這類列少見，多半是非課堂事件
      teacherName: null,
      classroomName: null,
    });
  }

  // 新到舊；同一天照開始時間
  return rows.sort((a, b) =>
    a.eventDate !== b.eventDate
      ? b.eventDate.localeCompare(a.eventDate)
      : (a.startTime ?? '').localeCompare(b.startTime ?? ''),
  );
}

/** 要問「那天有沒有刷卡資料」的列 */
export const cardDaysToAsk = (rows: readonly AttendanceDayRow[]) =>
  rows.flatMap((r) =>
    r.derived === 'no_checkin' && r.campusId ? [{ campusId: r.campusId, date: r.eventDate }] : [],
  );

/** 整間分校那天沒有任何一張卡 → `no_checkin` 改成 `no_data`（不算缺席，擁有者 R8 補充 #3281） */
export const markNoCardData = (
  rows: readonly AttendanceDayRow[],
  hasCards: HasCards,
): AttendanceDayRow[] =>
  rows.map((r) =>
    r.derived === 'no_checkin' && r.campusId && !hasCards(r.campusId, r.eventDate)
      ? { ...r, derived: 'no_data' }
      : r,
  );

/** 這列上完了沒（台北牆上時鐘 `today`＋`HH:mm`）；沒有下課時間的當天不算上完 */
export function sessionEnded(
  row: Pick<AttendanceDayRow, 'eventDate' | 'endTime'>,
  today: string,
  nowHhmm: string,
): boolean {
  return (
    row.eventDate < today || (row.eventDate === today && !!row.endTime && row.endTime <= nowHhmm)
  );
}

/**
 * 本月缺席（#2863 甲，照堂算）：點名寫缺席的堂，加上日到班分校上完了、沒有紀錄的堂。
 * 隨堂沒點名不算（§6）；試聽的堂不算（#3230）。`rows` 要涵蓋本月一號到今天
 */
export function monthlyAbsent(
  rows: readonly AttendanceDayRow[],
  monthStart: string,
  today: string,
  nowHhmm: string,
): number {
  return rows.filter(
    (r) =>
      r.eventDate >= monthStart &&
      r.eventDate <= today &&
      r.sessionStatus !== 'cancelled' &&
      !r.trial &&
      (r.status === 'absent' || (r.derived === 'no_checkin' && sessionEnded(r, today, nowHhmm))),
  ).length;
}
