import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';

import type { AppEnv } from '../../index';
import { loadAttendanceModes } from '../../lib/attendance-mode';
import { getCampusScope } from '../../lib/campus-scope';
import { loadCardDays, type HasCards } from '../../lib/card-days';
import {
  LEAVE_WINDOW_COLUMNS,
  leaveCoversSession,
  toLeaveWindow,
  type LeaveWindow,
} from '../../lib/leave-covers-session';
import { findInOrg } from '../../lib/org-scope';
import {
  ENROLLMENT_RANGE_COLUMNS,
  rosterStateOf,
  toEnrollmentRange,
  type EnrollmentRangeRow,
  type PauseKind,
  type SessionSlot,
} from '../../lib/session-roster';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../../lib/taipei-date';
import { trialSessionsOfStudentOn } from '../../lib/trial-roster';
import { DbUuidSchema } from '../../lib/validation';
import {
  canReadOn,
  loadTeachingScope,
  loadTenure,
  type TeachingTenure,
} from '../../lib/teacher-scope';
import { outOfCampusScope, teacherCannotRead } from './read-scope';

/**
 * 學生檔案的「到班格」（#1314 SD2）：區間內**他有課的每一天一格**。
 *
 * | 格子 | 判定（優先序） |
 * | --- | --- |
 * | `cancelled` | 當天他的課全停 |
 * | `future` | 日期在今天之後；或今天、最早那堂還沒開始**而且還沒有結果**（下兩列） |
 * | `came` | 任一堂的出勤紀錄是 present（系統沒有遲到格） |
 * | `on_leave` | 假單蓋到當天任一堂 |
 * | `absent` | 出勤紀錄寫 absent；日到班分校另外：課開始了還沒有紀錄 |
 * | `untaken` | 逐堂分校上完了沒有人點名、當天也沒有別堂算 `absent` —— 沒有紀錄 ≠ 缺席（rules §6，#3240） |
 * | `no_data` | 日到班分校上完了，那天整間分校沒有任何一張卡（#3281）：不算沒到 |
 *
 * 試聽的堂（#3341）：那天有報名的課就照報名的算；只有試聽的那天標 `trial`，不進該到／沒到的數字。
 * 試聽不能請假；日到班分校沒人確認他到了是 `unconfirmed`，不是 `absent`（#3230）。
 *
 * 逐堂的課上課中還沒點名，跟還沒開始一樣是 `future`（「未點名」＝上完了沒點，同儀表板 #2736）。
 *
 * 今天課前就打了卡／請了假的，照實寫 `came`／`on_leave`：老師端學生卡「最近 N 堂」不含今天時，
 * 已到班的孩子看起來像連 N 堂沒到（#2317）。
 *
 * **模式依班的分校逐天判**，不用作業台那種單一 mode —— 同一個學生可能跨兩種模式的分校。
 * 到了沒一律看出勤紀錄，不拿卡推（#3227，擁有者 R1）；卡只用來看「那天有沒有刷卡資料」。
 *
 * 母體：他的報名（排除作廢）所屬班的課，**只取報名生效區間涵蓋的那天** —— 退班前的課照算、之後的不算。
 * 查詢支數固定（授權 1～3、報名、課、機構與分校模式、打卡、出勤、請假），不隨天數成長。
 */

const MAX_DAYS = 366;

const DayStateSchema = z.enum([
  'came',
  'absent',
  'untaken',
  'no_data',
  'unconfirmed',
  'on_leave',
  /** 停權期間、繳費前（R47，#3402）：不算該到、不算缺席 */
  'suspended',
  'unpaid',
  'cancelled',
  'future',
]);

const DaySchema = z.object({
  date: z.string(),
  state: DayStateSchema,
  /**
   * 那天上的課全在日到班分校（#2500）：這種天的 `absent` 是「沒刷卡」，不是點過名的缺席 ——
   * 老師端寫成灰字「無紀錄」（跟到班名單同一套），不寫紅字「沒到」。全停課的天是 false
   */
  dailyCheckin: z.boolean(),
  /** 那天只有試聽的課（#3341） */
  trial: z.boolean(),
  sessions: z.array(
    z.object({
      sessionId: z.string(),
      className: z.string(),
      startTime: z.string().nullable(),
      status: z.string(),
      /**
       * 這堂的人工出勤紀錄（#3294）：老師點過名、或行政改過的；沒有紀錄是 null。
       * 補登到班不覆蓋人工紀錄（#3227），補登對話框據此把這種堂標出來、預設不勾
       */
      attendance: z.enum(['present', 'absent', 'on_leave']).nullable(),
    }),
  ),
});

const SummarySchema = z.object({
  /** 該到的天數（非停課、非未來、非未點名：不知道有沒有到的不當分母）—— A6「到班 x／y 天」的 y */
  due: z.number(),
  came: z.number(),
  absentDates: z.array(z.string()),
});

/**
 * 按分校分組（擁有者 12-06）：學生頁出勤章先分分校、再依那校的點名方式呈現。
 * 日到班分校給 `days`＋`summary`（同頂層的格子，只是母體限這一校的課、「到」限蓋得到這一校的卡）；
 * 隨堂分校給 `sessions`（一堂一列，判定跟格子同一套，只是逐堂不合併）。
 */
const CampusSchema = z.discriminatedUnion('mode', [
  z.object({
    campusId: z.string(),
    name: z.string(),
    mode: z.literal('daily_checkin'),
    days: z.array(DaySchema),
    summary: SummarySchema,
  }),
  z.object({
    campusId: z.string(),
    name: z.string(),
    mode: z.literal('per_session'),
    sessions: z.array(
      z.object({
        sessionId: z.string(),
        date: z.string(),
        classId: z.string(),
        className: z.string(),
        startTime: z.string().nullable(),
        endTime: z.string().nullable(),
        trial: z.boolean(),
        state: DayStateSchema,
      }),
    ),
  }),
]);

const AttendanceDaysSchema = z
  .object({
    /** 全學生一天一格（任一校有到就算那天）：色面「這學期到班」、紀錄時間軸、老師端學生卡讀這裡 */
    days: z.array(DaySchema),
    summary: SummarySchema,
    /** 今天有他的課（非停課）→ 最早那堂開始時間 */
    today: z.object({ startTime: z.string().nullable() }).nullable(),
    /** 區間內今天之後的第一堂（非停課）。區間外的不找 */
    nextSession: z
      .object({ date: z.string(), startTime: z.string().nullable(), className: z.string() })
      .nullable(),
    /** 有他的課的分校（區間內、母體同上），依校名排 */
    campuses: z.array(CampusSchema),
  })
  .openapi('StudentAttendanceDays');

const ErrorSchema = z.object({ error: z.string(), code: z.string().optional() });

type Row = Record<string, unknown>;

interface DaySession {
  sessionId: string;
  eventId: string | null;
  classId: string;
  className: string;
  campusId: string | null;
  date: string;
  startTime: string | null;
  endTime: string | null;
  status: string;
  /** 沒報名、來試聽的那一堂 */
  trial: boolean;
  /** 上完了、落在停權期間或繳費前 */
  pause: PauseKind | null;
}

const app = new OpenAPIHono<AppEnv>();

app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/attendance-days',
    tags: ['Students'],
    summary: '學生檔案的到班格：區間內每個上課日一格',
    request: {
      params: z.object({ id: DbUuidSchema }),
      query: z.object({
        from: z.string().date(),
        to: z.string().date(),
      }),
    },
    responses: {
      200: { description: 'OK', content: { 'application/json': { schema: AttendanceDaysSchema } } },
      400: { description: '區間不合法', content: { 'application/json': { schema: ErrorSchema } } },
      403: { description: '權限不足', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '學生不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');
    const { from, to } = c.req.valid('query');

    if (to < from || addDaysToDateString(from, MAX_DAYS) <= to) {
      return c.json(
        { error: `區間要 from ≤ to 且不超過 ${MAX_DAYS} 天`, code: 'INVALID_RANGE' },
        400,
      );
    }

    // 授權跟 `GET /students/{id}` 同一套（read-scope.ts）：org → 分校範圍（#1394）→ 老師只看任課學生（#1098）
    if (
      !(await findInOrg(supabase, 'students', orgId, id)) ||
      (await outOfCampusScope(supabase, orgId, id, getCampusScope(c)))
    ) {
      return c.json({ error: '學生不存在' }, 404);
    }
    if (await teacherCannotRead(supabase, orgId, c.get('userId'), c.get('roles') ?? [], id)) {
      return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
    }

    const fail = (message: string) => c.json({ error: '查詢到班紀錄失敗', message }, 500);

    const { data: enrollmentRows, error: enrollmentError } = await supabase
      .from('enrollments')
      .select(`class_id, ${ENROLLMENT_RANGE_COLUMNS}`)
      .eq('org_id', orgId)
      .eq('student_id', id)
      .neq('status', 'void');
    if (enrollmentError) return fail(enrollmentError.message);

    // #1100 #51（使用者 10-23 裁定）：老師只看「自己教的班」的到班。母體就從這裡縮 ——
    // 別的班的課不進來，後面的格子、統計、下一堂都自然只剩他的班（看不到的就是看不到，不是撈了再遮）。
    // 「自己教」＝固定任課（schedules），跟上面 teacherCannotRead 判「讀不讀得到這個學生」同一條
    // 前任的班（#2049 R2）只留任期內的那幾天
    let mine: TeachingTenure | null = null;
    const teaching = await loadTeachingScope(supabase, {
      orgId,
      userId: c.get('userId'),
      roles: c.get('roles') ?? [],
    });
    if ('forbidden' in teaching) return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
    if (teaching.teacherStaffId) {
      mine = await loadTenure(supabase, orgId, teaching.teacherStaffId);
    }
    const enrollments = (
      (enrollmentRows ?? []) as unknown as Array<EnrollmentRangeRow & { class_id: string }>
    ).filter(
      (e) => mine === null || mine.current.includes(e.class_id) || mine.past.has(e.class_id),
    );
    const stateIn = (
      classId: string,
      date: string,
      slot: SessionSlot,
      attendeeIds: string[] | null,
    ) =>
      mine === null || canReadOn(mine, classId, date)
        ? rosterStateOf(
            enrollments.filter((e) => e.class_id === classId).map(toEnrollmentRange),
            id,
            { ...slot, date, attendeeIds },
          )
        : undefined;
    const trials = await trialSessionsOfStudentOn(supabase, orgId, id, from, to);
    if (trials.error) return fail(trials.error.message);
    const trialIds = new Set(trials.data.map((t) => t.sessionId));
    const classIds = [
      ...new Set([...enrollments.map((e) => e.class_id), ...trials.data.map((t) => t.classId)]),
    ];

    // ponytail: 一次撈完區間內的課，上限 1000 列（≈ 366 天 × 每週 2～3 堂 × 6～7 個班）；超過就明講，不默默截斷
    const { data: sessionRows, error: sessionError } =
      classIds.length === 0
        ? { data: [], error: null }
        : await supabase
            .from('sessions')
            .select(
              'id, event_id, class_id, session_date, start_time, end_time, status, attendee_ids, events!event_id(start_time, end_time, campus_id), classes!inner(name, campus_id)',
            )
            .eq('org_id', orgId)
            .in('class_id', classIds)
            .gte('session_date', from)
            .lte('session_date', to)
            .order('session_date')
            .order('start_time')
            .limit(1000);
    if (sessionError) return fail(sessionError.message);
    if ((sessionRows ?? []).length >= 1000) return fail('區間內的課超過 1000 堂，請縮短區間');

    const today = getCurrentTaipeiDateString();
    const now = Date.now();
    const started = (s: DaySession) =>
      s.startTime !== null && new Date(`${s.date}T${s.startTime}:00+08:00`).getTime() <= now;

    const ended = (s: Pick<DaySession, 'date' | 'endTime'>) =>
      s.date < today ||
      (s.date === today &&
        s.endTime !== null &&
        new Date(`${s.date}T${s.endTime}:00+08:00`).getTime() <= now);

    const sessions: DaySession[] = ((sessionRows ?? []) as Row[])
      .flatMap((row) => {
        const event = row['events'] as Row | null;
        const cls = row['classes'] as Row | null;
        const start = (event?.['start_time'] ?? row['start_time']) as string | null;
        const end = (event?.['end_time'] ?? row['end_time']) as string | null;
        const classId = row['class_id'] as string;
        const date = row['session_date'] as string;
        const state = stateIn(
          classId,
          date,
          { startTime: start, endTime: end },
          row['attendee_ids'] as string[] | null,
        );
        const over = ended({ date, endTime: end?.slice(0, 5) ?? null });
        // 還停著的，接下來的課不排給他；還沒繳費的照排（繳了就要來上）
        if (state === 'suspended' && !over && !trialIds.has(row['id'] as string)) return [];
        return {
          sessionId: row['id'] as string,
          eventId: (row['event_id'] as string | null) ?? null,
          classId,
          className: (cls?.['name'] as string | undefined) ?? '',
          campusId: ((event?.['campus_id'] ?? cls?.['campus_id']) as string | null) ?? null,
          date,
          startTime: start?.slice(0, 5) ?? null,
          endTime: end?.slice(0, 5) ?? null,
          status: row['status'] as string,
          trial: state === undefined || (state !== null && trialIds.has(row['id'] as string)),
          pause: over ? (state ?? null) : null,
        };
      })
      .filter(
        (s) =>
          !s.trial ||
          (trialIds.has(s.sessionId) && (mine === null || canReadOn(mine, s.classId, s.date))),
      );

    const campusIds = [...new Set(sessions.flatMap((s) => (s.campusId ? [s.campusId] : [])))];
    const eventIds = sessions.flatMap((s) => (s.eventId ? [s.eventId] : []));

    const [modeResult, campusRows, records, leaves] = await Promise.all([
      loadAttendanceModes(supabase, orgId, campusIds),
      campusIds.length === 0
        ? Promise.resolve({ data: [], error: null })
        : supabase.from('campuses').select('id, name').eq('org_id', orgId).in('id', campusIds),
      eventIds.length === 0
        ? Promise.resolve({ data: [], error: null })
        : supabase
            .from('attendance_records')
            .select('event_id, status')
            .eq('org_id', orgId)
            .eq('student_id', id)
            .in('event_id', eventIds),
      supabase
        .from('leave_requests')
        .select(LEAVE_WINDOW_COLUMNS)
        .eq('org_id', orgId)
        .eq('student_id', id)
        .lte('start_date', to)
        .gte('end_date', from),
    ]);
    const queryError = [modeResult, campusRows, records, leaves].find((r) => r.error)?.error;
    if (queryError) return fail(queryError.message);
    const modes = modeResult.modes!;
    // 每一堂到了沒讀出勤紀錄，不拿卡推（#3227，擁有者 R1）：人改過的以人為準
    const recordOf = new Map(
      ((records.data ?? []) as Array<{ event_id: string; status: string }>).map((row) => [
        row.event_id,
        row.status,
      ]),
    );
    const leaveWindows: LeaveWindow[] = ((leaves.data ?? []) as Row[]).map(toLeaveWindow);

    const markOf = (s: DaySession) => (s.eventId ? recordOf.get(s.eventId) : undefined);
    const isPresent = (s: DaySession) => markOf(s) === 'present';
    const isOnLeave = (s: DaySession) =>
      markOf(s) === 'on_leave' ||
      (markOf(s) === undefined &&
        !s.trial &&
        leaveWindows.some((leave) =>
          leaveCoversSession(leave, {
            sessionId: s.sessionId,
            date: s.date,
            startTime: s.startTime,
            endTime: s.endTime,
          }),
        ));

    // 看這堂課的下課時刻，不看分校現在是哪一種：切換過的分校，以前的課照當時的方式（#3493）
    const isDaily = (s: DaySession) => modes.ofSession(s.campusId, s) === 'daily_checkin';
    let hasCards: HasCards;
    try {
      hasCards = await loadCardDays(
        c.get('auth')?.pool,
        orgId,
        sessions.flatMap((s) =>
          s.campusId &&
          isDaily(s) &&
          !s.trial &&
          s.date <= today &&
          s.status !== 'cancelled' &&
          markOf(s) === undefined
            ? [{ campusId: s.campusId, date: s.date }]
            : [],
        ),
      );
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }

    const isPaused = (s: DaySession) => s.pause !== null && !s.trial && !isPresent(s);
    /** 算數的堂：沒停課的；同一天有報名的課就不看試聽的 */
    const countedOf = (list: DaySession[]) => {
      const held = list.filter((s) => s.status !== 'cancelled');
      const enrolled = held.filter((s) => !s.trial);
      const mineOnly = enrolled.length > 0 ? enrolled : held;
      // 同一天別班照常上的，看那班；停著卻有來的照算
      const live = mineOnly.filter((s) => !isPaused(s));
      return live.length > 0 ? live : mineOnly;
    };

    /** 一組課（一天的、或單獨一堂）的狀態：格子與隨堂清單同一套判定 */
    const stateOf = (date: string, list: DaySession[]): z.infer<typeof DayStateSchema> => {
      const held = countedOf(list);
      if (held.length === 0) return 'cancelled';
      if (date > today) return 'future';
      const paused = held.find(isPaused);
      if (paused) return paused.pause!;
      if (held.some(isPresent)) return 'came';
      if (held.some(isOnLeave)) return 'on_leave';
      // 日到班沒有紀錄也沒請假＝沒到，不管那天有沒有卡（晚到的人，前面已下課的那幾堂就是沒上到）
      const missed = (s: DaySession) =>
        markOf(s) === 'absent' ||
        (markOf(s) === undefined &&
          isDaily(s) &&
          // 試聽沒人確認一律「未確認」，不看那天有沒有人刷卡（跟家長端同一條）
          (s.trial || hasCards(s.campusId!, date)) &&
          (date < today || started(s)));
      if (held.some(missed)) {
        const marked = held.some((s) => markOf(s) === 'absent');
        return held.every((s) => s.trial) && !marked ? 'unconfirmed' : 'absent';
      }
      const over = held.filter(ended);
      if (over.length === 0) return 'future';
      return over.every(isDaily) ? 'no_data' : 'untaken';
    };

    const buildDays = (list: DaySession[]) => {
      const byDate = new Map<string, DaySession[]>();
      for (const session of list) {
        byDate.set(session.date, [...(byDate.get(session.date) ?? []), session]);
      }
      return [...byDate].map(([date, ds]) => {
        const held = countedOf(ds);
        return {
          date,
          state: stateOf(date, ds),
          dailyCheckin: held.length > 0 && held.every(isDaily),
          trial: (held.length > 0 ? held : ds).every((s) => s.trial),
          sessions: ds.map((s) => ({
            sessionId: s.sessionId,
            className: s.className,
            startTime: s.startTime,
            status: s.status,
            attendance: (markOf(s) ?? null) as 'present' | 'absent' | 'on_leave' | null,
          })),
        };
      });
    };
    const summarize = (ds: ReturnType<typeof buildDays>) => {
      const due = ds.filter(
        (d) =>
          !d.trial &&
          !['cancelled', 'future', 'untaken', 'no_data', 'suspended', 'unpaid'].includes(d.state),
      );
      return {
        due: due.length,
        came: due.filter((d) => d.state === 'came').length,
        absentDates: due.filter((d) => d.state === 'absent').map((d) => d.date),
      };
    };

    const days = buildDays(sessions);
    const heldToday = sessions.filter((s) => s.date === today && s.status !== 'cancelled');
    // 今天加開、還沒開始的堂也是「下一堂」；標頭「今天 …有課」已經寫的那一堂不重複（#3213）
    const next = sessions.find(
      (s) =>
        s !== heldToday[0] &&
        s.status !== 'cancelled' &&
        (s.date > today || (s.date === today && !started(s))),
    );

    const nameOf = new Map(
      ((campusRows.data ?? []) as Array<{ id: string; name: string }>).map((r) => [r.id, r.name]),
    );
    const campuses = campusIds
      .map((campusId) => {
        const mine = sessions.filter((s) => s.campusId === campusId);
        const head = { campusId, name: nameOf.get(campusId) ?? '' };
        if (modes.now(campusId) === 'daily_checkin') {
          const campusDays = buildDays(mine);
          return {
            ...head,
            mode: 'daily_checkin' as const,
            days: campusDays,
            summary: summarize(campusDays),
          };
        }
        return {
          ...head,
          mode: 'per_session' as const,
          sessions: mine.map((s) => ({
            sessionId: s.sessionId,
            date: s.date,
            classId: s.classId,
            className: s.className,
            startTime: s.startTime,
            endTime: s.endTime,
            trial: s.trial,
            state: stateOf(s.date, [s]),
          })),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));

    return c.json(
      {
        days,
        summary: summarize(days),
        today: heldToday.length > 0 ? { startTime: heldToday[0]!.startTime } : null,
        nextSession: next
          ? { date: next.date, startTime: next.startTime, className: next.className }
          : null,
        campuses,
      },
      200,
    );
  },
);

export default app;
