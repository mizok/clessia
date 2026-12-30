import {
  ENROLLMENT_RANGE_COLUMNS,
  toEnrollmentRange,
  type EnrollmentRangeRow,
} from '../../lib/session-roster';
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../../index';
import { isChildAllowed, canReadAsFamily } from '../../lib/child-scope';
import {
  ATTENDANCE_SELECT,
  flattenAttendanceRow,
  toAttendanceResponse,
} from '../../lib/attendance-query';
import {
  LEAVE_WINDOW_COLUMNS,
  leaveCoversSession,
  toLeaveWindow,
} from '../../lib/leave-covers-session';
import { DbUuidSchema } from '../../lib/validation';
import { TRIAL_ROSTER_STATUSES, notInList, trialEventIdsOfChild } from '../../lib/trial-roster';
import { getCurrentTaipeiDateString } from '../../lib/taipei-date';
import {
  buildAttendanceDays,
  cardDaysToAsk,
  markNoCardData,
  monthlyAbsent,
} from '../../lib/parent-attendance-days';

type Notable = { not: (...args: any[]) => any };
/**
 * 試聽那幾堂的點名不算（④，計畫席 12-08 裁定 4）：不進這份紀錄清單、不算本月缺席與請假
 * （出缺席頁讀 `/days`，那支列出試聽堂並標 `trial`，#3230）。
 * ponytail: 同一個孩子在籍又試聽同一堂（不會發生的組合）會被一起排除
 */
function skipEvents<Q extends Notable>(q: Q, eventIds: readonly string[]): Q {
  return eventIds.length ? q.not('event_id', 'in', notInList(eventIds)) : q;
}

/**
 * 家長端的出缺席列表。複用 `routes/attendance.ts`（admin）的 select 與 mapper
 * （`lib/attendance-query.ts`），換掉查詢用的 client（`supabase` → `childDb`），
 * 再過一層 allowlist 砍掉內部欄位。見 kb/wiki/architecture/parent-read-endpoints.md。
 */

const ParentAttendanceRecordSchema = z
  .object({
    id: DbUuidSchema,
    eventId: DbUuidSchema,
    eventDate: z.string(),
    startTime: z.string().nullable(),
    endTime: z.string().nullable(),
    /** 課堂的分校（#1075）：前端拿它對 `/checkins` 的 `dailyCheckinCampusIds` */
    campusId: z.string().nullable(),
    campusName: z.string().nullable(),
    className: z.string().nullable(),
    /**
     * **課堂本身**的狀態。停課的課堂上面仍然可能有一筆 `on_leave`
     * （請假在停課之前送的），少了這個欄位家長會把它讀成一次正常的請假 ——
     * 而老師端同一件事有「停課」標籤（#502）。
     */
    sessionStatus: z.enum(['scheduled', 'completed', 'cancelled']).nullable(),
    status: z.enum(['present', 'absent', 'on_leave']),
    note: z.string().nullable(),
    /**
     * 請假的堂（`on_leave`）是誰登記的：家長自己送的（`parent`）或補習班登記的（`school`）。
     * 不回是誰、不回 user id。不是請假、或找不到蓋到這堂的假單 → `null`（#1695 第 4 張）
     */
    leaveSubmittedBy: z.enum(['parent', 'school']).nullable(),
    /**
     * 請假原因。**只回家長自己送的**；補習班登記的一律 `null` —— 管理端的原因欄沒有告訴行政
     * 「家長看得到」，寫的可能是內部備註（計畫席 10-19 裁 (A)，升級到全部顯示待使用者裁定）。
     * 在 API 層就不回，不是只在前端藏
     */
    leaveReason: z.string().nullable(),
    // recordedBy / recordedByRole 不回：內部經手人 id 與角色標記，
    // 對家長是無意義的亂碼，窗口裁決已補進遮蔽清單
  })
  .openapi('ParentAttendanceRecord');

const ListResponseSchema = z
  .object({
    data: z.array(ParentAttendanceRecordSchema),
    meta: z.object({
      total: z.number().int().min(0),
      page: z.number().int().min(1),
      pageSize: z.number().int().min(1),
      /**
       * 這個孩子本月（自然月，到今天為止）**缺席**的筆數。
       *
       * **跟請假分開回，不合計** —— 請假是家長自己送出的，他已經知道；
       * 缺席是他可能不知道的。合成一個數字會把唯一需要他反應的訊號
       * 稀釋進他早就知道的事情裡。
       */
      monthlyAbsentCount: z.number().int().min(0),
      /** 這個孩子本月（自然月，到今天為止）**請假**的筆數 */
      monthlyOnLeaveCount: z.number().int().min(0),
    }),
  })
  .openapi('ParentAttendanceListResponse');

const ErrorSchema = z
  .object({ error: z.string(), code: z.string() })
  .openapi('ParentAttendanceError');

type Row = Record<string, unknown>;

function toParentAttendanceRecord(row: Row, leave: Row | null) {
  const full = toAttendanceResponse(row);
  const byParent = leave?.['submitted_by_role'] === 'parent';
  return {
    id: full.id,
    eventId: full.eventId,
    eventDate: full.eventDate,
    startTime: full.startTime,
    endTime: full.endTime,
    campusId: (row['campus_id'] as string | null) ?? null,
    campusName: full.campusName,
    className: full.className,
    sessionStatus: full.sessionStatus,
    status: full.status,
    note: full.note,
    leaveSubmittedBy: leave ? (byParent ? ('parent' as const) : ('school' as const)) : null,
    leaveReason: byParent ? ((leave?.['reason'] as string | null) ?? null) : null,
  };
}

const app = new OpenAPIHono<AppEnv>();

// GET /api/me/attendance
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Me'],
    summary: '這個孩子的出缺席紀錄',
    request: {
      query: z.object({
        childId: DbUuidSchema,
        dateFrom: z.string().date().optional(),
        dateTo: z.string().date().optional(),
        page: z.coerce.number().int().min(1).default(1).optional(),
        pageSize: z.coerce.number().int().min(1).max(100).default(20).optional(),
      }),
    },
    responses: {
      200: { description: '成功', content: { 'application/json': { schema: ListResponseSchema } } },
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

    const { childId, dateFrom, dateTo, page = 1, pageSize = 20 } = c.req.valid('query');

    if (!isChildAllowed(c.get('studentScope'), childId)) {
      return c.json({ error: '沒有這個孩子的權限', code: 'CHILD_OUT_OF_SCOPE' }, 403);
    }

    const childDb = c.get('childDb');
    const from = (page - 1) * pageSize;

    // 試聽那幾堂的點名不算（④，計畫席 12-08 裁定 4）：不進列表、不算本月缺席與請假
    const trialEvents = await trialEventIdsOfChild(childDb, childId);
    if (trialEvents.error) {
      return c.json({ error: '讀取出缺席紀錄失敗', code: 'FETCH_ATTENDANCE_FAILED' }, 500);
    }
    const skipTrial = <Q extends Notable>(q: Q): Q => skipEvents(q, trialEvents.data);

    // `childDb` 的 `.in(idColumn, scope)` 只保證「這個家長全部孩子的範圍內」——
    // 一個家長有兩個孩子時，還要疊一層 `.eq()` 縮到這次要看的那一個，
    // 不然 childId=c1 會連 c2 的資料一起撈回來。
    let query = childDb
      .from('attendance_records', 'student_id')
      .select(ATTENDANCE_SELECT, { count: 'exact' })
      .eq('student_id', childId);
    query = skipTrial(query);
    if (dateFrom) query = query.gte('events.event_date', dateFrom);
    if (dateTo) query = query.lte('events.event_date', dateTo);
    query = query.range(from, from + pageSize - 1).order('created_at', { ascending: false });

    const [{ data, error, count }, absentResult, onLeaveResult] = await Promise.all([
      query,
      // **`events` 要在 select 裡，因為下面對 `events.event_date` 下了條件。**
      // 原本是 `.select('id', …)`，PostgREST 對它回 400 `PGRST108`
      //（'events' is not an embedded resource in this request）—— 也就是這支端點
      // 對每一個家長、每一次呼叫都 500（#528）。
      // **`!inner` 不是裝飾**：少了它，條件會靜靜地什麼都不篩（見 lib/session-summary.ts
      // 的實測表）。同一個知識點的兩種失敗方向 —— 沒 embed 是大聲的 400，
      // 有 embed 沒 `!inner` 是安靜的全回。
      skipTrial(
        childDb
          .from('attendance_records', 'student_id')
          .select('id, events!inner(event_date)', { count: 'exact', head: true })
          .eq('student_id', childId)
          .eq('status', 'absent')
          .gte('events.event_date', monthStart()),
      ),
      skipTrial(
        childDb
          .from('attendance_records', 'student_id')
          .select('id, events!inner(event_date)', { count: 'exact', head: true })
          .eq('student_id', childId)
          .eq('status', 'on_leave')
          .gte('events.event_date', monthStart()),
      ),
    ]);

    if (error || absentResult.error || onLeaveResult.error) {
      return c.json({ error: '讀取出缺席紀錄失敗', code: 'FETCH_ATTENDANCE_FAILED' }, 500);
    }

    const rawRows = (data ?? []) as unknown as Row[];

    // 請假的堂是哪一張假蓋到的：出勤紀錄沒有連到假單，照管理端的判準（`leaveCoversSession`）推導。
    // 假單也走 childDb，而且疊 `.eq('student_id', childId)` —— 只讀這個孩子的（兄弟姊妹的假不能混進來）
    const eventOf = (r: Row) => (r['events'] ?? {}) as Row;
    const leaveDates = rawRows
      .filter((r) => r['status'] === 'on_leave')
      .map((r) => eventOf(r)['event_date'] as string)
      .sort();
    let leaves: Row[] = [];
    if (leaveDates.length > 0) {
      const leaveResult = await childDb
        .from('leave_requests', 'student_id')
        .select(`reason, submitted_by_role, ${LEAVE_WINDOW_COLUMNS}`)
        .eq('student_id', childId)
        .lte('start_date', leaveDates[leaveDates.length - 1]!)
        .gte('end_date', leaveDates[0]!);
      if (leaveResult.error) {
        return c.json({ error: '讀取出缺席紀錄失敗', code: 'FETCH_ATTENDANCE_FAILED' }, 500);
      }
      leaves = (leaveResult.data ?? []) as unknown as Row[];
    }
    const leaveFor = (r: Row): Row | null => {
      if (r['status'] !== 'on_leave') return null;
      const event = eventOf(r);
      const session = ((event['sessions'] ?? []) as Row[])[0];
      const window = {
        sessionId: (session?.['id'] as string | undefined) ?? null,
        date: event['event_date'] as string,
        startTime: (event['start_time'] as string | null) ?? null,
        endTime: (event['end_time'] as string | null) ?? null,
      };
      return leaves.find((l) => leaveCoversSession(toLeaveWindow(l), window)) ?? null;
    };

    return c.json(
      {
        data: rawRows.map((r) => toParentAttendanceRecord(flattenAttendanceRow(r), leaveFor(r))),
        meta: {
          total: count ?? 0,
          page,
          pageSize,
          monthlyAbsentCount: absentResult.count ?? 0,
          monthlyOnLeaveCount: onLeaveResult.count ?? 0,
        },
      },
      200,
    );
  },
);

const CheckinsResponseSchema = z
  .object({
    /** 這段期間每一次到班：日期與台北時間。刷卡人、分校、列 id 都不回 —— 家長要的只有幾點到 */
    data: z.array(
      z.object({
        date: z.string(),
        time: z.string().nullable(),
        recordedByRole: z.enum(['admin', 'teacher']).nullable(),
      }),
    ),
    /**
     * 孩子報過名（任何狀態，過去的日子也要判）的班所在分校裡，生效模式是日到班的那些。
     * 前端拿它對出勤紀錄的 `campusId`：那天有任何一堂在這些分校才畫到班行（設計稿 §1）
     */
    dailyCheckinCampusIds: z.array(z.string()),
    /**
     * 每一張卡（#2863 跨校）：一人一校一天一筆，跨校那天有兩張 —— 到班行要寫「幾點到哪一校」。
     * `campusId` null＝沒指名分校的卡（蓋得到當天每一堂，同 `checkinCoversSession`）
     */
    cards: z.array(
      z.object({
        date: z.string(),
        /** `null`＝人工標記（source=manual）：打卡時刻不是到班時刻（#3213） */
        time: z.string().nullable(),
        /** 人工標記是誰按的：`teacher`＝老師確認到班、`admin`＝行政補登；掃碼是 `null` */
        recordedByRole: z.enum(['admin', 'teacher']).nullable(),
        campusId: z.string().nullable(),
        campusName: z.string().nullable(),
      }),
    ),
    /** 孩子報過名的班所在分校與各自的點名方式（#2863：說明句依分校分寫），依名字排 */
    campuses: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        mode: z.enum(['daily_checkin', 'per_session']),
      }),
    ),
    /**
     * 機構的「誰負責點名」（#920）：隨堂點名的分校，說明句寫「每堂由老師點名」還是
     * 「每堂由行政人員點名」（#2924 第五輪 T6：以前寫死老師，跟老師端「由行政人員點名」對不上）
     */
    attendanceResponsible: z.enum(['admin', 'teacher']),
  })
  .openapi('ParentCheckinsResponse');

/** `checked_in_at`（timestamptz）→ 台北 `HH:mm`。台灣沒有日光節約，固定 +8 */
function taipeiTime(ts: string): string {
  return new Date(Date.parse(ts) + 8 * 3600_000).toISOString().slice(11, 16);
}

/** 一張卡給家長看的時刻；補登的沒有（#3213） */
function arrivedAt(card: Record<string, unknown>): string | null {
  return card['source'] === 'manual' ? null : taipeiTime(card['checked_in_at'] as string);
}

// GET /api/me/attendance/checkins（#1075）
app.openapi(
  createRoute({
    method: 'get',
    path: '/checkins',
    tags: ['Me'],
    summary: '這個孩子的每日到班時間',
    request: {
      query: z.object({
        childId: DbUuidSchema,
        dateFrom: z.string().date(),
        dateTo: z.string().date(),
      }),
    },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: CheckinsResponseSchema } },
      },
      400: {
        description: '區間顛倒或超過 366 天',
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
    // 頁面最長查一個月；上限給一年，擋掉一次撈整段歷史（計畫席 10-22）
    if (dateFrom > dateTo || Date.parse(dateTo) - Date.parse(dateFrom) > 365 * 86_400_000) {
      return c.json({ error: '查詢區間最多 366 天', code: 'INVALID_RANGE' }, 400);
    }
    if (!isChildAllowed(c.get('studentScope'), childId)) {
      return c.json({ error: '沒有這個孩子的權限', code: 'CHILD_OUT_OF_SCOPE' }, 403);
    }

    const childDb = c.get('childDb');
    const fail = () => c.json({ error: '讀取到班紀錄失敗', code: 'FETCH_CHECKINS_FAILED' }, 500);

    // 疊 `.eq('student_id', childId)`：childDb 的範圍是這個家長的全部孩子（同列表那支）
    const [checkins, enrollments, trials] = await Promise.all([
      childDb
        .from('daily_checkins', 'student_id')
        .select('checkin_date, checked_in_at, campus_id, source, checked_in_by')
        .eq('student_id', childId)
        .gte('checkin_date', dateFrom)
        .lte('checkin_date', dateTo)
        .order('checkin_date', { ascending: false }),
      childDb
        .from('enrollments', 'student_id')
        .select('class_id')
        .eq('student_id', childId)
        .neq('status', 'void'),
      // 試聽的班也算：只來試聽的孩子，那間分校要不要刷卡一樣要知道（#3230）
      childDb
        .from('trial_requests', 'student_id')
        .select('class_id')
        .eq('student_id', childId)
        .in('status', TRIAL_ROSTER_STATUSES),
    ]);
    if (checkins.error || enrollments.error || trials.error) return fail();
    const classIds = [
      ...new Set([
        ...((enrollments.data ?? []) as unknown as Array<{ class_id: string }>).map(
          (r) => r.class_id,
        ),
        ...((trials.data ?? []) as unknown as Array<{ class_id: string | null }>).flatMap((r) =>
          r.class_id ? [r.class_id] : [],
        ),
      ]),
    ];

    const classes =
      classIds.length === 0
        ? { data: [], error: null }
        : await childDb.orgRef('classes').select('id, campus_id').in('id', classIds);
    if (classes.error) return fail();
    const campusIds = [
      ...new Set(
        ((classes.data ?? []) as unknown as Array<{ campus_id: string | null }>)
          .map((r) => r.campus_id)
          .filter((id): id is string => !!id),
      ),
    ];
    const cardRows = (checkins.data ?? []) as unknown as Row[];
    const nameIds = [
      ...new Set([
        ...campusIds,
        ...cardRows.map((r) => r['campus_id'] as string | null).filter((id): id is string => !!id),
      ]),
    ];
    const manualBy = cardRows
      .filter((r) => r['source'] === 'manual')
      .map((r) => r['checked_in_by'] as string | null)
      .filter((id): id is string => !!id);
    const [modes, names, responsible, teachers] = await Promise.all([
      childDb.dailyCheckinCampusIds(campusIds),
      nameIds.length === 0
        ? Promise.resolve({ data: [], error: null })
        : childDb.orgRef('campuses').select('id, name').in('id', nameIds),
      childDb.orgAttendanceResponsible(),
      childDb.teacherOnlyUserIds([...new Set(manualBy)]),
    ]);
    if (modes.error || names.error || responsible.error || teachers.error) return fail();
    const recordedByRole = (r: Row) =>
      r['source'] !== 'manual'
        ? null
        : teachers.ids.has(r['checked_in_by'] as string)
          ? ('teacher' as const)
          : ('admin' as const);
    const nameOf = new Map(
      ((names.data ?? []) as unknown as Array<{ id: string; name: string }>).map((r) => [
        r.id,
        r.name,
      ]),
    );

    return c.json(
      {
        cards: cardRows
          .map((r) => {
            const campusId = (r['campus_id'] as string | null) ?? null;
            return {
              date: r['checkin_date'] as string,
              time: arrivedAt(r),
              recordedByRole: recordedByRole(r),
              campusId,
              campusName: campusId ? (nameOf.get(campusId) ?? null) : null,
            };
          })
          .sort(
            (a, b) => b.date.localeCompare(a.date) || (a.time ?? '').localeCompare(b.time ?? ''),
          ),
        campuses: campusIds
          .map((id) => ({
            id,
            name: nameOf.get(id) ?? '',
            mode: modes.ids.includes(id) ? ('daily_checkin' as const) : ('per_session' as const),
          }))
          .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant')),
        // 一人一校一天一筆（12-06）：跨校那天有兩張卡，這支是「那天幾點到班」—— 一天一列：
        // 有掃碼取最早時刻；只有人工標記就沒有時刻，老師確認的優先於行政補登
        data: [
          ...((checkins.data ?? []) as unknown as Row[])
            .reduce((days, r) => {
              const date = r['checkin_date'] as string;
              const next = { date, time: arrivedAt(r), recordedByRole: recordedByRole(r) };
              const had = days.get(date);
              const better =
                !had ||
                (next.time !== null
                  ? had.time === null || next.time < had.time
                  : had.time === null && next.recordedByRole === 'teacher');
              if (better) days.set(date, next);
              return days;
            }, new Map<string, { date: string; time: string | null; recordedByRole: 'admin' | 'teacher' | null }>())
            .values(),
        ],
        dailyCheckinCampusIds: modes.ids,
        attendanceResponsible: responsible.responsible,
      },
      200,
    );
  },
);

/** #1810：一列一堂，窗最多 42 天（同 `/api/me/sessions`；近 30 天、選月份 ≤ 31 天都在內） */
const DAYS_MAX_SPAN = 42;

const AttendanceDayRowSchema = z
  .object({
    /** 列的穩定鍵：有課堂用課堂 id，非課堂事件用出勤紀錄 id */
    id: z.string(),
    sessionId: z.string().nullable(),
    /** 停課的堂可能沒有出勤事件 */
    eventId: z.string().nullable(),
    eventDate: z.string(),
    startTime: z.string().nullable(),
    endTime: z.string().nullable(),
    campusId: z.string().nullable(),
    campusName: z.string().nullable(),
    className: z.string().nullable(),
    sessionStatus: z.enum(['scheduled', 'completed', 'cancelled']).nullable(),
    /** 出勤紀錄上寫的；`null`＝沒有紀錄 —— **不等於缺席**（rules/attendance-rules §6） */
    status: z.enum(['present', 'absent', 'on_leave']).nullable(),
    /**
     * 沒紀錄時的推導：`leave` 有假單蓋到、`checkin` 日到班當天有蓋到這堂的卡（計畫席 10-22 裁定 2、3）、
     * `no_checkin` 日到班這堂沒有紀錄（#2863 甲、#3227；上完了才寫「沒到」，前端判時間）；
     * `no_data` 同上，但那天整間分校沒有任何人刷卡（#3281，不算缺席）；
     * `unconfirmed` 日到班的試聽堂沒有紀錄（#3230；上完了寫「未確認」）
     */
    derived: z
      .enum(['leave', 'no_checkin', 'no_data', 'unconfirmed', 'suspended', 'unpaid'])
      .nullable(),
    /** 孩子的試聽堂：標「試聽」、不計本月缺席（#3230） */
    trial: z.boolean(),
    note: z.string().nullable(),
    leaveSubmittedBy: z.enum(['parent', 'school']).nullable(),
    leaveReason: z.string().nullable(),
    /** 實際上課的老師顯示名。不回 id、不回聯絡方式；老師不屬於這個機構時回 null */
    teacherName: z.string().nullable(),
    /** 時段指定的教室（手動加的堂、補課沒有時段 → null） */
    classroomName: z.string().nullable(),
  })
  .openapi('ParentAttendanceDayRow');

const DaysResponseSchema = z
  .object({
    data: z.array(AttendanceDayRowSchema),
    meta: z.object({
      monthlyAbsentCount: z.number().int().min(0),
      monthlyOnLeaveCount: z.number().int().min(0),
    }),
  })
  .openapi('ParentAttendanceDaysResponse');

const DAYS_SESSION_SELECT = `
  id, org_id, event_id, session_date, start_time, end_time, status, class_id, attendee_ids,
  teacher:staff!teacher_id(display_name, org_id),
  schedules!schedule_id(classrooms(name)),
  classes!inner(name, campus_id, campuses(name))
`;

const hhmm = (v: unknown) => (typeof v === 'string' ? v.slice(0, 5) : null);
const one = (v: unknown): Row | null => (Array.isArray(v) ? (v[0] ?? null) : (v as Row | null));

// GET /api/me/attendance/days（#1810）—— 課堂為來源、左接出勤，再把漏網的紀錄併回
app.openapi(
  createRoute({
    method: 'get',
    path: '/days',
    tags: ['Me'],
    summary: '這個孩子在日期窗內的每一堂與出缺席（含還沒點名的堂）',
    request: {
      query: z.object({
        childId: DbUuidSchema,
        dateFrom: z.string().date(),
        dateTo: z.string().date(),
      }),
    },
    responses: {
      200: { description: '成功', content: { 'application/json': { schema: DaysResponseSchema } } },
      400: {
        description: `區間顛倒或超過 ${DAYS_MAX_SPAN} 天`,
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
    if (
      dateFrom > dateTo ||
      Date.parse(dateTo) - Date.parse(dateFrom) > DAYS_MAX_SPAN * 86_400_000
    ) {
      return c.json({ error: `查詢區間最多 ${DAYS_MAX_SPAN} 天`, code: 'INVALID_RANGE' }, 400);
    }
    if (!isChildAllowed(c.get('studentScope'), childId)) {
      return c.json({ error: '沒有這個孩子的權限', code: 'CHILD_OUT_OF_SCOPE' }, 403);
    }

    const childDb = c.get('childDb');
    const fail = () => c.json({ error: '讀取出缺席失敗', code: 'FETCH_ATTENDANCE_FAILED' }, 500);

    // 報名：所有狀態都撈（在籍判準在 lib 裡看狀態），班級 id 清單拿去查堂
    const enrollments = await childDb
      .from('enrollments', 'student_id')
      .pluck(`class_id, ${ENROLLMENT_RANGE_COLUMNS}`, 'class_id', childId);
    if (enrollments.error) return fail();
    // 本月缺席照堂算（#2863 甲）：資料要涵蓋本月一號到今天，所以查詢窗是「畫面窗 ∪ 本月至今」。
    // ponytail: 看很久以前的月份時窗會拉到那個月～今天（一個孩子一年約幾百堂）；嫌重再把本月另外查
    const today = getCurrentTaipeiDateString();
    const month = monthStart();
    const qFrom = dateFrom < month ? dateFrom : month;
    const qTo = dateTo > today ? dateTo : today;
    // 以下都疊 `.eq('student_id', childId)`：childDb 的範圍是這個家長的全部孩子（兄弟姊妹不混）
    const [sessions, trials, records, leaves, onLeave] = await Promise.all([
      enrollments.ids.length === 0
        ? Promise.resolve({ data: [] as Row[], error: null })
        : childDb
            .fromScopedIds('sessions', 'class_id', enrollments.ids)
            .select(DAYS_SESSION_SELECT)
            .gte('session_date', qFrom)
            .lte('session_date', qTo),
      // 試聽的堂（#3230）：多半還沒報名，從申請找。條件同家長課表（routes/parent/sessions.ts）
      childDb
        .from('trial_requests', 'student_id')
        .select(`trial_sessions(sessions(${DAYS_SESSION_SELECT}))`)
        .eq('student_id', childId)
        .in('status', TRIAL_ROSTER_STATUSES),
      // 依課堂日期篩（不是 created_at）—— 回來的每一筆都落在窗內
      childDb
        .from('attendance_records', 'student_id')
        .select(ATTENDANCE_SELECT)
        .eq('student_id', childId)
        .gte('events.event_date', qFrom)
        .lte('events.event_date', qTo),
      childDb
        .from('leave_requests', 'student_id')
        .select(`reason, submitted_by_role, ${LEAVE_WINDOW_COLUMNS}`)
        .eq('student_id', childId)
        .lte('start_date', qTo)
        .gte('end_date', qFrom),
      childDb
        .from('attendance_records', 'student_id')
        .select('id, events!inner(event_date)', { count: 'exact', head: true })
        .eq('student_id', childId)
        .eq('status', 'on_leave')
        .gte('events.event_date', monthStart()),
    ]);
    if (sessions.error || trials.error || records.error || leaves.error || onLeave.error) {
      return fail();
    }

    const trialRows = ((trials.data ?? []) as unknown as Row[])
      .flatMap((t) => ((t['trial_sessions'] ?? []) as Row[]).map((ts) => one(ts['sessions'])))
      .filter((s): s is Row => s !== null);
    // 同一堂可能從報名的班與試聽各撈到一次
    const sessionRows = [
      ...new Map(
        [...((sessions.data ?? []) as unknown as Row[]), ...trialRows].map((s) => [
          s['id'] as string,
          s,
        ]),
      ).values(),
    ];
    const campusIds = [
      ...new Set(
        sessionRows
          .map((s) => one(s['classes'])?.['campus_id'] as string | null | undefined)
          .filter((id): id is string => !!id),
      ),
    ];
    const modes = await childDb.dailyCheckinCampusIds(campusIds);
    if (modes.error) return fail();

    const built = buildAttendanceDays({
      dateFrom: qFrom,
      dateTo: qTo,
      studentId: childId,
      enrollments: enrollments.rows.map((e) => ({
        classId: e['class_id'] as string,
        status: e['status'] as string,
        ...toEnrollmentRange(e as unknown as EnrollmentRangeRow),
      })),
      sessions: sessionRows.map((s) => {
        const klass = one(s['classes']);
        const teacher = one(s['teacher']);
        return {
          sessionId: s['id'] as string,
          eventId: (s['event_id'] as string | null) ?? null,
          classId: s['class_id'] as string,
          date: s['session_date'] as string,
          startTime: hhmm(s['start_time']),
          endTime: hhmm(s['end_time']),
          status: s['status'] as 'scheduled' | 'completed' | 'cancelled',
          attendeeIds: s['attendee_ids'] as string[] | null,
          className: (klass?.['name'] as string | undefined) ?? null,
          campusId: (klass?.['campus_id'] as string | null | undefined) ?? null,
          campusName: (one(klass?.['campuses'])?.['name'] as string | undefined) ?? null,
          // 老師要屬於這堂課的機構才回名字（#1809 的守則，併進 #1810）
          teacherName:
            teacher && teacher['org_id'] === s['org_id']
              ? ((teacher['display_name'] as string | undefined) ?? null)
              : null,
          classroomName:
            (one(one(s['schedules'])?.['classrooms'])?.['name'] as string | undefined) ?? null,
        };
      }),
      trialSessionIds: new Set(trialRows.map((s) => s['id'] as string)),
      records: ((records.data ?? []) as unknown as Row[]).map((raw) => {
        const r = flattenAttendanceRow(raw);
        const session = (((raw['events'] as Row | null)?.['sessions'] ?? []) as Row[])[0];
        return {
          id: r.id,
          eventId: r.event_id,
          status: r.status,
          note: r.note,
          date: r.event_date,
          startTime: hhmm(r.start_time),
          endTime: hhmm(r.end_time),
          sessionId: (session?.['id'] as string | undefined) ?? null,
          sessionStatus: r.session_status as 'scheduled' | 'completed' | 'cancelled' | null,
          className: r.class_name,
          campusId: r.campus_id,
          campusName: r.campus_name,
        };
      }),
      leaves: ((leaves.data ?? []) as unknown as Row[]).map((l) => ({
        window: toLeaveWindow(l),
        submittedByRole: (l['submitted_by_role'] as string | null) ?? null,
        reason: (l['reason'] as string | null) ?? null,
      })),
      dailyCampusIds: new Set(modes.ids),
      now: { date: today, time: taipeiTime(new Date().toISOString()) },
    });

    let allRows: typeof built;
    try {
      allRows = markNoCardData(built, await childDb.cardDays(cardDaysToAsk(built)));
    } catch (err) {
      console.error('[parent-attendance] 讀不到刷卡資料', err);
      return fail();
    }

    const rows = allRows.filter((r) => r.eventDate >= dateFrom && r.eventDate <= dateTo);

    return c.json(
      {
        data: rows,
        meta: {
          monthlyAbsentCount: monthlyAbsent(
            allRows,
            month,
            today,
            taipeiTime(new Date().toISOString()),
          ),
          monthlyOnLeaveCount: onLeave.count ?? 0,
        },
      },
      200,
    );
  },
);

/** 這個月的第一天（自然月，Asia/Taipei） */
function monthStart(): string {
  return `${getCurrentTaipeiDateString().slice(0, 7)}-01`;
}

export default app;
