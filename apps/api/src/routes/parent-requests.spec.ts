import { MealsChangedError } from '../lib/session-meals';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMultiOrgDb, hooked, type Hook } from '../test-utils/multi-org-db';
import parentRequestsRoute, { SELECT } from './parent-requests';

/**
 * 試聽的取消／退回待處理走 `lib/trial-schedule` 的交易（作廢試聽單，pg 連線池）；
 * 交易本身由 `contract/trial-schedule.contract.ts` 對真 DB 驗，這裡替身只記呼叫、把狀態寫回替身 DB
 */
const trialLib = vi.hoisted(() => ({
  unschedule: vi.fn(),
  db: null as { client: any; rows: (t: string) => readonly Record<string, unknown>[] } | null,
}));
vi.mock('../lib/get-auth', () => ({ getAuth: () => ({ pool: {} }) }));
vi.mock('../lib/trial-schedule', () => ({
  unscheduleTrial: (_pool: unknown, input: unknown) => trialLib.unschedule(input),
  scheduleTrial: () => {
    throw new Error('scheduleTrial 在 parent-requests-trial.spec.ts 測');
  },
}));

/**
 * #1707：管理端處理家長登入後送的報名（enrollment_requests）／試聽（trial_requests）申請。
 * 跟 /api/public-applications 同一套授權：manage_students（掛載層）＋分校範圍（c1）。
 * 兩張表都沒有分校欄 —— 報名看班的分校、試聽看課程的分校（學生還沒報名，沒有 enrollment 可以推）。
 * 替身不做 embed，所以學生、班／課程直接放在申請列上（同正式回傳的形狀）。
 */

const ORG = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';
// uuid：分校 chip 的 `campusIds` 會驗格式
const CAMPUS_A = '00000000-0000-0000-0000-0000000000ca';
const CAMPUS_B = '00000000-0000-0000-0000-0000000000cb';
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

/**
 * 送申請的家長：`requested_by` → `ba_user` 的 embed（#2230 ②）。同一個帳號在別的 org 也是家長 ——
 * 名字要拿本 org 的那筆（`contactOf`），別 org 的名字不能漏出來
 */
const REQUESTER = {
  phone: '0912000111',
  parents: [
    { name: '別家的名字', org_id: ORG_B },
    { name: '林媽媽', org_id: ORG },
  ],
};

const enrollment = (n: number, extra: Record<string, unknown> = {}) => ({
  id: id(n),
  org_id: ORG,
  student_id: 'stu-1',
  class_id: 'cls-1',
  status: 'pending',
  preferred_start_date: '2026-11-01',
  note: '想上週六班',
  reject_reason: null,
  requested_by: 'user-parent-1',
  created_at: `2026-10-0${n % 9}T00:00:00Z`,
  students: { name: '林小華' },
  requester: REQUESTER,
  billing_mode: 'monthly',
  classes: {
    name: '國二數學 A',
    end_date: '2027-02-10',
    campus_id: CAMPUS_A,
    default_fee_template_id: 'tpl-1',
    campuses: { name: '信義分校' },
  },
  ...extra,
});

const trial = (n: number, extra: Record<string, unknown> = {}) => ({
  id: id(n),
  org_id: ORG,
  student_id: 'stu-1',
  course_id: 'crs-1',
  status: 'pending',
  preferred_times: '平日晚上',
  note: null,
  class_id: null,
  invoice_id: null,
  trial_class: null,
  trial_sessions: [],
  requested_by: 'user-parent-1',
  created_at: `2026-10-0${n % 9}T00:00:00Z`,
  students: { name: '林小華' },
  requester: REQUESTER,
  courses: { name: '國小英文', campus_id: CAMPUS_B, campuses: { name: '大安分校' } },
  ...extra,
});

/** #1122 續課異動：目標是那筆報名的班（替身不做 embed，直接放成正式回傳的巢狀形狀） */
const renewal = (n: number, extra: Record<string, unknown> = {}) => ({
  id: id(n),
  org_id: ORG,
  student_id: 'stu-1',
  status: 'pending',
  kind: 'transfer',
  detail: '想改到週六的班',
  note: null,
  resolution_note: null,
  requested_by: 'user-parent-1',
  created_at: `2026-10-0${n % 9}T12:00:00Z`,
  students: { name: '林小華' },
  requester: REQUESTER,
  enrollments: {
    classes: { name: '國二數學 A', campus_id: CAMPUS_A, campuses: { name: '信義分校' } },
  },
  ...extra,
});

const MEALS = {
  cancellable: [
    {
      mealId: '00000000-0000-0000-0000-0000000000f1',
      studentId: 'stu-1',
      studentName: '林小華',
      date: '2026-12-09',
      today: false,
      classId: 'cls-9',
      trialOnly: true,
      campusName: '信義分校',
      elsewhere: [],
    },
  ],
  billed: [],
  restorable: [],
};
const CHOICE = { cancel: [MEALS.cancellable[0]!.mealId], keep: [], restore: [], drop: [] };
const CHOSEN = { studentId: 'stu-1', date: '2026-12-09', classId: 'cls-9' };

beforeEach(() => {
  trialLib.unschedule
    .mockReset()
    .mockImplementation(async (input: { requestId: string; status: string }) => {
      const before = trialLib.db!.rows('trial_requests').find((r) => r['id'] === input.requestId)!;
      await trialLib
        .db!.client.from('trial_requests')
        .update({ status: input.status })
        .eq('id', input.requestId);
      return {
        status: 'done',
        previousStatus: before['status'],
        voidedInvoiceId: before['invoice_id'] ?? null,
        enrolled: false,
        meals: MEALS,
      };
    });
});

function seed(
  extraEnrollments: Record<string, unknown>[] = [],
  renewals: Record<string, unknown>[] = [],
  extraTrials: Record<string, unknown>[] = [],
) {
  const db = createMultiOrgDb({
    renewal_requests: renewals,
    enrollment_requests: [
      enrollment(1),
      enrollment(2, { status: 'waitlist' }),
      enrollment(3, { status: 'awaiting_payment' }),
      enrollment(4, { status: 'cancelled' }),
      enrollment(5, { org_id: ORG_B }),
      ...extraEnrollments,
    ],
    trial_requests: [
      ...extraTrials,
      trial(6),
      trial(7, {
        status: 'scheduled',
        class_id: 'cls-9',
        invoice_id: 'inv-7',
        trial_class: { name: '國小英文 A 班' },
        // 替身不排序：故意倒過來放，回應要照日期排；DB 的 time 是 HH:MM:SS，回應切成 HH:MM
        trial_sessions: [
          {
            sessions: {
              id: 'se-2',
              session_date: '2026-11-06',
              start_time: '19:00:00',
              end_time: '20:30:00',
              status: 'scheduled',
            },
          },
          {
            sessions: {
              id: 'se-1',
              session_date: '2026-11-04',
              start_time: '19:00:00',
              end_time: '20:30:00',
              status: 'cancelled',
            },
          },
        ],
      }),
    ],
    parents: [
      { id: 'p1', org_id: ORG, user_id: 'user-parent-1', name: '林媽媽' },
      // 同一個帳號在別的 org 也是家長 —— 名字要拿本 org 的
      { id: 'p2', org_id: ORG_B, user_id: 'user-parent-1', name: '別家的名字' },
    ],
    ba_user: [{ id: 'user-parent-1', phone: '0912000111' }],
    audit_logs: [],
    profiles: [],
  });
  trialLib.db = db;
  return db;
}

function call(
  db: ReturnType<typeof seed>,
  path: string,
  init: RequestInit = {},
  scope: readonly string[] | null = null,
  hook?: Hook,
) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', hook ? hooked(db.client, hook) : db.client);
    set('orgId', ORG);
    set('userId', 'admin-1');
    set('roles', ['admin']);
    set('permissions', ['manage_students']);
    set('campusScope', scope);
    await next();
  });
  app.route('/', parentRequestsRoute as unknown as Hono);
  return app.request(path, init, {}, {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
  } as never);
}

const ids = async (res: Response) =>
  ((await res.json()) as any).data.map((a: { id: string }) => a.id);

describe('GET /api/parent-requests', () => {
  it('預設「待處理」：報名的 pending＋waitlist、試聽的 pending；本 org、新的在前；兩種合在一份', async () => {
    const res = await call(seed(), '/');
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.data.map((a: { id: string }) => a.id)).toEqual([id(6), id(2), id(1)]);
    expect(body.data.find((a: { id: string }) => a.id === id(1))).toEqual({
      id: id(1),
      kind: 'enrollment',
      status: 'pending',
      createdAt: '2026-10-01T00:00:00Z',
      student: { id: 'stu-1', name: '林小華' },
      parent: { name: '林媽媽', phone: '0912000111' },
      target: { name: '國二數學 A', campusName: '信義分校' },
      preferredStartDate: '2026-11-01',
      preferredTimes: null,
      note: '想上週六班',
      rejectReason: null,
      classId: 'cls-1',
      classEndDate: '2027-02-10',
      billingMode: 'monthly',
      defaultFeeTemplateId: 'tpl-1',
      courseId: null,
      trial: null,
      renewalKind: null,
      detail: null,
      resolutionNote: null,
    });
    expect(body.data.find((a: { id: string }) => a.id === id(6))).toMatchObject({
      kind: 'trial',
      courseId: 'crs-1',
      trial: null,
      target: { name: '國小英文', campusName: '大安分校' },
      preferredTimes: '平日晚上',
      preferredStartDate: null,
    });
  });

  it.each([
    ['active', [id(7), id(3)]],
    ['cancelled', [id(4)]],
    ['done', []],
  ])('?group=%s', async (group, expected) => {
    expect(await ids(await call(seed(), `/?group=${group}`))).toEqual(expected);
  });

  it('安排過的試聽帶班、堂（照日期排、HH:MM、取消的標出來）、試聽單；報名是 null', async () => {
    const body = (await (await call(seed(), '/?group=active')).json()) as any;
    expect(body.data.find((a: { id: string }) => a.id === id(7)).trial).toEqual({
      classId: 'cls-9',
      className: '國小英文 A 班',
      invoiceId: 'inv-7',
      sessions: [
        { id: 'se-1', date: '2026-11-04', startTime: '19:00', endTime: '20:30', cancelled: true },
        { id: 'se-2', date: '2026-11-06', startTime: '19:00', endTime: '20:30', cancelled: false },
      ],
    });
    expect(body.data.find((a: { id: string }) => a.id === id(3)).trial).toBeNull();
  });

  // 擁有者 12-08：家長申請時就選班 —— 待處理也有 class_id。「已安排」看試聽單，列表寫班名
  it('待處理、已選班、還沒開試聽單：trial 是 null、classId 是那班、列表寫班名', async () => {
    const pending = trial(8, { class_id: 'cls-3', trial_class: { name: '國小英文 B 班' } });
    const body = (await (await call(seed([], [], [pending]), '/')).json()) as any;
    expect(body.data.find((a: { id: string }) => a.id === id(8))).toMatchObject({
      status: 'pending',
      classId: 'cls-3',
      trial: null,
      target: { name: '國小英文 B 班', campusName: '大安分校' },
    });
  });

  // 替身不解析 select 字串：拿掉這幾段替身照樣回 fixture 上的值，要直接攔字串
  it('試聽的 select 撈班、試聽單、試聽的堂；不再撈舊的排定三欄', () => {
    for (const part of ['course_id', 'class_id', 'invoice_id', 'trial_class:classes(name)']) {
      expect(SELECT.trial).toContain(part);
    }
    expect(SELECT.trial).toMatch(
      /trial_sessions\(sessions\(id, session_date, start_time, end_time, status\)\)/,
    );
    expect(SELECT.trial).not.toContain('scheduled_');
  });

  it('?kind=trial 只列試聽', async () => {
    expect(await ids(await call(seed(), '/?kind=trial'))).toEqual([id(6)]);
  });

  it('分校受限：報名看班的分校、試聽看課程的分校', async () => {
    expect(await ids(await call(seed(), '/', {}, [CAMPUS_A]))).toEqual([id(2), id(1)]);
    expect(await ids(await call(seed(), '/', {}, [CAMPUS_B]))).toEqual([id(6)]);
    expect(await ids(await call(seed(), '/', {}, []))).toEqual([]);
  });

  // 12-05：分校＝目標班（報名）／課程（試聽）所在分校；CASCADE 刪，所以沒有未指派的申請
  it('分校 chip：勾哪間只列那間的；筆數不受 chip 影響；不受限的未指派是 0、受限的是 null', async () => {
    const body = async (path: string, scope: readonly string[] | null = null) =>
      (await (await call(seed(), path, {}, scope)).json()) as any;
    const all = await body(`/?campusIds=${CAMPUS_B}`);
    expect(all.data.map((a: { id: string }) => a.id)).toEqual([id(6)]);
    expect(all.campusCounts).toEqual({
      total: 3,
      unassigned: 0,
      byCampus: { [CAMPUS_A]: 2, [CAMPUS_B]: 1 },
    });
    expect(await ids(await call(seed(), '/?includeUnassigned=true'))).toEqual([]);
    expect((await body('/', [CAMPUS_A])).campusCounts).toEqual({
      total: 2,
      unassigned: null,
      byCampus: { [CAMPUS_A]: 2 },
    });
  });

  it('不合法的 group：400', async () => {
    expect((await call(seed(), '/?group=nope')).status).toBe(400);
  });
});

describe('PATCH /api/parent-requests/:kind/:id', () => {
  const patch = (
    db: ReturnType<typeof seed>,
    path: string,
    body: unknown,
    scope: readonly string[] | null = null,
  ) =>
    call(
      db,
      path,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      scope,
    );
  const row = (db: ReturnType<typeof seed>, table: string, n: number) =>
    db.rows(table).find((r) => r['id'] === id(n))!;

  it('拒絕報名：要寫原因（家長看得到），記稽核（前後值）', async () => {
    const db = seed();
    const res = await patch(db, `/enrollment/${id(2)}`, {
      status: 'rejected',
      rejectReason: '這班已經額滿，下學期再開',
    });

    expect(res.status).toBe(200);
    expect(row(db, 'enrollment_requests', 2)).toMatchObject({
      status: 'rejected',
      reject_reason: '這班已經額滿，下學期再開',
    });
    const [audit] = db.rows('audit_logs');
    expect(audit).toMatchObject({
      resource_type: 'enrollment_request',
      resource_id: id(2),
      action: 'update',
    });
    expect(JSON.stringify(audit!['details'])).toContain('waitlist');
  });

  // 審核席 #1728：update 也要帶 org_id（c1）。別 org 塞一筆同 id 的列，它不能被改到
  it('寫入也帶 org_id：別 org 同 id 的列不會被改到', async () => {
    const db = seed([enrollment(1, { org_id: ORG_B })]);
    const res = await patch(db, `/enrollment/${id(1)}`, { status: 'rejected', rejectReason: 'x' });
    expect(res.status).toBe(200);
    const rows = db.rows('enrollment_requests').filter((r) => r['id'] === id(1));
    expect(rows.find((r) => r['org_id'] === ORG)!['status']).toBe('rejected');
    expect(rows.find((r) => r['org_id'] === ORG_B)!['status']).toBe('pending');
  });

  // 審核席 #1728：讀完到寫入之間被別人核准了（#1726 上線後會發生）—— 不能蓋掉已開帳單的那一筆
  it('讀完之後被搶先核准：409，不蓋掉', async () => {
    const db = seed();
    const client = db.client as { from: (t: string) => any };
    const from = client.from.bind(client);
    let calls = 0;
    client.from = (t: string) => {
      // 第 2 次碰這張表＝route 要寫入了；先讓「別人」把它核准
      if (t === 'enrollment_requests' && ++calls === 2) {
        void from(t)
          .update({ status: 'awaiting_payment' })
          .eq('id', id(1))
          .then(() => undefined);
      }
      return from(t);
    };
    const res = await patch(db, `/enrollment/${id(1)}`, { status: 'rejected', rejectReason: 'x' });
    const row = db.rows('enrollment_requests').find((r) => r['id'] === id(1))!;
    expect(row['status']).toBe('awaiting_payment');
    expect(res.status).toBe(409);
    expect(row['reject_reason']).toBeNull();
    expect(db.rows('audit_logs')).toHaveLength(0);
  });

  it('拒絕沒寫原因：400，沒改', async () => {
    const db = seed();
    for (const body of [{ status: 'rejected' }, { status: 'rejected', rejectReason: '  ' }]) {
      expect((await patch(db, `/enrollment/${id(1)}`, body)).status).toBe(400);
    }
    expect(row(db, 'enrollment_requests', 1)['status']).toBe('pending');
  });

  it('報名只能拒絕：其他狀態（核准是另一張單，金額路徑）400', async () => {
    const db = seed();
    // 帶著原因：不然是「缺原因」那條擋下來的，測不到「只能拒絕」
    const res = await patch(db, `/enrollment/${id(1)}`, {
      status: 'awaiting_payment',
      rejectReason: 'x',
    });
    expect(res.status).toBe(400);
    expect(row(db, 'enrollment_requests', 1)['status']).toBe('pending');
  });

  it('已核准待繳費（有帳單了）不能拒絕：409', async () => {
    const db = seed();
    const res = await patch(db, `/enrollment/${id(3)}`, {
      status: 'rejected',
      rejectReason: 'x',
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).code).toBe('NOT_REJECTABLE');
    expect(row(db, 'enrollment_requests', 3)['status']).toBe('awaiting_payment');
  });

  it('試聽：完成、取消、退回待處理都可以，誤標也改得回來；記稽核', async () => {
    const db = seed();
    for (const status of ['completed', 'pending', 'cancelled', 'completed']) {
      expect((await patch(db, `/trial/${id(6)}`, { status })).status).toBe(200);
      expect(row(db, 'trial_requests', 6)['status']).toBe(status);
    }
    expect(db.rows('audit_logs').every((a) => a['resource_type'] === 'trial_request')).toBe(true);
    expect(db.rows('audit_logs')).toHaveLength(4);
  });

  it('試聽用 PATCH 排定：400 USE_SCHEDULE（要選班和堂、開試聽單），沒改', async () => {
    const db = seed();
    const res = await patch(db, `/trial/${id(6)}`, { status: 'scheduled' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).code).toBe('USE_SCHEDULE');
    expect(row(db, 'trial_requests', 6)['status']).toBe('pending');
    expect(db.rows('audit_logs')).toHaveLength(0);
  });

  it('試聽不收拒絕原因、不收不存在的狀態：400', async () => {
    const db = seed();
    expect((await patch(db, `/trial/${id(6)}`, { status: 'rejected' })).status).toBe(400);
  });

  it('範圍外、別 org、不存在：404 NOT_FOUND，沒改', async () => {
    const db = seed();
    const cases: [string, readonly string[] | null][] = [
      [`/enrollment/${id(1)}`, [CAMPUS_B]],
      [`/trial/${id(6)}`, [CAMPUS_A]],
      [`/enrollment/${id(5)}`, null],
      [`/enrollment/${id(99)}`, null],
    ];
    for (const [path, scope] of cases) {
      const body = path.startsWith('/trial')
        ? { status: 'cancelled' }
        : { status: 'rejected', rejectReason: 'x' };
      const res = await patch(db, path, body, scope);
      expect(res.status).toBe(404);
      expect(((await res.json()) as any).code).toBe('NOT_FOUND');
    }
    expect(db.rows('audit_logs')).toHaveLength(0);
    expect(row(db, 'trial_requests', 6)).toMatchObject({ status: 'pending' });
    // 範圍外不進交易（不作廢任何單）
    expect(trialLib.unschedule).not.toHaveBeenCalled();
  });

  // ── 取消／退回待處理：作廢試聽單（計畫席 12-08）──────────────────────────
  describe('試聽取消／退回待處理走作廢試聽單的交易', () => {
    it.each(['pending', 'cancelled'] as const)(
      '%s：交易拿到申請、範圍、狀態；回應是交易後重讀的列；稽核記作廢的單',
      async (status) => {
        const db = seed();
        const res = await patch(db, `/trial/${id(7)}`, { status }, [CAMPUS_B]);
        expect(res.status).toBe(200);
        expect(trialLib.unschedule).toHaveBeenCalledWith({
          orgId: ORG,
          userId: 'admin-1',
          requestId: id(7),
          scope: [CAMPUS_B],
          status,
          batchId: expect.any(String),
        });
        expect(((await res.json()) as any).data.status).toBe(status);
        expect(db.rows('audit_logs')[0]!['details']).toMatchObject({
          before: {
            status: 'scheduled',
            classId: 'cls-9',
            sessionDates: ['2026-11-04', '2026-11-06'],
          },
          after: { status },
          voidedInvoiceId: 'inv-7',
        });
      },
    );

    it('先預覽：只回要問的便當，不記稽核；送出帶選擇，稽核記在這筆試聽、不寫金額（#3765）', async () => {
      const db = seed();
      trialLib.unschedule.mockResolvedValueOnce({
        status: 'done',
        voidedInvoiceId: 'inv-7',
        enrolled: false,
        meals: MEALS,
      });
      const dry = await patch(db, `/trial/${id(7)}`, { status: 'cancelled', dryRun: true });
      expect(dry.status).toBe(200);
      expect(await dry.json()).toMatchObject({ data: { status: 'scheduled' }, meals: MEALS });
      expect(trialLib.unschedule.mock.calls[0]![0]).toMatchObject({ preview: true });
      expect(db.rows('audit_logs')).toHaveLength(0);

      await patch(db, `/trial/${id(7)}`, { status: 'cancelled', meals: CHOICE });
      const sent = trialLib.unschedule.mock.calls[1]![0];
      expect(sent).toMatchObject({ mealChoice: CHOICE });
      expect(db.rows('audit_logs')[0]).toMatchObject({
        resource_type: 'trial_request',
        resource_id: id(7),
      });
      expect((db.rows('audit_logs')[0]!['details'] as any).meals).toEqual({
        batchId: sent.batchId,
        cancelled: [CHOSEN],
        kept: [],
        restored: [],
        notRestored: [],
      });
    });

    it('便當跟列出來的不一樣：409 MEALS_CHANGED，不記稽核；別的動作不能預覽', async () => {
      const db = seed();
      trialLib.unschedule.mockRejectedValueOnce(new MealsChangedError());
      const res = await patch(db, `/trial/${id(7)}`, { status: 'cancelled', meals: CHOICE });
      expect(res.status).toBe(409);
      expect(((await res.json()) as any).code).toBe('MEALS_CHANGED');
      const done = await patch(db, `/trial/${id(7)}`, { status: 'completed', dryRun: true });
      expect(done.status).toBe(400);
      expect(row(db, 'trial_requests', 7)['status']).toBe('scheduled');
      expect(db.rows('audit_logs')).toHaveLength(0);
    });

    it('試聽單收過錢：409 TRIAL_INVOICE_PAID，講人話，不記稽核', async () => {
      const db = seed();
      trialLib.unschedule.mockResolvedValueOnce({ status: 'paid' });
      const res = await patch(db, `/trial/${id(7)}`, { status: 'cancelled' });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: '這張試聽單收過錢，先到帳單處理退款再取消',
        code: 'TRIAL_INVOICE_PAID',
      });
      expect(db.rows('audit_logs')).toHaveLength(0);
    });

    it('完成照舊手動標：不進交易、不作廢', async () => {
      const db = seed();
      expect((await patch(db, `/trial/${id(7)}`, { status: 'completed' })).status).toBe(200);
      expect(trialLib.unschedule).not.toHaveBeenCalled();
      expect(row(db, 'trial_requests', 7)['status']).toBe('completed');
    });
  });
});

describe('續課異動（#1122）', () => {
  const rows = () => [
    renewal(11),
    renewal(12, { status: 'resolved' }),
    renewal(13, { status: 'withdrawn' }),
    renewal(14, {
      student_id: 'stu-2',
      enrollments: { classes: { name: '國小英文', campus_id: CAMPUS_B, campuses: null } },
    }),
  ];

  it('?kind=renewal：待處理只有 pending；已完成＝resolved、已取消＝withdrawn；帶類型與想怎麼改', async () => {
    const db = seed([], rows());
    const pending = (await (await call(db, '/?kind=renewal')).json()) as any;
    expect(pending.data.map((a: { id: string }) => a.id)).toEqual([id(14), id(11)]);
    expect(pending.data.find((a: { id: string }) => a.id === id(11))).toMatchObject({
      kind: 'renewal',
      renewalKind: 'transfer',
      detail: '想改到週六的班',
      target: { name: '國二數學 A', campusName: '信義分校' },
      parent: { name: '林媽媽' },
    });
    expect(await ids(await call(db, '/?kind=renewal&group=done'))).toEqual([id(12)]);
    expect(await ids(await call(db, '/?kind=renewal&group=cancelled'))).toEqual([id(13)]);
  });

  it('不帶 kind（申請頁預設的呼叫）也要含續課異動（B14）', async () => {
    const all = await ids(await call(seed([], rows()), '/'));
    expect(all).toEqual(expect.arrayContaining([id(11), id(14)]));
  });

  it('分校受限：看那筆報名的班的分校', async () => {
    expect(await ids(await call(seed([], rows()), '/?kind=renewal', {}, [CAMPUS_A]))).toEqual([
      id(11),
    ]);
  });

  const patch = (
    db: ReturnType<typeof seed>,
    n: number,
    body: unknown,
    scope: string[] | null = null,
  ) =>
    call(
      db,
      `/renewal/${id(n)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      scope,
    );

  it('標為已處理：寫結案者、時間、備註；稽核記在學生名下', async () => {
    const db = seed([], rows());
    const res = await patch(db, 11, { status: 'resolved', resolutionNote: '已電話確認，改週六班' });
    expect(res.status).toBe(200);
    const row = db.rows('renewal_requests').find((r) => r['id'] === id(11))!;
    expect(row).toMatchObject({
      status: 'resolved',
      resolved_by: 'admin-1',
      resolution_note: '已電話確認，改週六班',
    });
    expect(row['resolved_at']).toBeTruthy();
    expect(db.rows('audit_logs')[0]).toMatchObject({
      resource_type: 'student',
      resource_id: 'stu-1',
    });
    // 記在學生名下，所以要帶是哪一筆申請（B13）
    expect(JSON.stringify(db.rows('audit_logs')[0])).toContain(id(11));
  });

  it('只能標為已處理（400）；已撤回或已結案的 409；範圍外 404', async () => {
    const db = seed([], rows());
    expect((await patch(db, 11, { status: 'withdrawn' })).status).toBe(400);
    expect((await patch(db, 13, { status: 'resolved' })).status).toBe(409);
    expect((await patch(db, 12, { status: 'resolved' })).status).toBe(409);
    expect((await patch(db, 14, { status: 'resolved' }, [CAMPUS_A])).status).toBe(404);
    expect(db.rows('renewal_requests').find((r) => r['id'] === id(13))!['status']).toBe(
      'withdrawn',
    );
  });

  it('讀完之後、寫之前家長撤回了（插隊）→ 409，不蓋成 resolved', async () => {
    const db = seed([], rows());
    let raced = false;
    const res = await call(
      db,
      `/renewal/${id(11)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'resolved' }),
      },
      null,
      async (table, ops) => {
        if (table !== 'renewal_requests' || !ops.includes('update') || raced) return undefined;
        raced = true;
        await (db.client as any)
          .from('renewal_requests')
          .update({ status: 'withdrawn' })
          .eq('id', id(11));
        return undefined;
      },
    );
    expect(raced).toBe(true);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe('NOT_PENDING');
    expect(db.rows('renewal_requests').find((r) => r['id'] === id(11))!['status']).toBe(
      'withdrawn',
    );
  });
});
