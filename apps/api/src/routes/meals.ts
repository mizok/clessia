import { mealDateTooFarError } from '../lib/date-limits';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../index';
import { summariseMealRecords, type MealAmountRow } from '../lib/meal-summary';
import { DbUuidSchema } from '../lib/validation';
import { ID_CHUNK, missingInOrg } from '../lib/org-scope';
import { campusFilterIds, getCampusScope, type CampusScope } from '../lib/campus-scope';
import { logAudit } from '../utils/audit';
import { waitUntilFrom } from '../lib/wait-until';
import { fetchAllPages } from '../lib/fetch-all-pages';
import { isOnAttendeeList } from '../lib/session-roster';
import {
  LEAVE_WINDOW_COLUMNS,
  leaveCoversSession,
  toLeaveWindow,
} from '../lib/leave-covers-session';

/**
 * 餐務：每日名單。
 *
 * meal-rules 規則 1：**有上課 ≠ 有訂餐**。課表只產生**候選名單**，實際以每日的
 * `meal_records` 為準；`students.meal_default` 決定候選裡誰預設是勾起來的。
 *
 * 規則 3：「收不收費」是**人工開關不是規則** ——「小孩超過下午 N 點才請假，便當已經
 * 送到了」那種狀況是人工裁量，所以**不要自動化 N 點截止邏輯**。
 *
 * 規則 4：這是**管理端**的頁面，操作者是行政，不塞進老師的點名流程。
 */

/**
 * 這天被假蓋到的學生（ME1）。按日：`leaveCoversSession` 拿整天（`sessionId: null`）去比，同日到班
 * （`today-attendance.ts`）—— 綁定型的假當天有任一綁定堂就算、單日半天假也算
 */
export function studentsOnLeave(
  leaveRows: ReadonlyArray<Record<string, unknown>>,
  date: string,
): Set<string> {
  const day = { sessionId: null, date, startTime: null, endTime: null };
  return new Set(
    leaveRows
      .filter((row) => leaveCoversSession(toLeaveWindow(row), day))
      .map((row) => row['student_id'] as string),
  );
}

/**
 * 分校範圍（#2138）：**學生任一報名的班在範圍內**，跟學生列表與帳單（`studentInScope`）同一條判準 ——
 * 同一個學生在學生頁看得到、在餐費看不到（或反過來）就是兩條授權。
 *
 * 用 embed 依分校篩（同 `contact-book.ts` 的 `SCOPE_EMBED`），**不先把範圍內學生撈出來再 `.in()` 回去**：
 * 一個分校幾百位學生，id 塞進 GET URL 會 414；撈報名名單也會被 max_rows（1000）靜默截斷（#1928 型，計畫席 11-02）。
 * URL 裡只有分校 id（幾個）。
 */
const SCOPE_EMBED = ', scope_student:students!inner(enrollments!inner(classes!inner(campus_id)))';
const SCOPE_FILTER = 'scope_student.enrollments.classes.campus_id';
/** 空範圍（一個分校都沒被指派）：`.in()` 給一個不存在的 id，什麼都不中（fail-closed） */
const NO_ID = '00000000-0000-0000-0000-000000000000';
/**
 * 這次查詢要用的分校（`campusFilterIds`：指名只能縮小範圍、撐不大 —— K4 的頂欄分校）。
 * `null`＝不加條件；空清單換成 [NO_ID]，什麼都不中（fail-closed）
 */
const scopeCampusIds = (scope: CampusScope, requested?: string): string[] | null => {
  const ids = campusFilterIds(scope, requested);
  return ids === null ? null : ids.length > 0 ? [...ids] : [NO_ID];
};

const MealRosterRowSchema = z
  .object({
    studentId: DbUuidSchema,
    studentName: z.string(),
    /**
     * 班級脈絡。**是陣列不是單一字串** —— 一個學生同一天可能在兩個有課的班，
     * 而餐記錄是 `UNIQUE (student_id, meal_date)`：一天一筆便當，不分班。
     * 跟 `/api/contact-book/missing` 的 `classes` 同一個道理。
     */
    classNames: z.array(z.string()),
    mealDate: z.string(),
    /** 這個學生預設訂不訂餐（opt-in） */
    mealDefault: z.boolean(),
    /** 已經有記錄的話帶出來，沒有就是 null（還沒處理） */
    recordId: DbUuidSchema.nullable(),
    ordered: z.boolean().nullable(),
    chargeable: z.boolean().nullable(),
    unitPrice: z.number().nullable(),
    note: z.string().nullable(),
    /** 已結算的記錄鎖住，要改走帳單作廢或下期 adjustment（規則 2） */
    settled: z.boolean(),
    /**
     * 這天有請假（#1314 ME1）：**按日判斷**，當天有任何一張假蓋到就算（含半天假、只綁一堂的假，計畫席 11-02）。
     * 只是提示 —— 半天假的學生可能照樣來吃飯，勾選不自動改（A6）。單日名單才有；區間模式 `null`；
     * 讀請假失敗也是 `null`（不知道，不宣稱「沒請假」）
     */
    onLeave: z.boolean().nullable(),
  })
  .openapi('MealRosterRow');

const MealSummarySchema = z
  .object({
    total: z.number(),
    /** 有訂的份數 */
    orderedCount: z.number(),
    chargeableCount: z.number(),
    /** 區間內要收費的金額加總。**後端算的** —— 不要抓單頁明細自己加 */
    totalAmount: z.number(),
    /** 已開進帳單的份數 */
    settledCount: z.number(),
  })
  .openapi('MealSummary');

const ErrorSchema = z
  .object({ error: z.string(), code: z.string().optional() })
  .openapi('MealError');

const app = new OpenAPIHono<AppEnv>();

// ============================================================
// ============================================================
// GET /api/meals
//
// **兩種模式，回的是同一種列**：
//   `date=`                    → 當日名單：課表候選 + 既有記錄（候選還沒處理的
//                                recordId 是 null）
//   `dateFrom=` / `dateTo=`    → 區間查詢：只回**實際存在的餐記錄**
//
// 區間模式沒有「候選」的概念 —— 要知道三個月前的某一天誰「應該」訂餐，得把當天的
// 課表重新推導一次，那既昂貴又沒有用（過去的名單就是那些記錄）。這個不對稱是刻意的，
// 列的形狀刻意保持一致，讓前端可以共用同一個 row 元件。
//
// `meta` 的金額與筆數是**整個區間**算的，不是當頁 —— spec 明說「總數取後端的
// meta.total，不要抓單頁明細自己加，量大的月份會悄悄少算而且錯得沒有徵兆」。
// 所以分頁用 DB 的 range，而 summary 另外撈整段（只取三個欄位）。
// ============================================================
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Meals'],
    summary: '訂餐名單（單日）或餐記錄查詢（區間）',
    request: {
      query: z.object({
        date: z.string().date().optional(),
        dateFrom: z.string().date().optional(),
        dateTo: z.string().date().optional(),
        studentId: DbUuidSchema.optional(),
        // 頂欄分校（K4，#1314 盤點）：只能縮小範圍（交集；越權指名由 campusRequestGuard 403）
        campusId: DbUuidSchema.optional(),
        page: z.string().optional(),
        pageSize: z.string().optional(),
      }),
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              data: z.array(MealRosterRowSchema),
              defaultUnitPrice: z.number(),
              meta: MealSummarySchema.extend({ page: z.number(), pageSize: z.number() }),
            }),
          },
        },
      },
      400: { description: '參數錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const params = c.req.valid('query');

    const rangeMode = Boolean(params.dateFrom || params.dateTo);
    if (!params.date && !rangeMode) {
      return c.json({ error: '需要 date 或 dateFrom/dateTo', code: 'MISSING_RANGE' }, 400);
    }

    const from = rangeMode ? (params.dateFrom ?? params.dateTo!) : params.date!;
    const to = rangeMode ? (params.dateTo ?? params.dateFrom!) : params.date!;
    const page = Math.max(1, Number(params.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Number(params.pageSize ?? 100)));

    // 分校範圍（#2138）：受限的管理員只看得到範圍內學生的餐費；null＝不受限，不加條件
    const campusIds = scopeCampusIds(getCampusScope(c), params.campusId);
    const scopeEmbed = campusIds === null ? '' : SCOPE_EMBED;

    const { data: org } = await supabase
      .from('organizations')
      .select('meal_default_price')
      .eq('id', orgId)
      .maybeSingle();
    const defaultUnitPrice = Number(
      (org as { meal_default_price?: number } | null)?.meal_default_price ?? 0,
    );

    // 整段的統計：只取算得到金額的三個欄位，不撈明細。
    // 翻頁撈齊（#2962）：一個月 50 位 × 22 天就破 max_rows 1000，單支查詢會安靜截斷、金額少算
    const summaryPage = (rangeFrom: number, rangeTo: number) => {
      let query = supabase
        .from('meal_records')
        .select('id, ordered, chargeable, unit_price, invoice_item_id' + scopeEmbed)
        .eq('org_id', orgId)
        .gte('meal_date', from)
        .lte('meal_date', to);
      if (params.studentId) query = query.eq('student_id', params.studentId);
      if (campusIds) query = query.in(SCOPE_FILTER, campusIds);
      return query.order('id').range(rangeFrom, rangeTo);
    };

    // 明細
    let recordQuery = supabase
      .from('meal_records')
      .select('*, students(name)' + scopeEmbed)
      .eq('org_id', orgId)
      .gte('meal_date', from)
      .lte('meal_date', to);
    if (params.studentId) recordQuery = recordQuery.eq('student_id', params.studentId);
    if (campusIds) recordQuery = recordQuery.in(SCOPE_FILTER, campusIds);
    if (rangeMode) recordQuery = recordQuery.range((page - 1) * pageSize, page * pageSize - 1);

    const [{ rows: summaryRows, error: summaryError }, { data: recordRows, error: recordError }] =
      await Promise.all([
        fetchAllPages(summaryPage),
        recordQuery.order('meal_date', { ascending: false }),
      ]);
    // 兩支的錯誤都要看（#2962）：原本丟掉，讀失敗回 200＋「0 份便當，NT$ 0」，行政會當成真的沒訂
    if (summaryError || recordError) {
      console.error('[meals] 讀取餐記錄失敗:', summaryError ?? recordError);
      return c.json({ error: '讀取餐費紀錄失敗', code: 'DB_ERROR' }, 500);
    }

    const summary = summariseMealRecords(
      (summaryRows as unknown as Record<string, unknown>[]).map((row): MealAmountRow => ({
        ordered: Boolean(row['ordered']),
        chargeable: Boolean(row['chargeable']),
        unitPrice: Number(row['unit_price']),
        settled: Boolean(row['invoice_item_id']),
      })),
    );

    const records = ((recordRows ?? []) as unknown as Record<string, unknown>[]).map((row) => ({
      studentId: row['student_id'] as string,
      studentName: (row['students'] as { name?: string } | null)?.name ?? '',
      mealDate: row['meal_date'] as string,
      recordId: row['id'] as string,
      ordered: row['ordered'] as boolean,
      chargeable: row['chargeable'] as boolean,
      unitPrice: Number(row['unit_price']),
      note: (row['note'] as string | null) ?? null,
      settled: Boolean(row['invoice_item_id']),
    }));

    // ── 區間模式：只回實際記錄 ────────────────────────────────
    if (rangeMode) {
      return c.json(
        {
          data: records.map((record) => ({
            ...record,
            classNames: [] as string[],
            mealDefault: false,
            onLeave: null,
          })),
          defaultUnitPrice,
          meta: { ...summary, page, pageSize },
        },
        200,
      );
    }

    // ── 單日模式：課表候選 + 既有記錄 ─────────────────────────
    //
    // ⚠️ 這裡**沒有濾停課**（`sessions.status = 'cancelled'`），所以停課班級的學生
    // 仍然會出現在那天的訂餐候選裡。
    //
    // **而那可能是對的** —— 停課那天仍然可能供餐（有些補習班照出）。
    // **但沒有人決定過**：這一行不是刻意保留，是**從來沒有被問過**。
    //
    // 這跟「停課只改一個欄位」那族的其他下游**形狀不同**，所以不要照它們修：
    // 那些是**自動寫入或自動計數**（掃碼寫出勤、扣堂數、請假連動），
    // 這裡是**給人挑的候選清單**，餐點出不出是行政按下去的。
    //
    // **觸發條件：使用者第一次問起「停課那天的訂餐」時。**
    // 那時候答案會由他給，不需要我們猜。（issue #568 掃描時查到，計畫席裁定
    // 記理由不開工單 —— 它不阻塞任何人。）
    //
    // 分校範圍（#2138）：候選只從範圍內分校的班來 —— 用班的分校而不是學生範圍，
    // 兩校都上的學生才不會帶出別校的班名（`classNames`）
    //
    // #2227（#1928 A#7）：「那天有課的班」放在 embed 的 `!inner` 裡、在 DB 端篩，不再先撈班 id
    // 再 `.in()` 回 enrollments —— 班一多就 414，而兩支的錯誤都沒看，候選靜默變空、回 200。
    // 在籍列可能破千（max_rows 1000），翻頁撈齊
    const enrollmentResult = await fetchAllPages((rangeFrom, rangeTo) => {
      let query = supabase
        .from('enrollments')
        .select(
          'id, student_id, students(name, meal_default), classes!inner(name, campus_id, sessions!inner(session_date, attendee_ids))',
        )
        .eq('org_id', orgId)
        .eq('status', 'active')
        .eq('classes.sessions.session_date', from);
      if (campusIds) query = query.in('classes.campus_id', campusIds);
      return query.order('id').range(rangeFrom, rangeTo);
    });
    if (enrollmentResult.error) {
      console.error('[meals] 讀取當天有課的在籍學生失敗:', enrollmentResult.error);
      return c.json({ error: '讀取訂餐候選失敗' }, 500);
    }

    const candidates = new Map<
      string,
      { studentId: string; studentName: string; mealDefault: boolean; classNames: string[] }
    >();

    {
      const enrollmentRows = enrollmentResult.rows;
      for (const row of (enrollmentRows ?? []) as unknown as Record<string, unknown>[]) {
        const studentId = row['student_id'] as string;
        const student = row['students'] as { name?: string; meal_default?: boolean } | null;
        const klass = row['classes'] as {
          name?: string;
          sessions?: Array<{ attendee_ids?: string[] | null }>;
        } | null;
        // 那天只有補課、他又不在名單上：不列（#3471）；同一天任何一堂有他就算
        if (klass?.sessions?.every((s) => !isOnAttendeeList(s.attendee_ids, studentId))) continue;
        const className = klass?.name ?? '';

        const existing = candidates.get(studentId);
        if (existing) {
          // 一天可能在兩個有課的班，但便當只有一份 —— 併進同一列的班級脈絡
          if (className && !existing.classNames.includes(className)) {
            existing.classNames.push(className);
          }
          continue;
        }

        candidates.set(studentId, {
          studentId,
          studentName: student?.name ?? '',
          mealDefault: Boolean(student?.meal_default),
          classNames: className ? [className] : [],
        });
      }
    }

    // #2924 A5：這天有餐記錄、但當天沒課的學生（行政另外幫他訂的）也要在名單上 —— 不然月總覽寫「勾了 4 份」、
    // 點進來只看到 1 份，那 3 筆改不了也取消不了。classNames 空陣列＝前端排在尾段「沒課但有訂」
    for (const record of records) {
      if (candidates.has(record.studentId)) continue;
      candidates.set(record.studentId, {
        studentId: record.studentId,
        studentName: record.studentName,
        mealDefault: false,
        classNames: [],
      });
    }

    // ME1：這天的假。一次撈全 org 當天有效的（一天通常幾十張，分頁撈齊防 max_rows），
    // 下面只對候選看 —— 候選已套過分校範圍，名單外的假不會出現在回應裡。不分段 `.in()` 候選（URL 414、subrequest 數）
    let onLeave: Set<string> | null = null;
    if (candidates.size > 0) {
      const { rows: leaveRows, error: leaveError } = await fetchAllPages((rangeFrom, rangeTo) =>
        supabase
          .from('leave_requests')
          .select(`id, student_id, ${LEAVE_WINDOW_COLUMNS}`)
          .eq('org_id', orgId)
          .lte('start_date', from)
          .gte('end_date', from)
          .order('id')
          .range(rangeFrom, rangeTo),
      );
      if (leaveError) {
        console.error(
          `[meals] 讀取當天請假失敗，onLeave 回 null：${String((leaveError as { message?: string }).message ?? leaveError)}`,
        );
      } else {
        onLeave = studentsOnLeave(leaveRows, from);
      }
    }

    const byStudent = new Map(records.map((record) => [record.studentId, record]));

    const roster = Array.from(candidates.values())
      .sort((a, b) => a.studentName.localeCompare(b.studentName, 'zh-Hant'))
      .map((candidate) => {
        const record = byStudent.get(candidate.studentId);
        return {
          ...candidate,
          mealDate: from,
          recordId: record?.recordId ?? null,
          ordered: record ? record.ordered : null,
          chargeable: record ? record.chargeable : null,
          unitPrice: record ? record.unitPrice : null,
          note: record?.note ?? null,
          settled: record?.settled ?? false,
          onLeave: onLeave ? onLeave.has(candidate.studentId) : null,
        };
      });

    return c.json({ data: roster, defaultUnitPrice, meta: { ...summary, page, pageSize } }, 200);
  },
);

// ============================================================
// POST /api/meals/batch —— 批次確認當日名單
//
// **已結算的記錄不動。** 結算後改「收不收費」會讓已開出的帳單金額對不上，要改得走
// 帳單作廢（item 刪除 → FK SET NULL 自動解除標記）或下期 adjustment（規則 2）。
// 這裡不是靜靜跳過 —— 被擋下來的會列在回應裡，行政要知道哪幾筆沒改到。
// ============================================================
app.openapi(
  createRoute({
    method: 'post',
    path: '/batch',
    tags: ['Meals'],
    summary: '批次寫入當日訂餐記錄',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({
              date: z.string().date(),
              rows: z
                .array(
                  z.object({
                    studentId: DbUuidSchema,
                    ordered: z.boolean(),
                    chargeable: z.boolean().optional(),
                    unitPrice: z.number().int().min(0).optional(),
                    note: z.string().nullable().optional(),
                  }),
                )
                .min(1)
                .max(300),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              updated: z.number(),
              /** 已結算、因此沒有被改動的學生 */
              lockedStudentIds: z.array(DbUuidSchema),
            }),
          },
        },
      },
      400: { description: '錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '學生不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { date, rows } = c.req.valid('json');
    const dateError = mealDateTooFarError(date, getCurrentTaipeiDateString());
    if (dateError) return c.json(dateError, 400);

    // 學生要屬於本 org —— upsert 的衝突鍵（student_id, meal_date）不含 org_id，
    // 別 org 的學生 id 會把對方那天的列整列覆寫，連已結算的也擋不住（c1，#966 B4）。
    // 整批拒絕而不是略過：部分成功會讓行政以為整批都存了。
    const foreign = await missingInOrg(
      supabase,
      'students',
      orgId,
      rows.map((row) => row.studentId),
    );
    if (foreign.length > 0) {
      return c.json({ error: '學生不存在', code: 'STUDENT_NOT_FOUND' }, 404);
    }

    // 分校範圍（#2138）：範圍外的學生跟不存在一樣，整批拒絕（同上：不部分成功）。
    // 只查這一批學生（依分校 embed 篩），不撈整個分校的名單
    const campusIds = scopeCampusIds(getCampusScope(c));
    if (campusIds) {
      const unique = [...new Set(rows.map((row) => row.studentId))];
      const inScope = new Set<string>();
      for (let i = 0; i < unique.length; i += ID_CHUNK) {
        const { data, error } = await supabase
          .from('students')
          .select('id, enrollments!inner(classes!inner(campus_id))')
          .eq('org_id', orgId)
          .in('id', unique.slice(i, i + ID_CHUNK))
          .in('enrollments.classes.campus_id', campusIds);
        if (error) return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
        for (const row of (data ?? []) as Array<{ id: string }>) inScope.add(row.id);
      }
      if (inScope.size < unique.length) {
        return c.json({ error: '學生不存在', code: 'STUDENT_NOT_FOUND' }, 404);
      }
    }

    const { data: org } = await supabase
      .from('organizations')
      .select('meal_default_price')
      .eq('id', orgId)
      .maybeSingle();
    const defaultPrice = Number(
      (org as { meal_default_price?: number } | null)?.meal_default_price ?? 0,
    );

    // 已結算的先撈出來，它們不參與這次寫入
    const { data: settledRows } = await supabase
      .from('meal_records')
      .select('student_id')
      .eq('org_id', orgId)
      .eq('meal_date', date)
      .not('invoice_item_id', 'is', null);

    const locked = new Set(
      (settledRows ?? []).map((row) => (row as Record<string, unknown>)['student_id'] as string),
    );

    const writable = rows.filter((row) => !locked.has(row.studentId));

    if (writable.length > 0) {
      const { error } = await supabase.from('meal_records').upsert(
        writable.map((row) => ({
          org_id: orgId,
          student_id: row.studentId,
          meal_date: date,
          ordered: row.ordered,
          chargeable: row.chargeable ?? true,
          unit_price: row.unitPrice ?? defaultPrice,
          note: row.note ?? null,
          created_by: userId,
        })),
        { onConflict: 'student_id,meal_date' },
      );

      if (error) {
        return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
      }

      // #901：這一支是 `meals.ts` 唯一的寫入端點，而它寫的是**金額鄰近**的資料
      // （`unit_price`、`chargeable`）—— 在這之前全檔零稽核。
      //
      // 記在 `writable.length > 0` 裡面是刻意的：已結算的列不參與寫入，
      // **零筆寫入時不該留下一筆說「改了」的稽核**。稽核要對得上實際發生的事，
      // 不是對得上「有人按了按鈕」。
      //
      // `resourceId` 留空：這是一批而不是一列，沒有單一的 id 指得出來；
      // 哪一天、動了幾筆寫在 `details` 裡（`resource_type` 的 CHECK 已含
      // `'meal_record'`，`action` 欄無 CHECK，所以零 migration）。
      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'meal_record',
          action: 'meal_record.batch_upsert',
          details: {
            date,
            updated: writable.length,
            lockedCount: rows.length - writable.length,
          },
        },
        waitUntilFrom(c),
      );
    }

    return c.json(
      {
        updated: writable.length,
        lockedStudentIds: rows
          .filter((row) => locked.has(row.studentId))
          .map((row) => row.studentId),
      },
      200,
    );
  },
);

export default app;
