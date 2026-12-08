import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import publicApplicationsRoute from './public-applications';

/**
 * #1245：管理端看公開申請（#1123／#1124 寫進來的）。這張表是陌生人的個資 ——
 * 分校受限的管理員只看得到「任一目標班／課程在自己範圍內」的申請；目標全被刪的只有不受限的看得到。
 * 改狀態、寫備註都記稽核。替身不做 embed，所以 targets 直接放在申請列上（同正式回傳的形狀）。
 */

const ORG = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';
// uuid：分校 chip 的 `campusIds` 會驗格式
const CAMPUS_A = '00000000-0000-0000-0000-0000000000ca';
const CAMPUS_B = '00000000-0000-0000-0000-0000000000cb';
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

const classTarget = (campus: string, extra: Record<string, unknown> = {}) => ({
  class_id: 'c1',
  course_id: null,
  is_waitlist: false,
  classes: {
    name: '國二數學 A',
    course_id: 'k2',
    campus_id: campus,
    campuses: { name: `分校 ${campus}` },
  },
  courses: null,
  ...extra,
});

const application = (n: number, extra: Record<string, unknown> = {}) => ({
  id: id(n),
  org_id: ORG,
  kind: 'enrollment',
  status: 'new',
  parent_name: '王媽媽',
  parent_email: null,
  parent_phone: '0912345678',
  parent_relation: 'mother',
  student_name: '王小明',
  student_grade: 'J2',
  student_school: '信義國中',
  preferred_start_date: null,
  preferred_times: null,
  note: null,
  staff_note: null,
  created_at: `2026-10-0${n % 9}T00:00:00Z`,
  public_application_targets: [classTarget(CAMPUS_A)],
  ...extra,
});

function seed() {
  return createMultiOrgDb({
    public_applications: [
      application(1),
      application(2, {
        kind: 'trial',
        public_application_targets: [
          {
            class_id: null,
            course_id: 'k1',
            is_waitlist: false,
            classes: null,
            courses: { name: '國小英文', campus_id: CAMPUS_B, campuses: { name: '分校 B' } },
          },
        ],
      }),
      // 目標班被刪了（SET NULL）
      application(3, {
        public_application_targets: [
          { class_id: null, course_id: null, is_waitlist: false, classes: null, courses: null },
        ],
      }),
      application(4, { status: 'spam' }),
      application(5, { org_id: ORG_B }),
    ],
    audit_logs: [],
    profiles: [],
  });
}

function call(
  db: ReturnType<typeof seed>,
  path: string,
  init: RequestInit = {},
  scope: readonly string[] | null = null,
) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', ORG);
    set('userId', 'admin-1');
    set('roles', ['admin']);
    set('permissions', ['manage_students']);
    set('campusScope', scope);
    await next();
  });
  app.route('/', publicApplicationsRoute as unknown as Hono);
  return app.request(path, init, {}, {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
  } as never);
}

const ids = async (res: Response) =>
  ((await res.json()) as any).data.map((a: { id: string }) => a.id);

describe('GET /api/public-applications', () => {
  it('預設只列待處理（new＋contacted）、本 org、新的在前；目標展開成名稱＋分校', async () => {
    const res = await call(seed(), '/');
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.data.map((a: { id: string }) => a.id)).toEqual([id(3), id(2), id(1)]);
    expect(body.data.find((a: { id: string }) => a.id === id(1))).toMatchObject({
      kind: 'enrollment',
      parent: { name: '王媽媽', phone: '0912345678', email: null, relation: 'mother' },
      student: { name: '王小明', grade: 'J2', school: '信義國中' },
      targets: [
        {
          type: 'class',
          name: '國二數學 A',
          campusName: `分校 ${CAMPUS_A}`,
          isWaitlist: false,
          deleted: false,
          // #2899 轉入預填：班目標帶班與班的課程
          classId: 'c1',
          courseId: 'k2',
        },
      ],
    });
    // 課程目標（試聽）：沒有班，課程照目標
    expect(body.data.find((a: { id: string }) => a.id === id(2)).targets[0]).toMatchObject({
      classId: null,
      courseId: 'k1',
    });
    expect(body.data.find((a: { id: string }) => a.id === id(3)).targets).toEqual([
      {
        type: 'class',
        name: null,
        campusName: null,
        isWaitlist: false,
        deleted: true,
        classId: null,
        courseId: null,
      },
    ]);
  });

  it('?status=spam 看得到垃圾送件', async () => {
    expect(await ids(await call(seed(), '/?status=spam'))).toEqual([id(4)]);
  });

  it('分校受限：只看得到目標在範圍內的（試聽看課程的分校）；目標全刪的看不到', async () => {
    expect(await ids(await call(seed(), '/', {}, [CAMPUS_A]))).toEqual([id(1)]);
    expect(await ids(await call(seed(), '/', {}, [CAMPUS_B]))).toEqual([id(2)]);
  });

  // 12-05：申請的分校＝目標班／課程所在分校；目標全刪＝未指派（只給不受限的人）
  describe('分校 chip', () => {
    const body = async (path: string, scope: readonly string[] | null = null) =>
      (await (await call(seed(), path, {}, scope)).json()) as any;

    it('不受限：筆數＝全部 3、各校各 1、未指派 1（目標全刪的那筆）', async () => {
      expect((await body('/')).campusCounts).toEqual({
        total: 3,
        unassigned: 1,
        byCampus: { [CAMPUS_A]: 1, [CAMPUS_B]: 1 },
      });
    });

    it('勾分校只列那間的；勾未指派列目標全刪的；筆數不受 chip 影響', async () => {
      expect(await ids(await call(seed(), `/?campusIds=${CAMPUS_B}`))).toEqual([id(2)]);
      expect(await ids(await call(seed(), '/?includeUnassigned=true'))).toEqual([id(3)]);
      const both = await body(`/?campusIds=${CAMPUS_A}&includeUnassigned=true`);
      expect(both.data.map((a: { id: string }) => a.id)).toEqual([id(3), id(1)]);
      expect(both.campusCounts.total).toBe(3);
    });

    it('帶 kind：chip 人數只數那一種（跟列表同一個母體）', async () => {
      expect((await body('/?kind=trial')).campusCounts).toEqual({
        total: 1,
        unassigned: 0,
        byCampus: { [CAMPUS_B]: 1 },
      });
      expect((await body('/?kind=enrollment')).campusCounts).toEqual({
        total: 2,
        unassigned: 1,
        byCampus: { [CAMPUS_A]: 1 },
      });
    });

    it('一筆申請兩個目標在兩間：兩邊各算、勾哪間都看得到', async () => {
      const db = createMultiOrgDb({
        public_applications: [
          application(1, {
            public_application_targets: [classTarget(CAMPUS_A), classTarget(CAMPUS_B)],
          }),
        ],
        audit_logs: [],
        profiles: [],
      });
      const res = (await (await call(db, '/')).json()) as any;
      expect(res.campusCounts).toEqual({
        total: 1,
        unassigned: 0,
        byCampus: { [CAMPUS_A]: 1, [CAMPUS_B]: 1 },
      });
      expect(await ids(await call(db, `/?campusIds=${CAMPUS_B}`))).toEqual([id(1)]);
    });

    it('受限：沒有未指派（null），勾未指派也不生效；範圍外的分校不出現', async () => {
      expect((await body('/', [CAMPUS_A])).campusCounts).toEqual({
        total: 1,
        unassigned: null,
        byCampus: { [CAMPUS_A]: 1 },
      });
      expect(await ids(await call(seed(), '/?includeUnassigned=true', {}, [CAMPUS_A]))).toEqual([]);
    });

    it('campusIds 不是 uuid：400', async () => {
      expect((await call(seed(), '/?campusIds=nope')).status).toBe(400);
    });
  });
});

describe('PATCH /api/public-applications/:id', () => {
  const patch = (
    db: ReturnType<typeof seed>,
    target: string,
    body: unknown,
    scope: readonly string[] | null = null,
  ) =>
    call(
      db,
      `/${target}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      scope,
    );

  it('改狀態與備註，記稽核（前後值）', async () => {
    const db = seed();
    const res = await patch(db, id(1), { status: 'contacted', staffNote: '10/4 打過電話' });

    expect(res.status).toBe(200);
    expect(db.rows('public_applications').find((r) => r['id'] === id(1))).toMatchObject({
      status: 'contacted',
      staff_note: '10/4 打過電話',
    });
    const [audit] = db.rows('audit_logs');
    expect(audit).toMatchObject({
      resource_type: 'public_application',
      resource_id: id(1),
      action: 'update',
    });
    expect(JSON.stringify(audit!['details'])).toContain('new');
  });

  it('範圍外、別 org、不存在：404 NOT_FOUND，沒改', async () => {
    const db = seed();
    for (const [target, scope] of [
      [id(2), [CAMPUS_A]],
      [id(5), null],
      [id(99), null],
    ] as const) {
      const res = await patch(db, target, { status: 'spam' }, scope);
      expect(res.status).toBe(404);
      expect(((await res.json()) as any).code).toBe('NOT_FOUND');
    }
    expect(db.rows('public_applications').filter((r) => r['status'] === 'spam')).toHaveLength(1);
  });
});
