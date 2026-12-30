import type { SupabaseClient } from '@supabase/supabase-js';

import { isCancelledSession } from './cancelled-session';
import { fetchAllPages } from './fetch-all-pages';
import {
  LEAVE_WINDOW_COLUMNS,
  leaveCoversSession,
  toLeaveWindow,
  type LeaveWindow,
} from './leave-covers-session';
import { leftBeforeMakeup } from './makeup-leave';
import { adminsForCampuses, notify } from './notify';
import { shortDate } from './notify-schedule';
import {
  isOnSessionRoster,
  ENROLLMENT_RANGE_COLUMNS,
  toEnrollmentRange,
  type EnrollmentRangeRow,
} from './session-roster';
import { addDaysToDateString } from './taipei-date';

/**
 * 連續請假滿 N 個上課日（#1732，設計稿 kb/wiki/specs/admin/finance/leave-streak-waiver.md）。
 *
 * **只偵測、只提醒**：不碰任何帳單、堂數、餐費紀錄（設計稿 §7），金額由行政自己調。
 * 標記一律**讀取時現算**（假單改了、停課了，標記自己跟著變）；通知只在假單寫入之後發。
 */

/** 偵測與「近期」共用的窗（設計稿 §2）。ponytail: 固定窗，連請超過兩個月會被截斷；要就改成往外逐段延伸 */
export const STREAK_WINDOW_DAYS = 62;
export const DEFAULT_LEAVE_WAIVER_DAYS = 3;

/** 該生一堂「有報名、在報名生效區間內、未停課」的課 */
export interface StreakSession {
  readonly sessionId: string;
  readonly classId: string;
  readonly className: string;
  readonly campusId: string | null;
  readonly date: string;
  readonly startTime: string | null;
  readonly endTime: string | null;
  /** 那堂有出席紀錄 —— 請了假又來上課的那天不算請假日（Q4） */
  readonly attended: boolean;
  /**
   * 當天有到班卡（不分分校）。**不打斷連續請假**（R10，擁有者 12-24）：減免由人決定，不該因為一張卡
   * （例如別校刷卡）就少了提醒；只在段上旁註「有到班卡」讓人判斷。
   */
  readonly checkedIn: boolean;
  /** 補課、上課前就請假：不扣堂（#3471），「已扣 N 堂」不算它 */
  readonly makeupLeave?: boolean;
}

export interface LeaveStreak {
  readonly firstDay: string;
  readonly lastDay: string;
  readonly days: ReadonlyArray<{
    readonly date: string;
    readonly sessions: StreakSession[];
    /** 那天有到班卡（R10 的旁註） */
    readonly checkedIn: boolean;
  }>;
}

export interface StreakReviewRow {
  readonly id: string;
  readonly first_day: string;
  readonly last_day: string;
  readonly reviewed_by: string | null;
  readonly reviewed_at: string;
}

/**
 * 1. 上課日：依日期分組（跨班、跨分校都算同一天）
 * 2. 請假日：那天**每一堂**都被某張假蓋到、而且沒有一堂有出席（裁定 1、Q4）；到班卡不算出席（R10）
 * 3. 沿上課日序列走：請假日累加、非請假的上課日斷開；不是上課日的日子不在序列裡，天然不斷
 * 4. 長度 ≥ n 的段就是一個 streak（整段列出，Q1）
 */
export function detectLeaveStreaks(
  sessions: readonly StreakSession[],
  leaves: readonly LeaveWindow[],
  n: number,
): LeaveStreak[] {
  const byDate = new Map<string, StreakSession[]>();
  for (const s of sessions) byDate.set(s.date, [...(byDate.get(s.date) ?? []), s]);

  const isLeaveDay = (list: StreakSession[]) =>
    list.every(
      (s) =>
        !s.attended &&
        leaves.some((leave) =>
          leaveCoversSession(leave, {
            sessionId: s.sessionId,
            date: s.date,
            startTime: s.startTime,
            endTime: s.endTime,
          }),
        ),
    );

  const out: LeaveStreak[] = [];
  let run: Array<{ date: string; sessions: StreakSession[]; checkedIn: boolean }> = [];
  const flush = () => {
    if (run.length >= n) {
      out.push({ firstDay: run[0]!.date, lastDay: run[run.length - 1]!.date, days: run });
    }
    run = [];
  };
  for (const date of [...byDate.keys()].sort()) {
    const list = byDate.get(date)!;
    if (isLeaveDay(list))
      run.push({ date, sessions: list, checkedIn: list.some((s) => s.checkedIn) });
    else flush();
  }
  flush();
  return out;
}

/** 完整涵蓋這一段的「已處理」（§4.1）：延長就不再涵蓋 → 重新出現；縮短仍涵蓋 */
export function reviewCovering<R extends Pick<StreakReviewRow, 'first_day' | 'last_day'>>(
  streak: Pick<LeaveStreak, 'firstDay' | 'lastDay'>,
  reviews: readonly R[],
): R | null {
  return (
    reviews.find((r) => r.first_day <= streak.firstDay && r.last_day >= streak.lastDay) ?? null
  );
}

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];
const withWeekday = (d: string) =>
  `${shortDate(d)}（${WEEKDAY[new Date(`${d}T00:00:00Z`).getUTCDay()]}）`;

export function formatLeaveStreakNotice(studentName: string, streak: LeaveStreak) {
  return {
    title: `${studentName}連續請假 ${streak.days.length} 個上課日`,
    body: `${streak.days.map((d) => withWeekday(d.date)).join('、')}，這幾天的費用可以不收。點進去看明細。`,
  };
}

// ---------------------------------------------------------------------------
// 讀資料的外殼
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

export interface ReviewedLeaveStreak extends LeaveStreak {
  readonly review: StreakReviewRow | null;
}

export interface LoadedLeaveStreaks {
  readonly byStudent: Map<string, ReviewedLeaveStreak[]>;
  readonly threshold: number;
  /** 每位學生窗內**全部**的已處理列（含已經涵蓋不到任何段的，R11 要找的就是那些） */
  readonly reviewsByStudent: Map<string, StreakReviewRow[]>;
  /** 每位學生窗內的上課（R11 用來找被拆掉那段的分校） */
  readonly sessionsByStudent: Map<string, StreakSession[]>;
}

/**
 * 這些學生在 [from, to] 內的連續請假段（含每段的已處理）。查詢支數固定、不隨學生數成長。
 * 母體同學生檔案的到班格：報名排除作廢、只取報名生效區間涵蓋的那天、排除停課。
 */
export async function loadLeaveStreaks(
  supabase: SupabaseClient,
  orgId: string,
  studentIds: readonly string[],
  from: string,
  to: string,
): Promise<LoadedLeaveStreaks> {
  const byStudent = new Map<string, ReviewedLeaveStreak[]>();
  const reviewsByStudent = new Map<string, StreakReviewRow[]>();
  const sessionsByStudent = new Map<string, StreakSession[]>();
  const empty = { byStudent, reviewsByStudent, sessionsByStudent };
  if (studentIds.length === 0) return { ...empty, threshold: DEFAULT_LEAVE_WAIVER_DAYS };
  const ids = [...studentIds];
  const fail = (what: string, error: unknown): never => {
    throw new Error(`查詢${what}失敗：${(error as { message?: string })?.message ?? error}`);
  };

  const [org, enrollments] = await Promise.all([
    supabase.from('organizations').select('leave_waiver_days').eq('id', orgId).maybeSingle(),
    supabase
      .from('enrollments')
      .select(`student_id, class_id, ${ENROLLMENT_RANGE_COLUMNS}`)
      .eq('org_id', orgId)
      .in('student_id', ids)
      .neq('status', 'void'),
  ]);
  if (org.error) fail('機構設定', org.error);
  if (enrollments.error) fail('報名', enrollments.error);
  const threshold =
    (org.data as { leave_waiver_days?: number } | null)?.leave_waiver_days ??
    DEFAULT_LEAVE_WAIVER_DAYS;
  const enrollmentRows = (enrollments.data ?? []) as unknown as Array<
    EnrollmentRangeRow & { student_id: string; class_id: string }
  >;
  const classIds = [...new Set(enrollmentRows.map((e) => e.class_id))];
  if (classIds.length === 0) return { ...empty, threshold };

  const [sessionPages, recordPages, checkins, leaves, reviews] = await Promise.all([
    fetchAllPages((a, b) =>
      supabase
        .from('sessions')
        .select(
          'id, event_id, class_id, session_date, start_time, end_time, status, attendee_ids, events!event_id(start_time, end_time, campus_id), classes!inner(name, campus_id)',
        )
        .eq('org_id', orgId)
        .in('class_id', classIds)
        .gte('session_date', from)
        .lte('session_date', to)
        .order('id')
        .range(a, b),
    ),
    fetchAllPages((a, b) =>
      supabase
        .from('attendance_records')
        .select('student_id, event_id, events!inner(event_date)')
        .eq('org_id', orgId)
        .in('student_id', ids)
        // enum 只有 present／absent／on_leave（沒有 late）；在 SQL 裡過濾，`in(..., 'late')` 會整支 400
        .eq('status', 'present')
        .gte('events.event_date', from)
        .lte('events.event_date', to)
        .order('id')
        .range(a, b),
    ),
    fetchAllPages((a, b) =>
      supabase
        .from('daily_checkins')
        .select('student_id, checkin_date')
        .eq('org_id', orgId)
        .in('student_id', ids)
        .gte('checkin_date', from)
        .lte('checkin_date', to)
        .order('id')
        .range(a, b),
    ),
    supabase
      .from('leave_requests')
      .select(`student_id, created_at, ${LEAVE_WINDOW_COLUMNS}`)
      .eq('org_id', orgId)
      .in('student_id', ids)
      .lte('start_date', to)
      .gte('end_date', from),
    supabase
      .from('leave_streak_reviews')
      .select('id, student_id, first_day, last_day, reviewed_by, reviewed_at')
      .eq('org_id', orgId)
      .in('student_id', ids)
      .gte('last_day', from)
      .lte('first_day', to),
  ]);
  if (sessionPages.error) fail('課堂', sessionPages.error);
  if (recordPages.error) fail('出勤', recordPages.error);
  if (checkins.error) fail('到班打卡', checkins.error);
  if (leaves.error) fail('請假', leaves.error);
  if (reviews.error) fail('已處理紀錄', reviews.error);

  const held = sessionPages.rows
    .filter((row) => !isCancelledSession(row as { status?: string }))
    .map((row) => {
      const event = row['events'] as Row | null;
      const cls = row['classes'] as Row | null;
      const start = (event?.['start_time'] ?? row['start_time']) as string | null;
      const end = (event?.['end_time'] ?? row['end_time']) as string | null;
      return {
        sessionId: row['id'] as string,
        eventId: (row['event_id'] as string | null) ?? null,
        classId: row['class_id'] as string,
        className: (cls?.['name'] as string | undefined) ?? '',
        campusId: ((event?.['campus_id'] ?? cls?.['campus_id']) as string | null) ?? null,
        date: row['session_date'] as string,
        startTime: start?.slice(0, 5) ?? null,
        endTime: end?.slice(0, 5) ?? null,
        attendeeIds: row['attendee_ids'] as string[] | null,
      };
    })
    .sort(
      (x, y) =>
        x.date.localeCompare(y.date) || (x.startTime ?? '').localeCompare(y.startTime ?? ''),
    );

  const presentKeys = new Set(
    recordPages.rows.map((r) => `${r['student_id'] as string}:${r['event_id'] as string}`),
  );
  // 到班卡只做旁註、不打斷（R10）；不分分校（打卡只會發生在日到班分校）
  const checkinKeys = new Set(
    checkins.rows.map((r) => `${r['student_id'] as string}:${r['checkin_date'] as string}`),
  );

  for (const studentId of ids) {
    const mine = enrollmentRows.filter((e) => e.student_id === studentId);
    const myLeaves = ((leaves.data ?? []) as Row[])
      .filter((r) => r['student_id'] === studentId)
      .map((r) => ({ window: toLeaveWindow(r), createdAt: new Date(r['created_at'] as string) }));
    const sessions: StreakSession[] = held
      .filter((s) =>
        mine.some(
          (e) => e.class_id === s.classId && isOnSessionRoster(toEnrollmentRange(e), studentId, s),
        ),
      )
      .map(({ eventId, attendeeIds, ...s }) => ({
        ...s,
        makeupLeave:
          attendeeIds !== null &&
          leftBeforeMakeup(myLeaves, {
            ...s,
            startsAt: new Date(`${s.date}T${s.startTime ?? '00:00'}:00+08:00`),
          }) !== null,
        attended: eventId !== null && presentKeys.has(`${studentId}:${eventId}`),
        checkedIn: checkinKeys.has(`${studentId}:${s.date}`),
      }));
    const windows = myLeaves.map((l) => l.window);
    const myReviews = (
      (reviews.data ?? []) as Array<StreakReviewRow & { student_id: string }>
    ).filter((r) => r.student_id === studentId);
    reviewsByStudent.set(studentId, myReviews);
    sessionsByStudent.set(studentId, sessions);
    const streaks = detectLeaveStreaks(sessions, windows, threshold).map((streak) => ({
      ...streak,
      review: reviewCovering(streak, myReviews),
    }));
    if (streaks.length > 0) byStudent.set(studentId, streaks);
  }
  return { ...empty, threshold };
}

/**
 * 假單寫入（建立、改長）之後：包含 [from, to] 的段若達標、而且沒被已處理涵蓋，
 * 發 `leave_streak` 給那幾堂分校範圍內有 `manage_finance` 的管理員（設計稿 §3）。
 *
 * 鍵帶段的起訖：同一段重送去重，被延長就是新的一則（天數變了，要扣的也變了）。
 * **不丟例外**：假單已經寫入，失敗只記 `[notify]` log。
 */
export async function notifyLeaveStreaks(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly studentId: string;
    readonly from: string;
    readonly to: string;
  },
): Promise<void> {
  try {
    const { byStudent } = await loadLeaveStreaks(
      supabase,
      input.orgId,
      [input.studentId],
      addDaysToDateString(input.from, -STREAK_WINDOW_DAYS),
      addDaysToDateString(input.to, STREAK_WINDOW_DAYS),
    );
    const hits = (byStudent.get(input.studentId) ?? []).filter(
      (s) => !s.review && s.firstDay <= input.to && s.lastDay >= input.from,
    );
    if (hits.length === 0) return;

    const { data: student } = await supabase
      .from('students')
      .select('name')
      .eq('id', input.studentId)
      .eq('org_id', input.orgId)
      .maybeSingle();
    const name = (student as { name?: string } | null)?.name ?? '';

    const rows = [];
    for (const streak of hits) {
      const campusIds = [
        ...new Set(
          streak.days.flatMap((d) => d.sessions.flatMap((s) => (s.campusId ? [s.campusId] : []))),
        ),
      ];
      const recipients = await adminsForCampuses(supabase, input.orgId, campusIds, {
        permission: 'manage_finance',
      });
      const { title, body } = formatLeaveStreakNotice(name, streak);
      rows.push(
        ...recipients.map((userId) => ({
          orgId: input.orgId,
          userId,
          role: 'admin' as const,
          kind: 'leave_streak' as const,
          dedupeKey: `leave_streak:${input.studentId}:${streak.firstDay}:${streak.lastDay}`,
          title,
          body,
          url: `/admin/students/${input.studentId}#billing`,
        })),
      );
    }
    await notify(supabase, rows);
  } catch (err) {
    console.error(
      '[notify] 連續請假偵測失敗（假單已寫入）:',
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * 標過「已處理」的段被拆掉了（R11，擁有者 12-24）：假被刪或改短之後，跟 [from, to] 相交的已處理列
 * 若已經涵蓋不到任何一段（不再連續滿 N 天），先前依它調過的費用可能要改回。
 *
 * 通知那段分校內有 `manage_finance` 的管理員（總管理者一律收，收件人同 notifyLeaveStreaks，R12）；
 * 回傳被拆掉的段，讓刪假的人自己有財務權限時當場提示。**系統不自動改帳單、不刪已處理列**
 * （復原或重標由人決定）。只限標過已處理的——沒處理過的段沒有人依它調過費用。
 *
 * 去重鍵帶已處理列的 id：同一列只通知一次（之後再刪別的假不會重發）。
 * 失敗回空陣列、只記 `[notify]` log：假單已經寫入，不能因為提醒失敗讓刪假回錯。
 */
export async function notifyBrokenStreakReviews(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly studentId: string;
    readonly from: string;
    readonly to: string;
  },
): Promise<Array<{ firstDay: string; lastDay: string }>> {
  try {
    const loaded = await loadLeaveStreaks(
      supabase,
      input.orgId,
      [input.studentId],
      addDaysToDateString(input.from, -STREAK_WINDOW_DAYS),
      addDaysToDateString(input.to, STREAK_WINDOW_DAYS),
    );
    const streaks = loaded.byStudent.get(input.studentId) ?? [];
    const broken = (loaded.reviewsByStudent.get(input.studentId) ?? []).filter(
      (r) =>
        r.first_day <= input.to &&
        r.last_day >= input.from &&
        !streaks.some((s) => reviewCovering(s, [r])),
    );
    if (broken.length === 0) return [];

    const { data: student } = await supabase
      .from('students')
      .select('name')
      .eq('id', input.studentId)
      .eq('org_id', input.orgId)
      .maybeSingle();
    const name = (student as { name?: string } | null)?.name ?? '';
    const sessions = loaded.sessionsByStudent.get(input.studentId) ?? [];

    const rows = [];
    for (const r of broken) {
      const campusIds = [
        ...new Set(
          sessions
            .filter((s) => s.date >= r.first_day && s.date <= r.last_day && s.campusId)
            .map((s) => s.campusId!),
        ),
      ];
      const recipients = await adminsForCampuses(supabase, input.orgId, campusIds, {
        permission: 'manage_finance',
      });
      const range = `${withWeekday(r.first_day)}–${withWeekday(r.last_day)}`;
      rows.push(
        ...recipients.map((userId) => ({
          orgId: input.orgId,
          userId,
          role: 'admin' as const,
          kind: 'leave_streak' as const,
          dedupeKey: `leave_streak_broken:${r.id}`,
          title: `${name}的連續請假不成立了`,
          body: `${range}標過已處理，但有假被刪或改短，已經不是連續請假。先前調過的費用可能要改回。`,
          url: `/admin/students/${input.studentId}#billing`,
        })),
      );
    }
    await notify(supabase, rows);
    return broken.map((r) => ({ firstDay: r.first_day, lastDay: r.last_day }));
  } catch (err) {
    console.error(
      '[notify] 連續請假已處理段檢查失敗（假單已寫入）:',
      err instanceof Error ? err.message : err,
    );
    return [];
  }
}
