import type { Queryable } from '../lib/identity-sql';
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { DbUuidSchema } from '../lib/validation';

import type { AppEnv } from '../index';
import { campusFilterIds, getCampusScope } from '../lib/campus-scope';
import { loadNoCardDays } from '../lib/card-days';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { COUNTED_RECORD_SQL } from '../lib/session-roster';
import { summariseSessions } from '../lib/session-summary';
import { loadDailyAttendance } from '../lib/today-attendance';
import { loadWorkbenchTodayBase } from '../lib/workbench-today-sql';

/**
 * 作業台的聚合端點。**一支取代四支。**
 *
 * 管理端儀表板原本打 8 支（`dashboard.component.ts:314-357`），這支吃掉其中四支：
 * 今日課表、`attendanceMode`、逾期未點名的素材、今日請假。右欄那四個脈絡數字
 * （成績待登錄 ×2、在學人數、報名異動）**刻意不收** —— 收了這支就會變成
 * 「儀表板全部資料」而不是「作業台」，之後想改右欄還得動它。
 *
 * **為什麼聚合值得做**（兩組獨立的數字）：
 * - `lessons/workers-fanout-costs-before-the-db`：8 支並行時每支慢 2.4 倍，
 *   而 8 剛好就是這一頁的並行數
 * - 2026-09-03 的延遲拆段：**查詢執行只佔 1 毫秒**，延遲幾乎全是
 *   「每次請求的固定成本 × 請求次數」。所以**減次數比讓每支變快有效得多**
 *
 * 第二個理由跟效能無關：兩套取數會各長一份分校過濾與在籍判斷，然後其中一份會忘記
 * 更新。這支跟 `/api/attendance/sessions` 共用 `lib/session-summary.ts` 的形狀定義，
 * 以及 `#175` 的 `campusScope` —— 判斷只有一份。
 */
/**
 * 每個學生的主要家長（#1314 D1）。`is_primary` 優先，沒標的取第一位；電話住 `ba_user`（讀 ba_* 合法，c2 只禁寫）。
 *
 * 走 pg（#2230 ③）：學生名單是 `loadDailyAttendance` 在 JS 算出來的「該到沒到」，embed 沒辦法從這個集合出發，
 * 只能帶 id —— 原本兩支 PostgREST `.in()`（學生 id、帳號 id），人一多就 414，而且**兩支都不看 error**，
 * 失敗時列上直接沒有家長電話。`= any($2)` 不進 URL；家長限本 org（`p.org_id = $1`，關聯表沒有 org_id）。
 * 失敗丟例外（路由回 500）。
 */
async function primaryParentByStudent(
  db: Queryable,
  orgId: string,
  studentIds: string[],
): Promise<Map<string, { name: string; relation: string | null; phone: string | null }>> {
  const { rows } = await db.query(
    `select r.student_id, r.relation, r.is_primary, p.name, u.phone
       from public.parent_student_relations r
       join public.parents p on p.id = r.parent_id and p.org_id = $1::uuid
       left join public.ba_user u on u.id = p.user_id
      where r.student_id = any($2::uuid[])`,
    [orgId, studentIds],
  );
  const picked = new Map<string, { name: string; relation: string | null; phone: string | null }>();
  const primaryFirst = (
    rows as Array<{
      student_id: string;
      relation: string | null;
      is_primary: boolean | null;
      name: string | null;
      phone: string | null;
    }>
  ).sort((a, b) => Number(Boolean(b.is_primary)) - Number(Boolean(a.is_primary)));
  for (const row of primaryFirst) {
    if (picked.has(row.student_id)) continue;
    picked.set(row.student_id, {
      name: row.name ?? '',
      relation: row.relation ?? null,
      phone: row.phone ?? null,
    });
  }
  return picked;
}

/**
 * 每個學生在 `date`（台北日）最近一筆聯絡（#1314 D2）。只看這一天 —— 儀表板問的是「今天打過了沒」，
 * 歷史在學生檔案（`GET /contact-logs`）。走 pg 的理由同 `primaryParentByStudent`（原本也不看 error）。
 * `created_at` 用 `to_json` 轉字串：跟 PostgREST 回的 ISO 格式一樣，pg 預設會解成 JS Date。
 */
export async function lastContactByStudent(
  db: Queryable,
  orgId: string,
  studentIds: string[],
  date: string,
): Promise<Map<string, { at: string; channel: 'phone' | 'line' | 'other' }>> {
  const { rows } = await db.query(
    `select distinct on (c.student_id) c.student_id, c.channel,
            to_json(c.created_at) #>> '{}' as created_at
       from public.contact_logs c
      where c.org_id = $1::uuid
        and c.student_id = any($2::uuid[])
        and c.created_at >= $3::timestamptz and c.created_at < $4::timestamptz
      order by c.student_id, c.created_at desc`,
    [orgId, studentIds, `${date}T00:00:00+08:00`, `${addDaysToDateString(date, 1)}T00:00:00+08:00`],
  );
  return new Map(
    (
      rows as Array<{ student_id: string; channel: 'phone' | 'line' | 'other'; created_at: string }>
    ).map((row) => [row.student_id, { at: row.created_at, channel: row.channel }]),
  );
}

/**
 * 今天這幾堂**點名標缺席**的學生（#2758，逐堂點名分校的「點名缺席，打給家長」）。
 * 只看 `absent`：沒有紀錄是「還沒點名」，不是缺席（`attendance-rules.md` §6）。停權期間、繳費前的不用打（#3402）。
 * event id 是呼叫端已授權（分校範圍）的課堂事件；學生限本 org。失敗丟例外（路由回 500）。
 */
async function absentByEvent(
  db: Queryable,
  orgId: string,
  eventIds: string[],
): Promise<Array<{ event_id: string; student_id: string; name: string; grade: string | null }>> {
  if (eventIds.length === 0) return [];
  const { rows } = await db.query(
    `select ar.event_id, ar.student_id, st.name, st.grade
       from public.attendance_records ar
       join public.students st on st.id = ar.student_id and st.org_id = $1::uuid
      where ar.org_id = $1::uuid
        and ar.event_id = any($2::uuid[])
        and ar.status = 'absent'
        and ${COUNTED_RECORD_SQL}`,
    [orgId, eventIds],
  );
  return rows as Array<{
    event_id: string;
    student_id: string;
    name: string;
    grade: string | null;
  }>;
}

/** 「沒有刷卡資料」往前看幾天（含今天），同儀表板「未點名的課」那一列 */
const NO_CARD_LOOKBACK_DAYS = 7;

const app = new OpenAPIHono<AppEnv>();

const PrimaryParentSchema = z
  .object({ name: z.string(), relation: z.string().nullable(), phone: z.string().nullable() })
  .nullable();
const LastContactSchema = z
  .object({ at: z.string(), channel: z.enum(['phone', 'line', 'other']) })
  .nullable();

const SessionSummarySchema = z
  .object({
    sessionId: z.string(),
    eventId: z.string().nullable(),
    status: z.enum(['scheduled', 'completed', 'cancelled']),
    examCount: z.number(),
    isSubstitute: z.boolean(),
    classId: z.string(),
    className: z.string(),
    /** 這個班用聯絡簿還是教務日誌 —— 老師端分入口用，`/api/classes` 是 ADMIN_ONLY 拿不到 */
    usesContactBook: z.boolean(),
    courseName: z.string().nullable(),
    teacherName: z.string().nullable(),
    campusId: z.string().nullable(),
    campusName: z.string().nullable(),
    eventDate: z.string(),
    startTime: z.string().nullable(),
    endTime: z.string().nullable(),
    enrolledCount: z.number(),
    presentCount: z.number(),
    onLeaveCount: z.number(),
    absentCount: z.number(),
    takenAt: z.string().nullable(),
  })
  .openapi('WorkbenchSession');

const WorkbenchTodaySchema = z
  .object({
    date: z.string(),
    /**
     * **伺服器推算（分校設定 → 機構預設，#1112），不收呼叫端傳的。**
     * 讓呼叫端傳等於同一個機構可能拿到兩種形狀，而那個不一致沒有人會發現。
     */
    mode: z.enum(['per_session', 'daily_checkin']),
    sessions: z.array(SessionSummarySchema),
    /**
     * 逐堂點名模式用。**不適用時是空陣列，不是缺欄位** ——
     * 缺欄位會讓前端到處寫 `?.` 防禦，之後補上也不會有人發現。
     */
    rosters: z.array(
      z.object({
        eventId: z.string(),
        enrolledCount: z.number(),
        presentCount: z.number(),
        onLeaveCount: z.number(),
        takenAt: z.string().nullable(),
      }),
    ),
    /** 日到班模式用：今天有課的班的在籍學生，與今天來試聽的學生（#3230） */
    expected: z.array(
      z.object({
        studentId: z.string(),
        studentName: z.string(),
        grade: z.string().nullable(),
        campusId: z.string().nullable(),
        campusName: z.string().nullable(),
        firstSession: z
          .object({ startTime: z.string().nullable(), className: z.string() })
          .nullable(),
        /** 今天只有試聽的課（#3230）：名單標「試聽」，沒到寫「未確認」 */
        trial: z.boolean(),
        /** 還沒有到班卡（#3492）：要先發卡，不是忘了刷 */
        needsCard: z.boolean(),
        /** 主要家長（#1314 D1）：該到沒到的列直接撥電話，不必逐筆打 `/students/{id}`。沒有家長 → null */
        primaryParent: PrimaryParentSchema,
        /** 這一天（台北）最近一筆聯絡（#1314 D2）—— 「已聯絡 17:42」。這天沒聯絡過 → null */
        lastContact: LastContactSchema,
      }),
    ),
    /**
     * 逐堂點名模式用（#2758）：今天點名**標缺席**的學生，一人一列、帶缺的那幾堂（依開始時間）。
     * 沒點名的不算（§6）；停課的堂不算。日到班模式是空陣列
     */
    absent: z.array(
      z.object({
        studentId: z.string(),
        studentName: z.string(),
        grade: z.string().nullable(),
        sessions: z.array(
          z.object({
            sessionId: z.string(),
            startTime: z.string().nullable(),
            className: z.string(),
          }),
        ),
        primaryParent: PrimaryParentSchema,
        lastContact: LastContactSchema,
      }),
    ),
    arrived: z.array(
      z.object({
        studentId: z.string(),
        checkedInAt: z.string().nullable(),
        checkinId: z.string().nullable(),
      }),
    ),
    onLeave: z.array(
      z.object({
        studentId: z.string(),
        studentName: z.string(),
        startDate: z.string(),
        endDate: z.string(),
        submittedByRole: z.string(),
        /** #1314 D5 */
        reason: z.string().nullable(),
        /** 請了假卻有到班卡：幾點（#3256）；沒有卡 null */
        checkedInAt: z.string().nullable(),
      }),
    ),
    /** 日到班分校有課卻沒有任何人刷卡、出勤也還沒補的日子（#3281）：這天和前 7 天，新的在前 */
    noCardDays: z.array(
      z.object({ date: z.string(), campusId: z.string(), campusName: z.string() }),
    ),
  })
  .openapi('WorkbenchToday');

app.openapi(
  createRoute({
    method: 'get',
    path: '/today',
    tags: ['Workbench'],
    summary: '作業台：今天的課、名單、到班、請假（一支取代四支）',
    request: {
      query: z.object({
        /**
         * 不給就是**台北時區的今天**。作業台要看得了昨天（補登就是昨天的事），
         * 所以它是參數而不是伺服器寫死 `CURRENT_DATE`。
         */
        date: z.string().date().optional(),
        campusId: DbUuidSchema.optional(),
      }),
    },
    responses: {
      200: {
        description: 'OK',
        content: { 'application/json': { schema: WorkbenchTodaySchema } },
      },
      500: { description: '伺服器錯誤' },
    },
  }),
  async (c) => {
    const orgId = c.get('orgId');
    const { date, campusId } = c.req.valid('query');

    const targetDate = date ?? getCurrentTaipeiDateString();

    // 分校範圍走 #175 的 campusScope：不帶 campusId 的管多校管理員 = 他管的全部。
    // 帶了的話 `campusRequestGuard` 已經在 middleware 驗過，這支不用自己擋。
    const campusIds = campusFilterIds(getCampusScope(c), campusId);

    // #949：點名模式只在撈完課堂之後才用到，兩者互不相依 —— 同一支 SQL 一起拿（#1595 P2 ①，原本 2–3 支 REST）。
    // 模式只有分校一層（12-05）：看單一分校就用那間；看多校逐間看（`resolveScopeMode`）
    const singleCampus = campusId ?? (campusIds?.length === 1 ? campusIds[0]! : null);

    // 整支走 pg；沒有池就回 500，不退回會 414／截斷的 REST 寫法（#2227、#2230 (c)）
    const pool = c.get('auth')?.pool;
    if (!pool) return c.json({ error: '查詢課堂失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const {
      mode,
      dailyCampusIds,
      sessions: sessionRows,
    } = await loadWorkbenchTodayBase(pool, {
      orgId,
      date: targetDate,
      campusIds,
      singleCampus,
    });
    const sessions = await summariseSessions(pool, orgId, sessionRows);

    // ── 逐堂點名模式 ────────────────────────────────────────
    //
    // `rosters` 的四個數字都已經在 `sessions` 裡了 —— 分開回是需求單約定的形狀，
    // 讓前端的看板不必自己從 sessions 挑欄位。沒有課堂事件的（停課）不列入：
    // 沒有 eventId 就點不了名。
    const rosters =
      mode === 'per_session'
        ? sessions
            .filter((session) => session.eventId)
            .map((session) => ({
              eventId: session.eventId as string,
              enrolledCount: session.enrolledCount,
              presentCount: session.presentCount,
              onLeaveCount: session.onLeaveCount,
              takenAt: session.takenAt,
            }))
        : [];

    // ── 日到班模式 ──────────────────────────────────────────
    // 判準在 `lib/today-attendance.ts`（學生名冊的「今日到班」也走它，#1314 SL1）
    const daily =
      mode === 'daily_checkin'
        ? await loadDailyAttendance(pool, orgId, targetDate, sessions, {
            campusIds: dailyCampusIds ?? campusIds,
            classIds: null,
          })
        : { expected: [], arrived: [], onLeave: [] };

    // 逐堂點名的缺席（#2758）：停課的堂不算（#2546 停課保留出勤紀錄，那不是要打電話的缺席）
    const sessionByEvent = new Map(
      mode === 'per_session'
        ? sessions
            .filter((session) => session.eventId && session.status !== 'cancelled')
            .map((session) => [session.eventId as string, session])
        : [],
    );
    const absentRecords = await absentByEvent(pool, orgId, [...sessionByEvent.keys()]);
    const absentByStudent = new Map<
      string,
      { studentId: string; studentName: string; grade: string | null; sessions: typeof sessions }
    >();
    for (const r of absentRecords) {
      const session = sessionByEvent.get(r.event_id);
      if (!session) continue;
      const entry = absentByStudent.get(r.student_id) ?? {
        studentId: r.student_id,
        studentName: r.name,
        grade: r.grade,
        sessions: [],
      };
      entry.sessions.push(session);
      absentByStudent.set(r.student_id, entry);
    }

    // 主要家長（#1314 D1）：該到沒到／點名缺席的列直接撥
    // 與這一天最近一筆聯絡（#1314 D2）同一輪發出。兩種模式互斥，兩份名單只會有一份有人
    const callIds = [
      ...daily.expected.map((student) => student.studentId),
      ...absentByStudent.keys(),
    ];
    const [[primaryParents, lastContacts], noCardDays] = await Promise.all([
      callIds.length > 0
        ? Promise.all([
            primaryParentByStudent(pool, orgId, callIds),
            lastContactByStudent(pool, orgId, callIds, targetDate),
          ])
        : ([new Map(), new Map()] as const),
      loadNoCardDays(pool, {
        orgId,
        campusIds,
        from: addDaysToDateString(targetDate, -NO_CARD_LOOKBACK_DAYS),
        to: targetDate,
      }),
    ]);
    const byStart = (a: string | null, b: string | null) =>
      (a ?? '99:99').localeCompare(b ?? '99:99');
    const absent = [...absentByStudent.values()]
      .map((student) => ({
        studentId: student.studentId,
        studentName: student.studentName,
        grade: student.grade,
        sessions: student.sessions
          .sort((a, b) => byStart(a.startTime, b.startTime))
          .map((session) => ({
            sessionId: session.sessionId,
            startTime: session.startTime,
            className: session.className,
          })),
        primaryParent: primaryParents.get(student.studentId) ?? null,
        lastContact: lastContacts.get(student.studentId) ?? null,
      }))
      .sort(
        (a, b) =>
          byStart(a.sessions[0]?.startTime ?? null, b.sessions[0]?.startTime ?? null) ||
          a.studentName.localeCompare(b.studentName, 'zh-Hant'),
      );
    const expected = daily.expected.map((student) => ({
      ...student,
      primaryParent: primaryParents.get(student.studentId) ?? null,
      lastContact: lastContacts.get(student.studentId) ?? null,
    }));
    const { arrived, onLeave } = daily;

    return c.json(
      { date: targetDate, mode, sessions, rosters, expected, absent, arrived, onLeave, noCardDays },
      200,
    );
  },
);

export default app;
