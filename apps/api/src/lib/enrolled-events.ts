import type { SupabaseClient } from '@supabase/supabase-js';

import { isCancelledSession, toSessionRows } from './cancelled-session';
import {
  coversSession,
  endedWithClassBefore,
  isOnSessionRoster,
  toEnrollmentRange,
  type EnrollmentRangeRow,
  type SessionSlot,
} from './session-roster';

/**
 * 這個學生當天**實際有報名**的課堂事件。
 *
 * 到班掃碼原本替「當天這個分校的**所有**課堂」寫 `present` —— 包含這個學生根本沒報名
 * 的班。症狀是出勤紀錄裡冒出他從來沒上過的課，而那些紀錄會流進扣課與月結。
 *
 * **判準跟 roster 一致：掃碼寫得出來的紀錄，必須是那堂課點名時看得到的人。**
 * 在籍條件就是 roster 那一份（`lib/session-roster.ts`，#3217）：呼叫端先濾 `ENROLLED_STATUSES`，其餘交給 `isOnSessionRoster`。
 * 兩邊用不同條件的話，會出現「有出勤紀錄但名單上沒有這個人」的鬼影。
 *
 * **停課的課堂不算**（使用者 2026-09-06 裁定 1(a)，issue #485）：停課只改
 * `sessions.status`，**那筆 event 留著、`sessions.event_id` 還指著它**，所以掃碼
 * 撈當天 event 時它照樣會出現。寫成 `present` 之後扣堂數那側會把它算進去 ——
 * **一堂停掉的課會扣掉學生一堂已付費的堂數**（`routes/session-packs.ts` 另有一道）。
 *
 * ⚠️ 停課那條規則已經收斂到 `lib/cancelled-session.ts`（#568 是第三個寫入點，
 * 觸發了這裡原本寫的「出現第三份的時候再收斂」）。
 */
export interface EnrolledEventSession {
  class_id?: string | null;
  /**
   * `sessions.status`。**沒帶就視為要寫** —— 見下方過濾處的理由。
   * 呼叫端要 `select('id, sessions(class_id, status, attendee_ids)')` 才拿得到。
   */
  status?: string | null;
  /** 補課名單（#3471）。**漏撈會把補課當成全班都來** */
  attendee_ids?: readonly string[] | null;
}

export interface EnrolledEventInput {
  id: string;
  /** 那堂幾點開始：退班當天「不上了」的人，剩下那幾堂不算他（#3277） */
  start_time: string | null;
  /** 停權、恢復、繳費當天看下課時刻（#3402） */
  end_time: string | null;
  /** PostgREST 的巢狀關聯可能回物件也可能回陣列 */
  sessions?: EnrolledEventSession | EnrolledEventSession[] | null;
}

export interface ClassEnrollmentRow extends EnrollmentRangeRow {
  readonly class_id: string;
}

/**
 * 生效區間蓋到 `date` 的班（呼叫端要先濾 `ENROLLED_STATUSES`）：只用來圈要讀哪幾班的課，停沒停看那堂幾點下課，
 * 這時還不知道、不先排除；某一堂有沒有他看 `isInSession`
 */
export function enrolledClassIdsOn(
  enrollments: ReadonlyArray<ClassEnrollmentRow>,
  date: string,
): Set<string> {
  return new Set(
    enrollments
      .filter((enrollment) => {
        const range = toEnrollmentRange(enrollment);
        // 跟著班結束的也先圈進來：之後的補課有沒有他，看那堂的名單（#3471）
        return coversSession(range, date) || endedWithClassBefore(range, date);
      })
      .map((enrollment) => enrollment.class_id),
  );
}

/** 這位學生的報名（呼叫端要先濾 `ENROLLED_STATUSES`）在不在這一堂的名單上。打卡寫出勤與確認畫面共用（#1127） */
export function isInSession(
  enrollments: ReadonlyArray<ClassEnrollmentRow>,
  studentId: string,
  session: EnrolledEventSession,
  date: string,
  slot: SessionSlot,
): boolean {
  return enrollments.some(
    (enrollment) =>
      enrollment.class_id === session.class_id &&
      isOnSessionRoster(toEnrollmentRange(enrollment), studentId, {
        ...slot,
        date,
        attendeeIds: session.attendee_ids,
      }),
  );
}

export function enrolledEventIds(
  events: ReadonlyArray<EnrolledEventInput>,
  enrollments: ReadonlyArray<ClassEnrollmentRow>,
  date: string,
  studentId: string,
): string[] {
  return events
    .filter((event) => {
      const slot = { startTime: event.start_time ?? null, endTime: event.end_time ?? null };
      const sessionRows = toSessionRows(event.sessions);

      // 沒有 session 的 event（目前 `event_type` 只有 `session` / `mock_exam`）
      // 不是課堂 —— 掃碼不該替它寫出勤。
      //
      // ⚠️ **這一行順便蓋住了另一件事：孤兒 event。**
      // `ensureAttendanceSessionEvents` 是兩個非原子的步驟，認領失敗時可能留下
      // 「沒有任何 session 指著」的 event（#582，已加補償但補償本身也可能失敗）。
      // **那些孤兒今天無害，正是因為這裡濾掉了它們** —— 不是因為它們不存在。
      //
      // **所以：放寬這個條件之前，先確認孤兒那一側的補償是可靠的**，
      // 否則掃碼會開始替一堆不存在的課堂寫出勤。查孤兒的 SQL 在
      // `lib/attendance-session-events.ts` 的 `compensateUnclaimedEvents` 檔頭。
      return sessionRows.some(
        (session) =>
          isInSession(enrollments, studentId, session, date, slot) && !isCancelledSession(session),
      );
    })
    .map((event) => event.id);
}

/** 刷卡站讀的報名：多一欄班在哪間分校 */
export interface ScopedEnrollment extends ClassEnrollmentRow {
  readonly classes: { readonly campus_id: string };
}

/**
 * 他跟著班結束了，但 `date` 有一堂補課勾了他、沒停課、在這個範圍的分校（#3471）。
 * 刷卡用：報名已經是退班，照 `isCardBlockedOn` 會被拒刷。`campusIds` null＝不限
 */
export async function hasMakeupAfterClassEnd(
  supabase: SupabaseClient,
  orgId: string,
  studentId: string,
  date: string,
  p: {
    readonly enrollments: readonly ScopedEnrollment[];
    readonly campusIds: readonly string[] | null;
  },
): Promise<{ data: boolean; error: { message: string } | null }> {
  const classIds = p.enrollments
    .filter(
      (e) =>
        (!p.campusIds || p.campusIds.includes(e.classes.campus_id)) &&
        endedWithClassBefore(toEnrollmentRange(e), date),
    )
    .map((e) => e.class_id);
  if (classIds.length === 0) return { data: false, error: null };
  const { data, error } = await supabase
    .from('sessions')
    .select('id')
    .eq('org_id', orgId)
    .in('class_id', classIds)
    .eq('session_date', date)
    .neq('status', 'cancelled')
    .contains('attendee_ids', [studentId])
    .limit(1);
  return { data: (data ?? []).length > 0, error };
}
