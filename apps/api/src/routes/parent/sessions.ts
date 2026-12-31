import { TRIAL_ROSTER_STATUSES } from '../../lib/trial-roster';
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../../index';
import { isChildAllowed, canReadAsFamily, isParentRole } from '../../lib/child-scope';
import { INVOICE_SELECT, toInvoiceResponse } from '../../lib/invoice-query';
import { isOpenInvoice } from '../../lib/invoice-status';
import {
  LEAVE_WINDOW_COLUMNS,
  leaveCoversSession,
  toLeaveWindow,
} from '../../lib/leave-covers-session';
import { checkinCoversSession } from '../../lib/session-arrivals';
import { countExamsBySession, sessionExamKey } from '../../lib/session-exams';
import {
  coversRosterSession,
  ENROLLMENT_RANGE_COLUMNS,
  isOnAttendeeList,
  isVisibleToParent,
  pauseOn,
  toEnrollmentRange,
  type EnrollmentRangeRow,
} from '../../lib/session-roster';
import { isSubstituteSession } from '../../lib/session-substitute';
import { sessionEnded } from '../../lib/parent-attendance-days';
import { getCurrentTaipeiDateString, taipeiDateOf } from '../../lib/taipei-date';
import { DbUuidSchema } from '../../lib/validation';
import { taipeiTimeNow } from '../../lib/withdraw-enrollment';

/**
 * 家長端讀取「孩子的課堂」—— 課表、首頁今日課、出勤頁共用。
 * 見 kb/wiki/architecture/parent-sessions-read.md。
 *
 * 範圍跟 `class-logs.ts` 同形：`pluck` 這個孩子的 enrollments 拿到 `ScopedIds`，
 * `fromScopedIds` 查 sessions，再用 `countEnrolledOn` 把在籍區間外的堂濾掉（轉班防線）。
 * admin 的 `summariseSessions` 吃原始 `supabase` 且回全班人數，不能複用 —— 只複用純函式。
 */

/** 月曆一頁最多 6 週 */
const MAX_WINDOW_DAYS = 42;

const SESSION_SELECT = `
  id, event_id, session_date, start_time, end_time, status, class_id, teacher_id, attendee_ids,
  teacher:staff!teacher_id(display_name),
  schedules!schedule_id(teacher_id, teacher:staff!teacher_id(display_name), classrooms(name)),
  classes!inner(name, campus_id, uses_contact_book, campuses(name, phone, business_hours), courses(name)),
  schedule_changes(
    change_type,
    original_session_date, original_start_time, original_end_time,
    new_session_date, new_start_time, new_end_time,
    reason,
    created_at
  )
`;

const ChangeSchema = z.object({
  changeType: z.enum([
    'reschedule',
    'substitute',
    'cancellation',
    'uncancel',
    'time_change',
    'makeup',
    // 行政手動加開的那堂（#2924 P5）：孩子平常那天沒課，家長要知道是加開的、為什麼
    'creation',
  ]),
  originalDate: z.string().nullable(),
  originalStartTime: z.string().nullable(),
  originalEndTime: z.string().nullable(),
  newDate: z.string().nullable(),
  newStartTime: z.string().nullable(),
  newEndTime: z.string().nullable(),
  /**
   * **只有停課與加開回原因**（#1100 #46，使用者 10-23 裁定；加開 #2924 P5）：多半是颱風、老師請假、
   * 段考前加課這類，家長本來就想知道。
   * 改期、代課的原因照舊不回（null）；經手人（created_by_name）一律不回
   */
  reason: z.string().nullable(),
});

const ParentSessionSchema = z
  .object({
    sessionId: DbUuidSchema,
    date: z.string(),
    startTime: z.string().nullable(),
    endTime: z.string().nullable(),
    /** 停課的堂照樣回（家長最需要知道的就是「這堂不上了」） */
    status: z.enum(['scheduled', 'completed', 'cancelled']),
    /** 這堂是孩子的試聽（④，計畫席 12-08）：課表標「試聽」；不推請假（試聽不能請假） */
    trial: z.boolean(),
    /**
     * 這堂的報名還沒繳費（R37，#3375）：課照列，標「待繳費」。`invoiceId`＝要繳的那張帳單；
     * 還沒開帳單、或學生本人在看（學生看不到帳單）是 null
     */
    pendingPayment: z.object({ invoiceId: DbUuidSchema.nullable() }).nullable(),
    classId: DbUuidSchema,
    className: z.string().nullable(),
    courseName: z.string().nullable(),
    /** 班的分校（#1075） */
    campusId: z.string().nullable(),
    /** 這堂是刷卡的課（看它的下課時刻，#3493） */
    dailyCheckin: z.boolean(),
    campusName: z.string().nullable(),
    /** 班有沒有開個人聯絡簿（國小模式）：開了，課堂詳情顯示當天的聯絡簿＋簽收，不顯示教務日誌的作業（#1100 #26） */
    usesContactBook: z.boolean(),
    /**
     * 這堂課分校的電話（#1100 #44，使用者 10-23 裁定）。這支只回孩子**有報名**的班的課，
     * 所以出現在這裡的電話一定是孩子上課的分校 —— 沒報名的分校電話不會經由這裡出現
     */
    campusPhone: z.string().nullable(),
    /** 分校營業時間（#2677）；null = 沒填 */
    campusBusinessHours: z.string().nullable(),
    /**
     * 時段指定的教室（#1796；A6 p-schedule「分校 · 教室」）。從排課時段來 ——
     * 手動加的堂、補課沒有時段，就是 null
     */
    classroomName: z.string().nullable(),
    /** 實際上課的老師（代課時是代課老師） */
    teacherName: z.string().nullable(),
    isSubstitute: z.boolean(),
    /** 只有代課時才有值：課表排定的原任課老師 */
    originalTeacherName: z.string().nullable(),
    examCount: z.number().int().min(0),
    /** 那天這班的校內考名稱（A6 家長首頁「第四次小考 · N 天後考」）；只帶名稱，不帶範圍與分數 */
    examNames: z.array(z.string()),
    changes: z.array(ChangeSchema),
    /** 這個孩子在那堂的出勤；還沒點名（含未來的堂）是 null */
    attendance: z
      .object({
        status: z.enum(['present', 'absent', 'on_leave']),
        checkedInAt: z.string().nullable(),
      })
      .nullable(),
  })
  .openapi('ParentSession');

const ListResponseSchema = z
  .object({
    data: z.array(ParentSessionSchema),
    /** 這段日期裡停權中的班（R37，#3375）：停權日起的課不列，畫面改寫一行提示 */
    notices: z.array(
      z.object({
        type: z.literal('suspended'),
        classId: DbUuidSchema,
        className: z.string().nullable(),
        /** 從哪天起看不到課（停權日；報名更晚才開始就是開始那天）。課表一次查兩週，靠它判這一週要不要寫 */
        since: z.string(),
      }),
    ),
  })
  .openapi('ParentSessionListResponse');

const ErrorSchema = z.object({ error: z.string(), code: z.string() }).openapi('ParentSessionError');

type Row = Record<string, unknown>;

const one = (value: unknown): Row | null => (Array.isArray(value) ? value[0] : value) as Row | null;
const many = (value: unknown): Row[] =>
  Array.isArray(value) ? (value as Row[]) : value ? [value as Row] : [];
const hhmm = (value: unknown) => (typeof value === 'string' ? value.slice(0, 5) : null);
const nameOf = (value: unknown) => (one(value)?.['display_name'] as string | undefined) ?? null;

function daysBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / 86_400_000;
}

const app = new OpenAPIHono<AppEnv>();

// GET /api/me/sessions
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Me'],
    summary: '這個孩子在日期窗內的課堂',
    request: {
      query: z.object({
        childId: DbUuidSchema,
        dateFrom: z.string().date(),
        dateTo: z.string().date(),
      }),
    },
    responses: {
      200: { description: '成功', content: { 'application/json': { schema: ListResponseSchema } } },
      400: {
        description: '日期窗不合法（倒置或超過 42 天）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      403: {
        description: '不是家長身分或這個孩子不在範圍內',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    if (!canReadAsFamily(c.get('roles'))) {
      return c.json({ error: '不是家長身分', code: 'NOT_PARENT' }, 403);
    }

    const { childId, dateFrom, dateTo } = c.req.valid('query');

    if (!isChildAllowed(c.get('studentScope'), childId)) {
      return c.json({ error: '沒有這個孩子的權限', code: 'CHILD_OUT_OF_SCOPE' }, 403);
    }

    const span = daysBetween(dateFrom, dateTo);
    if (span < 0 || span > MAX_WINDOW_DAYS) {
      return c.json(
        { error: `日期區間要在 0～${MAX_WINDOW_DAYS} 天之間`, code: 'INVALID_DATE_RANGE' },
        400,
      );
    }

    const failed = () => c.json({ error: '讀取課堂失敗', code: 'FETCH_SESSIONS_FAILED' }, 500);
    const childDb = c.get('childDb');

    const {
      rows: enrollmentRows,
      ids: classIds,
      error: enrollmentError,
    } = await childDb
      .from('enrollments', 'student_id')
      .pluck(`id, class_id, ${ENROLLMENT_RANGE_COLUMNS}, classes(name)`, 'class_id', childId);
    if (enrollmentError) return failed();

    // 試聽的堂（④）：孩子已排定／已完成的試聽掛的那幾堂。試聽生多半還沒報名，所以不能先看報名就收工
    const trialResult = await childDb
      .from('trial_requests', 'student_id')
      .select(`status, trial_sessions(sessions(${SESSION_SELECT}))`)
      .eq('student_id', childId)
      .in('status', TRIAL_ROSTER_STATUSES);
    if (trialResult.error) return failed();
    const trialSessions = ((trialResult.data ?? []) as unknown as Row[])
      .flatMap((tr) => many(tr['trial_sessions']).map((ts) => one(ts['sessions'])))
      .filter((se): se is Row => {
        const date = se?.['session_date'] as string | undefined;
        return !!date && date >= dateFrom && date <= dateTo;
      });
    if (classIds.length === 0 && trialSessions.length === 0)
      return c.json({ data: [], notices: [] }, 200);

    // 待繳費的課照列（R37），其餘照點名名單的在籍規則；作廢的報名不算
    const enrollments = enrollmentRows
      .map((row) => ({
        id: row['id'] as string,
        status: row['status'] as string,
        classId: row['class_id'] as string,
        studentId: childId,
        className: (one(row['classes'])?.['name'] as string | undefined) ?? null,
        ...toEnrollmentRange(row as unknown as EnrollmentRangeRow),
      }))
      .filter((e) => isVisibleToParent(e.status, e.effectiveTo));

    // 停權期間落在這段日期的班；同班另有一筆有效報名（重報）就不是停權
    const notices = enrollments
      .map((e) => {
        const from = e.pauses.find((p) => p.kind === 'suspended' && p.to === null)?.from;
        const since = from ? taipeiDateOf(from) : e.effectiveFrom;
        return { ...e, since: since > e.effectiveFrom ? since : e.effectiveFrom };
      })
      .filter(
        (e) =>
          e.status === 'suspended' &&
          e.since <= dateTo &&
          (e.effectiveTo ?? dateTo) >= dateFrom &&
          !enrollments.some(
            (o) => o.classId === e.classId && ['active', 'pending_payment'].includes(o.status),
          ),
      )
      .map((e) => ({
        type: 'suspended' as const,
        classId: e.classId,
        className: e.className,
        since: e.since,
      }));

    // 待繳費的報名 → 最早開、還沒繳清的那張帳單
    const invoiceByEnrollment = new Map<string, string>();
    const pending = enrollments.filter((e) => e.status === 'pending_payment');
    if (pending.length > 0 && isParentRole(c.get('roles'))) {
      const { data: invoiceRows, error: invoiceError } = await childDb
        .from('invoices', 'student_id')
        .select(INVOICE_SELECT)
        .eq('student_id', childId);
      if (invoiceError) return failed();
      const open = ((invoiceRows ?? []) as unknown as Row[])
        .map((row) => toInvoiceResponse(row))
        .filter((invoice) => isOpenInvoice(invoice.status))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      for (const e of pending) {
        const hit = open.find((invoice) => invoice.items.some((i) => i.enrollmentId === e.id));
        if (hit) invoiceByEnrollment.set(e.id, hit.id);
      }
    }

    const none = Promise.resolve({ data: [] as unknown[], error: null });
    const [sessionResult, examResult, checkinResult, leaveResult] = await Promise.all([
      classIds.length === 0
        ? none
        : childDb
            .fromScopedIds('sessions', 'class_id', classIds)
            .select(SESSION_SELECT)
            .gte('session_date', dateFrom)
            .lte('session_date', dateTo),
      classIds.length === 0
        ? none
        : childDb
            .fromScopedIds('academy_exam_classes', 'class_id', classIds)
            .select('class_id, academy_exams!inner(exam_date, name)')
            .gte('academy_exams.exam_date', dateFrom)
            .lte('academy_exams.exam_date', dateTo),
      childDb
        .from('daily_checkins', 'student_id')
        .select('checkin_date, checked_in_at, campus_id')
        .eq('student_id', childId)
        .gte('checkin_date', dateFrom)
        .lte('checkin_date', dateTo),
      // 還沒點名的堂要看假單（#2693）：跟出缺席頁（/api/me/attendance/days）同一個判準
      childDb
        .from('leave_requests', 'student_id')
        .select(LEAVE_WINDOW_COLUMNS)
        .eq('student_id', childId)
        .lte('start_date', dateTo)
        .gte('end_date', dateFrom),
    ]);
    if (sessionResult.error || examResult.error || checkinResult.error || leaveResult.error)
      return failed();
    const leaves = ((leaveResult.data ?? []) as unknown as Row[]).map(toLeaveWindow);

    // 轉班防線：只用「讀過的班」查到的堂，要再落在那個班的在籍區間內
    // 停權期間的不排；還沒繳費的照排（繳了就要來上）
    const coveringOf = (s: Row) => {
      const date = s['session_date'] as string;
      const slot = { startTime: s['start_time'] as string, endTime: s['end_time'] as string };
      return enrollments.filter(
        (e) =>
          e.classId === s['class_id'] &&
          coversRosterSession(e, childId, {
            ...slot,
            date,
            attendeeIds: s['attendee_ids'] as string[] | null,
          }) &&
          pauseOn(e, date, slot) !== 'suspended',
      );
    };
    const enrolledSessions = ((sessionResult.data ?? []) as unknown as Row[]).filter(
      (s) => coveringOf(s).length > 0,
    );
    // 在籍的堂優先（同一堂又是試聽 → 照在籍算，不標試聽）
    const enrolledIds = new Set(enrolledSessions.map((s) => s['id'] as string));
    const trialIds = new Set<string>();
    for (const s of trialSessions)
      if (!enrolledIds.has(s['id'] as string)) trialIds.add(s['id'] as string);
    const sessions = [
      ...enrolledSessions,
      ...[...new Map(trialSessions.map((s) => [s['id'] as string, s])).values()].filter((s) =>
        trialIds.has(s['id'] as string),
      ),
    ]
      // ponytail: 記憶體排序 —— 窗最多 42 天、一個孩子的堂數是個位到兩位數
      .sort((a, b) =>
        `${a['session_date']} ${a['start_time']}`.localeCompare(
          `${b['session_date']} ${b['start_time']}`,
        ),
      );

    const eventIds = sessions.map((s) => s['event_id'] as string | null).filter((v) => !!v);
    const attendanceResult = eventIds.length
      ? await childDb
          .from('attendance_records', 'student_id')
          .select('event_id, status')
          .eq('student_id', childId)
          .in('event_id', eventIds as string[])
      : { data: [], error: null };
    if (attendanceResult.error) return failed();

    const attendanceByEvent = new Map(
      ((attendanceResult.data ?? []) as unknown as Row[]).map((r) => [r['event_id'], r['status']]),
    );
    // 一人一校一天一筆（12-06）：一天可能有好幾張卡，這堂的到班時間取蓋得到它的最早那張
    const checkinRows = ((checkinResult.data ?? []) as unknown as Row[])
      .slice()
      .sort((a, b) => String(a['checked_in_at']).localeCompare(String(b['checked_in_at'])));
    const checkedInAtFor = (date: string, campusId: string | null) =>
      (checkinRows.find(
        (r) =>
          r['checkin_date'] === date &&
          checkinCoversSession((r['campus_id'] as string | null) ?? null, campusId),
      )?.['checked_in_at'] as string | undefined) ?? null;
    const examRows = ((examResult.data ?? []) as unknown as Row[]).map((r) => ({
      class_id: r['class_id'] as string,
      exam_date: one(r['academy_exams'])?.['exam_date'] as string,
      name: one(r['academy_exams'])?.['name'] as string,
    }));
    const examCounts = countExamsBySession(examRows);
    const examNames = new Map<string, string[]>();
    for (const row of examRows) {
      const key = sessionExamKey(row.class_id, row.exam_date);
      examNames.set(key, [...(examNames.get(key) ?? []), row.name]);
    }

    const { modes, error: modeError } = await childDb.attendanceModes([
      ...new Set(
        sessions.flatMap((s) => {
          const id = one(s['classes'])?.['campus_id'] as string | null | undefined;
          return id ? [id] : [];
        }),
      ),
    ]);
    if (modeError) return failed();

    const today = getCurrentTaipeiDateString();
    const nowHhmm = taipeiTimeNow();
    const data = sessions.map((s) => {
      const classRow = one(s['classes']);
      const schedule = one(s['schedules']);
      const date = s['session_date'] as string;
      const isSubstitute = isSubstituteSession({
        sessionTeacherId: (s['teacher_id'] as string | null) ?? null,
        scheduleTeacherId: (schedule?.['teacher_id'] as string | null) ?? null,
      });
      // 有紀錄照紀錄；沒紀錄、沒停課、有假單蓋到 → 請假（#2693）。不推的話首頁、課表會在
      // 點名前把請假的堂說成「有課」「還沒上課」，跟出缺席頁的「請假」矛盾
      const trial = trialIds.has(s['id'] as string);
      // 同一堂又有已繳費的報名（重報）→ 不標待繳費
      const covering = trial ? [] : coveringOf(s);
      const unpaid = covering.every((e) => e.status === 'pending_payment')
        ? covering[0]
        : undefined;
      // 繳費前的堂只有出席算數，跟出缺席頁一致（#3402）
      const slot = { startTime: s['start_time'] as string, endTime: s['end_time'] as string };
      const paused = covering.length > 0 && covering.every((e) => pauseOn(e, date, slot) !== null);
      const recorded = attendanceByEvent.get(s['event_id']);
      const attendanceStatus =
        (paused && recorded !== 'present' ? undefined : recorded) ??
        (!trial &&
        !(
          paused && sessionEnded({ eventDate: date, endTime: hhmm(s['end_time']) }, today, nowHhmm)
        ) &&
        s['status'] !== 'cancelled' &&
        leaves.some((l) =>
          leaveCoversSession(l, {
            sessionId: s['id'] as string,
            date,
            startTime: hhmm(s['start_time']),
            endTime: hhmm(s['end_time']),
          }),
        )
          ? 'on_leave'
          : undefined);

      return {
        sessionId: s['id'] as string,
        date,
        startTime: hhmm(s['start_time']),
        endTime: hhmm(s['end_time']),
        status: s['status'] as 'scheduled' | 'completed' | 'cancelled',
        trial,
        pendingPayment: unpaid ? { invoiceId: invoiceByEnrollment.get(unpaid.id) ?? null } : null,
        classId: s['class_id'] as string,
        className: (classRow?.['name'] as string | undefined) ?? null,
        courseName: (one(classRow?.['courses'])?.['name'] as string | undefined) ?? null,
        campusId: (classRow?.['campus_id'] as string | undefined) ?? null,
        dailyCheckin:
          modes.ofSession(classRow?.['campus_id'] as string | undefined, {
            date,
            endTime: hhmm(s['end_time']),
          }) === 'daily_checkin',
        campusName: (one(classRow?.['campuses'])?.['name'] as string | undefined) ?? null,
        usesContactBook: classRow?.['uses_contact_book'] === true,
        campusPhone: (one(classRow?.['campuses'])?.['phone'] as string | null | undefined) ?? null,
        campusBusinessHours:
          (one(classRow?.['campuses'])?.['business_hours'] as string | null | undefined)?.trim() ||
          null,
        classroomName: (one(schedule?.['classrooms'])?.['name'] as string | undefined) ?? null,
        teacherName: nameOf(s['teacher']),
        isSubstitute,
        originalTeacherName: isSubstitute ? nameOf(schedule?.['teacher']) : null,
        examCount: examCounts.get(sessionExamKey(s['class_id'] as string, date)) ?? 0,
        examNames: examNames.get(sessionExamKey(s['class_id'] as string, date)) ?? [],
        changes: many(s['schedule_changes'])
          // 'creation' 只在行政手動加開時寫（migration 20261003124241）：回給家長，標「加開」（#2924 P5，
          // 推翻 #2750 當成建檔紀錄濾掉的做法）
          .sort((a, b) => String(a['created_at']).localeCompare(String(b['created_at'])))
          .map((ch) => ({
            changeType: ch['change_type'] as z.infer<typeof ChangeSchema>['changeType'],
            originalDate: (ch['original_session_date'] as string | null) ?? null,
            originalStartTime: hhmm(ch['original_start_time']),
            originalEndTime: hhmm(ch['original_end_time']),
            newDate: (ch['new_session_date'] as string | null) ?? null,
            newStartTime: hhmm(ch['new_start_time']),
            newEndTime: hhmm(ch['new_end_time']),
            reason:
              ch['change_type'] === 'cancellation' || ch['change_type'] === 'creation'
                ? ((ch['reason'] as string | null) ?? null)
                : null,
          })),
        attendance: attendanceStatus
          ? {
              status: attendanceStatus as 'present' | 'absent' | 'on_leave',
              checkedInAt: checkedInAtFor(
                date,
                (classRow?.['campus_id'] as string | undefined) ?? null,
              ),
            }
          : null,
      };
    });

    return c.json({ data, notices }, 200);
  },
);

export default app;
