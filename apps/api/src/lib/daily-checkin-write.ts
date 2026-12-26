import type { SupabaseClient } from '@supabase/supabase-js';

import type { AttendanceMode } from './attendance-mode';
import { ensureAttendanceSessionEvents } from './attendance-session-events';
import type { CampusScope } from './campus-scope';
import { isCancelledSession } from './cancelled-session';
import { writeCheckinAttendance, type CheckinEvent } from './checkin-attendance';
import { enrolledClassIdsOn, type ClassEnrollmentRow } from './enrolled-events';
import {
  ENROLLED_STATUSES,
  ENROLLED_STATUS_OR,
  ENROLLMENT_RANGE_COLUMNS,
  isOnAttendeeList,
} from './session-roster';
import { checkinCoversSession } from './session-arrivals';
import { getCurrentTaipeiDateString } from './taipei-date';
import { trialSessionsOfStudentOn, type TrialSession } from './trial-roster';
import {
  LEAVE_WINDOW_COLUMNS,
  leaveCoversSession,
  toLeaveWindow,
  type SessionWindow,
} from './leave-covers-session';

export type DailyCheckinEnrollment = ClassEnrollmentRow;

/**
 * 到班打卡的寫入：一筆 `daily_checkins`，日到班模式再替當天有報名的課堂補 `attendance_records`。
 *
 * **兩個入口共用這一份**：機台／櫃台的 `POST /api/daily-checkins`，以及老師在到班名單上按
 * 「他到了」的 `POST /api/attendance/roster/{eventId}/check-in`（#1314 TS3）。後者是寫出勤的
 * 上游（扣堂），各寫一份的話兩邊對「誰該寫成出席」遲早會有兩個答案。
 *
 * 授權（誰能替誰、哪天、哪個分校打卡）**不在這裡** —— 兩個入口的規則不同，各自在路由裡先擋完。
 * `modeOf` 也由呼叫端先讀好：讀不到模式時該在任何寫入之前停（見 `resolveAttendanceMode`）。
 */
export async function writeDailyCheckin(
  supabase: SupabaseClient,
  input: {
    orgId: string;
    userId: string;
    studentId: string;
    campusId: string | undefined;
    checkinDate: string;
    /** 沒指名分校時，受限的呼叫者只寫得到自己分校的課堂（#966） */
    campusScope: CampusScope;
    /**
     * 課堂所在分校的點名方式（只有分校一層，12-05）。指名分校時課堂都在那間；
     * 沒指名（行政掃碼站）時逐堂看，只有日到班分校的課堂補出席
     */
    modeOf: (campusId: string | null | undefined) => AttendanceMode;
    /**
     * 到班來源（#1100 #52）：`scan`＝掃碼、`manual`＝人工標記。**由呼叫端（伺服器）決定**，不信前端：
     * 機台一律 scan、老師名單「他到了」一律 manual、行政打卡端點照參數（沒帶當 manual）。
     * 重掃不覆寫（ignoreDuplicates），所以留下的是第一次那筆的來源
     */
    source: 'scan' | 'manual';
    /** 行政補登時勾的堂次（#3227）；沒帶就看到班時刻，過去日期則整天都算 */
    sessionIds?: readonly string[];
    /** 老師在這一堂按「他到了」：行政代刷時沒勾這堂也照寫（#3318） */
    hereForSessionId?: string;
  },
): Promise<
  | {
      error: null;
      checkin: Record<string, unknown>;
      alreadyCheckedIn: boolean;
      /** 這次掃碼把先前的人工標記升級成掃碼紀錄（#2708）；這種情況 `alreadyCheckedIn` 是 false */
      upgradedFromManual: boolean;
      enrollmentRows: DailyCheckinEnrollment[];
      /** 他當天試聽的堂（#3230） */
      trialSessions: TrialSession[];
      coveredByLeave: (session: SessionWindow) => boolean;
      eventIds: string[];
    }
  | { error: { message?: string } }
> {
  const { orgId, userId, studentId, campusId, checkinDate } = input;

  // 1. 建立打卡紀錄。一人一校一天一筆（specs/public/qr-checkin.md，
  //    UNIQUE NULLS NOT DISTINCT: student_id, checkin_date, campus_id；12-06）：A 校刷完到 B 校再刷是新的一筆，
  //    同校重掃才算重複；不限分校（NULL）的卡一天也只一筆。**重掃不覆寫**（#1127）：原本沒有 `ignoreDuplicates`，第二張卡會把 `checked_in_at`
  //    改成重掃的時間。衝突時 PostgREST 回空陣列（不能接 `.single()`），讀回第一次那筆。
  const checkinKey = { student_id: studentId, checkin_date: checkinDate };
  const { data: inserted, error: insertError } = await supabase
    .from('daily_checkins')
    .upsert(
      {
        org_id: orgId,
        ...checkinKey,
        campus_id: campusId ?? null,
        checked_in_at: new Date().toISOString(),
        checked_in_by: userId,
        source: input.source,
      },
      { onConflict: 'student_id,checkin_date,campus_id', ignoreDuplicates: true },
    )
    .select();
  let checkin = inserted?.[0] as Record<string, unknown> | undefined;
  let alreadyCheckedIn = !insertError && !checkin;
  let upgradedFromManual = false;
  let error = insertError;
  if (!error && !checkin) {
    // 讀回的是**同校**那筆（升級 #2708 也只看它）：別校的卡是另一筆，不是這次的重掃
    const sameCampus = supabase
      .from('daily_checkins')
      .select()
      .eq('org_id', orgId)
      .eq('student_id', checkinKey.student_id)
      .eq('checkin_date', checkinKey.checkin_date);
    const existing = await (
      campusId ? sameCampus.eq('campus_id', campusId) : sameCampus.is('campus_id', null)
    ).maybeSingle();
    checkin = (existing.data as Record<string, unknown> | null) ?? undefined;
    error = existing.error;
  }

  if (error || !checkin) return { error: { message: error?.message } };

  // 老師先標「他到了」、學生之後才掃碼（#2708）：掃碼是更強的證據，把那筆升級成掃碼紀錄 ——
  // 否則學生的這次掃碼被當重掃吞掉，老師之後「復原」會連他掃過的紀錄一起抹掉。
  // 到班時間不動（人工標的一定比現在早，等於保留較早的）；課堂出勤人工標時就寫過了。
  // 條件式更新（`source = 'manual'`）：並行的兩次掃碼只有一個升級得到。
  if (alreadyCheckedIn && input.source === 'scan' && checkin['source'] === 'manual') {
    const { data: upgraded } = await supabase
      .from('daily_checkins')
      .update({ source: 'scan', checked_in_by: null })
      .eq('id', checkin['id'] as string)
      .eq('org_id', orgId)
      .eq('source', 'manual')
      .select();
    if (upgraded && upgraded.length > 0) {
      checkin = upgraded[0] as Record<string, unknown>;
      alreadyCheckedIn = false;
      upgradedFromManual = true;
    }
  }

  // 2. 課堂模式（per_session）：打卡只記到班時間，不直接完成課堂出勤，由管理員或老師逐堂點名
  //    （rules/attendance-rules.md 1.2，#1099）。原本整支沒讀模式，兩種模式都替課堂寫 present。
  //    **取消打卡（DELETE）那段不跟著看模式**：它只刪掃碼寫的（`system` + `present`），
  //    課堂模式本來就不會有；當天中途切換模式時，早先日到班寫的那些仍要刪得掉。
  // 在籍條件照抄 roster（`ENROLLED_STATUSES` + 生效區間，#3217）—— 掃碼寫得出來的紀錄，
  // 必須是那堂課點名時看得到的人，否則會出現「有出勤紀錄但名單上沒這個人」的鬼影。
  // 兩種模式都要讀：確認畫面的「今日課堂」用同一份（#1127）。
  // 假單同理：寫出勤（#1201）與確認畫面的 `onLeave` 共用這一份、同一支 `coveredByLeave`。
  const [{ data: enrollments }, { data: leaveRows }, trials, pending] = await Promise.all([
    supabase
      .from('enrollments')
      .select(`class_id, ${ENROLLMENT_RANGE_COLUMNS}`)
      .eq('org_id', orgId)
      .eq('student_id', studentId)
      .in('status', ENROLLED_STATUSES)
      .or(ENROLLED_STATUS_OR),
    supabase
      .from('leave_requests')
      .select(LEAVE_WINDOW_COLUMNS)
      .eq('org_id', orgId)
      .eq('student_id', studentId)
      .lte('start_date', checkinDate)
      .gte('end_date', checkinDate),
    trialSessionsOfStudentOn(supabase, orgId, studentId, checkinDate),
    supabase
      .from('enrollments')
      .select('class_id, effective_from, effective_to, last_day_until')
      .eq('org_id', orgId)
      .eq('student_id', studentId)
      .eq('status', 'pending_payment'),
  ]);
  // 卡已經寫了：回錯讓人重掃，不能當成沒有試聽、悄悄少寫那堂
  if (trials.error) return { error: trials.error };
  if (pending.error) return { error: pending.error };
  const enrollmentRows = (enrollments ?? []) as DailyCheckinEnrollment[];
  const leaves = ((leaveRows ?? []) as Array<Record<string, unknown>>).map(toLeaveWindow);
  const coveredByLeave = (session: SessionWindow) =>
    leaves.some((leave) => leaveCoversSession(leave, session));

  const classIds = [
    ...new Set([
      ...enrolledClassIdsOn(enrollmentRows, checkinDate),
      ...trials.data.map((t) => t.classId),
    ]),
  ];

  // 沒勾的堂記在卡上（#3318）；再代刷一次以最後一次為準。停課、被假單蓋到的當時沒得勾，不算「沒勾」。
  // **要在補 event 之前存好**：補 event 會照卡回補出席，那時卡上還沒有清單就會把沒勾的寫成出席
  const stored = (checkin['unticked_session_ids'] as string[] | null | undefined) ?? [];
  let unticked = stored.filter((id) => id !== input.hereForSessionId);
  if (input.sessionIds) {
    const ticked = input.sessionIds;
    let sessionsQuery = supabase
      .from('sessions')
      .select('id, status, start_time, end_time, attendee_ids, classes!inner(campus_id)')
      .eq('org_id', orgId)
      .eq('session_date', checkinDate)
      .in('class_id', classIds);
    if (campusId) sessionsQuery = sessionsQuery.eq('classes.campus_id', campusId);
    const { data: sessions, error: sessionsError } = await sessionsQuery;
    if (sessionsError) return { error: sessionsError };
    unticked = (sessions ?? [])
      .filter(
        (s) =>
          !ticked.includes(s.id as string) &&
          !isCancelledSession(s) &&
          isOnAttendeeList(s.attendee_ids as string[] | null, studentId) &&
          !coveredByLeave({
            sessionId: s.id as string,
            date: checkinDate,
            startTime: s.start_time as string | null,
            endTime: s.end_time as string | null,
          }),
      )
      .map((s) => s.id as string);
  }
  if (input.sessionIds || unticked.length !== stored.length) {
    const { error: saveError } = await supabase
      .from('daily_checkins')
      .update({ unticked_session_ids: unticked })
      .eq('id', checkin['id'] as string)
      .eq('org_id', orgId);
    if (saveError) return { error: saveError };
  }

  // event 是懶生成的：今天還沒人開過課表時一筆都沒有，出席就永遠寫不進去、也不扣堂（#3210）。
  // 先替他當天在籍與試聽的班補齊；停課的不補（`statusList`，#123）。空清單會變成不篩班，所以跳過
  // 待繳費的班只補 event、不寫他的出席（#3376）：等到繳費才建的話，建 event 會照卡把繳費前上完的課也補成出席
  const ensureClassIds = [
    ...new Set([
      ...classIds,
      ...enrolledClassIdsOn((pending.data ?? []) as DailyCheckinEnrollment[], checkinDate),
    ]),
  ];
  if (ensureClassIds.length > 0) {
    const ensured = await ensureAttendanceSessionEvents({
      supabase,
      orgId,
      campusScope: input.campusScope,
      campusId,
      courseIdList: [],
      classIdList: ensureClassIds,
      statusList: ['scheduled', 'completed'],
      dateFromValue: checkinDate,
      dateToValue: checkinDate,
    });
    if (ensured.error) return { error: { message: ensured.error } };
  }

  let eventIds: string[] = [];
  // 兩種模式都讀當天課堂：點名方式是逐堂看分校的（沒指名分校時同一次打卡可能跨兩種分校）
  {
    // 2. 替該學生當天**實際有報名**（或試聽，#3230）的課堂建立 attendance_records（present）
    //
    // **原本是「當天這個分校的所有課堂」** —— 包含他根本沒報名的班，於是出勤紀錄裡
    // 會冒出他從來沒上過的課，而那些紀錄會流進扣課與月結（使用者 2026-09-03 裁定）。
    //
    // 到班紀錄（步驟 1）與課堂出勤是**兩層**：人到了就是到了，即使他今天一堂課都沒有。
    // 所以這一段一筆都寫不出來是正常結果，不是失敗。
    //
    // **停課的課堂不寫**（使用者 2026-09-06 裁定 1(a)，issue #485）——
    // 裁的是不寫**課堂出勤**（這一層），**學生本人的到班紀錄（步驟 1）照舊寫**。
    // 兩層在這裡是兩張表、兩段程式碼，所以分得開。
    // `sessions(class_id, status, attendee_ids)` —— **`status` 是給停課過濾用的**，漏了它
    // `enrolledEventIds` 會退回「照舊寫」（理由見 `lib/cancelled-session.ts`）。
    // 條件不下在查詢上是刻意的：對 embed 欄位下條件要配 `!inner`，而那會連
    // 「沒有 session 的 event」（**`event_type = 'mock_exam'`**）一起排除掉 ——
    // 那一條規則屬於 `enrolledEventIds`，兩處各判一次遲早會漂。
    //
    // 實測（api-2，2026-09-07）：造一筆 `mock_exam` 事件之後，照原樣回 20 筆、
    // 加上 `!inner` 回 19 筆 —— 那筆確實會被吃掉。
    let eventsQuery = supabase
      .from('events')
      .select('id, start_time, end_time, campus_id, sessions(id, class_id, status, attendee_ids)')
      .eq('org_id', orgId)
      .eq('event_date', checkinDate);

    if (campusId) {
      eventsQuery = eventsQuery.eq('campus_id', campusId);
    } else if (input.campusScope !== null) {
      // 沒指名分校時，受限的呼叫者只寫得到自己分校的課堂（#966）：
      // 跨分校的孩子在 B 校當天的課，不該被 A 校的打卡寫成 present
      eventsQuery = eventsQuery.in('campus_id', [...input.campusScope]);
    }

    const { data: events } = await eventsQuery;
    const written = await writeCheckinAttendance(supabase, {
      orgId,
      date: checkinDate,
      events: (events ?? []) as CheckinEvent[],
      modeOf: input.modeOf,
      cards: [
        {
          studentId,
          campusId: campusId ?? null,
          recordedBy: userId,
          cameTo: input.sessionIds
            ? { sessionIds: input.sessionIds }
            : checkinDate === getCurrentTaipeiDateString()
              ? { at: checkin['checked_in_at'] as string }
              : 'all',
          untickedSessionIds: unticked,
          enrollments: enrollmentRows,
          trialSessionIds: trials.data.map((t) => t.sessionId),
          leaves,
        },
      ],
    });
    // 卡已經寫了：回錯讓人重掃，重掃會再走一次這裡（只補沒有的）
    if (written.error) return { error: written.error };
    eventIds = written.eventIds;
  }

  return {
    error: null,
    checkin,
    alreadyCheckedIn,
    upgradedFromManual,
    enrollmentRows,
    trialSessions: trials.data,
    coveredByLeave,
    eventIds,
  };
}

/**
 * 取消一筆到班打卡，連同它推算出來的出勤一起刪（#2651 N-14 從管理端 `DELETE /api/daily-checkins/:id` 抽出）。
 *
 * **兩個入口共用這一份**：管理端取消打卡，以及老師在到班名單上「復原」自己剛按的「他到了」。
 * 刪法各寫一份的話，「哪些出勤算打卡寫出來的」遲早會有兩個答案。授權同樣不在這裡。
 *
 * 衍生的出勤紀錄**刪掉，不改成 `absent`** —— `attendance-rules.md` 第 6 節：沒有紀錄 ≠ 缺席。
 * **只刪打卡寫出來的那些**（`recorded_by_role = 'system'` + `present`）—— 老師事後手動改過的不能被抹掉。
 * 事件範圍跟寫入時同一組條件（#178）：當天、打卡有記分校就只看那個分校 —— 同一天別校那筆卡
 * 寫的 present 不動，同一天還留著的別張卡蓋得到的課堂也不動（一人一校一天一筆，12-06）。
 */
export async function removeDailyCheckin(
  supabase: SupabaseClient,
  input: {
    orgId: string;
    id: string;
    studentId: string;
    checkinDate: string;
    campusId: string | null;
  },
): Promise<{ attendanceRecordsRemoved: number }> {
  let eventsQuery = supabase
    .from('events')
    .select('id, campus_id')
    .eq('org_id', input.orgId)
    .eq('event_date', input.checkinDate);
  if (input.campusId) eventsQuery = eventsQuery.eq('campus_id', input.campusId);

  // 一人一校一天一筆（12-06）：同一天還留著的別張卡蓋得到的課堂，出席仍有依據，不刪 ——
  // 取消不限分校（NULL）的卡不能連 A 校卡寫的一起刪；取消 A 校卡時 NULL 卡還蓋著 A 校的課
  const [{ data: events }, { data: others }] = await Promise.all([
    eventsQuery,
    supabase
      .from('daily_checkins')
      .select('campus_id')
      .eq('org_id', input.orgId)
      .eq('student_id', input.studentId)
      .eq('checkin_date', input.checkinDate)
      .neq('id', input.id),
  ]);
  const remaining = ((others ?? []) as Array<{ campus_id: string | null }>).map(
    (card) => card.campus_id ?? null,
  );
  const eventIds = ((events ?? []) as Array<{ id: string; campus_id?: string | null }>)
    .filter(
      (event) => !remaining.some((campus) => checkinCoversSession(campus, event.campus_id ?? null)),
    )
    .map((event) => event.id);

  let attendanceRecordsRemoved = 0;
  if (eventIds.length > 0) {
    const { data: removed } = await supabase
      .from('attendance_records')
      .delete()
      .eq('org_id', input.orgId)
      .eq('student_id', input.studentId)
      .eq('status', 'present')
      .eq('recorded_by_role', 'system')
      .in('event_id', eventIds)
      .select('id');
    attendanceRecordsRemoved = ((removed ?? []) as unknown[]).length;
    // 刷卡寫的出席後來被請假蓋掉的：卡取消了，原值也要清，不然撤假會還原出一筆沒有卡的出席（#3228）
    await supabase
      .from('attendance_records')
      .update({ replaced_status: null, replaced_by: null, replaced_by_role: null })
      .eq('org_id', input.orgId)
      .eq('student_id', input.studentId)
      .eq('status', 'on_leave')
      .eq('replaced_status', 'present')
      .eq('replaced_by_role', 'system')
      .in('event_id', eventIds);
  }

  await supabase.from('daily_checkins').delete().eq('id', input.id).eq('org_id', input.orgId);
  return { attendanceRecordsRemoved };
}
