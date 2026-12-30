import { DAILY_SESSION_SQL, USES_CARDS_SQL } from './attendance-mode';
import { ENROLLED_ON_SESSION_SQL } from './session-roster';
import type { Queryable } from './identity-sql';
import { leaveCoversSession, toLeaveWindow } from './leave-covers-session';
import { checkinCoversSession } from './session-arrivals';

/**
 * **日到班模式「今天該有誰、誰到了、誰請假」的判準只有一份，住在這裡**（#1314 SL1）。
 *
 * 作業台（`routes/workbench.ts`）與學生名冊的「今日到班」都走它 —— 兩邊各寫一份，
 * 名冊說「該到沒到 3」而作業台說 2，行政不會知道該信哪一個。
 *
 * 只處理日到班（一天掃一次碼）；逐堂點名的「到了沒」是每堂的出勤紀錄，不在這裡（v1 不支援）。
 */

/** 今天的一堂課，只要判準需要的欄位 */
export interface TodaySession {
  classId: string;
  className: string;
  /** `HH:mm` */
  startTime: string | null;
  campusId: string | null;
  campusName: string | null;
  /** 停課的那堂不讓學生「應到」（#1314 SL1，計畫席 10-10 裁：照 A6 排除） */
  status: string;
}

export interface ExpectedStudent {
  studentId: string;
  studentName: string;
  grade: string | null;
  campusId: string | null;
  campusName: string | null;
  /** 他今天第一堂課（有報名的只看報名的課） */
  firstSession: { startTime: string | null; className: string } | null;
  /** 今天只有試聽的課（#3230）：沒人確認他到了寫「未確認」，不算沒來 */
  trial: boolean;
  /** 還沒有到班卡（#3492）：要先發卡，不是忘了刷。只試聽的人與已改回隨堂的分校不標 */
  needsCard: boolean;
}

export interface DailyArrival {
  studentId: string;
  /** 今天那張卡的時刻；沒有卡（點名記的出席、取消卡後留下的人工紀錄）＝null */
  checkedInAt: string | null;
  checkinId: string | null;
}

export interface DailyLeave {
  studentId: string;
  studentName: string;
  startDate: string;
  endDate: string;
  submittedByRole: string;
  reason: string | null;
  /** 請了假卻有到班卡：幾點（#3256，那堂仍算請假）；沒有卡 null */
  checkedInAt: string | null;
}

export interface DailyAttendance {
  expected: ExpectedStudent[];
  arrived: DailyArrival[];
  onLeave: DailyLeave[];
}

/**
 * 名冊用的輕量 select（作業台用的是 `SESSION_SUMMARY_SELECT`，比這個重得多）。
 * 開始時間與分校**事件優先**，同 `lib/session-summary.ts`。
 */
export const TODAY_SESSION_SELECT =
  'class_id, start_time, status, events!event_id(start_time, campus_id, campuses(name)), classes!inner(name, campus_id, campuses(name))';

type Row = Record<string, unknown>;

export function toTodaySession(row: Row): TodaySession {
  const event = row['events'] as Row | null;
  const cls = row['classes'] as Row | null;
  const start = (event?.['start_time'] ?? row['start_time']) as string | null | undefined;
  return {
    classId: row['class_id'] as string,
    status: (row['status'] as string | undefined) ?? 'scheduled',
    className: (cls?.['name'] as string | undefined) ?? '',
    startTime: start?.slice(0, 5) ?? null,
    campusId: ((event?.['campus_id'] ?? cls?.['campus_id']) as string | null | undefined) ?? null,
    campusName:
      (((event?.['campuses'] as Row | null)?.['name'] ??
        (cls?.['campuses'] as Row | null)?.['name']) as string | null | undefined) ?? null,
  };
}

/**
 * 呼叫端撈 `sessions` 時套的範圍條件，在籍名單照同一組條件在 DB 端篩（#2227）。
 * `null`＝不篩；`classIds` 只給老師（他教的班，量小）。
 */
export interface DailyAttendanceScope {
  readonly campusIds: readonly string[] | null;
  readonly classIds: readonly string[] | null;
}

/**
 * `loadDailyAttendance` 的原料，一支 SQL（#1595 P2 ①）。$1 org、$2 日期、$3 分校（null＝不篩、空陣列＝零筆）、
 * $4 班（只給老師；null＝不篩）。每張表都帶 `org_id = $1`（c1）。
 * 只收刷卡的課（看下課時刻，#3493）：切換那天，隨堂點名的課沒點不是「該到沒到」。
 * ponytail: 同一班切換那天前後各有一堂時，「第一堂」可能寫到前面那堂隨堂的
 * 形狀照原本三支 REST 的 select：在籍 `students(name, grade)`、請假帶 `leave_request_sessions(session_id, sessions(session_date))`。
 */
export const DAILY_ATTENDANCE_SQL = `
select json_build_object(
  'enrollments', coalesce((
    select json_agg(json_build_object(
      'id', e.id, 'student_id', e.student_id, 'class_id', e.class_id,
      'needs_card', ${USES_CARDS_SQL} and not exists (
        select 1 from public.checkin_cards k
        where k.org_id = $1 and k.student_id = e.student_id and k.revoked_at is null
      ),
      'students', json_build_object('name', st.name, 'grade', st.grade)
    ) order by e.id)
    from public.enrollments e
    join public.students st on st.id = e.student_id and st.org_id = $1 and st.is_active
    join public.classes c on c.id = e.class_id and c.org_id = $1
    join public.campuses ca on ca.id = c.campus_id and ca.org_id = $1
    where e.org_id = $1
      and exists (
        select 1 from public.sessions s
        where s.class_id = e.class_id and s.org_id = $1
          and s.session_date = $2::date and s.status <> 'cancelled'
          and ${DAILY_SESSION_SQL}
          and ${ENROLLED_ON_SESSION_SQL}
      )
      and ($3::uuid[] is null or c.campus_id = any($3::uuid[]))
      and ($4::uuid[] is null or e.class_id = any($4::uuid[]))
  ), '[]'::json),
  'trials', coalesce((
    select json_agg(json_build_object(
      'student_id', tr.student_id, 'class_id', s.class_id,
      'start_time', to_char(s.start_time, 'HH24:MI'),
      'students', json_build_object('name', st.name, 'grade', st.grade)
    ) order by s.start_time, ts.trial_request_id)
    from public.trial_sessions ts
    join public.trial_requests tr on tr.id = ts.trial_request_id and tr.org_id = $1
      and tr.status in ('scheduled', 'completed')
    join public.sessions s on s.id = ts.session_id and s.org_id = $1
      and s.session_date = $2::date and s.status <> 'cancelled'
    join public.students st on st.id = tr.student_id and st.org_id = $1 and st.is_active
    join public.classes c on c.id = s.class_id and c.org_id = $1
    join public.campuses ca on ca.id = c.campus_id and ca.org_id = $1
    where ${DAILY_SESSION_SQL}
      and ($3::uuid[] is null or c.campus_id = any($3::uuid[]))
      and ($4::uuid[] is null or s.class_id = any($4::uuid[]))
  ), '[]'::json),
  'checkins', coalesce((
    select json_agg(json_build_object(
      'id', dc.id, 'student_id', dc.student_id, 'checked_in_at', dc.checked_in_at,
      'campus_id', dc.campus_id
    ) order by dc.checked_in_at, dc.id)
    from public.daily_checkins dc
    where dc.org_id = $1 and dc.checkin_date = $2::date
  ), '[]'::json),
  'present', coalesce((
    select json_agg(distinct ar.student_id)
    from public.sessions s
    join public.classes c on c.id = s.class_id and c.org_id = $1
    join public.campuses ca on ca.id = c.campus_id and ca.org_id = $1
    join public.attendance_records ar on ar.event_id = s.event_id and ar.org_id = $1
    where s.org_id = $1 and s.session_date = $2::date and s.status <> 'cancelled'
      and ${DAILY_SESSION_SQL}
      and ar.status = 'present'
      and ($3::uuid[] is null or c.campus_id = any($3::uuid[]))
      and ($4::uuid[] is null or s.class_id = any($4::uuid[]))
  ), '[]'::json),
  'leaves', coalesce((
    select json_agg(json_build_object(
      'student_id', lr.student_id, 'submitted_by_role', lr.submitted_by_role, 'reason', lr.reason,
      'start_date', lr.start_date, 'end_date', lr.end_date,
      'start_time', lr.start_time, 'end_time', lr.end_time,
      'leave_request_sessions', coalesce((
        select json_agg(json_build_object(
          'session_id', lrs.session_id,
          'sessions', (select json_build_object('session_date', s.session_date)
                       from public.sessions s where s.id = lrs.session_id and s.org_id = $1)
        ))
        from public.leave_request_sessions lrs where lrs.leave_request_id = lr.id
      ), '[]'::json)
    ) order by lr.id)
    from public.leave_requests lr
    where lr.org_id = $1 and lr.start_date <= $2::date and lr.end_date >= $2::date
  ), '[]'::json)
) as result`;

/**
 * 今天有課的班的在籍學生與試聽生、打卡、請假。`sessions` 由呼叫端撈（已套 `scope`），用來帶出第一堂課與分校。
 */
export async function loadDailyAttendance(
  db: Queryable,
  orgId: string,
  date: string,
  sessions: readonly TodaySession[],
  scope: DailyAttendanceScope,
): Promise<DailyAttendance> {
  // 停課的課不算 —— 只剩停課那堂的學生今天不必來（同一天另一個班有課的照樣應到）。
  // 2026-10-10 前作業台把停課班的學生也列進「應到」，晨間看板會叫行政去追不用來的人
  const held = sessions.filter((session) => session.status !== 'cancelled');
  if (held.length === 0) return { expected: [], arrived: [], onLeave: [] };

  // 在籍條件**與點名名單同源**（`ENROLLED_ON_SESSION_SQL`，#3217）——
  // #178 已經在 daily-checkins.ts 建立這個先例，照抄不另立一份。
  // 兩邊條件不一致會生出「有出勤紀錄但名單上沒這個人」的鬼影。
  // **一支 pg SQL 回原料**（#1595 P2 ①）：在籍、打卡、請假原本是三支 PostgREST（在籍與打卡還要翻頁，
  // 避開 max_rows 1000 的靜默截斷，#1928）。判準（誰算應到、誰請假）照舊在下面的 JS。
  // 「今天有課（沒停課）的班」與分校範圍都在 DB 端篩，條件跟呼叫端撈 `sessions` 的同一組（#2227）
  const { rows } = await db.query(DAILY_ATTENDANCE_SQL, [
    orgId,
    date,
    scope.campusIds ? [...scope.campusIds] : null,
    scope.classIds ? [...scope.classIds] : null,
  ]);
  const raw = (rows[0] as { result?: Record<string, unknown> } | undefined)?.result;
  // 讀取失敗不能當成空的（#1928）：在籍空＝今天沒人該來、打卡空＝全部「該到沒到」。呼叫端由全域 onError 回 500
  if (
    !raw ||
    !Array.isArray(raw['enrollments']) ||
    !Array.isArray(raw['trials']) ||
    !Array.isArray(raw['checkins']) ||
    !Array.isArray(raw['present']) ||
    !Array.isArray(raw['leaves'])
  ) {
    throw new Error('讀取今天的在籍、打卡、請假失敗：結果形狀不對');
  }
  // 試聽生排在報名後面：同一個人兩種都有就照在籍算（#3230，同點名名單）
  const rosterRows = [
    ...(raw['enrollments'] as Row[]).map((row) => ({ row, trial: false })),
    ...(raw['trials'] as Row[]).map((row) => ({ row, trial: true })),
  ];
  const checkinRows = raw['checkins'] as Row[];
  const presentIds = new Set(raw['present'] as string[]);
  const leaveRows = raw['leaves'] as Row[];

  // 一個學生可能在今天的兩個班都有課 —— 只列一次，`firstSession` 取最早那堂
  // 同一班一天兩堂也取最早（#3332）：由晚到早放，後放的蓋掉先放的
  const sessionByClass = new Map(
    [...held]
      .sort((a, b) => (b.startTime ?? '99:99').localeCompare(a.startTime ?? '99:99'))
      .map((session) => [session.classId, session]),
  );
  const byStudent = new Map<string, ExpectedStudent>();
  /** 他今天每一堂課的分校 —— 判哪張卡算到（一人一校一天一筆，12-06） */
  const sessionCampuses = new Map<string, Array<string | null>>();

  for (const { row, trial } of rosterRows) {
    const studentId = row['student_id'] as string;
    const student = row['students'] as { name?: string; grade?: string | null } | null;
    const session = sessionByClass.get(row['class_id'] as string);
    if (session) {
      sessionCampuses.set(studentId, [...(sessionCampuses.get(studentId) ?? []), session.campusId]);
    }
    const existing = byStudent.get(studentId);

    const candidate = session
      ? {
          // 試聽是指定的那一堂，同一班當天的別堂不是他的（#3230）
          startTime: trial ? ((row['start_time'] as string | null) ?? null) : session.startTime,
          className: session.className,
        }
      : null;

    if (!existing) {
      byStudent.set(studentId, {
        studentId,
        studentName: student?.name ?? '',
        grade: student?.grade ?? null,
        // 前端靠這兩個欄位**依分校分組**（使用者裁定：分組，不是先選分校再看）
        campusId: session?.campusId ?? null,
        campusName: session?.campusName ?? null,
        firstSession: candidate,
        trial,
        needsCard: row['needs_card'] === true,
      });
      continue;
    }
    // 有報名又來試聽別科：第一堂只看報名的課，試聽沒到不能讓他變成「該到沒到」
    if (trial && !existing.trial) continue;
    if (row['needs_card'] === true) existing.needsCard = true;

    if (
      candidate &&
      (!existing.firstSession ||
        (candidate.startTime ?? '99:99') < (existing.firstSession.startTime ?? '99:99'))
    ) {
      existing.firstSession = candidate;
    }
  }

  const expected = Array.from(byStudent.values()).sort((a, b) =>
    a.studentName.localeCompare(b.studentName, 'zh-Hant'),
  );

  // **到了沒讀出勤紀錄，不拿卡推**（#3227，擁有者 R1）：今天有一堂記出席就是到了；有卡但被人改成
  // 缺席的不算，取消卡後留著人工出席的照算。只列應到名單上的人（#3211）。
  // 卡只給時刻：蓋得到他今天某一堂的最早那張（一人一校一天一筆，12-06；SQL 依打卡時間排序）
  const cardOf = (studentId: string) =>
    checkinRows.find(
      (row) =>
        row['student_id'] === studentId &&
        (sessionCampuses.get(studentId) ?? []).some((campus) =>
          checkinCoversSession((row['campus_id'] as string | null | undefined) ?? null, campus),
        ),
    );
  const arrived: DailyArrival[] = expected
    .filter((student) => presentIds.has(student.studentId))
    .map(({ studentId }) => {
      const card = cardOf(studentId);
      return {
        studentId,
        checkedInAt: (card?.['checked_in_at'] as string | undefined) ?? null,
        checkinId: (card?.['id'] as string | undefined) ?? null,
      };
    });

  let onLeave: DailyLeave[] = [];
  if (expected.length > 0) {
    // 撈的是這個 org 當天有效的假（一天通常幾十張），下面只留應到名單裡的人 ——
    // 名單已套過分校範圍，名單外的假不會出現在結果裡（不把應到的 id 帶進查詢，#1928）
    // 試聽生不能請假：有假單也不算（同點名名單）
    const nameById = new Map(
      expected.filter((s) => !s.trial).map((student) => [student.studentId, student.studentName]),
    );

    onLeave = leaveRows
      .filter((row) => nameById.has(row['student_id'] as string))
      .filter((row) =>
        // 半天假只蓋到部分時段 —— 用跟 roster 同一支判斷（#153），
        // 日到班沒有單堂時段，所以拿整天去比
        // 綁定堂次的假：當天任一綁定堂被蓋到就算（#1114 裁定 2）
        leaveCoversSession(toLeaveWindow(row), {
          sessionId: null,
          date,
          startTime: null,
          endTime: null,
        }),
      )
      .map((row) => ({
        studentId: row['student_id'] as string,
        studentName: nameById.get(row['student_id'] as string) ?? '',
        startDate: row['start_date'] as string,
        endDate: row['end_date'] as string,
        submittedByRole: row['submitted_by_role'] as string,
        reason: (row['reason'] as string | null) ?? null,
        checkedInAt:
          (cardOf(row['student_id'] as string)?.['checked_in_at'] as string | undefined) ?? null,
      }));
  }

  return { expected, arrived, onLeave };
}

export type TodayState = 'arrived' | 'on_leave' | 'missing' | 'unconfirmed' | 'not_yet';

export interface TodayStatus {
  state: TodayState;
  /** 今天最早那堂開始時間 `HH:mm` */
  dueAt: string | null;
  /** 打卡時間（ISO）；沒到、或到了但沒有卡 → null */
  arrivedAt: string | null;
}

/**
 * 每個應到學生今天的狀態。優先序：到了（紀錄出席）→ 請假 → 最早那堂開始了（該到沒到；試聽生是未確認，#3230）→ 還沒開始。
 * 「開始了」用台北時間比（`${date}T${HH:mm}:00+08:00`，同 `lib/session-end-time.ts`）；
 * 沒有開始時間的課當成還沒開始。
 */
export function classifyToday(
  daily: DailyAttendance,
  date: string,
  now: Date = new Date(),
): Map<string, TodayStatus> {
  const arrivedAt = new Map(daily.arrived.map((a) => [a.studentId, a.checkedInAt]));
  const onLeave = new Set(daily.onLeave.map((l) => l.studentId));

  return new Map(
    daily.expected.map((student) => {
      const dueAt = student.firstSession?.startTime ?? null;
      const arrival = arrivedAt.get(student.studentId) ?? null;
      const started =
        dueAt !== null && new Date(`${date}T${dueAt}:00+08:00`).getTime() <= now.getTime();
      const state: TodayState = arrivedAt.has(student.studentId)
        ? 'arrived'
        : onLeave.has(student.studentId)
          ? 'on_leave'
          : started
            ? student.trial
              ? 'unconfirmed'
              : 'missing'
            : 'not_yet';
      return [student.studentId, { state, dueAt, arrivedAt: arrival }];
    }),
  );
}
