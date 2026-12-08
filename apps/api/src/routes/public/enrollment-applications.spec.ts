import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { altchaPayload } from '../../test-utils/altcha-payload';
import { createMultiOrgDb } from '../../test-utils/multi-org-db';
import { publicOrgMiddleware } from '../../lib/public-org';
import { PHONE_FORMAT_ERROR } from './application-common';
import applicationsRoute from './enrollment-applications';

/**
 * #1123：公開報名送出（免登入）。寫進 `public_applications`（未驗證的申請），不建家長、學生、帳號 ——
 * 那是首次收款時的事（rules/enrollment-rules.md 1.4）。班與額滿一律伺服器判定，不信前端。
 */

const ORG = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const TODAY = '2026-10-04';

const cls = (cid: string, extra: Record<string, unknown> = {}) => ({
  id: cid,
  org_id: ORG,
  name: `班 ${cid.slice(-2)}`,
  campus_id: 'c1',
  max_students: 2,
  is_active: true,
  end_date: null,
  is_public_enrollment: true,
  courses: { is_active: true },
  // 可報名班要有今天以後的時段（擁有者 12-08）；替身回整列，時段直接掛在列上
  schedules: [{ effective_from: '2026-09-01', effective_to: null }],
  ...extra,
});

function seed(extra: Record<string, Array<Record<string, unknown>>> = {}) {
  return createMultiOrgDb({
    organizations: [{ id: ORG, slug: 'demo' }],
    classes: [
      cls(id(11)),
      cls(id(12)), // 額滿
      cls(id(13), { is_active: false }),
      cls(id(14), { end_date: '2026-10-03' }),
      cls(id(15), { courses: { is_active: false } }),
      cls(id(16), { org_id: ORG_B }),
      cls(id(17), { is_public_enrollment: false }),
      cls(id(18), { schedules: [{ effective_from: '2026-09-01', effective_to: '2026-10-03' }] }),
      cls(id(19), { name: '秋季衝刺班', end_date: '2026-11-30' }),
      cls(id(20), { name: '冬季班', end_date: '2027-01-31' }),
    ],
    enrollments: [
      { org_id: ORG, class_id: id(12), student_id: 's1', status: 'active' },
      { org_id: ORG, class_id: id(12), student_id: 's2', status: 'pending_payment' },
      { org_id: ORG, class_id: id(11), student_id: 's3', status: 'withdrawn' },
    ],
    public_applications: [],
    public_application_targets: [],
    // #1693：分校 c1 有 manage_students 的管理員
    staff: [{ id: 'st-1', user_id: 'u-admin', org_id: ORG, status: 'active' }],
    user_roles: [{ user_id: 'u-admin', role: 'admin', permissions: ['manage_students'] }],
    staff_campuses: [{ staff_id: 'st-1', campus_id: 'c1' }],
    notifications: [],
    ...extra,
  });
}

const body = (extra: Record<string, unknown> = {}) => ({
  parent: { name: ' 王媽媽 ', phone: '0912-345-678', relation: 'mother' },
  student: { name: '王小明', grade: 'J2', school: '信義國中' },
  classIds: [id(11)],
  consent: true,
  ...extra,
});

async function post(
  db: ReturnType<typeof seed>,
  payload: unknown,
  slug: string | undefined = 'demo',
) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    (c as unknown as { set: (k: string, v: unknown) => void }).set('supabase', db.client);
    await next();
  });
  app.use('*', publicOrgMiddleware);
  app.route('/', applicationsRoute as unknown as Hono);
  const res = await app.request(
    '/',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // 機器人驗證另有 abuse-guard.spec；這裡一律附有效解答
      body: JSON.stringify({ captchaToken: await altchaPayload(), ...(payload as object) }),
    },
    { PUBLIC_ORG_SLUG: slug, BETTER_AUTH_SECRET: 'test-secret' },
  );
  return { res, json: (await res.json()) as any };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${TODAY}T04:00:00Z`));
});
afterEach(() => vi.useRealTimers());

describe('POST /api/public/enrollment-applications', () => {
  it('寫一筆申請＋每班一列；手機去掉分隔、名字 trim、同意時間是伺服器時間', async () => {
    const db = seed();
    const { res, json } = await post(db, body({ classIds: [id(11), id(12)], note: '想週三上課' }));

    expect(res.status).toBe(201);
    const [app] = db.rows('public_applications');
    expect(app).toMatchObject({
      org_id: ORG,
      kind: 'enrollment',
      parent_name: '王媽媽',
      parent_phone: '0912345678',
      parent_email: null,
      parent_relation: 'mother',
      student_grade: 'J2',
      note: '想週三上課',
      consented_at: `${TODAY}T04:00:00.000Z`,
    });
    expect(json).toEqual({ id: app!['id'], waitlistClassIds: [id(12)], alreadyReceived: false });
    const targets = db.rows('public_application_targets');
    expect(targets.map((t) => [t['class_id'], t['is_waitlist']])).toEqual([
      [id(11), false],
      [id(12), true], // 額滿：上限 2、active＋pending_payment 2（withdrawn 不算）
    ]);
    expect(targets.every((t) => t['application_id'] === app!['id'])).toBe(true);
  });

  it.each([
    ['別 org 的班', id(16)],
    ['停用的班', id(13)],
    ['已結束的班', id(14)],
    ['課程停用的班', id(15)],
    ['不存在的班', id(99)],
    ['關掉公開報名的班（#1665 Q5）', id(17)],
    ['時段都已結束的班（擁有者 12-08）', id(18)],
  ])('%s：400 INVALID_CLASS，整筆不寫', async (_label, classId) => {
    const db = seed();
    const { res, json } = await post(db, body({ classIds: [id(11), classId] }));

    expect(res.status).toBe(400);
    expect(json.code).toBe('INVALID_CLASS');
    expect(db.rows('public_applications')).toHaveLength(0);
    expect(db.rows('public_application_targets')).toHaveLength(0);
    expect(db.rows('notifications')).toHaveLength(0);
  });

  it('送出成功：通知班所在分校有 manage_students 的管理員（#1693）', async () => {
    const db = seed();
    const { json } = await post(db, body());

    expect(db.rows('notifications')).toEqual([
      expect.objectContaining({
        user_id: 'u-admin',
        kind: 'application_received',
        dedupe_key: `application:${json.id}`,
      }),
    ]);
  });

  it('沒有 email 也沒有手機：400 EMAIL_OR_PHONE_REQUIRED', async () => {
    const { res, json } = await post(
      seed(),
      body({ parent: { name: '王媽媽', relation: 'mother' } }),
    );

    expect(res.status).toBe(400);
    expect(json.code).toBe('EMAIL_OR_PHONE_REQUIRED');
  });

  // 擁有者 12-08：收手機、市話、+ 國際碼，正規化後存（限流、去重靠它比對）；分機不收
  it.each([
    ['0912-345-678', '0912345678'],
    ['(02) 2345-6789', '0223456789'],
    ['037-123456', '037123456'],
    ['+886 912 345 678', '0912345678'],
    ['+886-2-2345-6789', '0223456789'],
    ['+1 415 555 0100', '+14155550100'],
  ])('電話 %s：收，存成 %s', async (phone, stored) => {
    const db = seed();
    const { res } = await post(db, body({ parent: { name: '王媽媽', phone, relation: 'mother' } }));

    expect(res.status).toBe(201);
    expect(db.rows('public_applications')[0]!['parent_phone']).toBe(stored);
  });

  it.each(['12345', '02-2345-6789#123', '02-2345-6789 ext 12', '02-2345-6789轉12', '0912-345-67'])(
    '電話 %s：400，不寫',
    async (phone) => {
      const db = seed();
      const { res, json } = await post(
        db,
        body({ parent: { name: '王媽媽', phone, relation: 'mother' } }),
      );

      expect(res.status).toBe(400);
      expect(JSON.stringify(json)).toContain(PHONE_FORMAT_ERROR);
      expect(db.rows('public_applications')).toHaveLength(0);
    },
  );

  // 擁有者 12-08：期望開始日要在今天～所選班最早的結束日之間，講人話
  it.each([
    ['早於今天', '2026-10-03', '期望開始日已經過了，請選今天或之後的日期'],
    ['晚於班的結束日', '2026-12-01', '「秋季衝刺班」11/30 就結束了，期望開始日請選在這之前'],
  ])('期望開始日%s：400 INVALID_START_DATE，不寫', async (_label, date, message) => {
    const db = seed();
    const { res, json } = await post(
      db,
      body({ classIds: [id(11), id(19)], preferredStartDate: date }),
    );

    expect(res.status).toBe(400);
    expect(json).toEqual({ error: message, code: 'INVALID_START_DATE' });
    expect(db.rows('public_applications')).toHaveLength(0);
  });

  // 審核席 L10：兩個班結束日不同，取**最早**結束的那班（不是最晚的）
  it('選兩個班、開始日落在兩班結束日之間：400，講的是先結束的那班', async () => {
    const db = seed();
    // 晚結束的排前面：排序方向錯就會挑到冬季班、收下
    const { res, json } = await post(
      db,
      body({ classIds: [id(20), id(19)], preferredStartDate: '2026-12-15' }),
    );

    expect(res.status).toBe(400);
    expect(json).toEqual({
      error: '「秋季衝刺班」11/30 就結束了，期望開始日請選在這之前',
      code: 'INVALID_START_DATE',
    });
    expect(db.rows('public_applications')).toHaveLength(0);
  });

  it.each(['2026-10-04', '2026-11-30'])('期望開始日 %s（今天、班結束那天）：收', async (date) => {
    const { res } = await post(seed(), body({ classIds: [id(19)], preferredStartDate: date }));

    expect(res.status).toBe(201);
  });

  describe('去重（擁有者 12-08）：同一手機或 Email 7 天內對同一班重送', () => {
    const earlier = (when: string, extra: Record<string, unknown> = {}) => ({
      id: 'app-old',
      org_id: ORG,
      kind: 'enrollment',
      parent_phone: '0912345678',
      parent_email: null,
      created_at: when,
      ...extra,
    });
    const seedWith = (app: Record<string, unknown>, classId = id(11)) =>
      seed({
        public_applications: [app],
        public_application_targets: [{ application_id: app['id'], class_id: classId }],
      });

    it('同手機 6 天前送過同一班：200「已收到」、回那筆 id，不新增也不通知', async () => {
      const db = seedWith(earlier('2026-09-28T05:00:00Z'));
      const { res, json } = await post(db, body());

      expect(res.status).toBe(200);
      expect(json).toEqual({ id: 'app-old', waitlistClassIds: [], alreadyReceived: true });
      expect(db.rows('public_applications')).toHaveLength(1);
      expect(db.rows('notifications')).toHaveLength(0);
    });

    it('同 Email（大小寫不同）送過同一班：一樣算重送', async () => {
      const db = seedWith(
        earlier('2026-10-03T05:00:00Z', { parent_phone: null, parent_email: 'Wang@Example.com' }),
      );
      const { res, json } = await post(
        db,
        body({ parent: { name: '王媽媽', email: 'wang@example.com', relation: 'mother' } }),
      );

      expect(res.status).toBe(200);
      expect(json.alreadyReceived).toBe(true);
    });

    it('超過 7 天、別的班、試聽送過的都不算：照常新增', async () => {
      for (const db of [
        seedWith(earlier('2026-09-26T05:00:00Z')),
        seedWith(earlier('2026-10-03T05:00:00Z'), id(19)),
        seedWith(earlier('2026-10-03T05:00:00Z', { kind: 'trial' })),
      ]) {
        const { res } = await post(db, body());
        expect(res.status).toBe(201);
        expect(db.rows('public_applications')).toHaveLength(2);
      }
    });

    it('一次選兩班、其中一班送過：只寫新的那班', async () => {
      const db = seedWith(earlier('2026-10-03T05:00:00Z'));
      const { res, json } = await post(db, body({ classIds: [id(11), id(19)] }));

      expect(res.status).toBe(201);
      expect(json.alreadyReceived).toBe(false);
      const fresh = db
        .rows('public_application_targets')
        .filter((t) => t['application_id'] === json.id);
      expect(fresh.map((t) => t['class_id'])).toEqual([id(19)]);
    });
  });

  it('沒勾同意：400，不寫', async () => {
    const db = seed();
    const { res } = await post(db, body({ consent: false }));

    expect(res.status).toBe(400);
    expect(db.rows('public_applications')).toHaveLength(0);
  });

  it('沒選班：400', async () => {
    const { res } = await post(seed(), body({ classIds: [] }));

    expect(res.status).toBe(400);
  });

  it('部署沒開公開頁：404 PUBLIC_DISABLED，不寫', async () => {
    const db = seed();
    const { res, json } = await post(db, body(), ''); // 空字串＝設了但沒填（undefined 會吃到參數預設值 demo）

    expect(res.status).toBe(404);
    expect(json.code).toBe('PUBLIC_DISABLED');
    expect(db.rows('public_applications')).toHaveLength(0);
  });
});
