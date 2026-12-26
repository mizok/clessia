import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as enrollmentsRoute from './enrollments';
import { buildEnrollmentLeaveAttendanceUpserts } from '../lib/enrollment-leave-sync';
import { checkEnrollmentAttendance, checkEnrollmentPreconditions } from './enrollments/validation';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { countEnrolledOn } from '../lib/session-roster';
import type { NewEnrollment } from '../lib/class-seats';

/**
 * 名額＋寫入走 pg 交易（#1726 Q9，`lib/class-seats.ts`）。SQL 語意（鎖、ON CONFLICT、org）在
 * `contract/class-seats.contract.ts` 對真 Postgres 驗；這裡替身掉，各組測試用 `seatLock.impl`
 * 接到自己的假資料上。
 */
interface SeatInput {
  orgId: string;
  classId: string;
  rows: NewEnrollment[];
}
const seatLock = vi.hoisted(() => ({
  impl: null as null | ((input: SeatInput) => Promise<unknown>),
}));
vi.mock('../lib/get-auth', () => ({ getAuth: () => ({ pool: {} }) }));
vi.mock('../lib/class-seats', () => ({
  enrollWithSeatLock: (_pool: unknown, input: SeatInput) =>
    seatLock.impl
      ? seatLock.impl(input)
      : Promise.resolve({ status: 'done', inserted: [] as unknown[] }),
}));

/** #2296：建立繳費單那條走 `lib/enrollment-first-invoice.ts`（真 SQL 在 contract 驗），這裡只看路由接線 */
const firstInvoice = vi.hoisted(() => ({
  calls: [] as Array<Record<string, unknown>>,
  outcome: null as null | Record<string, unknown>,
}));
/**
 * 批次／複製名單（12-07 ②）走 `batchEnrollWithFirstInvoices`（真 SQL 在 contract 驗）。替身預設接到
 * 各組的 `seatLock.impl` 假資料上（照它的名額／寫入語意，每個寫進去的人回一張 1000 元的單），
 * `batchInvoice.outcome` 給了就直接回它
 */
const batchInvoice = vi.hoisted(() => ({
  calls: [] as Array<Record<string, unknown>>,
  outcome: null as null | Record<string, unknown>,
}));
vi.mock('../lib/enrollment-first-invoice', () => ({
  directEnrollWithFirstInvoice: (_pool: unknown, input: Record<string, unknown>) => {
    firstInvoice.calls.push(input);
    return Promise.resolve(firstInvoice.outcome);
  },
  batchEnrollWithFirstInvoices: async (
    _pool: unknown,
    input: {
      orgId: string;
      userId: string;
      classId: string;
      studentIds: string[];
      billingMode: string;
      feeTemplateId: string;
      effectiveFrom: string;
    },
  ) => {
    batchInvoice.calls.push(input as unknown as Record<string, unknown>);
    if (batchInvoice.outcome) return batchInvoice.outcome;
    const ids = [...new Set(input.studentIds)];
    const r = (await (seatLock.impl
      ? seatLock.impl({
          orgId: input.orgId,
          classId: input.classId,
          rows: ids.map((studentId) => ({
            studentId,
            status: 'pending_payment' as const,
            effectiveFrom: input.effectiveFrom,
            billingMode: input.billingMode as 'monthly',
            feeTemplateId: input.feeTemplateId,
            createdBy: input.userId,
          })),
        })
      : Promise.resolve({ status: 'done', inserted: [] }))) as {
      status: string;
      inserted?: Array<{ id: string; studentId: string }>;
    };
    if (r.status !== 'done') return r;
    return {
      status: 'done',
      enrolled: (r.inserted ?? []).map((x, i) => ({
        studentId: x.studentId,
        enrollmentId: x.id,
        invoiceId: `inv-${i + 1}`,
        invoiceNo: `INV-${i + 1}`,
        amount: 1000,
        dueDate: '2026-11-04',
      })),
    };
  },
}));
/** 批次／複製名單必帶的方案（12-07 ②） */
const PLAN = { billingMode: 'monthly', feeTemplateId: '12121212-1212-4212-8212-121212121212' };

/**
 * 0 元單直接 active 時回補請假出勤（同收款轉正式）—— 包住真的實作，其他路由（batch／copy）照常跑假 DB，
 * 這裡只多記一筆「有沒有叫、帶什麼」
 */
const leaveSync = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock('../lib/enrollment-leave-sync', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/enrollment-leave-sync')>();
  return {
    ...real,
    syncLeaveAttendanceForEnrollment: (
      input: Parameters<typeof real.syncLeaveAttendanceForEnrollment>[0],
    ) => {
      leaveSync.calls.push(input as unknown as Record<string, unknown>);
      return real.syncLeaveAttendanceForEnrollment(input);
    },
  };
});

/** NewEnrollment → supabase insert 的 snake_case 形狀（替身寫進假資料、斷言寫入內容用） */
function seatRowPayload(input: SeatInput, r: NewEnrollment): Record<string, unknown> {
  return {
    org_id: input.orgId,
    class_id: input.classId,
    student_id: r.studentId,
    status: r.status,
    effective_from: r.effectiveFrom,
    effective_to: r.effectiveTo ?? null,
    billing_mode: r.billingMode ?? null,
    fee_template_id: r.feeTemplateId ?? null,
    agreed_amount: r.agreedAmount ?? null,
    adjustment_note: r.adjustmentNote ?? null,
    notes: r.notes ?? null,
    created_by: r.createdBy,
  };
}

interface FakeSupabaseDataSet {
  readonly classes?: unknown[];
  readonly enrollments?: unknown[];
  readonly schedules?: unknown[];
  readonly sessions?: unknown[];
  readonly attendance_records?: unknown[];
}

function createFakeSupabase(dataSet: FakeSupabaseDataSet) {
  return {
    from(table: keyof FakeSupabaseDataSet) {
      return createFakeQueryBuilder(table, dataSet);
    },
  };
}

function createFakeQueryBuilder(table: keyof FakeSupabaseDataSet, dataSet: FakeSupabaseDataSet) {
  const filters: Array<{ type: 'eq' | 'in' | 'neq'; column: string; value: unknown }> = [];
  let selectOptions: { count?: string; head?: boolean } | undefined;

  const builder = {
    select(_columns?: string, options?: { count?: string; head?: boolean }) {
      selectOptions = options;
      return builder;
    },
    eq(column: string, value: unknown) {
      filters.push({ type: 'eq', column, value });
      return builder;
    },
    in(column: string, value: unknown[]) {
      filters.push({ type: 'in', column, value });
      return builder;
    },
    neq(column: string, value: unknown) {
      filters.push({ type: 'neq', column, value });
      return builder;
    },
    async maybeSingle() {
      const rows = getFilteredRows(table, dataSet, filters);
      return { data: rows[0] ?? null, error: null };
    },
    then(
      onfulfilled?:
        | ((
            value: { data: unknown[]; error: null } | { data: null; error: null; count: number },
          ) => unknown)
        | null,
    ) {
      const rows = getFilteredRows(table, dataSet, filters);
      if (selectOptions?.head) {
        return Promise.resolve({ data: null, error: null, count: rows.length }).then(
          onfulfilled ?? undefined,
        );
      }
      return Promise.resolve({ data: rows, error: null }).then(onfulfilled ?? undefined);
    },
  };

  return builder;
}

function getFilteredRows(
  table: keyof FakeSupabaseDataSet,
  dataSet: FakeSupabaseDataSet,
  filters: Array<{ type: 'eq' | 'in' | 'neq'; column: string; value: unknown }>,
) {
  return (dataSet[table] ?? []).filter((row) =>
    filters.every((filter) => {
      const currentValue = (row as unknown as Record<string, unknown>)[filter.column];
      if (filter.type === 'eq') {
        return currentValue === filter.value;
      }
      if (filter.type === 'neq') {
        return currentValue !== filter.value;
      }
      return (filter.value as unknown[]).includes(currentValue);
    }),
  );
}

interface MockEnrollmentRow {
  id?: string;
  org_id: string;
  class_id: string;
  student_id: string;
  status: string;
  billing_mode?: string | null;
  fee_template_id?: string | null;
  agreed_amount?: string | number | null;
  adjustment_note?: string | null;
  effective_from: string;
  effective_to?: string | null;
  notes?: string | null;
  created_by?: string | null;
  created_at?: string;
  updated_at?: string;
  classes?: {
    name?: string;
    campus_id?: string | null;
    campuses?: { name?: string | null } | null;
    courses?: { id?: string; name?: string | null } | null;
    id?: string;
    schedules?: Array<{
      weekday: number;
      start_time: string;
      end_time: string;
      effective_to: string | null;
    }>;
  } | null;
  students?: {
    name?: string;
    school?: string;
    grade?: string;
  } | null;
  creator?: {
    name?: string | null;
  } | null;
}

interface MockClassRow {
  id: string;
  org_id: string;
  max_students: number | null;
}

interface MockScheduleRow {
  class_id: string;
  weekday: number;
  start_time: string;
  end_time: string;
  effective_to: string | null;
}

interface MockEnrollmentsRouteData {
  readonly classes?: MockClassRow[];
  readonly schedules?: MockScheduleRow[];
  readonly enrollments?: MockEnrollmentRow[];
  readonly duplicateOnInsert?: Set<string>;
  readonly permissions?: readonly string[];
}

function createEnrollmentsTestApp(data: MockEnrollmentsRouteData) {
  const app = new Hono();
  const supabase = createMockEnrollmentsSupabase(data);

  app.use('/api/enrollments/*', async (c, next) => {
    const context = c as unknown as { set: (key: string, value: unknown) => void };
    context.set('supabase', supabase);
    context.set('orgId', 'org-1');
    context.set('userId', 'user-1');
    // 主題不是分校範圍 —— 宣告成「不受分校限制」；不宣告會走進 getCampusScope 的缺席分支
    context.set('campusScope', null);
    context.set('permissions', data.permissions ?? []);
    await next();
  });

  app.route('/api/enrollments', enrollmentsRoute.default);
  return app;
}

/** #846：這個替身底下的 audit 寫入（`test-setup.ts` 的守衛要求 profiles/audit_logs 都在） */
const auditRowsForRoutes: Array<Record<string, unknown>> = [];

function createMockEnrollmentsSupabase(seed: MockEnrollmentsRouteData) {
  const state = {
    classes: [...(seed.classes ?? [])],
    schedules: [...(seed.schedules ?? [])],
    enrollments: [...(seed.enrollments ?? [])],
    nextId: 1,
    duplicateOnInsert: seed.duplicateOnInsert ?? new Set<string>(),
  };

  // 名額與寫入：照 lib/class-seats 的語意對這份假資料做
  seatLock.impl = async (input) => {
    const cls = state.classes.find((x) => x.id === input.classId && x.org_id === input.orgId);
    if (!cls) return { status: 'not-found' };
    const seated = state.enrollments.filter(
      (e) =>
        e.class_id === input.classId &&
        e.org_id === input.orgId &&
        ['active', 'pending_payment'].includes(String(e.status)),
    );
    const ids = [...new Set(input.rows.map((r) => r.studentId))];
    const adding = ids.length - seated.filter((e) => ids.includes(String(e.student_id))).length;
    if (cls.max_students !== null && seated.length + adding > cls.max_students) {
      return {
        status: 'over-quota',
        quota: cls.max_students,
        currentActive: seated.length,
        adding,
      };
    }
    const inserted: Array<{ id: string; studentId: string }> = [];
    for (const r of input.rows) {
      const { data } = await createEnrollmentsQueryForRoutes(state)
        .insert(seatRowPayload(input, r))
        .single();
      if (data) inserted.push({ id: String((data as { id: string }).id), studentId: r.studentId });
    }
    return { status: 'done', inserted };
  };

  return {
    from(table: string) {
      if (table === 'classes') {
        return createClassesQuery(state);
      }

      if (table === 'schedules') {
        return createSchedulesQuery(state);
      }

      if (table === 'enrollments') {
        return createEnrollmentsQueryForRoutes(state);
      }

      if (table === 'leave_requests') {
        return createLeaveRequestsQuery();
      }

      if (table === 'events') {
        return createEventsBackfillQuery();
      }

      if (table === 'attendance_records') {
        return createAttendanceUpsertQuery();
      }

      // #846：`logAudit` 走 `profiles` → `audit_logs`。**兩段都要在替身上存在** ——
      // 少了任何一段它會在自己的 try/catch 裡靜默失敗，而 `test-setup.ts` 的守衛
      // 會把那個靜默變成紅燈（它的訊息逐字告訴你要補什麼）。
      if (table === 'profiles') {
        return {
          select: () => ({
            eq: () => ({ maybeSingle: () => Promise.resolve({ data: null, error: null }) }),
          }),
        } as never;
      }

      if (table === 'audit_logs') {
        return {
          insert: (payload: Record<string, unknown>) => {
            auditRowsForRoutes.push(payload);
            return Promise.resolve({ error: null });
          },
        } as never;
      }

      throw new Error(`Unsupported table: ${table}`);
    },
  };
}

function createClassesQuery(state: { classes: MockClassRow[] }) {
  const filters: Array<{ column: string; value: unknown }> = [];

  const query = {
    select() {
      return query;
    },
    eq(column: string, value: unknown) {
      filters.push({ column, value });
      return query;
    },
    async maybeSingle() {
      const row =
        state.classes.find((item) =>
          filters.every(
            (filter) =>
              (item as unknown as Record<string, unknown>)[filter.column] === filter.value,
          ),
        ) ?? null;
      return { data: row, error: null };
    },
  };

  return query;
}

function createSchedulesQuery(state: { schedules: MockScheduleRow[] }) {
  const filters: Array<{ column: string; value: unknown }> = [];

  const query = {
    select() {
      return query;
    },
    eq(column: string, value: unknown) {
      filters.push({ column, value });
      return query;
    },
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?:
        | ((value: { data: MockScheduleRow[]; error: null }) => TResult1 | PromiseLike<TResult1>)
        | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ) {
      const rows = state.schedules.filter((item) =>
        filters.every(
          (filter) => (item as unknown as Record<string, unknown>)[filter.column] === filter.value,
        ),
      );
      return Promise.resolve({ data: rows, error: null }).then(onfulfilled, onrejected);
    },
  };

  return query;
}

function createEnrollmentsQueryForRoutes(state: {
  enrollments: MockEnrollmentRow[];
  nextId: number;
  duplicateOnInsert: Set<string>;
}) {
  const filters: Array<{
    type: 'eq' | 'in' | 'neq';
    column: string;
    value: unknown;
  }> = [];
  let insertPayload: Record<string, unknown> | null = null;
  let head = false;
  let countRequested = false;

  const query = {
    select(_columns?: string, options?: { count?: string; head?: boolean }) {
      head = options?.head === true;
      countRequested = options?.count === 'exact';
      return query;
    },
    eq(column: string, value: unknown) {
      filters.push({ type: 'eq', column, value });
      return query;
    },
    in(column: string, value: unknown[]) {
      filters.push({ type: 'in', column, value });
      return query;
    },
    neq(column: string, value: unknown) {
      filters.push({ type: 'neq', column, value });
      return query;
    },
    order() {
      return query;
    },
    range() {
      return query;
    },
    insert(payload: Record<string, unknown>) {
      insertPayload = payload;
      return query;
    },
    async single() {
      if (insertPayload) {
        const duplicateKey = `${insertPayload['class_id']}|${insertPayload['student_id']}`;
        if (state.duplicateOnInsert.has(duplicateKey)) {
          return {
            data: null,
            error: { code: '23505', message: 'duplicate key value violates unique constraint' },
          };
        }

        const newRow: MockEnrollmentRow = {
          id: `enrollment-${state.nextId++}`,
          org_id: String(insertPayload['org_id']),
          class_id: String(insertPayload['class_id']),
          student_id: String(insertPayload['student_id']),
          status: String(insertPayload['status']),
          billing_mode: (insertPayload['billing_mode'] as string | null | undefined) ?? null,
          fee_template_id: (insertPayload['fee_template_id'] as string | null | undefined) ?? null,
          agreed_amount:
            (insertPayload['agreed_amount'] as string | number | null | undefined) ?? null,
          adjustment_note: (insertPayload['adjustment_note'] as string | null | undefined) ?? null,
          effective_from: String(insertPayload['effective_from']),
          effective_to: (insertPayload['effective_to'] as string | null | undefined) ?? null,
          notes: (insertPayload['notes'] as string | null | undefined) ?? null,
          created_by: (insertPayload['created_by'] as string | null | undefined) ?? null,
          created_at: '2026-04-09T00:00:00.000Z',
          updated_at: '2026-04-09T00:00:00.000Z',
          classes: {
            name: '測試班級',
            campus_id: null,
            campuses: null,
            courses: { id: 'course-1', name: '測試課程' },
          },
          students: {
            name: '測試學生',
            school: '測試國中',
            grade: 'J1',
          },
          creator: null,
        };
        state.enrollments.push(newRow);
        insertPayload = null;
        return { data: newRow, error: null };
      }

      const rows = filterEnrollmentRows(state.enrollments, filters);
      return {
        data: rows[0] ?? null,
        error: rows[0] ? null : { message: 'not found' },
      };
    },
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?:
        | ((
            value:
              | { data: MockEnrollmentRow[]; error: null }
              | { data: null; error: null; count: number },
          ) => TResult1 | PromiseLike<TResult1>)
        | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ) {
      const rows = filterEnrollmentRows(state.enrollments, filters);

      if (head && countRequested) {
        return Promise.resolve({ data: null, error: null, count: rows.length }).then(
          onfulfilled,
          onrejected,
        );
      }

      return Promise.resolve({ data: rows, error: null }).then(onfulfilled, onrejected);
    },
  };

  return query;
}

function filterEnrollmentRows(
  rows: MockEnrollmentRow[],
  filters: Array<{ type: 'eq' | 'in' | 'neq'; column: string; value: unknown }>,
) {
  return rows.filter((row) =>
    filters.every((filter) => {
      const currentValue = (row as unknown as Record<string, unknown>)[filter.column];
      if (filter.type === 'eq') {
        return currentValue === filter.value;
      }
      if (filter.type === 'neq') {
        return currentValue !== filter.value;
      }
      return (filter.value as unknown[]).includes(currentValue);
    }),
  );
}

function createLeaveRequestsQuery() {
  const query = {
    select() {
      return query;
    },
    eq() {
      return query;
    },
    gte() {
      return query;
    },
    lte() {
      return query;
    },
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?:
        ((value: { data: never[]; error: null }) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ) {
      return Promise.resolve({ data: [], error: null }).then(onfulfilled, onrejected);
    },
  };

  return query;
}

function createEventsBackfillQuery() {
  const query = {
    select() {
      return query;
    },
    eq() {
      return query;
    },
    gte() {
      return query;
    },
    lte() {
      return query;
    },
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?:
        ((value: { data: never[]; error: null }) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ) {
      return Promise.resolve({ data: [], error: null }).then(onfulfilled, onrejected);
    },
  };

  return query;
}

function createAttendanceUpsertQuery() {
  return {
    upsert() {
      return Promise.resolve({ error: null });
    },
  };
}

describe('toEnrollmentResponse', () => {
  const toEnrollmentResponse = (enrollmentsRoute as Record<string, unknown>)[
    'toEnrollmentResponse'
  ] as ((row: Record<string, unknown>) => Record<string, unknown>) | undefined;

  const baseRow = {
    id: '00000000-0000-0000-0000-000000000001',
    org_id: '00000000-0000-0000-0000-000000000002',
    class_id: '00000000-0000-0000-0000-000000000003',
    student_id: '00000000-0000-0000-0000-000000000004',
    status: 'active',
    billing_mode: 'monthly',
    fee_template_id: '00000000-0000-0000-0000-0000000000ff',
    // numeric 從 postgrest 回來是字串 —— mapper 要轉成 number，不然前端算不了
    agreed_amount: '4500',
    adjustment_note: '舊生續讀，老闆同意折 500',
    effective_from: '2026-01-01',
    effective_to: null,
    notes: null,
    created_by: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    classes: {
      name: '英文班',
      courses: { id: '00000000-0000-0000-0000-000000000005', name: '英文' },
    },
    students: { name: '王小明' },
    creator: null,
  };

  it('maps attendances count to attendanceCount', () => {
    expect(toEnrollmentResponse).toBeTypeOf('function');

    const row = { ...baseRow, attendances: [{ count: 5 }] };
    const result = toEnrollmentResponse?.(row);
    expect(result?.['attendanceCount']).toBe(5);
  });

  it('defaults attendanceCount to 0 when attendances is empty', () => {
    expect(toEnrollmentResponse).toBeTypeOf('function');

    const row = { ...baseRow, attendances: [] };
    const result = toEnrollmentResponse?.(row);
    expect(result?.['attendanceCount']).toBe(0);
  });

  /**
   * 計費欄位（P1）。`agreed_amount` 是 numeric —— postgrest 回來是**字串**，
   * 不轉的話前端拿到 "4500" 做加總會變成字串串接。
   */
  it('把計費欄位帶出來，金額轉成 number', () => {
    const result = toEnrollmentResponse?.({ ...baseRow, attendances: [] });

    expect(result?.['billingMode']).toBe('monthly');
    expect(result?.['feeTemplateId']).toBe('00000000-0000-0000-0000-0000000000ff');
    expect(result?.['agreedAmount']).toBe(4500);
    expect(result?.['adjustmentNote']).toBe('舊生續讀，老闆同意折 500');
  });

  // 「還沒決定計費方式」是真實狀態 —— 四個欄位都可以是空的，不能因此炸掉或給預設值
  it('沒有計費資料時四個欄位都是 null', () => {
    const result = toEnrollmentResponse?.({
      ...baseRow,
      billing_mode: null,
      fee_template_id: null,
      agreed_amount: null,
      adjustment_note: null,
      attendances: [],
    });

    expect(result?.['billingMode']).toBeNull();
    expect(result?.['feeTemplateId']).toBeNull();
    expect(result?.['agreedAmount']).toBeNull();
    expect(result?.['adjustmentNote']).toBeNull();
  });
});

describe('POST /api/enrollments/batch result mapping', () => {
  it('returns already_exists when supabase returns error code 23505', () => {
    const supabaseError = {
      code: '23505',
      message: 'duplicate key value violates unique constraint',
    };
    const resultStatus = supabaseError.code === '23505' ? 'already_exists' : 'error';
    expect(resultStatus).toBe('already_exists');
  });

  it('returns enrolled when supabase insert succeeds', () => {
    const supabaseData = { id: 'enroll-uuid-1' };
    const supabaseError = null;
    const resultStatus = supabaseError === null ? 'enrolled' : 'error';
    expect(resultStatus).toBe('enrolled');
    expect(supabaseData.id).toBe('enroll-uuid-1');
  });

  it('returns error for non-unique errors', () => {
    const supabaseError = { code: '23503', message: 'foreign key violation' };
    const resultStatus = supabaseError.code === '23505' ? 'already_exists' : 'error';
    expect(resultStatus).toBe('error');
  });
});

describe('checkEnrollmentPreconditions', () => {
  const orgId = 'org-1';
  const classId = 'class-1';

  it('returns schedule conflicts when an active enrollment overlaps target schedules', async () => {
    const supabase = createFakeSupabase({
      classes: [{ id: classId, org_id: orgId, max_students: null }],
      schedules: [
        {
          class_id: classId,
          weekday: 3,
          start_time: '18:00:00',
          end_time: '20:00:00',
          effective_from: '2026-01-01',
          effective_to: null,
        },
      ],
      enrollments: [
        {
          org_id: orgId,
          class_id: 'class-2',
          student_id: 'student-1',
          status: 'active',
          effective_from: '2026-04-01',
          effective_to: null,
          classes: {
            id: 'class-2',
            name: 'B 班',
            courses: { name: '英文' },
            schedules: [
              {
                weekday: 3,
                start_time: '19:00:00',
                end_time: '21:00:00',
                effective_from: '2026-01-01',
                effective_to: null,
              },
            ],
          },
        },
      ],
    });

    const result = await checkEnrollmentPreconditions({
      scope: null,
      supabase: supabase as never,
      orgId,
      classId,
      studentIds: ['student-1'],
      effectiveFrom: '2026-04-09',
      effectiveTo: null,
    });

    expect(result.error).toBeNull();
    expect(result.conflicts).toEqual([
      {
        studentId: 'student-1',
        conflictingClassId: 'class-2',
        conflictingClassName: 'B 班',
        conflictingCourseName: '英文',
        weekday: 3,
        startTime: '19:00:00',
        endTime: '21:00:00',
      },
    ]);
  });

  it('skips schedule conflicts when enrollment effective dates do not overlap', async () => {
    const supabase = createFakeSupabase({
      classes: [{ id: classId, org_id: orgId, max_students: null }],
      schedules: [
        {
          class_id: classId,
          weekday: 3,
          start_time: '18:00:00',
          end_time: '20:00:00',
          effective_from: '2026-01-01',
          effective_to: null,
        },
      ],
      enrollments: [
        {
          org_id: orgId,
          class_id: 'class-2',
          student_id: 'student-1',
          status: 'active',
          effective_from: '2026-04-01',
          effective_to: '2026-04-08',
          classes: {
            id: 'class-2',
            name: 'B 班',
            courses: { name: '英文' },
            schedules: [
              {
                weekday: 3,
                start_time: '19:00:00',
                end_time: '21:00:00',
                effective_from: '2026-01-01',
                effective_to: null,
              },
            ],
          },
        },
      ],
    });

    const result = await checkEnrollmentPreconditions({
      scope: null,
      supabase: supabase as never,
      orgId,
      classId,
      studentIds: ['student-1'],
      effectiveFrom: '2026-04-09',
      effectiveTo: null,
    });

    expect(result.error).toBeNull();
    expect(result.conflicts).toEqual([]);
  });

  /** #1100 #22：時段有生效期間；只有同時在籍期間裡兩個時段都有效、而且彼此有交集才算撞 */
  describe('時段生效期間（#1100 #22）', () => {
    const run = async (
      target: { effective_from: string; effective_to: string | null },
      existing: Array<{ start_time: string; effective_from: string; effective_to: string | null }>,
    ) => {
      const supabase = createFakeSupabase({
        classes: [{ id: classId, org_id: orgId, max_students: null }],
        schedules: [
          {
            class_id: classId,
            weekday: 3,
            start_time: '18:00:00',
            end_time: '20:00:00',
            ...target,
          },
        ],
        enrollments: [
          {
            org_id: orgId,
            class_id: 'class-2',
            student_id: 'student-1',
            status: 'active',
            effective_from: '2026-04-01',
            effective_to: null,
            classes: {
              id: 'class-2',
              name: 'B 班',
              courses: { name: '英文' },
              schedules: existing.map((e) => ({ weekday: 3, end_time: '21:00:00', ...e })),
            },
          },
        ],
      });
      return checkEnrollmentPreconditions({
        scope: null,
        supabase: supabase as never,
        orgId,
        classId,
        studentIds: ['student-1'],
        effectiveFrom: '2026-04-09',
        effectiveTo: '2026-06-30',
      });
    };

    it('目標班的時段 7/1 才生效，報名只到 6/30 → 不撞', async () => {
      const r = await run({ effective_from: '2026-07-01', effective_to: null }, [
        { start_time: '19:00:00', effective_from: '2026-01-01', effective_to: null },
      ]);
      expect(r.conflicts).toEqual([]);
    });

    it('既有班 19:00 那段 4/8 就換掉了（新段改 20:30），報名從 4/9 起 → 不撞', async () => {
      const r = await run({ effective_from: '2026-01-01', effective_to: null }, [
        { start_time: '19:00:00', effective_from: '2026-01-01', effective_to: '2026-04-08' },
        { start_time: '20:30:00', effective_from: '2026-04-09', effective_to: null },
      ]);
      expect(r.conflicts).toEqual([]);
    });

    it('既有時段只到 4/30、目標時段 5/1 起：都在同時在籍期間裡，但彼此錯開 → 不撞', async () => {
      const r = await run({ effective_from: '2026-05-01', effective_to: null }, [
        { start_time: '19:00:00', effective_from: '2026-01-01', effective_to: '2026-04-30' },
      ]);
      expect(r.conflicts).toEqual([]);
    });

    it('目標時段 5/1 起、既有時段到 5/15 止 → 5/1–5/15 同時有效，撞', async () => {
      const r = await run({ effective_from: '2026-05-01', effective_to: null }, [
        { start_time: '19:00:00', effective_from: '2026-01-01', effective_to: '2026-05-15' },
      ]);
      expect(r.conflicts.map((c) => c.startTime)).toEqual(['19:00:00']);
    });
  });
});

// 單筆的額滿／已在班改由開帳交易回（見下一個 describe 的 outcome 表）；這裡只剩衝堂那段（交易之前）
describe('POST /api/enrollments route integration', () => {
  const classId = '11111111-1111-4111-8111-111111111111';
  const conflictingClassId = '22222222-2222-4222-8222-222222222222';
  const studentId = '33333333-3333-4333-8333-333333333333';
  const createdId = '44444444-4444-4444-8444-444444444444';
  // 報名一律開單：計費模式、費用方案、firstInvoice 必帶
  const billing = {
    billingMode: 'monthly',
    feeTemplateId: '66666666-6666-4666-8666-666666666666',
    firstInvoice: {},
  };
  beforeEach(() => {
    firstInvoice.calls.length = 0;
    firstInvoice.outcome = {
      status: 'done',
      enrollmentId: createdId,
      enrollmentStatus: 'pending_payment',
      invoiceId: 'inv-1',
      invoiceNo: null,
      amount: 1000,
      dueDate: '2026-11-04',
    };
  });

  it('returns 409 with warnings when single enrollment hits schedule conflict', async () => {
    const app = createEnrollmentsTestApp({
      classes: [{ id: classId, org_id: 'org-1', max_students: null }],
      schedules: [
        {
          class_id: classId,
          weekday: 3,
          start_time: '18:00:00',
          end_time: '20:00:00',
          effective_to: null,
        },
      ],
      enrollments: [
        {
          org_id: 'org-1',
          class_id: conflictingClassId,
          student_id: studentId,
          status: 'active',
          effective_from: '2026-04-01',
          effective_to: null,
          classes: {
            id: conflictingClassId,
            name: '衝突班級',
            courses: { name: '英文' },
            schedules: [
              {
                weekday: 3,
                start_time: '19:00:00',
                end_time: '21:00:00',
                effective_to: null,
              },
            ],
          },
        },
      ],
    });

    const response = await app.request('/api/enrollments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ classId, studentId, ...billing }),
    });
    const payload = (await response.json()) as {
      code: string;
      warnings: Array<{ conflictingClassId: string; weekday: number }>;
    };

    expect(response.status).toBe(409);
    expect(payload.code).toBe('SCHEDULE_CONFLICT');
    expect(payload.warnings).toEqual([
      expect.objectContaining({
        conflictingClassId,
        weekday: 3,
      }),
    ]);
  });

  it('returns 201 when skipConflictCheck is true for single enrollment', async () => {
    const app = createEnrollmentsTestApp({
      classes: [{ id: classId, org_id: 'org-1', max_students: null }],
      schedules: [
        {
          class_id: classId,
          weekday: 3,
          start_time: '18:00:00',
          end_time: '20:00:00',
          effective_to: null,
        },
      ],
      enrollments: [
        // 建完重讀回應的那一列（真的寫入在 contract 驗）
        {
          id: createdId,
          org_id: 'org-1',
          class_id: classId,
          student_id: studentId,
          status: 'pending_payment',
          effective_from: '2026-04-01',
        },
        {
          org_id: 'org-1',
          class_id: conflictingClassId,
          student_id: studentId,
          status: 'active',
          effective_from: '2026-04-01',
          effective_to: null,
          classes: {
            id: conflictingClassId,
            name: '衝突班級',
            courses: { name: '英文' },
            schedules: [
              {
                weekday: 3,
                start_time: '19:00:00',
                end_time: '21:00:00',
                effective_to: null,
              },
            ],
          },
        },
      ],
    });

    const response = await app.request('/api/enrollments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        classId,
        studentId,
        skipConflictCheck: true,
        ...billing,
      }),
    });
    const payload = (await response.json()) as { data: { classId: string; studentId: string } };

    expect(response.status).toBe(201);
    expect(payload.data).toMatchObject({
      classId,
      studentId,
    });
  });
});

describe('POST /api/enrollments 的 firstInvoice（#2296 SD9 建立繳費單）', () => {
  const classId = '11111111-1111-4111-8111-111111111111';
  const studentId = '33333333-3333-4333-8333-333333333333';
  const feeTemplateId = '66666666-6666-4666-8666-666666666666';
  const enrollmentId = '77777777-7777-4777-8777-777777777777';
  const today = getCurrentTaipeiDateString();
  const body = {
    classId,
    studentId,
    billingMode: 'monthly',
    feeTemplateId,
    effectiveFrom: '2026-10-22',
    firstInvoice: {},
  };

  function appWith(permissions: readonly string[] = ['manage_finance']) {
    return createEnrollmentsTestApp({
      classes: [{ id: classId, org_id: 'org-1', max_students: null }],
      // 路由建完會重讀這一列回應；替身裡先放好（真的寫入在 contract 驗）
      enrollments: [
        {
          id: enrollmentId,
          org_id: 'org-1',
          class_id: classId,
          student_id: studentId,
          status: 'pending_payment',
          effective_from: '2026-10-22',
        },
      ],
      permissions,
    });
  }
  const post = (app: ReturnType<typeof appWith>, b: Record<string, unknown>) =>
    app.request('/api/enrollments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(b),
    });

  beforeEach(() => {
    firstInvoice.calls.length = 0;
    firstInvoice.outcome = {
      status: 'done',
      enrollmentId,
      enrollmentStatus: 'pending_payment',
      invoiceId: 'inv-1',
      invoiceNo: 'INV-001',
      amount: 1000,
      dueDate: '2026-11-04',
    };
    seatLock.impl = null;
  });

  it('改首期金額＋有財務權限：走共用交易，帶生效迄、台北今天當開帳日、分校範圍；回應帶 invoice', async () => {
    const res = await post(appWith(), {
      ...body,
      effectiveTo: '2026-12-31',
      notes: '週三要早退',
      firstInvoice: { amount: 900, amountNote: '老生' },
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      data: { id: enrollmentId },
      invoice: { id: 'inv-1', invoiceNo: 'INV-001', amount: 1000, dueDate: '2026-11-04' },
    });
    expect(firstInvoice.calls).toEqual([
      expect.objectContaining({
        orgId: 'org-1',
        userId: 'user-1',
        studentId,
        classId,
        scope: null,
        billingMode: 'monthly',
        feeTemplateId,
        effectiveFrom: '2026-10-22',
        effectiveTo: '2026-12-31',
        amount: 900,
        amountNote: '老生',
        issuedAt: today,
        dueDate: null,
        sessionCount: null,
        notes: '週三要早退',
      }),
    ]);
  });

  // 報名一律開單（擁有者 12-07）：開第一張單跟著 manage_students 走；議價／免費／改首期金額才要
  // manage_finance —— 要比對方案金額，判斷在交易裡（契約驗），這裡守「權限有傳進去、結果對成 403」
  it('交易拿到 canSetPrice：有財務權限 true、沒有 false（沒有也照樣報名開單 201）', async () => {
    expect((await post(appWith([]), body)).status).toBe(201);
    expect((await post(appWith(['manage_finance']), body)).status).toBe(201);
    expect(firstInvoice.calls.map((c) => c['canSetPrice'])).toEqual([false, true]);
  });

  it('交易回 finance-required → 403 FINANCE_REQUIRED', async () => {
    firstInvoice.outcome = { status: 'finance-required' };
    const res = await post(appWith([]), { ...body, agreedAmount: 0, adjustmentNote: '免' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: '議價、免費或改第一張帳單金額需要財務權限',
      code: 'FINANCE_REQUIRED',
    });
  });

  it('交易回 amount-note-required → 400，講「第一張帳單金額跟試算不同」並帶回試算值', async () => {
    firstInvoice.outcome = { status: 'amount-note-required', suggested: 1000 };
    const res = await post(appWith(), body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: '第一張帳單金額跟試算不同，要寫原因',
      code: 'AMOUNT_NOTE_REQUIRED',
      details: { suggested: 1000 },
    });
  });

  it('0 元單：交易回報名 active → 201，回應的 invoice 金額 0', async () => {
    firstInvoice.outcome = { ...firstInvoice.outcome, enrollmentStatus: 'active', amount: 0 };
    const res = await post(appWith([]), { ...body, agreedAmount: 0, adjustmentNote: '老闆親戚' });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ invoice: { amount: 0 } });
    expect(firstInvoice.calls[0]).toMatchObject({ agreedAmount: 0, adjustmentNote: '老闆親戚' });
  });

  // 0 元單直接正式（同收款轉正式）→ 回補已請整天假的出勤；待繳費的等收款那條再補，這裡不叫
  it('0 元單 active → 回補請假出勤（帶學生、班、生效起迄、經手人）；待繳費不叫', async () => {
    leaveSync.calls.length = 0;
    await post(appWith([]), body);
    expect(leaveSync.calls).toHaveLength(0);

    firstInvoice.outcome = { ...firstInvoice.outcome, enrollmentStatus: 'active', amount: 0 };
    const res = await post(appWith([]), {
      ...body,
      effectiveTo: '2026-12-31',
      agreedAmount: 0,
      adjustmentNote: '老闆親戚',
    });
    expect(res.status).toBe(201);
    expect(leaveSync.calls).toHaveLength(1);
    expect(leaveSync.calls[0]).toMatchObject({
      orgId: 'org-1',
      studentId: body['studentId'],
      classId: body['classId'],
      effectiveFrom: body['effectiveFrom'],
      effectiveTo: '2026-12-31',
      recordedBy: expect.any(String),
    });
  });

  it.each([
    ['沒有 firstInvoice（「不建立繳費單」拿掉了）', { ...body, firstInvoice: undefined }],
    ['缺計費模式', { ...body, billingMode: undefined }],
    ['缺費用方案', { ...body, feeTemplateId: undefined }],
    ['堂數制缺堂數', { ...body, billingMode: 'session_pack' }],
  ])('%s → 400，不進交易', async (_, b) => {
    const res = await post(appWith(), b);
    expect(res.status).toBe(400);
    expect(firstInvoice.calls).toHaveLength(0);
  });

  it('繳費期限早於開帳日 → 400 DUE_BEFORE_ISSUE', async () => {
    const res = await post(appWith(), { ...body, firstInvoice: { dueDate: '2000-01-01' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'DUE_BEFORE_ISSUE' });
  });

  it.each([
    [{ status: 'not-found' }, 404, 'CLASS_NOT_FOUND'],
    [{ status: 'over-quota', quota: 1, currentActive: 1 }, 400, 'OVER_QUOTA'],
    [{ status: 'already-enrolled' }, 409, 'ALREADY_ENROLLED'],
    [{ status: 'no-billing-period' }, 409, 'NO_BILLING_PERIOD'],
    [{ status: 'invalid-fee-template' }, 400, 'INVALID_FEE_TEMPLATE'],
    [{ status: 'amount-note-required', suggested: 1000 }, 400, 'AMOUNT_NOTE_REQUIRED'],
    [{ status: 'zero-amount-note-required' }, 400, 'ZERO_AMOUNT_NOTE_REQUIRED'],
  ])('交易回 %o → %i %s', async (outcome, status, code) => {
    firstInvoice.outcome = outcome;
    const res = await post(appWith(), body);
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ code });
  });
});

describe('POST /api/enrollments/batch route integration', () => {
  const classId = '66666666-6666-4666-8666-666666666666';
  const conflictingClassId = '77777777-7777-4777-8777-777777777777';
  const studentId = '88888888-8888-4888-8888-888888888888';
  const secondStudentId = '99999999-9999-4999-8999-999999999999';

  it('returns 409 with warnings when batch enrollment hits schedule conflicts', async () => {
    const app = createEnrollmentsTestApp({
      classes: [{ id: classId, org_id: 'org-1', max_students: null }],
      schedules: [
        {
          class_id: classId,
          weekday: 3,
          start_time: '18:00:00',
          end_time: '20:00:00',
          effective_to: null,
        },
      ],
      enrollments: [
        {
          org_id: 'org-1',
          class_id: conflictingClassId,
          student_id: studentId,
          status: 'active',
          effective_from: '2026-04-01',
          effective_to: null,
          classes: {
            id: conflictingClassId,
            name: '衝突班級',
            courses: { name: '英文' },
            schedules: [
              {
                weekday: 3,
                start_time: '19:00:00',
                end_time: '21:00:00',
                effective_to: null,
              },
            ],
          },
        },
      ],
    });

    const response = await app.request('/api/enrollments/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ classId, studentIds: [studentId, secondStudentId], ...PLAN }),
    });
    const payload = (await response.json()) as {
      code: string;
      warnings: Array<{ studentId: string }>;
    };

    expect(response.status).toBe(409);
    expect(payload.code).toBe('SCHEDULE_CONFLICT');
    expect(payload.warnings).toEqual([expect.objectContaining({ studentId })]);
  });

  it('returns 200 and inserts when batch skipConflictCheck is true', async () => {
    const app = createEnrollmentsTestApp({
      classes: [{ id: classId, org_id: 'org-1', max_students: null }],
      schedules: [
        {
          class_id: classId,
          weekday: 3,
          start_time: '18:00:00',
          end_time: '20:00:00',
          effective_to: null,
        },
      ],
      enrollments: [
        {
          org_id: 'org-1',
          class_id: conflictingClassId,
          student_id: studentId,
          status: 'active',
          effective_from: '2026-04-01',
          effective_to: null,
          classes: {
            id: conflictingClassId,
            name: '衝突班級',
            courses: { name: '英文' },
            schedules: [
              {
                weekday: 3,
                start_time: '19:00:00',
                end_time: '21:00:00',
                effective_to: null,
              },
            ],
          },
        },
      ],
    });

    const response = await app.request('/api/enrollments/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        classId,
        studentIds: [studentId, secondStudentId],
        skipConflictCheck: true,
        ...PLAN,
      }),
    });
    const payload = (await response.json()) as {
      results: Array<{ studentId: string; status: string }>;
      warnings?: Array<{ studentId: string }>;
    };

    expect(response.status).toBe(200);
    expect(payload.results).toEqual([
      expect.objectContaining({ studentId, status: 'enrolled' }),
      expect.objectContaining({ studentId: secondStudentId, status: 'enrolled' }),
    ]);
    expect(payload.warnings).toEqual([expect.objectContaining({ studentId })]);
  });

  // effective_from 是課堂名單的閘門（attendance.ts 用它決定學生出不出現在點名表）。
  // 上線時把跑了五週的班級名單灌進來，寫死今天會讓前五週的名單是空的、補點名補不了。
  it('honours effectiveFrom so a roster can be backfilled to the term start', async () => {
    const app = createEnrollmentsTestApp({
      classes: [{ id: classId, org_id: 'org-1', max_students: null }],
    });

    await app.request('/api/enrollments/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        classId,
        studentIds: [studentId],
        effectiveFrom: '2026-06-01',
        ...PLAN,
      }),
    });

    const listed = await app.request(`/api/enrollments?classId=${classId}`);
    const payload = (await listed.json()) as { data: Array<{ effectiveFrom: string }> };

    expect(payload.data[0].effectiveFrom).toBe('2026-06-01');
  });

  // 「人數已達上限」沒有數字的話，使用者不知道要刪幾個人或把上限調到多少
  it('reports the quota numbers so the message can say how many are over', async () => {
    const app = createEnrollmentsTestApp({
      classes: [{ id: classId, org_id: 'org-1', max_students: 1 }],
      enrollments: [
        {
          org_id: 'org-1',
          class_id: classId,
          student_id: '55555555-5555-4555-8555-555555555555',
          status: 'active',
          effective_from: '2026-04-01',
        },
      ],
    });

    const response = await app.request('/api/enrollments/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ classId, studentIds: [studentId, secondStudentId], ...PLAN }),
    });
    const payload = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(payload).toMatchObject({
      code: 'OVER_QUOTA',
      quota: 1,
      currentActive: 1,
      adding: 2,
    });
  });

  it('defaults effectiveFrom to today when omitted', async () => {
    const app = createEnrollmentsTestApp({
      classes: [{ id: classId, org_id: 'org-1', max_students: null }],
    });

    await app.request('/api/enrollments/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ classId, studentIds: [studentId], ...PLAN }),
    });

    const listed = await app.request(`/api/enrollments?classId=${classId}`);
    const payload = (await listed.json()) as { data: Array<{ effectiveFrom: string }> };

    // 斷言用 getCurrentTaipeiDateString()，不是 new Date().toISOString().slice(0,10)
    // ——用同一個 UTC 算法當測試的裁判，只會讓兩邊一起錯而測試永遠綠燈。
    // 這正是這條測試在時區第二批之前的樣子（見 PR 說明）。
    expect(payload.data[0].effectiveFrom).toBe(getCurrentTaipeiDateString());
  });

  /**
   * 時區第二批（#402 同一族）：`effectiveFrom` 的預設值原本用
   * `new Date().toISOString().slice(0, 10)`（UTC）算「今天」，在台北時間
   * 00:00–08:00 之間會算成前一天。
   *
   * **這一處的嚴重度比「欄位差一天」更高**：`effective_from` 是
   * `countEnrolledOn` 判斷在籍範圍的邊界（`parent-class-logs-read.md` 用它
   * 擋轉班過度曝光——孩子看不到他加入之前那個班寫的日誌）。算錯一天不是
   * 欄位差一天，是**授權範圍差一天**：如果 `effectiveFrom` 被錯算成前一天，
   * `countEnrolledOn` 會判定孩子在他實際加入之前那一天就已經在籍，讓他看到
   * 加入前一天的教務日誌。
   *
   * 這裡直接把系統時間設在「UTC 還是前一天、台北已經跨到隔天凌晨」的那個
   * 瞬間（照 taipei-date.spec.ts 與 #368 的形狀），驗證兩件事：
   * 1. 寫進去的 `effective_from` 是台北的今天，不是 UTC 的前一天
   * 2. 用錯的（UTC）日期算 `countEnrolledOn` 確實會產生過度曝光——證明這不是
   *    假設，是真的會發生的授權後果
   */
  describe('台北凌晨那個窗 —— effectiveFrom 算錯一天會變成授權範圍差一天', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('寫進去的 effectiveFrom 是台北的今天，不是 UTC 的前一天', async () => {
      // 台北 2026-09-06T01:00:00+08:00 = UTC 2026-09-05T17:00:00Z，#402 出事的那個窗
      vi.setSystemTime(new Date('2026-09-05T17:00:00Z'));

      const app = createEnrollmentsTestApp({
        classes: [{ id: classId, org_id: 'org-1', max_students: null }],
      });

      await app.request('/api/enrollments/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ classId, studentIds: [studentId], ...PLAN }),
      });

      const listed = await app.request(`/api/enrollments?classId=${classId}`);
      const payload = (await listed.json()) as { data: Array<{ effectiveFrom: string }> };

      expect(payload.data[0].effectiveFrom).toBe('2026-09-06');
      // 對照組：naive 的 UTC 算法在這個時刻會算成前一天，這正是根因形狀
      expect(new Date().toISOString().slice(0, 10)).toBe('2026-09-05');
    });

    it('證明後果：用錯算的 effectiveFrom 餵給 countEnrolledOn，孩子會被判定加入前一天就在籍', () => {
      // 這裡不打路由，直接用 countEnrolledOn（跟 parent/class-logs.ts 擋轉班
      // 過度曝光同一支）驗證後果本身，不是猜測
      const wrongEffectiveFrom = '2026-09-05'; // UTC 算出來的（錯）
      const correctEffectiveFrom = '2026-09-06'; // 台北算出來的（對）—— 孩子實際加入的那天

      const dayBeforeJoining = '2026-09-05';

      const enrollmentWithWrongDate = [
        {
          classId: 'class-1',
          effectiveFrom: wrongEffectiveFrom,
          effectiveTo: null,
          status: 'active',
          statusChangedAt: null,
        },
      ];
      const enrollmentWithCorrectDate = [
        {
          classId: 'class-1',
          effectiveFrom: correctEffectiveFrom,
          effectiveTo: null,
          status: 'active',
          statusChangedAt: null,
        },
      ];

      // 錯的日期會讓孩子「看起來」在他加入前一天就已經在籍 —— 過度曝光
      expect(countEnrolledOn(enrollmentWithWrongDate, 'class-1', dayBeforeJoining)).toBeGreaterThan(
        0,
      );
      // 對的日期正確地把加入前一天排除在在籍範圍之外
      expect(countEnrolledOn(enrollmentWithCorrectDate, 'class-1', dayBeforeJoining)).toBe(0);
    });
  });
});

describe('DELETE enrollment attendance gate logic', () => {
  it('allows hard delete when attendanceCount is 0', () => {
    const attendanceCount = 0;
    const canDelete = attendanceCount === 0;
    expect(canDelete).toBe(true);
  });

  it('blocks delete and returns 409 when attendanceCount > 0', () => {
    const attendanceCount: number = 3;
    const canDelete = attendanceCount === 0;
    expect(canDelete).toBe(false);
    const errorCode = 'has_attendance';
    expect(errorCode).toBe('has_attendance');
  });

  it('blocks delete even when status is suspended but has attendance', () => {
    const status = 'suspended';
    const attendanceCount: number = 1;
    const canDelete = attendanceCount === 0;
    expect(canDelete).toBe(false);
    expect(status).toBe('suspended');
  });
});

describe('copy-from-class helper logic', () => {
  const buildCopyFromClassPlan = (enrollmentsRoute as Record<string, unknown>)[
    'buildCopyFromClassPlan'
  ] as
    | ((
        sourceEnrollments: Array<{ student_id: string }>,
        targetActiveEnrollments: Array<{ student_id: string }>,
      ) => {
        sourceStudentIds: string[];
        toInsertStudentIds: string[];
        skipped: number;
      })
    | undefined;

  it('dedupes source rows and skips students already in target active set', () => {
    expect(buildCopyFromClassPlan).toBeTypeOf('function');

    const plan = buildCopyFromClassPlan?.(
      [
        { student_id: 'student-1' },
        { student_id: 'student-1' },
        { student_id: 'student-2' },
        { student_id: 'student-3' },
      ],
      [{ student_id: 'student-2' }, { student_id: 'student-9' }],
    );

    expect(plan).toEqual({
      sourceStudentIds: ['student-1', 'student-2', 'student-3'],
      toInsertStudentIds: ['student-1', 'student-3'],
      skipped: 1,
    });
  });

  it('returns zero skipped when target class has no active enrollments', () => {
    expect(buildCopyFromClassPlan).toBeTypeOf('function');

    const plan = buildCopyFromClassPlan?.(
      [{ student_id: 'student-1' }, { student_id: 'student-2' }],
      [],
    );

    expect(plan).toEqual({
      sourceStudentIds: ['student-1', 'student-2'],
      toInsertStudentIds: ['student-1', 'student-2'],
      skipped: 0,
    });
  });
});

describe('leave backfill helper logic', () => {
  // #1114 裁定 3：綁定堂次的假綁的是具體那幾堂，新報名的班的堂不在假單意圖內
  it('綁定堂次的假不回補到新報名的班；整天型照舊回補', () => {
    const rows = buildEnrollmentLeaveAttendanceUpserts({
      orgId: 'org-1',
      studentId: 'student-1',
      recordedBy: 'user-1',
      events: [
        { id: 'event-1', event_date: '2026-04-02', sessions: { status: 'scheduled' } },
        { id: 'event-2', event_date: '2026-04-10', sessions: { status: 'scheduled' } },
      ],
      leaves: [
        {
          start_date: '2026-04-01',
          end_date: '2026-04-03',
          leave_request_sessions: [{ session_id: 'other-class-session' }],
        },
        { start_date: '2026-04-10', end_date: '2026-04-10', leave_request_sessions: [] },
      ],
    });

    expect(rows?.map((row) => row.event_id)).toEqual(['event-2']);
  });

  it('停課的課堂不回填 on_leave（#568）', () => {
    expect(buildEnrollmentLeaveAttendanceUpserts).toBeTypeOf('function');

    const rows = buildEnrollmentLeaveAttendanceUpserts({
      orgId: 'org-1',
      studentId: 'student-1',
      recordedBy: 'user-1',
      events: [
        { id: 'event-1', event_date: '2026-04-02', sessions: { status: 'cancelled' } },
        { id: 'event-2', event_date: '2026-04-03', sessions: { status: 'scheduled' } },
      ],
      leaves: [{ start_date: '2026-04-01', end_date: '2026-04-16' }],
    });

    expect(rows?.map((row) => row.event_id)).toEqual(['event-2']);
  });

  it('停課的課堂以陣列形狀回來時也要排除（PostgREST 實際回的就是陣列）', () => {
    const rows = buildEnrollmentLeaveAttendanceUpserts({
      orgId: 'org-1',
      studentId: 'student-1',
      recordedBy: 'user-1',
      events: [{ id: 'event-1', event_date: '2026-04-02', sessions: [{ status: 'cancelled' }] }],
      leaves: [{ start_date: '2026-04-01', end_date: '2026-04-16' }],
    });

    expect(rows).toEqual([]);
  });

  // 釘住預設方向：**沒帶 `status` 就照舊寫**。呼叫端漏 `select('status')` 時退回照舊寫，
  // 而不是讓整批 `on_leave` 靜靜消失。少了這支，下一個人會把那個方向當成漏寫的守衛
  // 然後「修好」它。跟 `lib/cancelled-session.ts` 的檔頭是同一條。
  it('沒帶 status 時照舊寫入 —— 這是刻意的退化方向', () => {
    const rows = buildEnrollmentLeaveAttendanceUpserts({
      orgId: 'org-1',
      studentId: 'student-1',
      recordedBy: 'user-1',
      events: [{ id: 'event-1', event_date: '2026-04-02' }],
      leaves: [{ start_date: '2026-04-01', end_date: '2026-04-16' }],
    });

    expect(rows).toHaveLength(1);
  });

  it('回填先請假後入班時，將落在請假區間內的課堂改為 on_leave', () => {
    expect(buildEnrollmentLeaveAttendanceUpserts).toBeTypeOf('function');

    const rows = buildEnrollmentLeaveAttendanceUpserts({
      orgId: 'org-1',
      studentId: 'student-1',
      recordedBy: 'user-1',
      events: [
        { id: 'event-1', event_date: '2026-04-02' },
        { id: 'event-2', event_date: '2026-04-17' },
      ],
      leaves: [{ start_date: '2026-04-01', end_date: '2026-04-16' }],
    });

    expect(rows).toEqual([
      {
        org_id: 'org-1',
        student_id: 'student-1',
        event_id: 'event-1',
        status: 'on_leave',
        recorded_by: 'user-1',
        recorded_by_role: 'system',
      },
    ]);
  });

  it('沒有重疊請假時不回填 attendance', () => {
    expect(buildEnrollmentLeaveAttendanceUpserts).toBeTypeOf('function');

    const rows = buildEnrollmentLeaveAttendanceUpserts({
      orgId: 'org-1',
      studentId: 'student-1',
      recordedBy: 'user-1',
      events: [{ id: 'event-1', event_date: '2026-04-20' }],
      leaves: [{ start_date: '2026-04-01', end_date: '2026-04-16' }],
    });

    expect(rows).toEqual([]);
  });
});

describe('checkEnrollmentAttendance', () => {
  const base = { orgId: 'org-1', classId: 'class-1', studentId: 'student-1' };

  /** 讓指定資料表的查詢回傳錯誤，用來驗證 fail-closed。 */
  function createFailingSupabase(failingTable: string) {
    const error = { message: `${failingTable} exploded` };
    const builder = {
      select: () => builder,
      eq: () => builder,
      in: () => builder,
      then: (onfulfilled?: (value: unknown) => unknown) =>
        Promise.resolve({ data: null, count: null, error }).then(onfulfilled ?? undefined),
    };
    return { from: () => builder };
  }

  it('沒有任何 session 時視為無出勤紀錄', async () => {
    const supabase = createFakeSupabase({ sessions: [] });
    await expect(
      checkEnrollmentAttendance({ supabase: supabase as never, ...base }),
    ).resolves.toEqual({ status: 'none' });
  });

  it('session 都還沒產生 event 時視為無出勤紀錄', async () => {
    const supabase = createFakeSupabase({
      sessions: [{ org_id: 'org-1', class_id: 'class-1', event_id: null }],
    });
    await expect(
      checkEnrollmentAttendance({ supabase: supabase as never, ...base }),
    ).resolves.toEqual({ status: 'none' });
  });

  it('該學生在本班的 event 上有出勤紀錄時要擋下刪除', async () => {
    const supabase = createFakeSupabase({
      sessions: [{ org_id: 'org-1', class_id: 'class-1', event_id: 'event-1' }],
      attendance_records: [{ org_id: 'org-1', event_id: 'event-1', student_id: 'student-1' }],
    });
    await expect(
      checkEnrollmentAttendance({ supabase: supabase as never, ...base }),
    ).resolves.toEqual({ status: 'has-attendance' });
  });

  it('出勤紀錄屬於別的學生時不算數（守門必須以 student 為範圍）', async () => {
    const supabase = createFakeSupabase({
      sessions: [{ org_id: 'org-1', class_id: 'class-1', event_id: 'event-1' }],
      attendance_records: [{ org_id: 'org-1', event_id: 'event-1', student_id: 'student-2' }],
    });
    await expect(
      checkEnrollmentAttendance({ supabase: supabase as never, ...base }),
    ).resolves.toEqual({ status: 'none' });
  });

  it('別班 session 的出勤紀錄不算數', async () => {
    const supabase = createFakeSupabase({
      sessions: [{ org_id: 'org-1', class_id: 'class-2', event_id: 'event-9' }],
      attendance_records: [{ org_id: 'org-1', event_id: 'event-9', student_id: 'student-1' }],
    });
    await expect(
      checkEnrollmentAttendance({ supabase: supabase as never, ...base }),
    ).resolves.toEqual({ status: 'none' });
  });

  it('sessions 查詢失敗時 fail closed，不得回報「沒有出勤」', async () => {
    const result = await checkEnrollmentAttendance({
      supabase: createFailingSupabase('sessions') as never,
      ...base,
    });
    expect(result.status).toBe('check-failed');
  });

  it('attendance_records 查詢失敗時 fail closed', async () => {
    // sessions 正常、attendance 爆炸 —— 這正是舊版 `count ?? 0` 會誤判成「可以刪」的情境。
    const supabase = {
      from(table: string) {
        if (table === 'sessions') {
          return createFakeSupabase({
            sessions: [{ org_id: 'org-1', class_id: 'class-1', event_id: 'event-1' }],
          }).from('sessions' as never);
        }
        return createFailingSupabase('attendance_records').from();
      },
    };
    const result = await checkEnrollmentAttendance({ supabase: supabase as never, ...base });
    expect(result.status).toBe('check-failed');
  });
});

/**
 * M8 稽核發現：刪報名會連坐刪掉已收費的 session_packs（ON DELETE CASCADE），
 * 而「零出勤、零過去課堂」正是既有兩道守門（checkEnrollmentAttendance、
 * classes.ts 的過去課堂檢查）都會放行的組合 —— 這裡釘住那個「無辜」情境：
 * 報名存在、有 session_pack、零出勤紀錄、零過去課堂，DELETE 一律回 409。
 */
describe('DELETE /api/enrollments/:id —— session_packs 守門（真的打路由）', () => {
  interface DeleteRouteFixture {
    readonly enrollment: { id: string; student_id: string; class_id: string };
    readonly sessionPackCount: number;
    /** 報名生效期間、這間分校的到班卡（#3211）；`'error'`＝查詢失敗 */
    readonly checkins?: unknown[] | 'error';
  }

  function createDeleteRouteApp(fixture: DeleteRouteFixture) {
    let enrollmentDeleted = false;

    const enrollmentsQuery = {
      select: () => enrollmentsQuery,
      eq: () => enrollmentsQuery,
      async single() {
        return {
          data: {
            effective_from: '2026-01-01',
            effective_to: null,
            classes: { name: 'A 班', campus_id: 'campus-1' },
            ...fixture.enrollment,
          },
          error: null,
        };
      },
      // #2493 W1：刪之前先過 findEnrollmentInScope（不受限 → 查得到就是範圍內）
      async maybeSingle() {
        return { data: { id: fixture.enrollment.id }, error: null };
      },
      delete: () => enrollmentsQuery,
      then: (onfulfilled?: (value: unknown) => unknown) => {
        enrollmentDeleted = true;
        return Promise.resolve({ data: null, error: null }).then(onfulfilled ?? undefined);
      },
    };

    const sessionsQuery = {
      select: () => sessionsQuery,
      eq: () => sessionsQuery,
      then: (onfulfilled?: (value: unknown) => unknown) =>
        Promise.resolve({ data: [], error: null }).then(onfulfilled ?? undefined),
    };

    // 條件（分校、生效區間）對真 DB 驗：contract/enrollments-scope-2493
    const checkinsQuery = {
      select: () => checkinsQuery,
      eq: () => checkinsQuery,
      or: () => checkinsQuery,
      gte: () => checkinsQuery,
      limit: () =>
        Promise.resolve(
          fixture.checkins === 'error'
            ? { data: null, error: { message: 'boom' } }
            : { data: fixture.checkins ?? [], error: null },
        ),
    };

    const sessionPacksQuery = {
      select: () => sessionPacksQuery,
      eq: () => sessionPacksQuery,
      in: () => sessionPacksQuery,
      then: (onfulfilled?: (value: unknown) => unknown) =>
        Promise.resolve({ data: null, count: fixture.sessionPackCount, error: null }).then(
          onfulfilled ?? undefined,
        ),
    };

    const supabase = {
      from(table: string) {
        if (table === 'enrollments') return enrollmentsQuery;
        if (table === 'sessions') return sessionsQuery;
        if (table === 'session_packs') return sessionPacksQuery;
        if (table === 'daily_checkins') return checkinsQuery;
        // #846：`logAudit` 走 `profiles` → `audit_logs`，兩段都要在
        //（`test-setup.ts` 的守衛會把「靜默失敗」變成紅燈，訊息逐字告訴你要補什麼）
        if (table === 'profiles') {
          return {
            select: () => ({
              eq: () => ({ maybeSingle: () => Promise.resolve({ data: null, error: null }) }),
            }),
          } as never;
        }

        if (table === 'audit_logs') {
          return {
            insert: () => Promise.resolve({ error: null }),
          } as never;
        }

        throw new Error(`Unsupported table: ${table}`);
      },
    };

    const app = new Hono();
    app.use('/api/enrollments/*', async (c, next) => {
      const context = c as unknown as { set: (key: string, value: unknown) => void };
      context.set('supabase', supabase);
      context.set('orgId', 'org-1');
      context.set('userId', 'user-1');
      // 主題不是分校範圍 —— 宣告成「不受分校限制」；不宣告會走進 getCampusScope 的缺席分支
      context.set('campusScope', null);
      await next();
    });
    app.route('/api/enrollments', enrollmentsRoute.default);

    return { app, wasEnrollmentDeleted: () => enrollmentDeleted };
  }

  it('報名有 session_pack、零出勤、零過去課堂 —— 仍要回 409，不能刪', async () => {
    const enrollmentId = '11111111-1111-4111-8111-111111111111';
    const { app, wasEnrollmentDeleted } = createDeleteRouteApp({
      enrollment: { id: enrollmentId, student_id: 'student-1', class_id: 'class-1' },
      sessionPackCount: 1,
    });

    const res = await app.request(`/api/enrollments/${enrollmentId}`, { method: 'DELETE' });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'has_session_pack' });
    expect(wasEnrollmentDeleted()).toBe(false);
  });

  it.each([
    ['有到班卡、零出勤紀錄 → 409', [{ campus_id: 'campus-1' }], 409, 'has_checkin'],
    ['到班卡查不到答案 → 500，不准刪', 'error' as const, 500, 'CHECKIN_CHECK_FAILED'],
  ])('%s（#3211）', async (_label, checkins, status, error) => {
    const enrollmentId = '11111111-1111-4111-8111-111111111111';
    const { app, wasEnrollmentDeleted } = createDeleteRouteApp({
      enrollment: { id: enrollmentId, student_id: 'student-1', class_id: 'class-1' },
      sessionPackCount: 0,
      checkins,
    });

    const res = await app.request(`/api/enrollments/${enrollmentId}`, { method: 'DELETE' });

    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ error });
    expect(wasEnrollmentDeleted()).toBe(false);
  });

  it('報名沒有 session_pack 時維持原行為，正常刪除', async () => {
    const enrollmentId = '11111111-1111-4111-8111-111111111111';
    const { app, wasEnrollmentDeleted } = createDeleteRouteApp({
      enrollment: { id: enrollmentId, student_id: 'student-1', class_id: 'class-1' },
      sessionPackCount: 0,
    });

    const res = await app.request(`/api/enrollments/${enrollmentId}`, { method: 'DELETE' });

    expect(res.status).toBe(204);
    expect(wasEnrollmentDeleted()).toBe(true);
  });
});

/**
 * B3「報名＝開帳」的三件 API 面。每一條的風險都在**接線**，不在計算：
 * 篩選有沒有真的下到查詢上、批次有沒有真的把欄位寫進去、試算有沒有真的用
 * 跟月結同一支算法。純函式測試看不到這三件事的任何一件。
 */
describe('B3 —— 報名的計費 API', () => {
  function createApp(
    fixture: {
      period?: { start_date: string; end_date: string } | null;
      template?: { amount: number } | null;
      /** 預設 `null`（不受分校限制）—— 只有 #815 那組測試會給值 */
      campusScope?: readonly string[] | null;
      /** 列表回的報名列（預設空）與 renewal_requests 回的列（#1122） */
      list?: Array<Record<string, unknown>>;
      renewals?: Array<Record<string, unknown>>;
      /** renewal_requests 讀取失敗（D4） */
      renewalsError?: boolean;
      /** `findInOrg('students')` 回的學生（#2864 受限管理員查單一學生）；預設 null＝範圍外 */
      student?: Record<string, unknown> | null;
      /** 機構折算依據（#2961）與 sessions 回的課堂日期 */
      basis?: 'days' | 'sessions';
      sessions?: string[];
      /** 預設 `['*']`；#3206 那組給沒有 manage_finance 的管理員 */
      permissions?: string[];
      /** 蓋過 `single()` 回的那一列（#3206：照定價、沒有議價的報名） */
      row?: Record<string, unknown>;
    } = {},
  ) {
    const filters: Array<[string, unknown]> = [];
    const inserted: Array<Record<string, unknown>> = [];
    const selects: string[] = [];
    seatLock.impl = async (input) => {
      for (const r of input.rows) inserted.push(seatRowPayload(input, r));
      return {
        status: 'done',
        inserted: input.rows.map((r) => ({ id: 'new-enrollment', studentId: r.studentId })),
      };
    };
    // #846：`logAudit` 會先查 `profiles` 再寫 `audit_logs` —— **缺任何一邊它就在自己的
    // try/catch 裡靜默失敗**，於是「有沒有寫稽核」在這組 fixture 裡不可觀察
    // （leaves.spec 的檔頭記過同一個坑）
    const auditRows: Array<Record<string, unknown>> = [];
    const updatedPayloads: Array<{ table: string; payload: Record<string, unknown> }> = [];

    const supabase = {
      from(table: string) {
        const query: Record<string, unknown> = {
          select: (columns?: string) => {
            if (typeof columns === 'string') selects.push(columns);
            return query;
          },
          eq: (column: string, value: unknown) => {
            filters.push([`${table}.${column}`, value]);
            return query;
          },
          is: (column: string, value: unknown) => {
            filters.push([`${table}.is.${column}`, value]);
            return query;
          },
          // **參數要記下來**：原本是 `in: () => query`，於是「分校條件下到哪一欄、
          // 下了哪些 id」從定義上測不到 —— 而 #815 漏的正是這件事
          in: (column: string, values: unknown[]) => {
            filters.push([`${table}.in.${column}`, values]);
            return query;
          },
          // #846：POST / 的排課衝突檢查與配額查詢會用到這幾個 —— 少了就 500，
          // 而那看起來像 handler 壞了
          gte: () => query,
          lte: () => query,
          neq: () => query,
          not: () => query,
          limit: () => query,
          // PATCH /:id/status 與 PATCH /:id 走 update（#846）
          update: (payload: Record<string, unknown>) => {
            updatedPayloads.push({ table, payload });
            return query;
          },
          delete: () => query,
          or: () => query,
          order: () => query,
          range: () => query,
          insert: (payload: Record<string, unknown>) => {
            if (table === 'audit_logs') {
              auditRows.push(payload);
              return Promise.resolve({ error: null });
            }
            if (table === 'enrollments') inserted.push(payload);
            return query;
          },
          maybeSingle: () =>
            Promise.resolve({
              data:
                table === 'profiles'
                  ? null // logAudit 查 display_name
                  : table === 'students'
                    ? (fixture.student ?? null)
                    : table === 'billing_periods'
                      ? (fixture.period ?? { start_date: '2026-04-01', end_date: '2026-04-30' })
                      : table === 'fee_templates'
                        ? (fixture.template ?? { amount: 3000 })
                        : table === 'organizations'
                          ? { proration_basis: fixture.basis ?? 'days' }
                          : table === 'classes'
                            ? { id: 'class-1', max_students: null }
                            : // #2493 W1：改／改狀態／刪先過 findEnrollmentInScope —— 範圍內就回一列
                              table === 'enrollments' &&
                                selects.at(-1) === 'id, classes!inner(campus_id)'
                              ? { id: 'enrollment-1' }
                              : null,
              error: null,
            }),
          // #846：audit 的 resource_name 是「學生 / 班級」，所以這裡要帶得出關聯名稱
          single: () =>
            Promise.resolve({
              data: {
                id: 'new-enrollment',
                student_id: 'stu-1',
                class_id: 'cls-1',
                status: 'active',
                effective_from: '2026-09-01',
                billing_mode: 'per_session',
                fee_template_id: null,
                agreed_amount: 3000,
                students: { name: '王小明' },
                classes: { name: '國三數學 A 班' },
                ...fixture.row,
              },
              error: null,
            }),
          then: (
            onfulfilled?:
              ((value: { data: unknown[]; count: number; error: null }) => unknown) | null,
          ) => {
            const data =
              table === 'classes'
                ? [{ id: 'class-1', org_id: 'org-1', max_students: null }]
                : table === 'enrollments'
                  ? (fixture.list ?? [])
                  : table === 'renewal_requests'
                    ? (fixture.renewals ?? [])
                    : table === 'sessions'
                      ? (fixture.sessions ?? []).map((d) => ({ session_date: d }))
                      : [];
            const error =
              table === 'renewal_requests' && fixture.renewalsError ? { message: 'boom' } : null;
            return Promise.resolve({ data, count: 0, error }).then(
              (onfulfilled ?? undefined) as never,
            );
          },
        };
        return query;
      },
    };

    const app = new Hono();
    app.use('/api/*', async (c, next) => {
      const context = c as unknown as { set: (key: string, value: unknown) => void };
      context.set('supabase', supabase);
      context.set('orgId', 'org-1');
      context.set('userId', 'user-1');
      // 主題不是分校範圍 —— 宣告成「不受分校限制」；不宣告會走進 getCampusScope 的缺席分支
      context.set('campusScope', fixture.campusScope ?? null);
      context.set('permissions', fixture.permissions ?? ['*']);
      await next();
    });
    app.route('/api/enrollments', enrollmentsRoute.default);

    return { app, filters, inserted, selects, auditRows, updatedPayloads };
  }

  describe('GET /api/enrollments?hasInvoice', () => {
    it('要「沒開過帳」時，過濾條件真的下到查詢上', async () => {
      const { app, filters, selects } = createApp();

      await app.request('/api/enrollments?hasInvoice=false');

      // left join + is.null —— 少了 is.null 就會把所有報名都撈回來
      expect(selects.some((select) => select.includes('invoice_items(id,'))).toBe(true);
      expect(filters).toContainEqual(['enrollments.is.invoice_items', null]);
      // #898：作廢單的明細先被篩掉，只剩作廢單的報名才會落進「沒開過帳」
      expect(filters).toContainEqual(['enrollments.is.invoice_items.invoices.voided_at', null]);
    });

    it('#1122：未開單名單每列帶 renewalPending；查的是本 org、pending、這一頁的學生', async () => {
      const list = [
        { id: 'e1', student_id: 'stu-paused', status: 'active', classes: { name: 'A' } },
        { id: 'e2', student_id: 'stu-ok', status: 'active', classes: { name: 'A' } },
      ];
      const { app, filters } = createApp({ list, renewals: [{ student_id: 'stu-paused' }] });
      const res = await app.request('/api/enrollments?hasInvoice=false');
      const body = (await res.json()) as { data: Array<{ id: string; renewalPending?: boolean }> };
      expect(body.data.map((r) => [r.id, r.renewalPending])).toEqual([
        ['e1', true],
        ['e2', false],
      ]);
      expect(filters).toContainEqual(['renewal_requests.org_id', 'org-1']);
      expect(filters).toContainEqual(['renewal_requests.status', 'pending']);
      expect(filters).toContainEqual(['renewal_requests.in.student_id', ['stu-paused', 'stu-ok']]);
    });

    it('#1122：讀續課異動失敗 → 500（fail-closed，不當成沒有暫停的人，D4）', async () => {
      const list = [
        { id: 'e1', student_id: 'stu-paused', status: 'active', classes: { name: 'A' } },
      ];
      const { app } = createApp({ list, renewalsError: true });
      const res = await app.request('/api/enrollments?hasInvoice=false');
      expect(res.status).toBe(500);
    });

    it('#1122：其他列表不查也不帶 renewalPending', async () => {
      const list = [
        { id: 'e1', student_id: 'stu-paused', status: 'active', classes: { name: 'A' } },
      ];
      const { app, filters } = createApp({ list, renewals: [{ student_id: 'stu-paused' }] });
      const body = (await (await app.request('/api/enrollments')).json()) as {
        data: Array<Record<string, unknown>>;
      };
      expect(body.data[0]).not.toHaveProperty('renewalPending');
      expect(filters.some(([k]) => k.startsWith('renewal_requests.'))).toBe(false);
    });

    it('要「開過帳」時走 inner join，不下 is.null', async () => {
      const { app, filters, selects } = createApp();

      await app.request('/api/enrollments?hasInvoice=true');

      expect(selects.some((select) => select.includes('invoice_items!inner(id,'))).toBe(true);
      expect(filters).not.toContainEqual(['enrollments.is.invoice_items', null]);
      // #898：只有作廢單明細的報名不算「開過帳」
      expect(filters).toContainEqual(['enrollments.is.invoice_items.invoices.voided_at', null]);
    });

    it('不帶這個參數時完全不碰帳單關聯', async () => {
      const { app, selects } = createApp();

      await app.request('/api/enrollments');

      expect(selects.some((select) => select.includes('invoice_items'))).toBe(false);
    });
  });

  /**
   * **#815：`classes` 的 inner join 原本只看「使用者有沒有傳 campusId」，
   * 不看「這次查詢有沒有在套 campusScope」。**
   *
   * PostgREST 的巢狀過濾預設走 left join —— 少了 `!inner`，`classes.campus_id`
   * 條件不成立的報名不會被排除，只會把 classes 關聯變成 null 留在結果裡。
   * 於是只被指派一個分校的管理員**不帶參數**（畫面的預設路徑）就看得到全機構的
   * 報名與學生姓名，而班級欄位整排空白。
   *
   * 第三條是對照組，而且它比前兩條更容易被改壞：**「不受分校限制又沒帶參數」
   * 必須維持 left join** —— 無條件 inner 會把沒有班級關聯的報名一起弄丟。
   */
  /** `campusId` 走 `DbUuidSchema` —— 不是 UUID 的話驗證會先擋下來，測到的是驗證器不是這個 bug */
  const CAMPUS_08 = '11111111-1111-4111-8111-111111111111';

  describe('GET /api/enrollments 的分校範圍（#815）', () => {
    it('只被指派一個分校、不帶 campusId 時，classes 要 inner join 且條件真的下去', async () => {
      const { app, filters, selects } = createApp({ campusScope: [CAMPUS_08] });

      await app.request('/api/enrollments');

      expect(selects.some((select) => select.includes('classes!inner'))).toBe(true);
      expect(filters).toContainEqual(['enrollments.in.classes.campus_id', [CAMPUS_08]]);
    });

    it('帶自己的 campusId 時照舊 inner join', async () => {
      const { app, filters, selects } = createApp({ campusScope: [CAMPUS_08] });

      await app.request(`/api/enrollments?campusId=${CAMPUS_08}`);

      expect(selects.some((select) => select.includes('classes!inner'))).toBe(true);
      expect(filters).toContainEqual(['enrollments.in.classes.campus_id', [CAMPUS_08]]);
    });

    // #2864：分校權限只決定能不能打開學生，打開後整個人都看得到
    const OTHER = '22222222-2222-4222-8222-222222222222';
    const STUDENT = '33333333-3333-4333-8333-333333333333';
    it('查範圍內的學生：給他全部分校的報名（不下分校條件）', async () => {
      const { app, filters } = createApp({
        campusScope: [CAMPUS_08],
        student: {
          id: STUDENT,
          enrollments: [{ classes: { campus_id: CAMPUS_08 } }, { classes: { campus_id: OTHER } }],
        },
      });

      await app.request(`/api/enrollments?studentId=${STUDENT}`);

      expect(filters).toContainEqual(['enrollments.student_id', STUDENT]);
      expect(filters.some(([key]) => key === 'enrollments.in.classes.campus_id')).toBe(false);
    });

    it('查範圍外的學生：照舊下分校條件（打不開的人看不到）', async () => {
      const { app, filters } = createApp({
        campusScope: [CAMPUS_08],
        student: { id: STUDENT, enrollments: [{ classes: { campus_id: OTHER } }] },
      });

      await app.request(`/api/enrollments?studentId=${STUDENT}`);

      expect(filters).toContainEqual(['enrollments.in.classes.campus_id', [CAMPUS_08]]);
    });

    it('不受分校限制又沒帶參數時維持 left join —— 沒有條件就不該縮限', async () => {
      const { app, filters, selects } = createApp();

      await app.request('/api/enrollments');

      expect(selects.some((select) => select.includes('classes!inner'))).toBe(false);
      expect(filters.some(([key]) => key === 'enrollments.in.classes.campus_id')).toBe(false);
    });
  });

  // 一律開單（擁有者 12-07 ②）：整批一個方案、照方案價（不議價），同交易每人開第一張
  describe('POST /api/enrollments/batch 一律開單', () => {
    const body = {
      classId: '66666666-6666-4666-8666-666666666666',
      studentIds: ['88888888-8888-4888-8888-888888888888'],
      skipConflictCheck: true,
    };
    const post = (app: ReturnType<typeof createApp>['app'], b: object) =>
      app.request('/api/enrollments/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(b),
      });

    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };

    beforeEach(() => {
      batchInvoice.calls.length = 0;
      batchInvoice.outcome = null;
    });
    afterEach(() => {
      batchInvoice.outcome = null;
    });

    it('沒帶方案 → 400，交易沒被叫', async () => {
      const { app } = createApp();
      expect((await post(app, body)).status).toBe(400);
      expect(batchInvoice.calls).toHaveLength(0);
    });

    it('堂數制沒帶堂數 → 400', async () => {
      const { app } = createApp();
      const res = await post(app, {
        ...body,
        billingMode: 'session_pack',
        feeTemplateId: PLAN.feeTemplateId,
      });
      expect(res.status).toBe(400);
    });

    it('方案帶進交易（台北今天開帳）；談定金額與原因不收；每人回第一張', async () => {
      const { app, inserted } = createApp();
      const res = await post(app, {
        ...body,
        ...PLAN,
        agreedAmount: 2500,
        adjustmentNote: '兄弟檔優惠',
      });
      expect(res.status).toBe(200);
      expect(batchInvoice.calls[0]).toMatchObject({
        ...PLAN,
        studentIds: body.studentIds,
        issuedAt: getCurrentTaipeiDateString(),
        sessionCount: null,
      });
      expect(batchInvoice.calls[0]).not.toHaveProperty('agreedAmount');
      expect(inserted[0]).toMatchObject({ status: 'pending_payment', agreed_amount: null });
      expect(await res.json()).toMatchObject({
        results: [
          {
            status: 'enrolled',
            invoice: { id: 'inv-1', invoiceNo: 'INV-1', amount: 1000, dueDate: '2026-11-04' },
          },
        ],
      });
    });

    // 名單補灌把生效起往前調到開課日，帳單照樣是今天開的（開帳日不跟著生效起走）
    it('生效起往前調：交易拿到的生效起是那天、開帳日仍是台北今天', async () => {
      const { app } = createApp();
      await post(app, { ...body, ...PLAN, effectiveFrom: '2026-06-01' });
      expect(batchInvoice.calls[0]).toMatchObject({
        effectiveFrom: '2026-06-01',
        issuedAt: getCurrentTaipeiDateString(),
      });
    });

    it.each([
      ['invalid-fee-template', 400, 'INVALID_FEE_TEMPLATE'],
      ['no-billing-period', 409, 'NO_BILLING_PERIOD'],
      ['zero-amount-note-required', 400, 'ZERO_AMOUNT_NOTE_REQUIRED'],
    ])('交易回 %s（整批沒寫）→ %i %s，不記稽核', async (status, http, code) => {
      batchInvoice.outcome = { status };
      const { app, auditRows } = createApp();
      const res = await post(app, { ...body, ...PLAN });
      expect(res.status).toBe(http);
      expect(await res.json()).toMatchObject({ code });
      await flush();
      expect(auditRows.filter((r) => r['action'] === 'create')).toHaveLength(0);
    });
  });

  describe('POST /api/enrollments/proration-preview', () => {
    async function preview(app: ReturnType<typeof createApp>['app'], body: unknown) {
      const response = await app.request('/api/enrollments/proration-preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    }

    it('期中插班算出剩餘比例，並回算式說明', async () => {
      const { app } = createApp({ period: { start_date: '2026-04-01', end_date: '2026-04-30' } });

      const { status, body } = await preview(app, {
        billingPeriodId: '11111111-1111-4111-8111-111111111111',
        effectiveFrom: '2026-04-16',
        agreedAmount: 3000,
      });

      expect(status).toBe(200);
      // 4/16–4/30 含頭含尾是 15 天，整期 30 天 → 一半
      expect(body).toMatchObject({ fullAmount: 3000, amount: 1500 });
      // 只給數字沒有人敢改它 —— 而規則 2 說金額永遠可以人工覆寫
      expect((body as { note: string }).note).toBe(
        '依剩餘天數折算：30 天中讀 15 天，3,000 × 15 ÷ 30 ＝ 1,500',
      );
    });

    // #2961：機構按堂折算 → 依該班課表；沒帶 classId 只能按天
    it('按堂：帶 classId 依該班課表折算；沒帶 classId 按天', async () => {
      const sessions = ['2026-04-02', '2026-04-09', '2026-04-16', '2026-04-23', '2026-04-30'];
      const { app } = createApp({ basis: 'sessions', sessions });
      const base = {
        billingPeriodId: '11111111-1111-4111-8111-111111111111',
        effectiveFrom: '2026-04-16',
        agreedAmount: 3000,
      };
      const bySessions = await preview(app, {
        ...base,
        classId: '22222222-2222-4222-8222-222222222222',
      });
      expect(bySessions.body).toMatchObject({
        amount: 1800,
        note: '依剩餘堂數折算：4 月 5 堂中上 3 堂，3,000 × 3 ÷ 5 ＝ 1,800',
      });
      expect((await preview(app, base)).body).toMatchObject({ amount: 1500 });
    });

    it('整期都在讀就是原價，沒有算式要解釋', async () => {
      const { app } = createApp();

      const { body } = await preview(app, {
        billingPeriodId: '11111111-1111-4111-8111-111111111111',
        effectiveFrom: '2026-03-01',
        agreedAmount: 3000,
      });

      expect(body).toMatchObject({ amount: 3000, note: null });
    });

    it('agreedAmount 蓋過價目表 —— 議價是常態', async () => {
      const { app } = createApp({ template: { amount: 9999 } });

      const { body } = await preview(app, {
        billingPeriodId: '11111111-1111-4111-8111-111111111111',
        effectiveFrom: '2026-03-01',
        feeTemplateId: '22222222-2222-4222-8222-222222222222',
        agreedAmount: 3000,
      });

      expect(body).toMatchObject({ fullAmount: 3000 });
    });

    it('月繳用 periodMonth —— 不必先有 billing_periods 那一列', async () => {
      // 第一版只吃 billingPeriodId，於是月繳生（最常見、最需要試算的族群）
      // 根本叫不動這支 —— billing_periods 是期繳專用的表
      const { app } = createApp();

      const { status, body } = await preview(app, {
        periodMonth: '2026-02',
        effectiveFrom: '2026-02-15',
        agreedAmount: 2800,
      });

      expect(status).toBe(200);
      // 平年二月 28 天，2/15–2/28 含頭含尾是 14 天 → 剛好一半
      expect(body).toMatchObject({
        periodStart: '2026-02-01',
        periodEnd: '2026-02-28',
        amount: 1400,
      });
    });

    it.each(['2026-02-01', '2026-13', '2026-2', '二月'])(
      'periodMonth 只收 YYYY-MM：%s → 400 指出欄位（#3366）',
      async (periodMonth) => {
        const { app } = createApp();

        const { status, body } = await preview(app, {
          periodMonth,
          effectiveFrom: '2026-02-15',
          agreedAmount: 2800,
        });

        expect(status).toBe(400);
        expect(JSON.stringify(body)).toContain('periodMonth');
      },
    );

    it('兩個期間來源都給 → 400，不要猜他想用哪一個', async () => {
      const { app } = createApp();

      const { status } = await preview(app, {
        periodMonth: '2026-02',
        billingPeriodId: '11111111-1111-4111-8111-111111111111',
        effectiveFrom: '2026-02-15',
        agreedAmount: 2800,
      });

      expect(status).toBe(400);
    });

    it('兩個期間來源都沒給 → 400', async () => {
      const { app } = createApp();

      const { status } = await preview(app, {
        effectiveFrom: '2026-02-15',
        agreedAmount: 2800,
      });

      expect(status).toBe(400);
    });

    it('兩個都沒給就算不出來 → 400，不要回一個 0 讓人以為是免費', async () => {
      const { app } = createApp();

      const { status } = await preview(app, {
        billingPeriodId: '11111111-1111-4111-8111-111111111111',
        effectiveFrom: '2026-04-16',
      });

      expect(status).toBe(400);
    });
  });
  /**
   * **#846：報名類寫入完全不留 `audit_logs`。**
   *
   * `enrollment` 有 TS 型別、有 DB CHECK 值，而**全 repo 零呼叫端** ——
   * `utils/audit.ts` 的註解逐字寫著「報名的建立與退班完全沒有稽核紀錄」
   * （那句話是我在 #830 補 `enrollment` 到 union 時寫下的旁註）。
   *
   * 報名／退班直接影響帳單與出勤，是行政上最常被追問
   * 「誰在什麼時候把這個學生加進來／退掉」的動作 —— 現在只能靠計數推。
   *
   * ⚠️ **`resource_name` 是「學生 / 班級」而不是某個名字** —— 報名沒有名字，
   * 而追問的形狀是「誰把**這個學生**加進**這個班**」。形狀照 `leaves.ts` 的
   * `buildLeaveAuditResourceName`，不自創第二種。
   */
  /**
   * #3206：議價／免費是錢的決定（enrollment-rules §6）——新報名擋了，改既有報名原本沒擋（填 0 元也 200）。
   * 改動前那一列（`single()` 替身）：agreed_amount 3000、fee_template_id null、billing_mode per_session
   */
  describe('PATCH /:id 改金額要 manage_finance（#3206）', () => {
    const ENROLLMENT_ID = '33333333-3333-4333-8333-333333333333';
    const TEMPLATE_ID = '66666666-6666-4666-8666-666666666666';
    const NO_FINANCE = ['manage_students', 'basic_operations'];
    const patch = (app: Hono, body: Record<string, unknown>) =>
      app.request(`/api/enrollments/${ENROLLMENT_ID}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const enrollmentUpdates = <T extends { table: string }>(rows: T[]) =>
      rows.filter((r) => r.table === 'enrollments');

    it.each([
      ['議定金額改成 0（免費）', { agreedAmount: 0 }],
      ['議定金額改成 1 元', { agreedAmount: 1 }],
      ['清掉議價（回照定價）', { agreedAmount: null }],
      ['只改調整原因', { adjustmentNote: '老闆特批' }],
      ['有議價時換方案', { feeTemplateId: TEMPLATE_ID }],
      ['有議價時換計費模式', { billingMode: 'monthly' }],
    ])('沒有財務權限：%s → 403 FINANCE_REQUIRED，不寫', async (_label, body) => {
      const { app, updatedPayloads } = createApp({ permissions: NO_FINANCE });
      const res = await patch(app, body);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe('FINANCE_REQUIRED');
      expect(enrollmentUpdates(updatedPayloads)).toHaveLength(0);
    });

    it('沒有財務權限：金額原值送回（計費設定表單整包送）＋改備註照常', async () => {
      const { app, updatedPayloads } = createApp({ permissions: NO_FINANCE });
      const res = await patch(app, {
        agreedAmount: 3000,
        notes: '週三改週四',
      });
      expect(res.status).toBe(200);
      expect(enrollmentUpdates(updatedPayloads)[0]?.payload).toMatchObject({
        agreed_amount: 3000,
        notes: '週三改週四',
      });
    });

    it('沒有財務權限：照定價的報名換方案／計費模式照常（不是議價）', async () => {
      const { app, updatedPayloads } = createApp({
        permissions: NO_FINANCE,
        row: { agreed_amount: null },
      });
      const res = await patch(app, { feeTemplateId: TEMPLATE_ID, billingMode: 'monthly' });
      expect(res.status).toBe(200);
      expect(enrollmentUpdates(updatedPayloads)[0]?.payload).toMatchObject({
        fee_template_id: TEMPLATE_ID,
      });
    });

    it('有財務權限：改成 0 元照常寫', async () => {
      const { app, updatedPayloads } = createApp({
        permissions: ['manage_students', 'manage_finance'],
      });
      const res = await patch(app, { agreedAmount: 0, adjustmentNote: '清寒' });
      expect(res.status).toBe(200);
      expect(enrollmentUpdates(updatedPayloads)[0]?.payload).toMatchObject({ agreed_amount: 0 });
    });
  });

  /**
   * #3313（走查六 H22）：收款後用 PATCH 把開始日往前改，家長端缺席立刻變 18 次、帳單不變。
   * 畫面本來就沒有開始日欄位；PATCH 不再收它（`.strict()`，跟 org-settings 同樣回 400 不默默吞掉）。
   * 開始日要改走 R18：移除原報名再重報。
   */
  describe('PATCH /:id 不收開始日（#3313）', () => {
    const ENROLLMENT_ID = '33333333-3333-4333-8333-333333333333';
    const patch = (app: Hono, body: Record<string, unknown>) =>
      app.request(`/api/enrollments/${ENROLLMENT_ID}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const enrollmentUpdates = <T extends { table: string }>(rows: T[]) =>
      rows.filter((r) => r.table === 'enrollments');

    it.each([
      ['只帶開始日', { effectiveFrom: '2026-12-01' }],
      ['夾在計費欄位裡', { billingMode: 'monthly', effectiveFrom: '2026-12-01' }],
    ])('%s → 400，不寫', async (_label, body) => {
      const { app, updatedPayloads } = createApp({
        permissions: ['manage_students', 'manage_finance'],
      });
      const res = await patch(app, body);
      expect(res.status).toBe(400);
      expect(enrollmentUpdates(updatedPayloads)).toHaveLength(0);
    });

    it('計費設定對話框送的那組欄位照常 200', async () => {
      const { app, updatedPayloads } = createApp({
        permissions: ['manage_students', 'manage_finance'],
      });
      const res = await patch(app, {
        billingMode: 'monthly',
        feeTemplateId: null,
        agreedAmount: 2800,
        adjustmentNote: '兄弟同班',
      });
      expect(res.status).toBe(200);
      const payload = enrollmentUpdates(updatedPayloads)[0]?.payload;
      expect(payload).toMatchObject({ billing_mode: 'monthly', agreed_amount: 2800 });
      expect(payload).not.toHaveProperty('effective_from');
    });
  });

  describe('報名類寫入的稽核紀錄（#846）', () => {
    const CLASS_ID = '11111111-1111-4111-8111-111111111111';
    const STUDENT_ID = '22222222-2222-4222-8222-222222222222';

    // 報名一律開單：計費模式、費用方案、firstInvoice 必帶；開帳交易由替身回
    const createBody = {
      classId: CLASS_ID,
      studentId: STUDENT_ID,
      billingMode: 'monthly',
      feeTemplateId: '66666666-6666-4666-8666-666666666666',
      firstInvoice: {},
    };
    beforeEach(() => {
      firstInvoice.outcome = {
        status: 'done',
        enrollmentId: 'enr-1',
        enrollmentStatus: 'pending_payment',
        invoiceId: 'inv-1',
        invoiceNo: 'INV-001',
        amount: 3000,
        dueDate: '2026-11-04',
      };
    });

    /** fire-and-forget：讓 logAudit 的 microtask 跑完 */
    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };

    it('建立單筆：action 是裸的 create，resource_name 是「學生 / 班級」', async () => {
      const { app, auditRows } = createApp();

      await app.request('/api/enrollments', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(createBody),
      });
      await flush();

      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]).toMatchObject({
        resource_type: 'enrollment',
        action: 'create',
        resource_name: '王小明 / 國三數學 A 班',
      });
    });

    /**
     * **議價金額刻意記進 details** —— `agreed_amount` 只在建立那一刻被決定，
     * 而「這個學生為什麼收這個價」是行政上會被追問的事。
     * （這一支不參與任何金額計算，只把已經決定好的值抄進稽核。）
     */
    it('建立單筆：details 帶得到帳單欄位的當下值', async () => {
      const { app, auditRows } = createApp();

      await app.request('/api/enrollments', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(createBody),
      });
      await flush();

      expect(auditRows[0]['details']).toMatchObject({
        student_id: 'stu-1',
        class_id: 'cls-1',
        agreed_amount: 3000,
        invoice_id: 'inv-1',
        amount: 3000,
      });
    });

    // 退班走的是 PATCH /:id/status（不是 DELETE —— 那支是真刪，且有出勤守衛）
    /**
     * **批次記一筆，不是每個學生一筆。**
     * 一次匯入 40 人記 40 筆會把 audit_logs 洗成一面牆，而追問的形狀是
     * 「**那一批**是誰匯的」—— 名單放在 `details.student_ids` 裡仍然追得到。
     *
     * 這支也是 **Excel 匯入**的落地點（前端走 `batch-match` 唯讀比對 → `batchCreate`
     * → `POST /batch`），所以接了它就涵蓋工單列的「Excel 匯入」——那不是獨立的 API。
     */
    it('批次建立：記一筆，details 帶學生名單與人數', async () => {
      const { app, auditRows } = createApp();

      await app.request('/api/enrollments/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ classId: CLASS_ID, studentIds: [STUDENT_ID], ...PLAN }),
      });
      await flush();

      const row = auditRows.find((r) => r['action'] === 'create');
      expect(row).toBeDefined();
      expect(String(row?.['resource_name'])).toContain('批次報名');
      expect(JSON.stringify(row?.['details'])).toContain('student_ids');
    });

    it('在籍狀態變更：details 記得下 from 與 to', async () => {
      const { app, auditRows } = createApp();

      await app.request(`/api/enrollments/${CLASS_ID}/status`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'suspended', notes: '家長出國' }),
      });
      await flush();

      const row = auditRows.find((r) => r['action'] === 'update');
      expect(row).toBeDefined();
      expect(JSON.stringify(row?.['details'])).toContain('status');
    });
  });
});
