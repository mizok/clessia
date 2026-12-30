import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { notifyNewApplication } from '../../lib/notify-events';

vi.mock('../../lib/notify-events', () => ({ notifyNewApplication: vi.fn(async () => undefined) }));
import { createChildDb } from '../../lib/child-db';
import { createMultiOrgDb } from '../../test-utils/multi-org-db';
import trialRequestsRoute, { COURSE_SELECT, SELECT } from './trial-requests';

/**
 * 家長端試聽申請（#1120）。真的 `createChildDb` 疊在照條件過濾的替身上（同 enrollment-requests）。
 * **不扣名額**（試聽算不算名額待裁）—— 額滿的班照樣收試聽申請。
 */
const ORG = 'org-1';
const MY_CHILD = '00000000-0000-4000-8000-0000000000b1';
const OTHER_CHILD = '00000000-0000-4000-8000-0000000000b2';
const MATH = '00000000-0000-4000-8000-0000000000d1';
const ENGLISH = '00000000-0000-4000-8000-0000000000d2';
const CLOSED = '00000000-0000-4000-8000-0000000000d3';
const FOREIGN = '00000000-0000-4000-8000-0000000000d9';
const NO_TRIAL = '00000000-0000-4000-8000-0000000000d4';
const NO_SLOT = '00000000-0000-4000-8000-0000000000d5';
const PRIVATE = '00000000-0000-4000-8000-0000000000d6';

/** 可試聽課程＝底下有可報名且開放試聽的班（擁有者 12-08）。替身回整列，課程與時段直接掛在列上 */
/** 班 id（試聽選班不選課程，擁有者 12-08） */
const C = (n: number) => `00000000-0000-4000-8000-0000000000e${n}`;
const cls = (n: number, course_id: string, extra: Record<string, unknown> = {}) => ({
  id: C(n),
  org_id: ORG,
  course_id,
  is_active: true,
  end_date: null,
  is_public_enrollment: true,
  is_trial_open: true,
  courses: { is_active: true },
  schedules: [{ effective_from: '2026-01-01', effective_to: null }],
  ...extra,
});

function seed(extra: Record<string, Array<Record<string, unknown>>> = {}) {
  return createMultiOrgDb({
    courses: [
      { id: MATH, org_id: ORG, is_active: true },
      { id: ENGLISH, org_id: ORG, is_active: true },
      { id: CLOSED, org_id: ORG, is_active: false },
      { id: FOREIGN, org_id: 'org-2', is_active: true },
      { id: NO_TRIAL, org_id: ORG, is_active: true },
      { id: NO_SLOT, org_id: ORG, is_active: true },
      { id: PRIVATE, org_id: ORG, is_active: true },
    ],
    classes: [
      cls(1, MATH),
      cls(2, ENGLISH),
      cls(3, CLOSED, { courses: { is_active: false } }),
      cls(4, NO_TRIAL, { is_trial_open: false }),
      cls(5, NO_SLOT, { schedules: [] }),
      cls(6, PRIVATE, { is_public_enrollment: false }),
      cls(7, MATH), // 同一門課的第二個班
      cls(8, FOREIGN, { org_id: 'org-2' }),
    ],
    ...extra,
  });
}

function appFor(db: ReturnType<typeof createMultiOrgDb>, roles = ['parent']) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('roles', roles);
    set('orgId', ORG);
    set('userId', 'parent-user');
    set('studentScope', [MY_CHILD]);
    set('childDb', createChildDb(db.client as never, [MY_CHILD], ORG));
    await next();
  });
  app.route('/', trialRequestsRoute as unknown as Hono);
  return app;
}

/** 讓 campuses 的查詢回錯（替身沒有錯誤注入，同 leaves.spec 的寫法） */
function failCampuses(db: ReturnType<typeof createMultiOrgDb>) {
  const client = db.client as { from: (table: string) => Record<string, unknown> };
  const realFrom = client.from.bind(client);
  const failing = {
    eq: () => failing,
    in: () => failing,
    then: (resolve: (v: unknown) => void) =>
      resolve({ data: null, error: { code: 'XX000', message: 'boom' } }),
  };
  vi.spyOn(client, 'from').mockImplementation(((table: string) => {
    const builder = realFrom(table);
    return table === 'campuses' ? { ...builder, select: () => failing } : builder;
  }) as never);
  return db;
}

const withCampus = (extra: Record<string, Array<Record<string, unknown>>> = {}) =>
  seed({
    campuses: [{ id: 'cp-main', org_id: ORG, name: '總校', phone: '02-2345-6789' }],
    ...extra,
  });

async function submit(body: Record<string, unknown>, db = seed(), roles?: string[]) {
  vi.mocked(notifyNewApplication).mockClear();
  const res = await appFor(db, roles).request('/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ studentId: MY_CHILD, ...body }),
  });
  return { status: res.status, body: (await res.json()) as any, rows: db.rows('trial_requests') };
}

describe('POST /api/me/trial-requests', () => {
  // 擁有者 12-08：選班不選課程 —— 寫 class_id＋由班推的 course_id
  it('一次兩個班：拆成兩筆 pending，班與課程都寫，org 與送出者取 session', async () => {
    const { status, body, rows } = await submit({
      classIds: [C(1), C(2)],
      preferredTimes: '週六上午',
    });

    expect(status).toBe(201);
    expect(body.data.map((r: { classId: string }) => r.classId)).toEqual([C(1), C(2)]);
    expect(
      rows.map((r) => [r['class_id'], r['course_id'], r['status'], r['org_id'], r['requested_by']]),
    ).toEqual([
      [C(1), MATH, 'pending', ORG, 'parent-user'],
      [C(2), ENGLISH, 'pending', ORG, 'parent-user'],
    ]);
  });

  // #1731（計畫席 10-19 Q7 (b)）：一次送多個班＝同一次送出，管理員只收一則
  it('一次兩個班：只通知一次，兩門課都帶、筆數 2', async () => {
    const { rows } = await submit({ classIds: [C(1), C(2)] });
    expect(notifyNewApplication).toHaveBeenCalledTimes(1);
    const call = vi.mocked(notifyNewApplication).mock.calls[0]![1];
    expect(call).toMatchObject({ orgId: ORG, source: 'parent', kind: 'trial', requestCount: 2 });
    expect(call.applicationId).toBe(rows.map((r) => r['id'] as string).sort()[0]);
  });

  it('被擋下的（停開的課的班、別人孩子）：不通知', async () => {
    await submit({ classIds: [C(3)] });
    expect(notifyNewApplication).not.toHaveBeenCalled();
    await submit({ studentId: OTHER_CHILD, classIds: [C(1)] });
    expect(notifyNewApplication).not.toHaveBeenCalled();
  });

  it('同一個班送兩次（陣列重複）只建一筆', async () => {
    const { rows } = await submit({ classIds: [C(1), C(1)] });

    expect(rows).toHaveLength(1);
  });

  // 進行中的試聽一門課一筆（partial unique）：同一門課的兩個班一次送，直接講人話
  it('同一門課選了兩個班：400 SAME_COURSE，沒寫', async () => {
    const { status, body, rows } = await submit({ classIds: [C(1), C(7)] });

    expect(status).toBe(400);
    expect(body).toEqual({ error: '同一門課選一個班試聽就好', code: 'SAME_COURSE' });
    expect(rows).toHaveLength(0);
  });

  it('別人的孩子：403，沒寫', async () => {
    const { status, rows } = await submit({ studentId: OTHER_CHILD, classIds: [C(1)] });

    expect(status).toBe(403);
    expect(rows).toHaveLength(0);
  });

  it('混了別 org 的班：404，整批不寫', async () => {
    const { status, rows } = await submit({ classIds: [C(1), C(8)] });

    expect(status).toBe(404);
    expect(rows).toHaveLength(0);
  });

  // 可試聽班＝可報名（課程啟用、有今天以後的時段）且開放試聽；家長端不看開放線上報名
  it.each([
    ['關了試聽', C(4)],
    ['沒排時段', C(5)],
    ['課程停開', C(3)],
  ])('%s的班：409 CLASS_NOT_OPEN，整批不寫', async (_label, classId) => {
    const { status, body, rows } = await submit({ classIds: [C(1), classId] });

    expect(status).toBe(409);
    expect(body).toEqual({ error: '有班目前不開放試聽', code: 'CLASS_NOT_OPEN' });
    expect(rows).toHaveLength(0);
  });

  it('班沒開放線上報名：家長端照收試聽', async () => {
    expect((await submit({ classIds: [C(6)] })).status).toBe(201);
  });

  // 規格：「排除孩子已報名的課程」
  it.each(['active', 'pending_payment', 'suspended'])(
    '已經報名的課（%s）：409 ALREADY_ENROLLED，整批不寫',
    async (enrolled) => {
      const db = seed({
        enrollments: [
          {
            org_id: ORG,
            student_id: MY_CHILD,
            class_id: 'c1',
            status: enrolled,
            classes: { course_id: MATH },
          },
        ],
      });
      const { status, body, rows } = await submit({ classIds: [C(1), C(2)] }, db);

      expect(status).toBe(409);
      expect(body.code).toBe('ALREADY_ENROLLED');
      expect(rows).toHaveLength(0);
    },
  );

  it('同門課已有進行中的試聽（另一個班也算）：409 DUPLICATE_REQUEST', async () => {
    const db = seed({
      trial_requests: [
        { id: 't1', org_id: ORG, student_id: MY_CHILD, course_id: MATH, status: 'scheduled' },
      ],
    });
    const { status, body, rows } = await submit({ classIds: [C(7)] }, db);

    expect(status).toBe(409);
    expect(body.code).toBe('DUPLICATE_REQUEST');
    expect(rows).toHaveLength(1);
  });

  it('上次試聽已完成：可以再申請', async () => {
    const db = seed({
      trial_requests: [
        { id: 't1', org_id: ORG, student_id: MY_CHILD, course_id: MATH, status: 'completed' },
      ],
    });

    expect((await submit({ classIds: [C(1)] }, db)).status).toBe(201);
  });

  // 審核席 T1：送出成功的回應也帶分校名稱與電話（課程沒分校 → null）
  it('送出成功：回應帶各課程分校的名稱與電話', async () => {
    const db = withCampus({
      courses: [
        { id: MATH, org_id: ORG, is_active: true, campus_id: 'cp-main' },
        { id: ENGLISH, org_id: ORG, is_active: true, campus_id: null },
      ],
    });
    const { status, body } = await submit({ classIds: [C(1), C(2)] }, db);

    expect(status).toBe(201);
    const by = (id: string) => body.data.find((r: { courseId: string }) => r.courseId === id);
    expect([by(MATH).campusName, by(MATH).campusPhone]).toEqual(['總校', '02-2345-6789']);
    expect([by(ENGLISH).campusName, by(ENGLISH).campusPhone]).toEqual([null, null]);
  });

  // 已經寫進去了，讀分校失敗不該讓家長以為沒送出（列表重抓會有電話）
  it('寫入後讀分校失敗：照樣 201，分校欄位是 null', async () => {
    const db = failCampuses(
      withCampus({ courses: [{ id: MATH, org_id: ORG, is_active: true, campus_id: 'cp-main' }] }),
    );
    const { status, body, rows } = await submit({ classIds: [C(1)] }, db);

    expect(status).toBe(201);
    expect(rows).toHaveLength(1);
    expect([body.data[0].campusName, body.data[0].campusPhone]).toEqual([null, null]);
  });

  it('沒選班：400', async () => {
    expect((await submit({ classIds: [] })).status).toBe(400);
  });

  it('不是家長身分：403 NOT_PARENT', async () => {
    const { status, body } = await submit({ classIds: [C(1)] }, seed(), ['teacher']);

    expect(status).toBe(403);
    expect(body.code).toBe('NOT_PARENT');
  });
});

describe('GET /api/me/trial-requests', () => {
  it('只列自己孩子的', async () => {
    const db = seed({
      trial_requests: [
        { id: 't-mine', org_id: ORG, student_id: MY_CHILD, course_id: MATH, status: 'pending' },
        { id: 't-other', org_id: ORG, student_id: OTHER_CHILD, course_id: MATH, status: 'pending' },
      ],
    });
    const res = await appFor(db).request('/');
    const body = (await res.json()) as { data: Array<{ id: string }> };

    expect(res.status).toBe(200);
    expect(body.data.map((r) => r.id)).toEqual(['t-mine']);
  });

  // 12-07 提案第二段：安排好的試聽帶班與哪幾堂（照日期排、時間去掉秒、取消的標出來）；還沒安排是 null／空
  it('帶試聽的班與堂', async () => {
    const se = (date: string, status = 'scheduled') => ({
      sessions: { session_date: date, start_time: '18:30:00', end_time: '20:00:00', status },
    });
    const db = seed({
      trial_requests: [
        {
          id: 't-done',
          org_id: ORG,
          student_id: MY_CHILD,
          course_id: MATH,
          status: 'scheduled',
          trial_class: { name: '國一數學 A 班' },
          // 替身不排序：倒過來放
          trial_sessions: [se('2026-10-23'), se('2026-10-21', 'cancelled')],
        },
        { id: 't-wait', org_id: ORG, student_id: MY_CHILD, course_id: ENGLISH, status: 'pending' },
      ],
    });
    const body = (await (await appFor(db).request('/')).json()) as {
      data: Array<Record<string, unknown>>;
    };
    const pick = (id: string) => {
      const r = body.data.find((x) => x['id'] === id)!;
      return [r['className'], r['sessions']];
    };
    expect(pick('t-done')).toEqual([
      '國一數學 A 班',
      [
        { date: '2026-10-21', startTime: '18:30', endTime: '20:00', cancelled: true },
        { date: '2026-10-23', startTime: '18:30', endTime: '20:00', cancelled: false },
      ],
    ]);
    expect(pick('t-wait')).toEqual([null, []]);
  });

  // #1727 Q-b：試聽沒有取消鈕，詳情要放分校電話。課程的分校讀不到（別 org、沒這間）或沒填電話 → null
  it('帶課程所屬分校的名稱與電話；讀不到或沒電話 → null', async () => {
    const row = (id: string, campusId: string | null) => ({
      id,
      org_id: ORG,
      student_id: MY_CHILD,
      course_id: MATH,
      status: 'pending',
      courses: { name: '數學', campus_id: campusId },
    });
    const db = seed({
      campuses: [
        { id: 'cp-main', org_id: ORG, name: '總校', phone: '02-2345-6789' },
        { id: 'cp-nophone', org_id: ORG, name: '二校', phone: '  ' },
        { id: 'cp-foreign', org_id: 'org-2', name: '別家', phone: '03-000-0000' },
      ],
      trial_requests: [
        row('t-main', 'cp-main'),
        row('t-nophone', 'cp-nophone'),
        row('t-foreign', 'cp-foreign'),
        row('t-none', null),
      ],
    });
    const body = (await (await appFor(db).request('/')).json()) as {
      data: Array<Record<string, unknown>>;
    };
    const pick = (id: string) => {
      const r = body.data.find((x) => x['id'] === id)!;
      return [r['campusName'], r['campusPhone']];
    };
    expect(pick('t-main')).toEqual(['總校', '02-2345-6789']);
    expect(pick('t-nophone')).toEqual(['二校', null]);
    expect(pick('t-foreign')).toEqual([null, null]);
    expect(pick('t-none')).toEqual([null, null]);
  });

  // fail-closed：讀不到分校就回 500，不回一份「沒有電話」的列表讓家長以為補習班沒留電話
  it('讀分校失敗：500', async () => {
    const db = failCampuses(
      withCampus({
        trial_requests: [
          {
            id: 't1',
            org_id: ORG,
            student_id: MY_CHILD,
            course_id: MATH,
            status: 'pending',
            courses: { name: '數學', campus_id: 'cp-main' },
          },
        ],
      }),
    );
    const res = await appFor(db).request('/');

    expect(res.status).toBe(500);
  });
});

// 替身不看 select 欄位（一律回整列），上面的 spec 守不住「select 有沒有撈」—— 直接斷言（同 #1742 的做法）
describe('試聽申請的 select', () => {
  it('有撈試聽的班與堂，不再撈舊的排定三欄', () => {
    expect(SELECT).toContain('trial_class:classes(name)');
    expect(SELECT).toContain(
      'trial_sessions(sessions(session_date, start_time, end_time, status))',
    );
    expect(SELECT).not.toContain('scheduled_');
  });

  it('送出前的課程查詢有撈 campus_id（送出回應的分校靠它，審核席 T4）', () => {
    expect(COURSE_SELECT).toContain('campus_id');
    expect(COURSE_SELECT).toContain('is_active');
  });

  it('課程有撈 campus_id（分校電話靠它查）', () => {
    expect(SELECT).toMatch(/courses\([^)]*campus_id/);
  });
});
