import { coversPastMakeup, PAST_MAKEUP } from '../lib/makeup-leave';
import { hasSessionEndedByNow } from '../lib/session-end-time';
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { isCancelledSession, toSessionRows } from '../lib/cancelled-session';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Context } from 'hono';
import { waitUntilFrom } from '../lib/wait-until';
import { notifyLeaveForTeachers, notifyLeaveReleased } from '../lib/notify-leave';
import { notifyBrokenStreakReviews, notifyLeaveStreaks } from '../lib/leave-streak';
import { hasPermission } from '../lib/permissions';
import type { AppEnv } from '../index';
import { DbUuidSchema } from '../lib/validation';
import { auditCampusIdsBeforeDelete, logAudit } from '../utils/audit';
import { campusFilterIds, getCampusScope } from '../lib/campus-scope';
import { studentWriteScope } from '../lib/campus-write-guard';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { withTx } from '../lib/pg-tx';
import { planAttendanceFromCards, type CheckinAttendanceRow } from '../lib/checkin-attendance';
import { noticeWaivedAttended } from '../lib/waived-attended';
import {
  bindSessions,
  deleteLeave,
  restoreCheckinAttendance,
  revertLeaveAttendance,
  findConflictingLeaveViaSql,
  insertLeave,
  lockStudentLeaves,
  unbindSessions,
  updateLeave,
  writeLeaveAttendance,
} from '../lib/leave-write';
import {
  LEAVE_SESSIONS_EMBED,
  LEAVE_WINDOW_COLUMNS,
  toLeaveWindow,
  type LeaveWindow,
} from '../lib/leave-covers-session';
import {
  ENROLLED_STATUSES,
  ENROLLED_STATUS_OR,
  isOnSessionRoster,
  ENROLLMENT_RANGE_COLUMNS,
  toEnrollmentRange,
} from '../lib/session-roster';
import type { PostgrestSingleResponse } from '@supabase/supabase-js';
import type {
  LeaveWithEmbeds,
  LeaveWithStudentWindow,
  OnLeaveRecordWithEvent,
  SessionForBinding,
} from './leaves/rows';
import {
  LEAVE_COVERED_SESSIONS_SQL,
  coveredSessionsOf,
  type CoveredSessionCandidate,
} from '../lib/leave-covered-sessions';
import {
  buildLeaveAttendanceUpserts,
  coversEvent,
  getLeaveValidationError,
  leaveTooFarError,
  type LeaveAttendanceEnrollmentRow,
  type LeaveAttendanceEventRow,
} from '../lib/leave-attendance';

// 判準搬到 lib/ 讓家長端共用（#1695）；既有的 spec 從這裡 import，維持出口
export { buildLeaveAttendanceUpserts, getLeaveValidationError };

const LeaveRequestSchema = z
  .object({
    id: DbUuidSchema,
    orgId: DbUuidSchema,
    studentId: DbUuidSchema,
    studentName: z.string(),
    startDate: z.string(),
    endDate: z.string(),
    startTime: z.string().nullable(),
    endTime: z.string().nullable(),
    reason: z.string().nullable(),
    submittedBy: z.string(),
    submittedByRole: z.enum(['parent', 'admin']),
    submittedByName: z.string().nullable(),
    createdAt: z.string(),
    /** 勾選綁定的堂次（#1114）；空陣列＝沒綁定，整天／單日時間窗 */
    sessionIds: z.array(z.string()),
  })
  .openapi('LeaveRequest');

/** 列表的列多帶年級與蓋到的堂（#1314 LV2）；POST／PATCH 回應不帶 */
const LeaveListItemSchema = LeaveRequestSchema.extend({
  studentGrade: z.string().nullable(),
  /** 這張假蓋到的堂（依日期時間排）：綁定型＝綁的堂；沒綁定的照 `leaveCoversSession` 從日期區間算 */
  coveredSessions: z.array(
    z.object({
      id: z.string(),
      date: z.string(),
      startTime: z.string(),
      endTime: z.string(),
      className: z.string(),
    }),
  ),
}).openapi('LeaveListItem');

const LeaveListResponseSchema = z
  .object({
    data: z.array(LeaveListItemSchema),
    meta: z.object({
      total: z.number(),
      page: z.number(),
      pageSize: z.number(),
      totalPages: z.number(),
    }),
  })
  .openapi('LeaveListResponse');

const CreateLeaveSchema = z
  .object({
    studentId: DbUuidSchema,
    startDate: z.string().date(),
    endDate: z.string().date(),
    startTime: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .nullable()
      .optional(),
    endTime: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .nullable()
      .optional(),
    reason: z.string().nullable().optional(),
    /**
     * 勾選要請假的堂次（#1114）。給了就只蓋這幾堂，`startDate`／`endDate` 由 server 從堂次算，
     * 不能跟 `startTime`／`endTime` 同時給。
     */
    sessionIds: z.array(DbUuidSchema).min(1).max(100).optional(),
  })
  .openapi('CreateLeave');

// PATCH 的每個欄位都是 optional —— 沒帶的欄位維持原值。
// **`studentId` 刻意不在這裡**：換學生等於把假從 A 身上撤掉再開給 B，
// 出勤要對兩個學生各做一次反向操作，跟「編輯這張假」不是同一件事。
// 要換人請刪掉重開，那條路徑已經是精準的。
const UpdateLeaveSchema = z
  .object({
    startDate: z.string().date().optional(),
    endDate: z.string().date().optional(),
    startTime: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .nullable()
      .optional(),
    endTime: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .nullable()
      .optional(),
    reason: z.string().nullable().optional(),
    /** 給了就整組替換綁定（#1114）；綁定型的假改日期只能走這裡 */
    sessionIds: z.array(DbUuidSchema).min(1).max(100).optional(),
  })
  .openapi('UpdateLeave');

function toHHmm(t: string | null | undefined): string | null {
  if (!t) return null;
  return t.slice(0, 5); // "HH:MM:SS" → "HH:MM"
}

interface LeaveAuditResourceNameInput {
  readonly studentName?: string | null;
  readonly startDate: string;
  readonly endDate: string;
}

export function buildLeaveAuditResourceName(input: LeaveAuditResourceNameInput): string {
  return `${input.studentName?.trim() || '請假紀錄'} / ${input.startDate} ~ ${input.endDate}`;
}

export function buildLeaveAttendanceAuditDetails(removedRecordCount: number) {
  // 欄位名維持 `affectedEventCount` —— 既有的 audit_logs 資料用的是這個鍵，
  // 改名會讓舊紀錄跟新紀錄對不起來。**值的意思變了**：現在是真的刪掉幾筆紀錄，
  // 而不是「區間裡有幾個 event」（後者跟這個學生根本無關）。
  return { affectedEventCount: removedRecordCount };
}

export interface LeaveDateRange {
  readonly startDate: string;
  readonly endDate: string;
}

/**
 * 舊區間 → 新區間，哪幾段要撤銷、哪幾段要新寫。
 *
 * **編輯不是「整段重做」** —— 整段撤銷再整段寫回去的話，中間沒有變動的日子會先被
 * 刪掉 `on_leave` 再補回來，而那個「刪」只碰得到還沒點名的課堂、「補」卻會覆蓋
 * 已點名的，於是同一天的紀錄會在一次編輯裡換一個作者。只動真的變了的那幾天，
 * 沒動到的日子就完全不被觸碰。
 *
 * 純字串算術（`addDaysToDateString` 走 `Date.UTC`），**不取「現在」** ——
 * 這裡算的是兩個已知日期之間的關係，跟今天是哪一天無關。
 */
export function diffLeaveDateRanges(
  previous: LeaveDateRange,
  next: LeaveDateRange,
): { removed: LeaveDateRange[]; added: LeaveDateRange[] } {
  // 完全不重疊（含「只差一天的相鄰」）：舊的整段撤銷、新的整段寫入
  if (next.endDate < previous.startDate || next.startDate > previous.endDate) {
    return { removed: [previous], added: [next] };
  }

  const removed: LeaveDateRange[] = [];
  const added: LeaveDateRange[] = [];

  if (next.startDate > previous.startDate) {
    removed.push({
      startDate: previous.startDate,
      endDate: addDaysToDateString(next.startDate, -1),
    });
  }
  if (next.endDate < previous.endDate) {
    removed.push({ startDate: addDaysToDateString(next.endDate, 1), endDate: previous.endDate });
  }
  if (next.startDate < previous.startDate) {
    added.push({ startDate: next.startDate, endDate: addDaysToDateString(previous.startDate, -1) });
  }
  if (next.endDate > previous.endDate) {
    added.push({ startDate: addDaysToDateString(previous.endDate, 1), endDate: next.endDate });
  }

  return { removed, added };
}

interface LeaveAttendanceRangeInput {
  readonly supabase: SupabaseClient;
  readonly orgId: string;
  readonly studentId: string;
  readonly from: string;
  readonly to: string;
  /** 只動這張假蓋得到的堂（`leaveCoversSession`） */
  readonly window: LeaveWindow;
}

/** 只蓋指定堂次的視窗 —— 編輯綁定時，新增／拿掉的那幾堂各自當成一張假去 apply／revert */
function boundWindow(sessions: LeaveWindow['boundSessions']): LeaveWindow {
  const dates = sessions.map((b) => b.date).sort();
  return {
    startDate: dates[0] ?? '',
    endDate: dates[dates.length - 1] ?? '',
    startTime: null,
    endTime: null,
    boundSessions: sessions,
  };
}

type ResolvedSessions =
  | { ok: true; sessions: Array<{ sessionId: string; date: string }> }
  | { ok: false; sessionId: string; message: string };

/**
 * 驗勾選的堂次（#1114）：屬於本 org（c1）、不是停課、學生那天在籍。任一不合就指名那一堂。
 * 在籍的判準跟 `planLeaveAttendance` 同一組（`ENROLLED_STATUSES` ＋ 生效區間，跟點名名單同一份，#3217）。
 */
async function resolveBoundSessions(
  supabase: SupabaseClient,
  orgId: string,
  studentId: string,
  sessionIds: readonly string[],
): Promise<ResolvedSessions> {
  const ids = [...new Set(sessionIds)];
  const { data } = await supabase
    .from('sessions')
    .select('id, session_date, start_time, end_time, class_id, status, attendee_ids')
    .eq('org_id', orgId)
    .in('id', ids);
  const byId = new Map(((data ?? []) as SessionForBinding[]).map((r) => [r['id'], r]));

  const { data: enrollments } = await supabase
    .from('enrollments')
    .select(`class_id, ${ENROLLMENT_RANGE_COLUMNS}`)
    .eq('org_id', orgId)
    .eq('student_id', studentId)
    .in('status', ENROLLED_STATUSES)
    .or(ENROLLED_STATUS_OR);
  const ranges = (enrollments ?? []) as unknown as LeaveAttendanceEnrollmentRow[];

  const sessions: Array<{ sessionId: string; date: string }> = [];
  for (const sessionId of ids) {
    const row = byId.get(sessionId);
    if (!row) return { ok: false, sessionId, message: '找不到這堂課' };
    if (isCancelledSession(row)) return { ok: false, sessionId, message: '這堂課已停課' };
    const date = row['session_date'] as string;
    const enrolled = ranges.some(
      (e) =>
        e.class_id === row['class_id'] &&
        isOnSessionRoster(toEnrollmentRange(e), studentId, {
          date,
          startTime: row['start_time'],
          endTime: row['end_time'],
          attendeeIds: row['attendee_ids'],
        }),
    );
    if (!enrolled) return { ok: false, sessionId, message: '學生那天不在這個班' };
    sessions.push({ sessionId, date });
  }
  return { ok: true, sessions };
}

const POOL_UNAVAILABLE = {
  error: '請假暫時無法寫入，請稍後再試',
  code: 'POOL_UNAVAILABLE',
} as const;
const OVERLAP = (hit: { start_date: string; end_date: string }) => ({
  error: '請假時間重疊',
  message: `該學生在 ${hit.start_date} ~ ${hit.end_date} 已有請假紀錄`,
});

/**
 * 算出 `[from, to]` 內、該學生實際有報名的課堂（要寫成 `on_leave` 的 event id）。**只讀**：
 * 寫入在請假那筆交易裡由 `writeLeaveAttendance` 做（#2237 —— 原本這裡直接 upsert，失敗時假已經 COMMIT）。
 *
 * **刻意不濾 `attendance_taken_at`**：補請假覆蓋既有紀錄是業務規則允許的
 * （請假也是人工判斷，只是不同的人 —— 見 `kb/wiki/rules/attendance-rules.md`
 * 第 6 節與 #145）。蓋掉的原值由 `writeLeaveAttendance` 記著，撤假時還原（#3228）。
 *
 * 建立請假與編輯後「新增的日子」共用這一支 —— 兩條路徑各寫一份的話，
 * 「哪些課堂算數」的規則會在兩個地方各自漂移。`sessionIds` 是蓋到的那幾堂，
 * 老師的請假通知（#1693）用同一份答案，不另算一次。
 */
async function planLeaveAttendance(
  input: LeaveAttendanceRangeInput & { readonly recordedBy: string },
): Promise<{
  readonly eventIds: string[];
  readonly sessionIds: string[];
  /** 其中還沒上完的（#3379：取消通知只列這些） */
  readonly upcomingSessionIds: string[];
}> {
  const { supabase, orgId, studentId, recordedBy, from, to } = input;

  // #2231：只撈**這位學生在籍班**的課堂 —— 在籍條件放在 embed 的 `!inner` 裡、在 DB 端篩。
  // 原本撈假期間**全 org** 有課的事件、再把那些班 id `.in()` 回 enrollments：大 org 會 414，
  // 而錯誤被吞成「沒有在籍的班」，這張假的出勤就靜默漏寫 on_leave、回 201。
  const { data: rawEvents, error: eventsError } = await supabase
    .from('events')
    // `status` 是給 `isCancelledSession` 排除停課用的 —— 少撈它不會報錯，
    // 只會讓那道過濾靜靜地什麼都不做。理由見 `lib/cancelled-session.ts`。
    .select(
      `id, event_date, start_time, end_time, sessions!inner(id, class_id, status, attendee_ids, classes!inner(enrollments!inner(class_id, ${ENROLLMENT_RANGE_COLUMNS})))`,
    )
    .eq('org_id', orgId)
    .eq('event_type', 'session')
    .eq('sessions.classes.enrollments.student_id', studentId)
    .in('sessions.classes.enrollments.status', ENROLLED_STATUSES)
    .or(ENROLLED_STATUS_OR, { referencedTable: 'sessions.classes.enrollments' })
    .gte('event_date', from)
    .lte('event_date', to);
  // 不吞：讀不到就不能回「成功、蓋到 0 堂」
  if (eventsError) throw new Error(`讀請假蓋到的課堂失敗：${eventsError.message}`);

  // 這張假蓋不蓋得到那堂 —— 跟 roster 推導同一支判斷（綁定堂次、單日時間窗）。
  // #1114 之前這裡完全不看時間：roster 說只蓋下午那堂，紀錄卻把整天都寫成請假。
  const events = ((rawEvents ?? []) as Array<Record<string, unknown>>).filter((ev) =>
    coversEvent(input.window, ev),
  ) as unknown as LeaveAttendanceEventRow[];
  if (events.length === 0) return { eventIds: [], sessionIds: [], upcomingSessionIds: [] };

  // 生效區間（那天在不在班）仍由 `buildLeaveAttendanceUpserts` 判，跟其他路徑同一支
  type Embedded = { classes?: { enrollments?: LeaveAttendanceEnrollmentRow[] } };
  const enrollments = events.flatMap((ev) =>
    toSessionRows(ev.sessions as Embedded | Embedded[] | null).flatMap(
      (s) => s.classes?.enrollments ?? [],
    ),
  );

  const attendanceUpserts = buildLeaveAttendanceUpserts({
    orgId,
    studentId,
    recordedBy,
    events,
    enrollments,
  });

  const covered = new Set(attendanceUpserts.map((u) => u.event_id));
  const idsOf = (rows: LeaveAttendanceEventRow[]) =>
    rows.flatMap((ev) => toSessionRows(ev.sessions).flatMap((r) => (r.id ? [r.id] : [])));
  const coveredEvents = events.filter((ev) => covered.has(ev.id));
  const upcoming = coveredEvents.filter((ev) => {
    const { start_time, end_time } = ev as LeaveAttendanceEventRow & {
      start_time: string | null;
      end_time: string | null;
    };
    return !hasSessionEndedByNow({
      date: ev.event_date,
      startTime: toHHmm(start_time) ?? null,
      endTime: toHHmm(end_time) ?? null,
    });
  });
  return {
    eventIds: [...covered],
    sessionIds: idsOf(coveredEvents),
    upcomingSessionIds: idsOf(upcoming),
  };
}

/** 撤假要動的 `on_leave`。三種結果：還原原值、有到班卡的寫出席、其他刪掉 */
interface LeaveRevertPlan {
  readonly recordIds: string[];
  /** 上面那幾筆的 event：撤完可能變成出席（#3475） */
  readonly eventIds: string[];
  /** 請假前有紀錄、會還原的筆數 */
  readonly restoreCount: number;
  /** 沒有原值、但當天有到班卡：刪掉之後照卡寫回去（#3256） */
  readonly fromCards: CheckinAttendanceRow[];
}
const NOTHING_TO_REVERT: LeaveRevertPlan = {
  recordIds: [],
  eventIds: [],
  restoreCount: 0,
  fromCards: [],
};

/**
 * 算出 `[from, to]` 內這張假蓋到、要撤的 `on_leave` 紀錄。**只讀**：寫入在請假那筆交易裡由
 * `revertLeaveAttendance` 做（#2237）—— 請假前有紀錄的還原成原值，沒有的刪掉、回到「還沒點名」
 * （#3228，擁有者 2026-12-24 R2）。
 *
 * **不能改成 `absent`**：根本沒有人點過那些名。「沒有紀錄」與「缺席」是兩件事（見 #145、#169）。
 *
 * **點過名的堂一樣要撤**：批次點名替請假的人補寫的 `on_leave` 是依假單來的，假沒了還留著，
 * 就變成沒有假單的請假。
 *
 * **先請假、後來才刷卡的堂沒有原值**（刷卡碰到被假蓋到的堂直接寫 `on_leave`），照當天的卡補出席（#3256）。
 * 「卡蓋到哪幾堂」用打卡那一份判斷，當作這張假已經不在。
 *
 * 刪除請假、編輯後「被砍掉的日子」與取消前的預覽（`/impact`）共用這一支。
 */
async function planLeaveRevert(
  input: LeaveAttendanceRangeInput & { readonly leaveId: string },
): Promise<LeaveRevertPlan> {
  const { supabase, orgId, studentId, from, to } = input;

  // #2231：從**這位學生的 on_leave 紀錄**出發、事件條件放在 embed 裡 —— 原本撈區間內全 org 的事件、
  // 把整串 event id `.in()` 進 delete 的 URL，大 org 會 414，錯誤被吞，假撤了 on_leave 卻還在
  const { data: rawRecords, error: readError } = await supabase
    .from('attendance_records')
    .select(
      'id, replaced_status, events!inner(id, event_date, start_time, end_time, campus_id, sessions(id, class_id, status, attendee_ids))',
    )
    .eq('org_id', orgId)
    .eq('student_id', studentId)
    .eq('status', 'on_leave')
    .gte('events.event_date', from)
    .lte('events.event_date', to);
  // 不吞：預覽回 0 會讓畫面說「不影響任何出缺席」
  if (readError) throw new Error(`讀請假出勤失敗：${readError.message}`);

  // 跟 apply 對稱：只回這張假蓋得到的堂。綁定型不能把同日別堂（別張假寫的）on_leave 一起帶走
  const rows = ((rawRecords ?? []) as unknown as OnLeaveRecordWithEvent[]).filter((r) =>
    coversEvent(input.window, r['events']),
  );
  const cleared = rows.filter((r) => r['replaced_status'] == null).map((r) => r['events']);

  const fromCards: CheckinAttendanceRow[] = [];
  // 先一次問出哪幾天有卡，只算那幾天：逐日查的話，一張長假就會用光一次請求的子請求額度
  const { data: cards, error: cardsError } = cleared.length
    ? await supabase
        .from('daily_checkins')
        .select('checkin_date')
        .eq('org_id', orgId)
        .eq('student_id', studentId)
        .gte('checkin_date', from)
        .lte('checkin_date', to)
    : { data: [], error: null };
  if (cardsError) throw new Error(`讀到班卡失敗：${cardsError.message}`);
  for (const date of new Set((cards ?? []).map((card) => card.checkin_date as string))) {
    const planned = await planAttendanceFromCards(
      supabase,
      orgId,
      date,
      cleared.filter((e) => e.event_date === date),
      { studentId, withoutLeaveId: input.leaveId },
    );
    if (planned.error) throw new Error(`讀到班卡失敗：${planned.error.message}`);
    fromCards.push(...planned.rows);
  }
  return {
    recordIds: rows.map((r) => r['id'] as string),
    eventIds: rows.map((r) => r['events'].id),
    restoreCount: rows.length - cleared.length,
    // 同一天可以有兩張卡蓋到同一堂（不限分校的卡＋本校的卡）：一堂一筆
    fromCards: [...new Map(fromCards.map((row) => [row.event_id, row])).values()],
  };
}

/**
 * 取消（DELETE）會動到哪一段 —— **預覽（`/impact`）與真的刪除共用這一支**，
 * 不然兩邊對「截斷從哪天起」各自推論，總有一天預覽說 3 堂、刪掉的是 5 堂（#815 的形狀）。
 *
 * - `truncate-bound`：進行中、綁定型、今天以前還有堂 → 拆掉今天起的綁定堂
 * - `truncate`：進行中、沒綁定、起日在今天以前 → 保留到昨天，今天起撤銷
 * - `full`：其他（full 模式、未開始、已結束、今天才開始）→ 整張撤銷
 */
export function cancelPlan(
  mode: 'truncate' | 'full',
  window: LeaveWindow,
  today: string,
):
  | { kind: 'truncate-bound'; kept: LeaveWindow['boundSessions']; revert: LeaveWindow }
  | { kind: 'truncate' | 'full'; from: string; to: string; revert: LeaveWindow } {
  const { startDate, endDate, boundSessions } = window;
  const isActive = startDate <= today && endDate >= today;
  const kept = boundSessions.filter((b) => b.date < today);
  if (mode === 'truncate' && isActive && kept.length > 0) {
    return {
      kind: 'truncate-bound',
      kept,
      revert: boundWindow(boundSessions.filter((b) => b.date >= today)),
    };
  }
  // **起始日＝今天時沒有過去可保留**（#1207）：改成昨天會留下 start > end 的倒置列 → full
  if (mode === 'truncate' && isActive && startDate < today && boundSessions.length === 0) {
    return { kind: 'truncate', from: today, to: endDate, revert: window };
  }
  return { kind: 'full', from: startDate, to: endDate, revert: window };
}

export function toLeaveResponse(row: Record<string, unknown>) {
  return {
    id: row['id'] as string,
    orgId: row['org_id'] as string,
    studentId: row['student_id'] as string,
    studentName: row['student_name'] as string,
    startDate: row['start_date'] as string,
    endDate: row['end_date'] as string,
    startTime: toHHmm(row['start_time'] as string | null),
    endTime: toHHmm(row['end_time'] as string | null),
    reason: (row['reason'] as string | null) ?? null,
    submittedBy: row['submitted_by'] as string,
    submittedByRole: row['submitted_by_role'] as 'parent' | 'admin',
    submittedByName: (row['submitted_by_name'] as string | null) ?? null,
    createdAt: row['created_at'] as string,
    sessionIds: toLeaveWindow(row).boundSessions.map((b) => b.sessionId),
  };
}

/**
 * PATCH 給了 `sessionIds`：整組替換綁定（#1114）。
 *
 * 原本就是綁定型 → **以堂次做 diff**：拿掉的堂 revert、新增的堂 apply，沒變的堂完全不碰
 * （跟 `diffLeaveDateRanges` 同一個理由：整段重做會讓已點名那堂的紀錄在一次編輯裡換作者）。
 * 原本是整天型 → 舊的整張 revert、新的綁定 apply（語意整個換掉，沒有可以保留的交集）。
 */
/** 這次不請了的堂（刪假、縮短、拿掉勾選） */
interface ReleasedSessions {
  readonly sessionIds: readonly string[];
  readonly upcomingSessionIds: readonly string[];
}
const NOTHING_RELEASED: ReleasedSessions = { sessionIds: [], upcomingSessionIds: [] };

/**
 * #1693：通知那幾堂的老師。一律在假單、綁定、出勤都寫成功之後呼叫；背景跑，失敗只記 log。
 * 建立時傳全部蓋到的堂，編輯時**只傳新增的那幾堂**（計畫席 10-16 裁）；不請了的堂走 `released`（#3379）。
 */
async function queueLeaveNotice(
  c: Context<AppEnv>,
  leaveId: string,
  studentName: string,
  sessionIds: readonly string[],
  released: ReleasedSessions = NOTHING_RELEASED,
): Promise<void> {
  const base = {
    orgId: c.get('orgId'),
    actorUserId: c.get('userId'),
    leaveId,
    studentName,
  };
  // 先取消、再發新增：取消會讓出原通知的去重鍵，倒過來的話延長回來的那則會被吃掉（#3379）
  const job = notifyLeaveReleased(c.get('supabase'), {
    ...base,
    releasedSessionIds: released.sessionIds,
    upcomingSessionIds: released.upcomingSessionIds,
  }).then(() => notifyLeaveForTeachers(c.get('supabase'), { ...base, sessionIds }));
  const wu = waitUntilFrom(c);
  if (wu) wu(job);
  else await job;
}

/** 撤假後還原或照卡補成出席的堂，是不收的就通知財務（#3475）；COMMIT 之後呼叫，背景跑 */
async function queueWaivedNotice(
  c: Context<AppEnv>,
  studentId: string,
  eventIds: readonly string[],
): Promise<void> {
  const job = noticeWaivedAttended(
    c.get('supabase'),
    c.get('orgId'),
    eventIds.map((eventId) => ({ eventId, studentId })),
  );
  const wu = waitUntilFrom(c);
  if (wu) wu(job);
  else await job;
}

/**
 * #1732：假單建立或改長之後，背景偵測這段日期有沒有接成「連續請假滿 N 個上課日」，達標就提醒
 * 有 `manage_finance` 的管理員。只提醒、不改帳單；失敗只記 log（`lib/leave-streak.ts`）。
 * 不看 `queueLeaveNotice` 的 sessionIds：還沒生成 event 的未來課堂不在那裡面，但照樣是上課日。
 */
async function queueLeaveStreakCheck(
  c: Context<AppEnv>,
  studentId: string,
  window: Pick<LeaveWindow, 'startDate' | 'endDate'>,
): Promise<void> {
  const job = notifyLeaveStreaks(c.get('supabase'), {
    orgId: c.get('orgId'),
    studentId,
    from: window.startDate,
    to: window.endDate,
  });
  const wu = waitUntilFrom(c);
  if (wu) wu(job);
  else await job;
}

/** 被拆掉的「已處理」連續請假段（R11）：只回給自己有 manage_finance 的人，讓他當場知道要回頭看費用 */
const BrokenStreaksSchema = z
  .array(z.object({ firstDay: z.string(), lastDay: z.string() }))
  .openapi('BrokenLeaveStreaks');

/**
 * R11（擁有者 12-24）：假被刪或改短之後，看標過已處理的連續請假段有沒有被拆掉——有就通知有財務權限的
 * 管理員（`lib/leave-streak.ts` 的 notifyBrokenStreakReviews）。刪的人自己有 manage_finance 就等結果、
 * 回傳給畫面當場提示；沒有的話背景跑、回空（他不需要、也不該看到費用的事）。系統不自動改帳單。
 */
async function checkBrokenStreaks(
  c: Context<AppEnv>,
  studentId: string,
  window: Pick<LeaveWindow, 'startDate' | 'endDate'>,
): Promise<Array<{ firstDay: string; lastDay: string }>> {
  const job = notifyBrokenStreakReviews(c.get('supabase'), {
    orgId: c.get('orgId'),
    studentId,
    from: window.startDate,
    to: window.endDate,
  });
  if (hasPermission(c.get('permissions') ?? [], 'manage_finance')) return job;
  const wu = waitUntilFrom(c);
  if (wu) wu(job);
  else await job;
  return [];
}

async function updateBoundSessions(
  c: Context<AppEnv>,
  input: {
    id: string;
    studentId: string;
    studentName: string;
    prevWindow: LeaveWindow;
    sessionIds: readonly string[];
    hasTime: boolean;
    reason: string | null | undefined;
  },
) {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const { id, studentId, prevWindow } = input;

  if (input.hasTime) {
    return c.json({ error: '請假資料無效', message: '勾選堂次的假不能再帶時間窗' }, 400);
  }
  const resolved = await resolveBoundSessions(supabase, orgId, studentId, input.sessionIds);
  if (!resolved.ok) {
    return c.json(
      {
        error: '請假資料無效',
        code: 'INVALID_SESSION',
        message: resolved.message,
        sessionId: resolved.sessionId,
      },
      400,
    );
  }
  const nextWindow = boundWindow(resolved.sessions);
  const tooFar = leaveTooFarError(nextWindow.endDate);
  if (tooFar) return c.json({ error: '請假資料無效', message: tooFar }, 400);

  const prevBound = prevWindow.boundSessions.length > 0;
  const prevIds = new Set(prevWindow.boundSessions.map((b) => b.sessionId));
  const nextIds = new Set(nextWindow.boundSessions.map((b) => b.sessionId));
  const removed = prevWindow.boundSessions.filter((b) => !nextIds.has(b.sessionId));
  const added = nextWindow.boundSessions.filter((b) => !prevIds.has(b.sessionId));

  const pool = c.get('auth')?.pool;
  if (!pool) {
    console.error('[leaves] 沒有 pg pool，不改綁定');
    return c.json(POOL_UNAVAILABLE, 500);
  }

  if (await coversPastMakeup(pool, { orgId, studentId, previous: prevWindow, next: nextWindow })) {
    return c.json(PAST_MAKEUP, 409);
  }

  // 出勤要撤哪幾筆、要蓋哪幾堂：交易外算（只讀），寫在下面那筆交易裡（#2237）
  const revertWindow = prevBound ? boundWindow(removed) : prevWindow;
  const applyWindow = prevBound ? boundWindow(added) : nextWindow;
  const revertPlan =
    !prevBound || removed.length > 0
      ? await planLeaveRevert({
          supabase,
          orgId,
          studentId,
          from: revertWindow.startDate,
          to: revertWindow.endDate,
          window: revertWindow,
          leaveId: id,
        })
      : NOTHING_TO_REVERT;
  const applied =
    applyWindow.boundSessions.length > 0
      ? await planLeaveAttendance({
          supabase,
          orgId,
          studentId,
          recordedBy: userId,
          from: applyWindow.startDate,
          to: applyWindow.endDate,
          window: applyWindow,
        })
      : { eventIds: [], sessionIds: [], upcomingSessionIds: [] };
  // 不請了的堂：撤的那一段蓋到、而新的綁定裡沒有的（#3379）
  const dropped =
    !prevBound || removed.length > 0
      ? await planLeaveAttendance({
          supabase,
          orgId,
          studentId,
          recordedBy: userId,
          from: revertWindow.startDate,
          to: revertWindow.endDate,
          window: revertWindow,
        })
      : NOTHING_RELEASED;
  const released: ReleasedSessions = {
    sessionIds: dropped.sessionIds.filter((sid) => !nextIds.has(sid)),
    upcomingSessionIds: dropped.upcomingSessionIds.filter((sid) => !nextIds.has(sid)),
  };
  const syncedCount = applied.eventIds.length;

  // 取鎖 → 查重疊 → 改區間與綁定 → 撤／寫出勤，同一筆交易（#1957、#2237）
  let updated: LeaveWithEmbeds | null;
  let revertedCount = 0;
  try {
    const out = await withTx(pool, async (tx) => {
      await lockStudentLeaves(tx, orgId, studentId);
      const overlap = await findConflictingLeaveViaSql(tx, orgId, studentId, nextWindow, id);
      if (overlap) return { overlap, row: null, reverted: 0 };
      const row = await updateLeave(tx, orgId, id, {
        start_date: nextWindow.startDate,
        end_date: nextWindow.endDate,
        start_time: null,
        end_time: null,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      });
      if (!row) return { overlap: null, row: null, reverted: 0 };
      await unbindSessions(
        tx,
        orgId,
        id,
        removed.map((b) => b.sessionId),
      );
      await bindSessions(
        tx,
        orgId,
        id,
        added.map((b) => b.sessionId),
      );
      // 先撤後寫：撤掉的堂若又被新綁定蓋到，最後留下的是 on_leave
      const reverted = await revertLeaveAttendance(tx, orgId, studentId, revertPlan.recordIds);
      await restoreCheckinAttendance(tx, revertPlan.fromCards);
      await writeLeaveAttendance(tx, {
        orgId,
        studentId,
        recordedBy: userId,
        eventIds: applied.eventIds,
      });
      return { overlap: null, row, reverted };
    });
    if (out.overlap) return c.json(OVERLAP(out.overlap), 409);
    updated = out.row as LeaveWithEmbeds | null;
    revertedCount = out.reverted;
  } catch (err) {
    console.error('[leaves] 改綁定失敗（已回滾）:', err instanceof Error ? err.message : err);
    return c.json({ error: '更新請假失敗', code: 'WRITE_FAILED' }, 500);
  }
  if (!updated) {
    return c.json({ error: '更新請假失敗', message: '找不到請假紀錄' }, 500);
  }

  // 只通知新增的堂：原本就綁定的，`applyWindow` 已經只有新增那幾堂；原本是日期區間型的，
  // 舊區間裡的日子老師之前已經收過，只通知區間外的
  // ponytail: 舊的是單日時間窗型時，同日原本沒蓋到的堂也會被當成收過；要精準就改用 coversEvent 比對
  const dateOf = new Map(nextWindow.boundSessions.map((b) => [b.sessionId, b.date]));
  const newlyCovered = prevBound
    ? applied.sessionIds
    : applied.sessionIds.filter((sid) => {
        const date = dateOf.get(sid) ?? '';
        return date < prevWindow.startDate || date > prevWindow.endDate;
      });
  await queueLeaveNotice(c, id, input.studentName, newlyCovered, released);
  await queueWaivedNotice(c, studentId, revertPlan.eventIds);
  // 只有變長才可能接出新的段；改短不重發（設計稿 §3）
  if (!prevBound || added.length > 0) await queueLeaveStreakCheck(c, studentId, nextWindow);

  const resourceName = buildLeaveAuditResourceName({
    studentName: input.studentName,
    startDate: nextWindow.startDate,
    endDate: nextWindow.endDate,
  });
  for (const [action, count] of [
    ['revert_leave_attendance', revertedCount],
    ['sync_leave_to_attendance', syncedCount],
  ] as const) {
    if (count === 0) continue;
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'attendance',
        resourceId: id,
        resourceName,
        action,
        details: buildLeaveAttendanceAuditDetails(count),
      },
      waitUntilFrom(c),
    );
  }
  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'leave',
      resourceId: id,
      resourceName,
      action: 'update',
      details: {
        before: { ...prevWindow, boundSessions: undefined, sessionIds: [...prevIds] },
        after: {
          startDate: nextWindow.startDate,
          endDate: nextWindow.endDate,
          sessionIds: [...nextIds],
        },
      },
    },
    waitUntilFrom(c),
  );

  const row = {
    ...updated,
    student_name: updated.students?.name ?? input.studentName,
    submitted_by_name: updated.ba_user?.name ?? null,
    leave_request_sessions: nextWindow.boundSessions.map((b) => ({
      session_id: b.sessionId,
      sessions: { session_date: b.date },
    })),
  };
  return c.json(toLeaveResponse(row), 200);
}

const app = new OpenAPIHono<AppEnv>();

// GET /api/leaves
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Leaves'],
    summary: '查詢請假紀錄',
    request: {
      query: z.object({
        campusId: DbUuidSchema.optional(),
        studentId: DbUuidSchema.optional(),
        /**
         * 課程／開課班篩選（#1100 #31）：**學生在這個班（這門課的任一班）有報名**的假 ——
         * 判準同分校篩選（走報名）。不看請假單綁的堂次：綁定是選填，沒綁的整天假會漏掉
         */
        classId: DbUuidSchema.optional(),
        courseId: DbUuidSchema.optional(),
        dateFrom: z.string().date().optional(),
        dateTo: z.string().date().optional(),
        coverDate: z.string().date().optional(),
        /**
         * 還沒結束的假（`end_date >= endFrom`）。管理端「待處理」分頁＝傳台北今天。
         * 跟 `dateFrom`／`dateTo` 不同 —— 那兩個比的是起日／迄日各自一端，不是「跟某天有交集」。
         */
        endFrom: z.string().date().optional(),
        /** 排序：預設最近建立的在前；`start_asc`／`start_desc` 依開始日（管理端分章用） */
        order: z
          .enum(['created_desc', 'start_asc', 'start_desc'])
          .default('created_desc')
          .optional(),
        page: z.coerce.number().min(1).default(1).optional(),
        pageSize: z.coerce.number().min(1).max(100).default(20).optional(),
      }),
    },
    responses: {
      200: {
        description: '請假紀錄列表',
        content: { 'application/json': { schema: LeaveListResponseSchema } },
      },
      500: { description: '伺服器錯誤' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const {
      // `campusId` 在 schema 裡宣告了，但**連解構都沒有** —— 它從來沒被用過
      campusId,
      studentId,
      classId,
      courseId,
      dateFrom,
      dateTo,
      coverDate,
      endFrom,
      order = 'created_desc',
      page = 1,
      pageSize = 20,
    } = c.req.valid('query');

    // 分校、開課班、課程都走報名找學生（不濾報名狀態，同 enrollment-rules 第 8 節）。
    // **範圍在同一支查詢的 join 裡套**（#1928）：原本先撈整個分校歷年報名過的學生 id、塞回
    // `.in('student_id', …)` —— 大分校網址太長 → 414，報名那支也被 max_rows（1000）截斷而漏人。
    // 三層都 `!inner`：任一層沒有就濾掉上一層，最後「這個學生有一筆報名同時符合所有條件」才留下這張假單
    const campusIds = campusFilterIds(getCampusScope(c), campusId);
    const scoped = !!(campusIds || classId || courseId);
    const studentEmbed = scoped
      ? 'students!inner(name, grade, enrollments!inner(class_id, classes!inner(campus_id, course_id)))'
      : 'students!inner(name, grade)';

    let query = supabase
      .from('leave_requests')
      .select(`*, ${LEAVE_SESSIONS_EMBED}, ${studentEmbed}, ba_user!submitted_by(name)`, {
        count: 'exact',
      })
      .eq('org_id', orgId);

    if (studentId) query = query.eq('student_id', studentId);
    if (dateFrom) query = query.gte('start_date', dateFrom);
    if (dateTo) query = query.lte('end_date', dateTo);
    if (endFrom) query = query.gte('end_date', endFrom);
    // coverDate: 找出請假範圍包含指定日期的紀錄（start_date <= date AND end_date >= date）
    if (coverDate) {
      query = query.lte('start_date', coverDate).gte('end_date', coverDate);
    }

    // `campusId` 這個參數原本從來沒被拿來過濾（靜默無效），接分校範圍時一併修掉（同上）
    if (campusIds) query = query.in('students.enrollments.classes.campus_id', [...campusIds]);
    if (classId) query = query.eq('students.enrollments.class_id', classId);
    if (courseId) query = query.eq('students.enrollments.classes.course_id', courseId);

    const from = (page - 1) * pageSize;
    // 依開始日排序時再以建立時間、id 收斂：同一天開始的假要有固定次序，不然翻頁會重複或漏掉
    query = query.range(from, from + pageSize - 1);
    if (order === 'created_desc') {
      query = query.order('created_at', { ascending: false });
    } else {
      query = query
        .order('start_date', { ascending: order === 'start_asc' })
        .order('created_at', { ascending: false })
        .order('id');
    }

    const { data, error, count } = await query;

    if (error) {
      return c.json({ error: '讀取請假紀錄失敗', message: error.message }, 500);
    }

    const rows = ((data ?? []) as unknown as LeaveWithEmbeds[]).map((r) => ({
      ...r,
      student_name: r.students?.name ?? '',
      submitted_by_name: r.ba_user?.name ?? null,
    }));

    // 蓋到的堂（LV2）：一支 pg SQL 撈這一頁的候選，判準在 lib。讀不到就 500，不回「蓋到 0 堂」
    const candidates = new Map<string, CoveredSessionCandidate[]>();
    if (rows.length > 0) {
      const pool = c.get('auth')?.pool;
      if (!pool) return c.json({ error: '讀取請假紀錄失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
      const scope = getCampusScope(c);
      const { rows: found } = await pool.query(LEAVE_COVERED_SESSIONS_SQL, [
        orgId,
        rows.map((r) => r.id),
        scope ? [...scope] : null,
      ]);
      for (const row of found as CoveredSessionCandidate[]) {
        candidates.set(row.leave_id, [...(candidates.get(row.leave_id) ?? []), row]);
      }
    }

    const total = count ?? 0;
    return c.json(
      {
        data: rows.map((r) => ({
          ...toLeaveResponse(r),
          studentGrade: r.students?.grade ?? null,
          coveredSessions: coveredSessionsOf(toLeaveWindow(r), candidates.get(r.id) ?? []),
        })),
        meta: { total, page, pageSize, totalPages: Math.ceil(total / pageSize) },
      },
      200,
    );
  },
);

// GET /api/leaves/preview —— 送出前的「會請掉幾堂」（超過 14 天的假先確認，#3363）
app.openapi(
  createRoute({
    method: 'get',
    path: '/preview',
    tags: ['Leaves'],
    summary: '這段請假會請掉幾堂（只讀，跟新增請假同一份計算）',
    request: {
      query: z.object({
        studentId: DbUuidSchema,
        startDate: z.string().date(),
        endDate: z.string().date(),
        startTime: z
          .string()
          .regex(/^\d{2}:\d{2}$/)
          .optional(),
        endTime: z
          .string()
          .regex(/^\d{2}:\d{2}$/)
          .optional(),
      }),
    },
    responses: {
      200: {
        description: '堂數',
        content: {
          'application/json': {
            schema: z.object({ data: z.object({ sessionCount: z.number().int() }) }),
          },
        },
      },
      400: { description: '參數錯誤' },
      403: { description: '沒有這個分校的權限' },
      404: { description: '學生不存在' },
      500: { description: '讀取失敗' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { studentId, startDate, endDate, startTime, endTime } = c.req.valid('query');

    const validationError = getLeaveValidationError({ startDate, endDate, startTime, endTime });
    if (validationError) {
      return c.json({ error: '請假資料無效', message: validationError }, 400);
    }
    const scoped = await studentWriteScope(supabase, orgId, getCampusScope(c), studentId);
    if (scoped === 'not-found') return c.json({ error: '學生不存在', code: 'NOT_FOUND' }, 404);
    if (scoped === 'out-of-scope')
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);

    try {
      const { sessionIds } = await planLeaveAttendance({
        supabase,
        orgId,
        studentId,
        recordedBy: c.get('userId'),
        from: startDate,
        to: endDate,
        window: {
          startDate,
          endDate,
          startTime: startTime ?? null,
          endTime: endTime ?? null,
          boundSessions: [],
        },
      });
      return c.json({ data: { sessionCount: sessionIds.length } }, 200);
    } catch (err) {
      console.error('[leaves] preview', err);
      return c.json({ error: '讀取堂數失敗' }, 500);
    }
  },
);

// POST /api/leaves
app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['Leaves'],
    summary: '新增請假（即生效，自動更新出勤狀態）',
    request: {
      body: { content: { 'application/json': { schema: CreateLeaveSchema } } },
    },
    responses: {
      201: {
        description: '建立的請假紀錄',
        content: { 'application/json': { schema: LeaveRequestSchema } },
      },
      400: { description: '參數錯誤' },
      500: { description: '伺服器錯誤' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const body = c.req.valid('json');

    if (body.sessionIds && (body.startTime || body.endTime)) {
      return c.json({ error: '請假資料無效', message: '勾選堂次的假不能再帶時間窗' }, 400);
    }

    const validationError = body.sessionIds ? null : getLeaveValidationError(body);
    if (validationError) {
      return c.json({ error: '請假資料無效', message: validationError }, 400);
    }

    // 分校範圍（#966）：body 只帶 studentId，全域守衛看不到分校。請假會連動出勤（扣堂上游）
    const scoped = await studentWriteScope(supabase, orgId, getCampusScope(c), body.studentId);
    if (scoped === 'not-found') {
      return c.json({ error: '學生不存在', code: 'NOT_FOUND' }, 404);
    }
    if (scoped === 'out-of-scope') {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }

    // 0. 勾選堂次（#1114）：驗 org／停課／在籍，區間由堂次算出、不吃 body
    let window: LeaveWindow = {
      startDate: body.startDate,
      endDate: body.endDate,
      startTime: body.startTime ?? null,
      endTime: body.endTime ?? null,
      boundSessions: [],
    };
    if (body.sessionIds) {
      const resolved = await resolveBoundSessions(supabase, orgId, body.studentId, body.sessionIds);
      if (!resolved.ok) {
        return c.json(
          {
            error: '請假資料無效',
            code: 'INVALID_SESSION',
            message: resolved.message,
            sessionId: resolved.sessionId,
          },
          400,
        );
      }
      window = boundWindow(resolved.sessions);
      const tooFar = leaveTooFarError(window.endDate);
      if (tooFar) return c.json({ error: '請假資料無效', message: tooFar }, 400);
    }

    const pool = c.get('auth')?.pool;
    if (!pool) {
      console.error('[leaves] 沒有 pg pool，不建請假');
      return c.json(POOL_UNAVAILABLE, 500);
    }

    // 1. 算這張假蓋得到、且該學生實際有報名的課堂（只讀，交易外）
    const covered = await planLeaveAttendance({
      supabase,
      orgId,
      studentId: body.studentId,
      recordedBy: userId,
      from: window.startDate,
      to: window.endDate,
      window,
    });
    const syncedCount = covered.eventIds.length;
    const coveredSessionIds = covered.sessionIds;

    // 2～3. 取鎖 → 查重疊（判準 `leavesConflict`）→ 建立請假與綁定堂次 → 出勤寫成 on_leave，同一筆交易
    // （#1957、#2237）。兩支 REST 各自一個交易的話，同時進來的兩個請求都查到「沒有重疊」而兩張都寫進去；
    // 出勤在交易外寫的話，寫失敗時假已經在，重送撞 409
    let leave: LeaveWithEmbeds;
    try {
      const out = await withTx(pool, async (tx) => {
        await lockStudentLeaves(tx, orgId, body.studentId);
        const overlap = await findConflictingLeaveViaSql(tx, orgId, body.studentId, window);
        if (overlap) return { overlap, leave: null };
        const created = (await insertLeave(tx, {
          orgId,
          studentId: body.studentId,
          window,
          reason: body.reason ?? null,
          userId,
          role: 'admin',
        })) as LeaveWithEmbeds;
        await writeLeaveAttendance(tx, {
          orgId,
          studentId: body.studentId,
          recordedBy: userId,
          eventIds: covered.eventIds,
        });
        return { overlap: null, leave: created };
      });
      if (out.overlap) return c.json(OVERLAP(out.overlap), 409);
      leave = out.leave!;
    } catch (err) {
      // 綁定或出勤寫不上也在這裡：整筆回滾，不會留一張沒有綁定列（＝整天語意）、或出勤沒蓋到的假
      console.error('[leaves] 新增請假失敗（已回滾）:', err instanceof Error ? err.message : err);
      return c.json({ error: '新增請假失敗', code: 'WRITE_FAILED' }, 500);
    }

    if (syncedCount > 0) {
      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'attendance',
          resourceId: leave.id as string,
          resourceName: buildLeaveAuditResourceName({
            studentName: leave.students?.name ?? '',
            startDate: window.startDate,
            endDate: window.endDate,
          }),
          action: 'sync_leave_to_attendance',
          details: buildLeaveAttendanceAuditDetails(syncedCount),
        },
        waitUntilFrom(c),
      );
    }

    await queueLeaveNotice(c, leave.id as string, leave.students?.name ?? '', coveredSessionIds);
    await queueLeaveStreakCheck(c, body.studentId, window);

    const row = {
      ...leave,
      student_name: leave.students?.name ?? '',
      submitted_by_name: leave.ba_user?.name ?? null,
      leave_request_sessions: window.boundSessions.map((b) => ({
        session_id: b.sessionId,
        sessions: { session_date: b.date },
      })),
    };

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'leave',
        resourceId: leave.id as string,
        resourceName: buildLeaveAuditResourceName({
          studentName: row.student_name,
          startDate: window.startDate,
          endDate: window.endDate,
        }),
        action: 'create',
        details: {
          startTime: body.startTime ?? null,
          endTime: body.endTime ?? null,
          reason: body.reason ?? null,
          sessionIds: window.boundSessions.map((b) => b.sessionId),
        },
      },
      waitUntilFrom(c),
    );

    return c.json(toLeaveResponse(row), 201);
  },
);

// PATCH /api/leaves/:id
//
// **這是第二條會改動既有請假區間的路徑，而且是第一條會「放寬」的。**
// DELETE 的 truncate 只讓區間變窄，繞不過 POST 的重疊檢查；編輯可以把區間拉長，
// 所以「請假不得重疊」這條**只活在路由碼裡、沒有 DB 約束**的不變量必須在這裡再守一次
// （而別的功能的正確性正靠著它 —— 見 leaves.spec.ts 的 POST 重疊那節）。
app.openapi(
  createRoute({
    method: 'patch',
    path: '/:id',
    tags: ['Leaves'],
    summary: '編輯請假（只同步真的變動的日期，已點名的日子維持不動）',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: UpdateLeaveSchema } } },
    },
    responses: {
      200: {
        description: '更新後的請假紀錄（改短拆掉了已處理的連續請假段時帶 brokenStreaks，R11）',
        content: {
          'application/json': {
            schema: LeaveRequestSchema.extend({ brokenStreaks: BrokenStreaksSchema }),
          },
        },
      },
      400: { description: '參數錯誤' },
      404: { description: '找不到請假紀錄' },
      409: { description: '請假時間重疊、或多蓋到一堂已經上過的補課' },
      500: { description: '伺服器錯誤' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    // 一個欄位都沒帶就直接擋掉 —— 靜靜地什麼都沒做、然後回 200，
    // 跟「改成功了」在呼叫端長得一模一樣
    const updates: Record<string, unknown> = {};
    if (body.startDate !== undefined) updates['start_date'] = body.startDate;
    if (body.endDate !== undefined) updates['end_date'] = body.endDate;
    if (body.startTime !== undefined) updates['start_time'] = body.startTime;
    if (body.endTime !== undefined) updates['end_time'] = body.endTime;
    if (body.reason !== undefined) updates['reason'] = body.reason;

    if (Object.keys(updates).length === 0 && !body.sessionIds) {
      return c.json({ error: '請假資料無效', message: '沒有要更新的欄位' }, 400);
    }

    const { data: existing } = (await supabase
      .from('leave_requests')
      .select(`id, student_id, students(name), ${LEAVE_WINDOW_COLUMNS}`)
      .eq('id', id)
      .eq('org_id', orgId)
      .single()) as PostgrestSingleResponse<LeaveWithStudentWindow>;

    if (!existing) {
      return c.json({ error: '找不到請假紀錄' }, 404);
    }

    const studentId = existing.student_id;
    const scoped = await studentWriteScope(supabase, orgId, getCampusScope(c), studentId);
    if (scoped === 'not-found') {
      return c.json({ error: '學生不存在', code: 'NOT_FOUND' }, 404);
    }
    if (scoped === 'out-of-scope') {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }

    const prevWindow = toLeaveWindow(existing as Record<string, unknown>);
    const prevBound = prevWindow.boundSessions.length > 0;

    if (body.sessionIds) {
      return updateBoundSessions(c, {
        id,
        studentId,
        studentName: existing.students?.name ?? '',
        prevWindow,
        sessionIds: body.sessionIds,
        hasTime: !!(body.startTime || body.endTime),
        reason: body.reason,
      });
    }

    // 綁定型的假：日期與時間由堂次決定，要改請給 sessionIds
    if (
      prevBound &&
      (body.startDate !== undefined ||
        body.endDate !== undefined ||
        body.startTime !== undefined ||
        body.endTime !== undefined)
    ) {
      return c.json(
        { error: '請假資料無效', message: '勾選堂次的假請改勾選的堂次，不能直接改日期或時間' },
        400,
      );
    }

    const previous: LeaveDateRange = {
      startDate: existing.start_date,
      endDate: existing.end_date,
    };
    const next: LeaveDateRange = {
      startDate: body.startDate ?? previous.startDate,
      endDate: body.endDate ?? previous.endDate,
    };

    // 時間比較前先正規化 —— DB 回的是 `HH:MM:SS`、body 帶的是 `HH:MM`，
    // 混著比會讓 `15:00 < 15:00:00` 成立，於是同一個時間被判成顛倒
    const startTime = body.startTime !== undefined ? body.startTime : toHHmm(existing.start_time);
    const endTime = body.endTime !== undefined ? body.endTime : toHHmm(existing.end_time);

    const validationError = getLeaveValidationError({
      startDate: next.startDate,
      endDate: next.endDate,
      startTime,
      endTime,
    });
    if (validationError) {
      return c.json({ error: '請假資料無效', message: validationError }, 400);
    }

    const rangeChanged = next.startDate !== previous.startDate || next.endDate !== previous.endDate;

    // 只在區間真的動了才查重疊。**沒動就不查**不是省一支查詢而已 ——
    // 既有資料若已經有一組重疊（這條沒有 DB 約束，歷史資料進得來），
    // 每查必中會讓那張假連事由都改不了，永遠 409
    const nextWindow: LeaveWindow = {
      ...next,
      startTime: startTime ?? null,
      endTime: endTime ?? null,
      boundSessions: [],
    };

    const pool = c.get('auth')?.pool;
    const timeChanged = body.startTime !== undefined || body.endTime !== undefined;
    if (rangeChanged || timeChanged) {
      if (!pool) {
        console.error('[leaves] 沒有 pg pool，不改請假區間');
        return c.json(POOL_UNAVAILABLE, 500);
      }
      const leave = { orgId, studentId, previous: prevWindow, next: nextWindow };
      if (await coversPastMakeup(pool, leave)) return c.json(PAST_MAKEUP, 409);
    }

    // 只同步真的變動的那幾段。整段撤銷再整段寫回去的話，沒有變的日子會先被刪掉
    // `on_leave` 再補回來 —— 而「刪」只碰得到還沒點名的、「補」卻會覆蓋已點名的，
    // 同一天的紀錄會在一次編輯裡莫名換一個作者
    const { removed, added } = rangeChanged
      ? diffLeaveDateRanges(previous, next)
      : { removed: [], added: [] };
    let updated: LeaveWithEmbeds | null;
    let revertedCount = 0;
    let syncedCount = 0;
    const revertedEventIds: string[] = [];
    const addedSessionIds: string[] = [];
    const released = { sessionIds: [] as string[], upcomingSessionIds: [] as string[] };
    if (rangeChanged && pool) {
      // 出勤要撤／要蓋的：交易外算（只讀），寫在下面那筆交易裡（#2237）
      const revertPlans: LeaveRevertPlan[] = [];
      for (const range of removed) {
        revertPlans.push(
          await planLeaveRevert({
            supabase,
            orgId,
            studentId,
            from: range.startDate,
            to: range.endDate,
            window: prevWindow,
            leaveId: id,
          }),
        );
      }
      revertedEventIds.push(...revertPlans.flatMap((p) => p.eventIds));
      for (const range of removed) {
        const dropped = await planLeaveAttendance({
          supabase,
          orgId,
          studentId,
          recordedBy: userId,
          from: range.startDate,
          to: range.endDate,
          window: prevWindow,
        });
        released.sessionIds.push(...dropped.sessionIds);
        released.upcomingSessionIds.push(...dropped.upcomingSessionIds);
      }
      const addedEventIds: string[] = [];
      for (const range of added) {
        const applied = await planLeaveAttendance({
          supabase,
          orgId,
          studentId,
          recordedBy: userId,
          from: range.startDate,
          to: range.endDate,
          window: nextWindow,
        });
        addedEventIds.push(...applied.eventIds);
        addedSessionIds.push(...applied.sessionIds);
      }
      syncedCount = addedEventIds.length;

      // 區間變了才可能撞到別張：取鎖 → 查重疊（排除自己 —— 少了 excludeId 每次編輯都跟自己撞成 409）
      // → 改 → 撤／寫出勤，同一筆交易（#1957、#2237）
      try {
        const out = await withTx(pool, async (tx) => {
          await lockStudentLeaves(tx, orgId, studentId);
          const overlap = await findConflictingLeaveViaSql(tx, orgId, studentId, nextWindow, id);
          if (overlap) return { overlap, row: null, reverted: 0 };
          const row = await updateLeave(tx, orgId, id, updates);
          if (!row) return { overlap: null, row: null, reverted: 0 };
          const reverted = await revertLeaveAttendance(
            tx,
            orgId,
            studentId,
            revertPlans.flatMap((p) => p.recordIds),
          );
          await restoreCheckinAttendance(
            tx,
            revertPlans.flatMap((p) => p.fromCards),
          );
          await writeLeaveAttendance(tx, {
            orgId,
            studentId,
            recordedBy: userId,
            eventIds: addedEventIds,
          });
          return { overlap: null, row, reverted };
        });
        if (out.overlap) return c.json(OVERLAP(out.overlap), 409);
        updated = out.row as LeaveWithEmbeds | null;
        revertedCount = out.reverted;
      } catch (err) {
        console.error(
          '[leaves] 改請假區間失敗（已回滾）:',
          err instanceof Error ? err.message : err,
        );
        return c.json({ error: '更新請假失敗', code: 'WRITE_FAILED' }, 500);
      }
    } else {
      // 只改事由／時間：不會造出新的重疊，不必排隊
      const { data, error: updateError } = await supabase
        .from('leave_requests')
        .update(updates)
        .eq('id', id)
        .eq('org_id', orgId)
        .select(`*, ${LEAVE_SESSIONS_EMBED}, students(name), ba_user!submitted_by(name)`)
        .single();
      if (updateError) console.error('[leaves] 更新請假失敗:', updateError.message);
      updated = data as unknown as LeaveWithEmbeds | null;
    }

    if (!updated) {
      return c.json({ error: '更新請假失敗' }, 500);
    }

    const studentName = existing.students?.name ?? '';
    let brokenStreaks: Array<{ firstDay: string; lastDay: string }> = [];

    if (rangeChanged) {
      await queueLeaveNotice(c, id, studentName, addedSessionIds, released);
      await queueWaivedNotice(c, studentId, revertedEventIds);
      // 只有變長才可能接出新的段；改短不重發（設計稿 §3）
      if (added.length > 0) await queueLeaveStreakCheck(c, studentId, nextWindow);
      // 改短可能拆掉標過已處理的段（R11）：看原本那整段
      if (removed.length > 0) brokenStreaks = await checkBrokenStreaks(c, studentId, previous);

      // 稽核沿用刪除／建立那兩條路徑的 action 名稱 —— 同一件事在稽核上要查得到同一個字，
      // 否則「這張假的出勤被動過幾次」得先知道有幾種說法
      if (revertedCount > 0) {
        logAudit(
          supabase,
          {
            orgId,
            userId,
            resourceType: 'attendance',
            resourceId: id,
            resourceName: buildLeaveAuditResourceName({
              studentName,
              startDate: previous.startDate,
              endDate: previous.endDate,
            }),
            action: 'revert_leave_attendance',
            details: buildLeaveAttendanceAuditDetails(revertedCount),
          },
          waitUntilFrom(c),
        );
      }

      if (syncedCount > 0) {
        logAudit(
          supabase,
          {
            orgId,
            userId,
            resourceType: 'attendance',
            resourceId: id,
            resourceName: buildLeaveAuditResourceName({
              studentName,
              startDate: next.startDate,
              endDate: next.endDate,
            }),
            action: 'sync_leave_to_attendance',
            details: buildLeaveAttendanceAuditDetails(syncedCount),
          },
          waitUntilFrom(c),
        );
      }
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'leave',
        resourceId: id,
        resourceName: buildLeaveAuditResourceName({
          studentName,
          startDate: next.startDate,
          endDate: next.endDate,
        }),
        action: 'update',
        // 改成什麼要能事後查 —— 只記「有人改過」等於沒記
        details: { before: previous, after: next },
      },
      waitUntilFrom(c),
    );

    const row = {
      ...updated,
      student_name: updated.students?.name ?? studentName,
      submitted_by_name: updated.ba_user?.name ?? null,
    };

    return c.json({ ...toLeaveResponse(row), brokenStreaks }, 200);
  },
);

// DELETE /api/leaves/:id
// GET /api/leaves/:id/impact —— 取消前的影響預覽（#1100 #33）
app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/impact',
    tags: ['Leaves'],
    summary: '取消請假會動到幾堂出缺席（請假前有紀錄的還原，沒有的回到無紀錄）',
    request: {
      params: z.object({ id: DbUuidSchema }),
      query: z.object({
        mode: z.enum(['truncate', 'full']).default('truncate').optional(),
      }),
    },
    responses: {
      200: {
        description: '影響筆數',
        content: {
          'application/json': {
            schema: z.object({
              data: z.object({
                /** 回到「還沒點名」的堂數 */
                clearCount: z.number(),
                /** 還原成請假前出缺席的堂數（#3228） */
                restoreCount: z.number(),
                /** 請假期間有到班卡、會記成出席的堂數（#3256） */
                presentCount: z.number(),
              }),
            }),
          },
        },
      },
      403: { description: '沒有這個分校的權限' },
      404: { description: '找不到請假紀錄' },
      500: { description: '讀取影響筆數失敗' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');
    const { mode = 'truncate' } = c.req.valid('query');

    const { data: leave } = await supabase
      .from('leave_requests')
      .select(`id, student_id, ${LEAVE_WINDOW_COLUMNS}`)
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();
    if (!leave) return c.json({ error: '找不到請假紀錄' }, 404);

    // 權限同 DELETE：預覽的是「我能不能、會動到什麼」
    const studentId = (leave as { student_id: string }).student_id;
    const scoped = await studentWriteScope(supabase, orgId, getCampusScope(c), studentId);
    if (scoped === 'not-found') return c.json({ error: '學生不存在', code: 'NOT_FOUND' }, 404);
    if (scoped === 'out-of-scope')
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);

    const plan = cancelPlan(
      mode,
      toLeaveWindow(leave as Record<string, unknown>),
      getCurrentTaipeiDateString(),
    );
    const range =
      plan.kind === 'truncate-bound'
        ? { from: plan.revert.startDate, to: plan.revert.endDate }
        : { from: plan.from, to: plan.to };
    try {
      // 只算**已經存在**的紀錄：事件是懶生成的，還沒生成的那幾堂本來就沒有紀錄可動
      const affected = await planLeaveRevert({
        supabase,
        orgId,
        studentId,
        ...range,
        window: plan.revert,
        leaveId: id,
      });
      const { restoreCount } = affected;
      const presentCount = affected.fromCards.length;
      const clearCount = affected.recordIds.length - restoreCount - presentCount;
      return c.json({ data: { clearCount, restoreCount, presentCount } }, 200);
    } catch (err) {
      // 前端讀不到預覽就照原文案開窗（不擋取消），所以這裡明確回錯，不回一個猜的 0
      console.error('[leaves] impact', err);
      return c.json({ error: '讀取影響筆數失敗' }, 500);
    }
  },
);

app.openapi(
  createRoute({
    method: 'delete',
    path: '/:id',
    tags: ['Leaves'],
    summary: '刪除請假（請假前有出缺席的還原，沒有的回到無紀錄）',
    request: {
      params: z.object({ id: DbUuidSchema }),
      query: z.object({
        mode: z.enum(['truncate', 'full']).default('truncate').optional(),
      }),
    },
    responses: {
      200: {
        description: '已刪除；拆掉了標過已處理的連續請假段、而且刪的人有財務權限時帶那幾段（R11）',
        content: {
          'application/json': { schema: z.object({ brokenStreaks: BrokenStreaksSchema }) },
        },
      },
      403: { description: '沒有這個分校的權限' },
      404: { description: '找不到請假紀錄或學生' },
      500: { description: '伺服器錯誤' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');
    const { mode = 'truncate' } = c.req.valid('query');

    // 1. 找到請假紀錄
    const { data: leave } = (await supabase
      .from('leave_requests')
      .select(`id, student_id, students(name), ${LEAVE_WINDOW_COLUMNS}`)
      .eq('id', id)
      .eq('org_id', orgId)
      .single()) as PostgrestSingleResponse<LeaveWithStudentWindow>;

    if (!leave) {
      return c.json({ error: '找不到請假紀錄' }, 404);
    }
    const scoped = await studentWriteScope(supabase, orgId, getCampusScope(c), leave.student_id);
    if (scoped === 'not-found') {
      return c.json({ error: '學生不存在', code: 'NOT_FOUND' }, 404);
    }
    if (scoped === 'out-of-scope') {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }

    // 台北時間，不是 UTC —— Workers 跑在 UTC，`new Date().toISOString()` 在
    // 台北時間 00:00–08:00 之間會算成前一天（2026-09-06 main 全紅的根因）。
    const today = getCurrentTaipeiDateString();
    const startDate = leave.start_date;
    const endDate = leave.end_date;

    const window = toLeaveWindow(leave as Record<string, unknown>);
    const studentId = leave.student_id;
    const plan = cancelPlan(mode, window, today);
    // 完整刪除後 trigger 反查不到這張假（#2496）：刪之前先算好分校（綁的堂次的班，沒綁就看學生）
    const auditCampusIds = await auditCampusIdsBeforeDelete(supabase, 'leave', id);

    const pool = c.get('auth')?.pool;
    if (!pool) {
      console.error('[leaves] 沒有 pg pool，不刪請假');
      return c.json(POOL_UNAVAILABLE, 500);
    }
    // 要撤的 on_leave：交易外算（只讀）；改假與撤出勤同一筆交易（#2237）——
    // 原本分開寫，撤出勤失敗時假已經刪了，那幾天的 on_leave 就沒有人收得回來
    const revertRange = {
      supabase,
      orgId,
      studentId,
      from: plan.kind === 'truncate-bound' ? plan.revert.startDate : plan.from,
      to: plan.kind === 'truncate-bound' ? plan.revert.endDate : plan.to,
      window: plan.revert,
    };
    const revertPlan = await planLeaveRevert({ ...revertRange, leaveId: id });
    const released = await planLeaveAttendance({ ...revertRange, recordedBy: c.get('userId') });
    const yesterday = addDaysToDateString(today, -1);
    let revertedCount: number;
    try {
      revertedCount = await withTx(pool, async (tx) => {
        await lockStudentLeaves(tx, orgId, studentId);
        if (plan.kind === 'truncate-bound') {
          // 綁定型的截斷（#1114）：拆掉今天起的綁定列、區間收到剩下的最後一堂；一堂都不剩就走整張刪除
          await unbindSessions(
            tx,
            orgId,
            id,
            plan.revert.boundSessions.map((b) => b.sessionId),
          );
          await updateLeave(tx, orgId, id, { end_date: boundWindow(plan.kept).endDate });
        } else if (plan.kind === 'truncate') {
          // 截斷到昨天（見下方 truncate 的註解）。昨天跟 today 同一支算出來，不是另一個 UTC 算法 —— 兩個必須一致
          await updateLeave(tx, orgId, id, { end_date: yesterday });
        } else {
          await deleteLeave(tx, orgId, id);
        }
        const reverted = await revertLeaveAttendance(tx, orgId, studentId, revertPlan.recordIds);
        await restoreCheckinAttendance(tx, revertPlan.fromCards);
        return reverted;
      });
    } catch (err) {
      console.error('[leaves] 刪除請假失敗（已回滾）:', err instanceof Error ? err.message : err);
      return c.json({ error: '刪除請假失敗', code: 'WRITE_FAILED' }, 500);
    }

    await queueLeaveNotice(c, id, leave.students?.name ?? '', [], released);
    await queueWaivedNotice(c, studentId, revertPlan.eventIds);
    // R11：刪完看有沒有拆掉標過已處理的段（看原本整張假的日期）
    const brokenStreaks = await checkBrokenStreaks(c, studentId, window);

    if (plan.kind === 'truncate-bound') {
      return c.json({ brokenStreaks }, 200);
    }

    // truncate 模式且為進行中：保留過去，截斷今日起（沒綁定的假）。
    // **起始日＝今天時沒有過去可保留**（#1207）：改成昨天會留下 start > end 的倒置列，
    // 所以落到下面的整張刪除（同綁定型「一堂都不剩」那條）。
    if (plan.kind === 'truncate') {
      logAudit(
        supabase,
        {
          orgId,
          userId: c.get('userId'),
          resourceType: 'leave',
          resourceId: id,
          resourceName: buildLeaveAuditResourceName({
            studentName: leave.students?.name ?? '',
            startDate,
            endDate,
          }),
          action: 'truncate_leave',
          details: { truncatedFrom: today, truncatedTo: yesterday },
        },
        waitUntilFrom(c),
      );

      if (revertedCount > 0) {
        logAudit(
          supabase,
          {
            orgId,
            userId: c.get('userId'),
            resourceType: 'attendance',
            resourceId: id,
            resourceName: buildLeaveAuditResourceName({
              studentName: leave.students?.name ?? '',
              startDate,
              endDate,
            }),
            action: 'revert_leave_attendance',
            details: buildLeaveAttendanceAuditDetails(revertedCount),
          },
          waitUntilFrom(c),
        );
      }

      return c.json({ brokenStreaks }, 200);
    }

    // 其他情況（full 模式、未開始、已結束）：完整刪除
    logAudit(
      supabase,
      {
        orgId,
        userId: c.get('userId'),
        resourceType: 'leave',
        resourceId: id,
        resourceName: buildLeaveAuditResourceName({
          studentName: leave.students?.name ?? '',
          startDate,
          endDate,
        }),
        action: 'delete',
        campusIds: auditCampusIds,
      },
      waitUntilFrom(c),
    );

    if (revertedCount > 0) {
      logAudit(
        supabase,
        {
          orgId,
          userId: c.get('userId'),
          resourceType: 'attendance',
          resourceId: id,
          resourceName: buildLeaveAuditResourceName({
            studentName: leave.students?.name ?? '',
            startDate,
            endDate,
          }),
          action: 'revert_leave_attendance',
          campusIds: auditCampusIds,
          details: buildLeaveAttendanceAuditDetails(revertedCount),
        },
        waitUntilFrom(c),
      );
    }

    return c.json({ brokenStreaks }, 200);
  },
);

export default app;
