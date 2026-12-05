import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createMultiOrgDb, hooked, type Hook } from '../test-utils/multi-org-db';
import parentRequestsRoute, { SELECT } from './parent-requests';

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
  scheduled_date: null,
  scheduled_start_time: null,
  scheduled_end_time: null,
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

function seed(
  extraEnrollments: Record<string, unknown>[] = [],
  renewals: Record<string, unknown>[] = [],
) {
  return createMultiOrgDb({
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
      trial(6),
      trial(7, {
        status: 'scheduled',
        // DB 的 time 是 HH:MM:SS（#1747：回應要切成 HH:MM）
        scheduled_date: '2026-11-04',
        scheduled_start_time: '19:00:00',
        scheduled_end_time: null,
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
      billingMode: 'monthly',
      defaultFeeTemplateId: 'tpl-1',
      scheduledDate: null,
      scheduledStartTime: null,
      scheduledEndTime: null,
      renewalKind: null,
      detail: null,
      resolutionNote: null,
    });
    expect(body.data.find((a: { id: string }) => a.id === id(6))).toMatchObject({
      kind: 'trial',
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

  it('試聽帶排定日期與時間（HH:MM）；報名三欄都是 null（#1747）', async () => {
    const db = seed();
    const res = await call(db, '/?group=active');
    const body = (await res.json()) as any;
    expect(body.data.find((a: { id: string }) => a.id === id(7))).toMatchObject({
      scheduledDate: '2026-11-04',
      scheduledStartTime: '19:00',
      scheduledEndTime: null,
    });
    expect(body.data.find((a: { id: string }) => a.id === id(3))).toMatchObject({
      scheduledDate: null,
      scheduledStartTime: null,
    });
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

  it('試聽：排定、完成、取消都可以，誤標也改得回來；記稽核', async () => {
    const db = seed();
    for (const status of ['scheduled', 'completed', 'pending', 'cancelled']) {
      const body = status === 'scheduled' ? { status, scheduledDate: '2026-11-04' } : { status };
      expect((await patch(db, `/trial/${id(6)}`, body)).status).toBe(200);
      expect(row(db, 'trial_requests', 6)['status']).toBe(status);
    }
    expect(db.rows('audit_logs').every((a) => a['resource_type'] === 'trial_request')).toBe(true);
    expect(db.rows('audit_logs')).toHaveLength(4);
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
      // 排定也走同一個範圍檢查（#1747）：範圍外寫不進日期
      [`/trial/${id(6)}#schedule`, [CAMPUS_A]],
      [`/enrollment/${id(5)}`, null],
      [`/enrollment/${id(99)}`, null],
    ];
    for (const [path, scope] of cases) {
      const body = path.endsWith('#schedule')
        ? { status: 'scheduled', scheduledDate: '2026-11-04', scheduledStartTime: '19:00' }
        : path.startsWith('/trial')
          ? { status: 'cancelled' }
          : { status: 'rejected', rejectReason: 'x' };
      const res = await patch(db, path.replace('#schedule', ''), body, scope);
      expect(res.status).toBe(404);
      expect(((await res.json()) as any).code).toBe('NOT_FOUND');
    }
    expect(db.rows('audit_logs')).toHaveLength(0);
    expect(row(db, 'trial_requests', 6)).toMatchObject({ status: 'pending' });
    expect(row(db, 'trial_requests', 6)['scheduled_date'] ?? null).toBeNull();
  });

  // ── #1747 試聽排定日期與時間 ──────────────────────────────────────────────
  // 計畫席 10-22 裁定：轉已排定日期必填、時間選填；轉回待處理清空；完成／取消保留
  describe('試聽排定日期（#1747）', () => {
    const schedule = {
      scheduledDate: '2026-11-04',
      scheduledStartTime: '19:00',
      scheduledEndTime: '20:30',
    };

    // 替身不解析 select 字串：拿掉這三欄替身照樣回 fixture 上的值，要直接攔字串（第二審核席 #1836）
    it('試聽的 select 有撈排定三欄', () => {
      for (const col of ['scheduled_date', 'scheduled_start_time', 'scheduled_end_time']) {
        expect(SELECT.trial).toContain(col);
      }
    });

    it('改期：稽核的 before 是舊的排定、after 是新的', async () => {
      const db = seed();
      await patch(db, `/trial/${id(6)}`, { status: 'scheduled', ...schedule });
      await patch(db, `/trial/${id(6)}`, { status: 'scheduled', scheduledDate: '2026-11-11' });
      const details = db.rows('audit_logs')[1]!['details'] as {
        before: Record<string, unknown>;
        after: Record<string, unknown>;
      };
      expect(details.before).toMatchObject({
        status: 'scheduled',
        scheduledDate: '2026-11-04',
        scheduledStartTime: '19:00',
        scheduledEndTime: '20:30',
      });
      expect(details.after).toMatchObject({
        scheduledDate: '2026-11-11',
        scheduledStartTime: null,
        scheduledEndTime: null,
      });
    });

    it('排定寫入日期與時間，回應帶 HH:MM，稽核帶前後值', async () => {
      const db = seed();
      const res = await patch(db, `/trial/${id(6)}`, { status: 'scheduled', ...schedule });
      expect(res.status).toBe(200);
      expect(row(db, 'trial_requests', 6)).toMatchObject({
        status: 'scheduled',
        scheduled_date: '2026-11-04',
        scheduled_start_time: '19:00',
        scheduled_end_time: '20:30',
      });
      expect(((await res.json()) as any).data).toMatchObject({ status: 'scheduled', ...schedule });
      const details = JSON.stringify(db.rows('audit_logs')[0]!['details']);
      expect(details).toContain('2026-11-04');
      expect(details).toContain('20:30');
    });

    it('轉已排定沒給日期：400，沒改（不能只靠前端擋）', async () => {
      const db = seed();
      for (const body of [
        { status: 'scheduled' },
        { status: 'scheduled', scheduledStartTime: '19:00' },
      ]) {
        const res = await patch(db, `/trial/${id(6)}`, body);
        expect(res.status).toBe(400);
        expect(((await res.json()) as any).code).toBe('INVALID_SCHEDULE');
      }
      expect(row(db, 'trial_requests', 6)['status']).toBe('pending');
      expect(db.rows('audit_logs')).toHaveLength(0);
    });

    it('時間不合法：有結束沒開始、結束不晚於開始、格式錯 → 400，沒改', async () => {
      const db = seed();
      const bad = [
        { scheduledDate: '2026-11-04', scheduledEndTime: '20:30' },
        { scheduledDate: '2026-11-04', scheduledStartTime: '19:00', scheduledEndTime: '19:00' },
        { scheduledDate: '2026-11-04', scheduledStartTime: '19:00', scheduledEndTime: '18:00' },
        { scheduledDate: '2026-11-04', scheduledStartTime: '25:00' },
        { scheduledDate: '11/04' },
      ];
      for (const body of bad) {
        expect((await patch(db, `/trial/${id(6)}`, { status: 'scheduled', ...body })).status).toBe(
          400,
        );
      }
      expect(row(db, 'trial_requests', 6)['status']).toBe('pending');
    });

    it('非排定狀態帶日期：400（日期只在排定時填）', async () => {
      const db = seed();
      const res = await patch(db, `/trial/${id(6)}`, { status: 'completed', ...schedule });
      expect(res.status).toBe(400);
      expect(row(db, 'trial_requests', 6)['status']).toBe('pending');
    });

    it('改期：已排定再送一次，整組換掉（沒給的時間清掉）', async () => {
      const db = seed();
      await patch(db, `/trial/${id(6)}`, { status: 'scheduled', ...schedule });
      const res = await patch(db, `/trial/${id(6)}`, {
        status: 'scheduled',
        scheduledDate: '2026-11-11',
      });
      expect(res.status).toBe(200);
      expect(row(db, 'trial_requests', 6)).toMatchObject({
        scheduled_date: '2026-11-11',
        scheduled_start_time: null,
        scheduled_end_time: null,
      });
    });

    it.each(['completed', 'cancelled'])('轉 %s 保留日期與時間', async (status) => {
      const db = seed();
      await patch(db, `/trial/${id(6)}`, { status: 'scheduled', ...schedule });
      expect((await patch(db, `/trial/${id(6)}`, { status })).status).toBe(200);
      expect(row(db, 'trial_requests', 6)).toMatchObject({
        status,
        scheduled_date: '2026-11-04',
        scheduled_start_time: '19:00',
        scheduled_end_time: '20:30',
      });
    });

    it('轉回待處理：三欄清空', async () => {
      const db = seed();
      await patch(db, `/trial/${id(6)}`, { status: 'scheduled', ...schedule });
      const res = await patch(db, `/trial/${id(6)}`, { status: 'pending' });
      expect(res.status).toBe(200);
      expect(row(db, 'trial_requests', 6)).toMatchObject({
        status: 'pending',
        scheduled_date: null,
        scheduled_start_time: null,
        scheduled_end_time: null,
      });
      expect(((await res.json()) as any).data).toMatchObject({
        scheduledDate: null,
        scheduledStartTime: null,
        scheduledEndTime: null,
      });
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
