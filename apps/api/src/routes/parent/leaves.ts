import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { AppEnv } from '../../index';
import { isCancelledSession } from '../../lib/cancelled-session';
import { isChildAllowed, isParentRole } from '../../lib/child-scope';
import { buildLeaveAttendanceUpserts, getLeaveValidationError } from '../../lib/leave-attendance';
import { leaveCoversSession, type LeaveWindow } from '../../lib/leave-covers-session';
import { isEnrolledOn, isEnrolledStatus } from '../../lib/session-roster';
import { DbUuidSchema } from '../../lib/validation';
import { waitUntilFrom } from '../../lib/wait-until';

/**
 * 家長幫孩子請假（#1695，設計稿 kb/wiki/specs/parent/leave.md）。
 *
 * **判準跟管理端共用，讀寫各走各的**（計畫席 10-17 (A)）：「這張假蓋到哪幾堂、要寫哪些 `on_leave`」
 * 用 `lib/leave-attendance.ts`；這裡一律走 `childDb`（A19，拿不到原始 client）：
 * 課堂照 `parent/sessions.ts` 的寫法（`pluck` 孩子的 enrollments → `fromScopedIds('sessions')`），
 * 寫入用 scoped 的 `insert`／`upsert`，通知老師用 `childDb.notifyLeave` 這個窄能力。
 *
 * - **送出即生效**，沒有核准；**可以補請**（已經開始或上完的課也能請，Q1 12:48 更正）
 * - 已出席的堂看開始了沒：還沒開始照樣改成請假，已經開始或上完的不動（擁有者 12-24 R41，#3239）
 * - 區間內這個孩子一堂課都沒有 → 400 `NO_SESSIONS`，不建單（Q4）
 * - 跟已有的假重疊 → 409（判準同管理端 `leavesConflict`）
 * - 不勾堂次（Q6），不寫 `leave_request_sessions`
 */

const notParent = { error: '不是家長身分', code: 'NOT_PARENT' } as const;
const ErrorSchema = z.object({ error: z.string(), code: z.string().optional() });

const DateSchema = z.string().date();
const TimeSchema = z
  .string()
  .regex(/^\d{2}:\d{2}$/)
  .nullable()
  .optional();

const CreateParentLeaveSchema = z.object({
  studentId: DbUuidSchema,
  startDate: DateSchema,
  endDate: DateSchema,
  startTime: TimeSchema,
  endTime: TimeSchema,
  reason: z.string().max(500).nullable().optional(),
});

const ParentLeaveSchema = z.object({
  id: z.string(),
  studentId: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  startTime: z.string().nullable(),
  endTime: z.string().nullable(),
  reason: z.string().nullable(),
  /** 已經開始或上完、而且出席，這張假沒有改動的堂數（#3239） */
  skippedAttendedCount: z.number().int(),
});

const SESSION_SELECT =
  'id, class_id, status, session_date, start_time, end_time, event_id, events!event_id(event_date, start_time, end_time)';

type Row = Record<string, unknown>;

const app = new OpenAPIHono<AppEnv>();

type Deny = { readonly body: z.infer<typeof ErrorSchema>; readonly status: 400 | 403 | 500 };
const deny = (body: Deny['body'], status: Deny['status']) =>
  ({ denied: { body, status } }) as const;

/** 身分、日期、蓋到哪幾堂、哪幾堂真的會改 —— 送出與預覽（`/preview`）共用，只讀 */
async function planParentLeave(c: Context<AppEnv>, body: z.infer<typeof CreateParentLeaveSchema>) {
  if (!isParentRole(c.get('roles'))) return deny(notParent, 403);
  const childDb = c.get('childDb');
  const studentId = body.studentId;
  const failed = () => deny({ error: '送出請假失敗', code: 'SERVER_ERROR' }, 500);

  if (!isChildAllowed(c.get('studentScope'), studentId)) {
    return deny({ error: '不是你的孩子', code: 'NOT_YOUR_CHILD' }, 403);
  }

  const validationError = getLeaveValidationError(body);
  if (validationError) return deny({ error: validationError, code: 'INVALID_LEAVE' }, 400);

  const window: LeaveWindow = {
    startDate: body.startDate,
    endDate: body.endDate,
    startTime: body.startTime ?? null,
    endTime: body.endTime ?? null,
    boundSessions: [],
  };

  // 1. 這段時間孩子有報名、沒停課、被這張假蓋到的堂（在籍判準跟管理端、點名名單同一份，#3217）
  const enrolled = await childDb
    .from('enrollments', 'student_id')
    .pluck('class_id, effective_from, effective_to, last_day_until, status', 'class_id', studentId);
  if (enrolled.error) return failed();
  const enrollments = enrolled.rows
    .filter((row) =>
      isEnrolledStatus(row['status'], (row['effective_to'] as string | null) ?? null),
    )
    .map((row) => ({
      class_id: row['class_id'] as string,
      effective_from: row['effective_from'] as string,
      effective_to: (row['effective_to'] as string | null) ?? null,
      last_day_until: (row['last_day_until'] as string | null) ?? null,
    }));
  const enrolledOn = (classId: string, date: string, startTime: string | null) =>
    enrollments.some(
      (e) =>
        e.class_id === classId &&
        isEnrolledOn(
          {
            effectiveFrom: e.effective_from,
            effectiveTo: e.effective_to,
            lastDayUntil: e.last_day_until,
          },
          date,
          startTime,
        ),
    );

  const sessionResult =
    enrolled.ids.length === 0
      ? { data: [], error: null }
      : await childDb
          .fromScopedIds('sessions', 'class_id', enrolled.ids)
          .select(SESSION_SELECT)
          .gte('session_date', window.startDate)
          .lte('session_date', window.endDate);
  if (sessionResult.error) return failed();

  const covered = ((sessionResult.data ?? []) as unknown as Row[]).filter((s) => {
    const event = s['events'] as Row | null;
    const date = s['session_date'] as string;
    return (
      !isCancelledSession(s as never) &&
      enrolledOn(s['class_id'] as string, date, (s['start_time'] as string | null) ?? null) &&
      leaveCoversSession(window, {
        sessionId: s['id'] as string,
        date,
        startTime: ((event?.['start_time'] ?? s['start_time']) as string | null) ?? null,
        endTime: ((event?.['end_time'] ?? s['end_time']) as string | null) ?? null,
      })
    );
  });
  if (covered.length === 0) {
    return deny({ error: '這段時間沒有課', code: 'NO_SESSIONS' }, 400);
  }

  // 2. 重疊：在寫入的那一筆交易裡、取鎖之後查（#1970，見步驟 4）—— 這裡先查的話，
  //    兩個同時進來的請求都會查到「沒有」

  // 3. 以課堂開始時間（台北）為界（擁有者 12-24 R41，#3239）：
  //    - 還沒開始：都改成請假，已經是出席的也改 —— 日到班下午刷了卡，晚上的課當下就是出席，但人還沒上到那堂
  //    - 已經開始或上完：只改「沒有出勤紀錄」或「缺席」的；已出席的不動（家長不能覆寫上過的課，會少扣堂、少算出席）
  //    **管理端不套這條**（人工判斷，可以覆寫）
  const now = Date.now();
  const hasStarted = (s: Row) => {
    const event = s['events'] as Row | null;
    const start = ((event?.['start_time'] ?? s['start_time']) as string | null) ?? '00:00';
    return Date.parse(`${s['session_date'] as string}T${start.slice(0, 5)}:00+08:00`) <= now;
  };
  const coveredEventIds = covered.flatMap((s) => (s['event_id'] ? [s['event_id'] as string] : []));
  const recordResult =
    coveredEventIds.length === 0
      ? { data: [], error: null }
      : await childDb
          .from('attendance_records', 'student_id')
          .select('event_id, status')
          .eq('student_id', studentId)
          .in('event_id', coveredEventIds);
  if (recordResult.error) return failed();
  const attended = new Set(
    ((recordResult.data ?? []) as unknown as Row[])
      .filter((r) => r['status'] !== 'absent' && r['status'] !== 'on_leave')
      .map((r) => r['event_id'] as string),
  );
  const changed = covered.filter(
    (s) => !(hasStarted(s) && s['event_id'] && attended.has(s['event_id'] as string)),
  );
  const skippedAttendedCount = covered.length - changed.length;
  // 每一堂都已經上了而且出席：這張假什麼都不會改，不建單（計畫席 10-19）
  if (changed.length === 0) {
    const which = covered.length === 1 ? '這堂' : '這段時間的課都';
    return deny({ error: `${which}已出席，要改請聯絡補習班`, code: 'ALL_ATTENDED' }, 400);
  }

  return { denied: null, window, enrollments, changed, skippedAttendedCount, hasStarted };
}

app.openapi(
  createRoute({
    method: 'post',
    path: '/preview',
    tags: ['Parent'],
    summary: '這段請假會請掉幾堂（只讀；超過 14 天的假送出前先確認，#3363）',
    request: { body: { content: { 'application/json': { schema: CreateParentLeaveSchema } } } },
    responses: {
      200: {
        description: '會改成請假的堂數',
        content: {
          'application/json': {
            schema: z.object({ data: z.object({ sessionCount: z.number().int() }) }),
          },
        },
      },
      400: {
        description: '同送出請假',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      403: {
        description: '不是家長、或不是自己的孩子',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const plan = await planParentLeave(c, c.req.valid('json'));
    if (plan.denied) return c.json(plan.denied.body, plan.denied.status);
    return c.json({ data: { sessionCount: plan.changed.length } }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['Parent'],
    summary: '家長幫孩子請假（送出即生效，範圍內的課改成請假）',
    request: { body: { content: { 'application/json': { schema: CreateParentLeaveSchema } } } },
    responses: {
      201: {
        description: '建立的請假',
        content: { 'application/json': { schema: z.object({ data: ParentLeaveSchema }) } },
      },
      400: {
        description:
          '日期無效／這段時間沒有課（NO_SESSIONS）／課都已經開始而且出席（ALL_ATTENDED）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      403: {
        description: '不是家長、或不是自己的孩子',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description: '跟已有的請假重疊',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const body = c.req.valid('json');
    const plan = await planParentLeave(c, body);
    if (plan.denied) return c.json(plan.denied.body, plan.denied.status);
    const { window, enrollments, changed, skippedAttendedCount, hasStarted } = plan;
    const childDb = c.get('childDb');
    const userId = c.get('userId');
    const orgId = c.get('orgId');
    const studentId = body.studentId;
    const failed = () => c.json({ error: '送出請假失敗', code: 'SERVER_ERROR' }, 500);

    // 4. 可以改的、有 event 的堂要寫成 on_leave —— 在交易外算好（只讀），寫入跟假單同一筆交易（#2244，
    //    #2237 同形狀：原本 COMMIT 之後才 upsert 且不看 error，寫失敗照樣 201）。
    //    沒 event 的堂是懶生成，讀取時由 leaveCoversSession 推導，同管理端
    const attendanceEventIds = buildLeaveAttendanceUpserts({
      orgId,
      studentId,
      recordedBy: userId,
      events: changed
        .filter((s) => s['event_id'])
        .map((s) => ({
          id: s['event_id'] as string,
          event_date: s['session_date'] as string,
          start_time: (s['start_time'] as string | null) ?? null,
          sessions: {
            id: s['id'] as string,
            class_id: s['class_id'] as string,
            status: s['status'] as string,
          },
        })),
      enrollments,
    }).map((u) => u.event_id);

    // 5. 取鎖 → 查重疊（判準同管理端）→ 寫假單 → 寫出勤，同一筆交易；跟管理端同一把鎖（#1970）
    const created = await childDb.createLeave({
      studentId,
      window,
      reason: body.reason ?? null,
      userId,
      attendanceEventIds,
    });
    if (created.kind === 'out-of-scope') {
      return c.json({ error: '不是你的孩子', code: 'NOT_YOUR_CHILD' }, 403);
    }
    if (created.kind === 'overlap') {
      return c.json({ error: '這段時間已經請過假了', code: 'LEAVE_OVERLAP' }, 409);
    }
    if (created.kind === 'failed') return failed();
    const leave = created.leave;

    // 6. 稽核（計畫席 10-17）：補請把缺席改成請假、沒有人核對，事後要查得到改了幾堂、幾堂是補請、略過幾堂已點名的。
    const retroactiveSessionCount = changed.filter(hasStarted).length;
    const wu = waitUntilFrom(c);
    await childDb.recordLeave(
      leave['id'] as string,
      {
        sessionCount: changed.length,
        retroactiveSessionCount,
        skippedAttendedCount,
      },
      userId,
      wu,
    );

    // 7. 通知老師與分校管理員（背景，失敗不擋），只列真的改成請假的堂；有一堂已經開始，管理員那則標「補請」。
    const job = childDb.notifyLeave(
      leave['id'] as string,
      changed.map((s) => s['id'] as string),
      userId,
      retroactiveSessionCount > 0,
    );
    if (wu) wu(job);
    else await job;

    // 8. 連續請假滿 N 個上課日 → 提醒財務管理員（#1732，背景，失敗不擋；不告訴家長，Q3）
    const streakJob = childDb.checkLeaveStreak(leave['id'] as string);
    if (wu) wu(streakJob);
    else await streakJob;

    const time = (t: unknown) => (typeof t === 'string' ? t.slice(0, 5) : null);
    return c.json(
      {
        data: {
          id: leave['id'] as string,
          studentId,
          startDate: leave['start_date'] as string,
          endDate: leave['end_date'] as string,
          startTime: time(leave['start_time']),
          endTime: time(leave['end_time']),
          reason: (leave['reason'] as string | null) ?? null,
          skippedAttendedCount,
        },
      },
      201,
    );
  },
);

export default app;
