import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { altchaPayload } from '../../test-utils/altcha-payload';
import { createMultiOrgDb } from '../../test-utils/multi-org-db';
import { publicOrgMiddleware } from '../../lib/public-org';
import trialRoute from './trial-applications';

/**
 * #1124：公開試聽申請（免登入）。同 #1123 寫進 `public_applications`（`kind='trial'`），不寫 `trial_requests`。
 * 擁有者 12-08：**選班不選課程**，班要是「可試聽班」（可報名、開放線上報名、開放試聽）；targets 寫 class_id。試聽沒有候補。
 */

const ORG = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const TODAY = '2026-10-04';
const COURSE = id(21);

const cls = (cid: string, extra: Record<string, unknown> = {}) => ({
  id: cid,
  org_id: ORG,
  course_id: COURSE,
  campus_id: 'c1',
  is_active: true,
  end_date: null,
  is_public_enrollment: true,
  is_trial_open: true,
  courses: { is_active: true },
  schedules: [{ effective_from: '2026-09-01', effective_to: null }],
  ...extra,
});

function seed(extra: Record<string, Array<Record<string, unknown>>> = {}) {
  return createMultiOrgDb({
    organizations: [{ id: ORG, slug: 'demo' }],
    classes: [
      cls(id(11)),
      cls(id(12), { end_date: '2026-10-03' }),
      cls(id(13), { courses: { is_active: false } }),
      cls(id(14), { org_id: ORG_B }),
      cls(id(15), { is_public_enrollment: false }),
      cls(id(16), { is_trial_open: false }),
      cls(id(17), { schedules: [] }),
      cls(id(18), { is_active: false }),
      cls(id(19)),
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
  parent: { name: '林爸爸', email: 'dad@example.test', relation: 'father' },
  student: { name: '林小美', grade: 'P5', school: '信義國小' },
  classIds: [id(11)],
  consent: true,
  ...extra,
});

async function post(db: ReturnType<typeof seed>, payload: unknown, slug = 'demo') {
  const app = new Hono();
  app.use('*', async (c, next) => {
    (c as unknown as { set: (k: string, v: unknown) => void }).set('supabase', db.client);
    await next();
  });
  app.use('*', publicOrgMiddleware);
  app.route('/', trialRoute as unknown as Hono);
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

describe('POST /api/public/trial-applications', () => {
  it('寫 kind=trial 的申請＋每班一列（class_id、沒有候補）', async () => {
    const db = seed();
    const { res, json } = await post(
      db,
      body({ classIds: [id(11), id(19)], preferredTimes: ' 週三晚上 ' }),
    );

    expect(res.status).toBe(201);
    const [app] = db.rows('public_applications');
    expect(app).toMatchObject({
      org_id: ORG,
      kind: 'trial',
      parent_email: 'dad@example.test',
      parent_phone: null,
      student_grade: 'P5',
      preferred_times: '週三晚上',
      preferred_start_date: null,
    });
    expect(json).toEqual({ id: app!['id'], alreadyReceived: false });
    expect(
      db
        .rows('public_application_targets')
        .map((t) => [t['class_id'], t['course_id'] ?? null, t['is_waitlist']]),
    ).toEqual([
      [id(11), null, false],
      [id(19), null, false],
    ]);
  });

  it.each([
    ['已結束的班', id(12)],
    ['課程停用的班', id(13)],
    ['別 org 的班', id(14)],
    ['關掉公開報名的班（#1665 Q5）', id(15)],
    ['關掉試聽的班（擁有者 12-08）', id(16)],
    ['沒排時段的班（擁有者 12-08）', id(17)],
    ['停用的班', id(18)],
    ['不存在的班', id(99)],
  ])('%s：400 INVALID_CLASS，整筆不寫', async (_label, classId) => {
    const db = seed();
    const { res, json } = await post(db, body({ classIds: [id(11), classId] }));

    expect(res.status).toBe(400);
    expect(json).toEqual({
      error: '選的班目前不開放試聽，請重新整理後再選',
      code: 'INVALID_CLASS',
    });
    expect(db.rows('public_applications')).toHaveLength(0);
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

  it('不收的申請不發通知', async () => {
    const db = seed();
    expect((await post(db, body({ classIds: [id(14)] }))).res.status).toBe(400);
    expect(db.rows('notifications')).toHaveLength(0);
  });

  // 擁有者 12-08：同一聯絡方式 7 天內對同一班重送 → 200「已收到」，不新增
  it('同 Email 3 天前試聽過同一班：200 已收到、不新增；別的班照收', async () => {
    const old = {
      id: 'app-old',
      org_id: ORG,
      kind: 'trial',
      parent_email: 'dad@example.test',
      created_at: '2026-10-01T05:00:00Z',
    };
    const make = () =>
      seed({
        public_applications: [old],
        public_application_targets: [{ application_id: 'app-old', class_id: id(11) }],
      });

    const again = make();
    const dup = await post(again, body());
    expect(dup.res.status).toBe(200);
    expect(dup.json).toEqual({ id: 'app-old', alreadyReceived: true });
    expect(again.rows('public_applications')).toHaveLength(1);

    const other = make();
    expect((await post(other, body({ classIds: [id(19)] }))).res.status).toBe(201);
  });

  it('聯絡方式、同意、空清單、未開放：跟報名同一套檢查', async () => {
    expect(
      (await post(seed(), body({ parent: { name: '林爸爸', relation: 'father' } }))).json.code,
    ).toBe('EMAIL_OR_PHONE_REQUIRED');
    expect((await post(seed(), body({ consent: false }))).res.status).toBe(400);
    expect((await post(seed(), body({ classIds: [] }))).res.status).toBe(400);
    expect((await post(seed(), body(), '')).json.code).toBe('PUBLIC_DISABLED');
  });
});
