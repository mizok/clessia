import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import { restBackedClassWritePool } from '../test-utils/rest-backed-class-write-pool';
import classesRoute from './classes';

/**
 * #1175：班級的目錄參考價（`classes.default_fee_template_id`）。
 *
 * 它改的是家長在目錄上看到的價錢，所以寫入要 `manage_finance`（`/api/fee-templates` 連讀都要它），
 * 不是班級本身的 `manage_courses`。範本要屬於本 org（c1）且仍在使用（停用的價目表不再對外報價）。
 * 斷言一律寫 `code` —— 只看 status 的話別的 400／403 也會讓它綠。
 */

const ORG_A = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

const CLASS_A = id(101);
const COURSE_A = id(111);
const FEE_A = id(201);
const FEE_A_INACTIVE = id(202);
const FEE_B = id(203);

/** `db.rows()` 回的是複本，改它不會進替身 —— 初始值從這裡給 */
function seed(currentFee: string | null = null) {
  return createMultiOrgDb({
    courses: [{ id: COURSE_A, org_id: ORG_A, campus_id: id(301), is_active: true }],
    classes: [
      {
        id: CLASS_A,
        org_id: ORG_A,
        name: 'A 班',
        is_active: true,
        default_fee_template_id: currentFee,
      },
    ],
    fee_templates: [
      { id: FEE_A, org_id: ORG_A, is_active: true },
      { id: FEE_A_INACTIVE, org_id: ORG_A, is_active: false },
      { id: FEE_B, org_id: ORG_B, is_active: true },
    ],
  });
}

type Db = ReturnType<typeof seed>;

function call(db: Db, method: string, path: string, body: unknown, permissions: string[]) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', ORG_A);
    set('userId', 'admin-a');
    set('roles', ['admin']);
    set('permissions', permissions);
    set('campusScope', null);
    // 開新班要先按住課程（`course-hold.ts`）
    set('auth', { pool: restBackedClassWritePool(db.client as never) });
    await next();
  });
  app.route('/', classesRoute as unknown as Hono);
  return app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const feeOf = (db: Db) =>
  db.rows('classes').find((r) => r['id'] === CLASS_A)?.['default_fee_template_id'];

describe('PUT /api/classes/:id —— defaultFeeTemplateId（#1175）', () => {
  it('有 manage_finance：寫入，回應帶 id', async () => {
    const db = seed();
    const res = await call(db, 'PUT', `/${CLASS_A}`, { defaultFeeTemplateId: FEE_A }, [
      'manage_courses',
      'manage_finance',
    ]);

    expect(res.status).toBe(200);
    expect(((await res.json()) as any).data.defaultFeeTemplateId).toBe(FEE_A);
    expect(feeOf(db)).toBe(FEE_A);
  });

  it('可以清空（null）', async () => {
    const db = seed(FEE_A);
    expect(feeOf(db)).toBe(FEE_A);
    const res = await call(db, 'PUT', `/${CLASS_A}`, { defaultFeeTemplateId: null }, [
      'manage_finance',
    ]);

    expect(res.status).toBe(200);
    expect(feeOf(db)).toBeNull();
  });

  it('沒有 manage_finance：403 FEE_TEMPLATE_FORBIDDEN，整筆沒寫（連清空也不行）', async () => {
    const db = seed();
    const res = await call(db, 'PUT', `/${CLASS_A}`, { name: '改名', defaultFeeTemplateId: null }, [
      'manage_courses',
    ]);

    expect(res.status).toBe(403);
    expect(((await res.json()) as any).code).toBe('FEE_TEMPLATE_FORBIDDEN');
    expect(db.rows('classes')[0]!['name']).toBe('A 班');
  });

  it('沒有 manage_finance、body 不帶這個 key：其他欄位照改（前端不畫就不送）', async () => {
    const db = seed();
    const res = await call(db, 'PUT', `/${CLASS_A}`, { name: '改名' }, ['manage_courses']);

    expect(res.status).toBe(200);
    expect(db.rows('classes')[0]!['name']).toBe('改名');
  });

  it('別 org 的範本：400 INVALID_FEE_TEMPLATE', async () => {
    const db = seed();
    const res = await call(db, 'PUT', `/${CLASS_A}`, { defaultFeeTemplateId: FEE_B }, ['*']);

    expect(res.status).toBe(400);
    expect(((await res.json()) as any).code).toBe('INVALID_FEE_TEMPLATE');
    expect(feeOf(db)).toBeNull();
  });

  it('停用的範本：400 INVALID_FEE_TEMPLATE', async () => {
    const db = seed();
    const res = await call(db, 'PUT', `/${CLASS_A}`, { defaultFeeTemplateId: FEE_A_INACTIVE }, [
      '*',
    ]);

    expect(res.status).toBe(400);
    expect(((await res.json()) as any).code).toBe('INVALID_FEE_TEMPLATE');
  });
});

describe('POST /api/classes —— defaultFeeTemplateId（#1175）', () => {
  const body = { courseId: COURSE_A, name: '新班', defaultFeeTemplateId: FEE_A };

  it('有 manage_finance：建班時一起寫', async () => {
    const db = seed();
    const res = await call(db, 'POST', '/', body, ['manage_courses', 'manage_finance']);

    expect(res.status).toBe(201);
    expect(db.rows('classes').find((r) => r['name'] === '新班')?.['default_fee_template_id']).toBe(
      FEE_A,
    );
  });

  it('沒有 manage_finance：403 FEE_TEMPLATE_FORBIDDEN，班沒建', async () => {
    const db = seed();
    const res = await call(db, 'POST', '/', body, ['manage_courses']);

    expect(res.status).toBe(403);
    expect(((await res.json()) as any).code).toBe('FEE_TEMPLATE_FORBIDDEN');
    expect(db.rows('classes').some((r) => r['name'] === '新班')).toBe(false);
  });

  it('別 org 的範本：400 INVALID_FEE_TEMPLATE，班沒建', async () => {
    const db = seed();
    const res = await call(db, 'POST', '/', { ...body, defaultFeeTemplateId: FEE_B }, ['*']);

    expect(res.status).toBe(400);
    expect(((await res.json()) as any).code).toBe('INVALID_FEE_TEMPLATE');
    expect(db.rows('classes').some((r) => r['name'] === '新班')).toBe(false);
  });
});

/** #1118：推薦加選的人工標記。門檻就是班級本身的 `manage_courses`（掛載層擋），不是錢 */
describe('PUT /api/classes/:id —— isRecommended（#1118）', () => {
  it('寫入並回在回應裡；沒帶 key 不動', async () => {
    const db = seed();
    const res = await call(db, 'PUT', `/${CLASS_A}`, { isRecommended: true }, ['manage_courses']);

    expect(res.status).toBe(200);
    expect(((await res.json()) as any).data.isRecommended).toBe(true);
    expect(db.rows('classes')[0]!['is_recommended']).toBe(true);

    await call(db, 'PUT', `/${CLASS_A}`, { name: '改名' }, ['manage_courses']);
    expect(db.rows('classes')[0]!['is_recommended']).toBe(true);
  });
});

/** #1665 Q5：班級開放公開報名的旗標。同 isRecommended，門檻是 `manage_courses` */
describe('PUT /api/classes/:id —— isPublicEnrollment（#1665）', () => {
  it('沒撈到欄位時回 DB 預設 true；寫入 false 後回 false；沒帶 key 不動', async () => {
    const db = seed();
    const first = await call(db, 'PUT', `/${CLASS_A}`, { name: '改名' }, ['manage_courses']);
    expect(((await first.json()) as any).data.isPublicEnrollment).toBe(true);

    const res = await call(db, 'PUT', `/${CLASS_A}`, { isPublicEnrollment: false }, [
      'manage_courses',
    ]);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).data.isPublicEnrollment).toBe(false);
    expect(db.rows('classes')[0]!['is_public_enrollment']).toBe(false);

    await call(db, 'PUT', `/${CLASS_A}`, { name: '再改名' }, ['manage_courses']);
    expect(db.rows('classes')[0]!['is_public_enrollment']).toBe(false);
  });
});

/** 擁有者 12-08：管理端「開放試聽」開關，跟「開放線上報名」並排 */
describe('classes —— isTrialOpen（擁有者 12-08）', () => {
  it('PUT 帶 false：寫進 is_trial_open=false、回應 false；沒帶 key 不動', async () => {
    const db = seed();
    const first = await call(db, 'PUT', `/${CLASS_A}`, { name: '改名' }, ['manage_courses']);
    expect(((await first.json()) as any).data.isTrialOpen).toBe(true);

    const res = await call(db, 'PUT', `/${CLASS_A}`, { isTrialOpen: false }, ['manage_courses']);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).data.isTrialOpen).toBe(false);
    expect(db.rows('classes')[0]!['is_trial_open']).toBe(false);

    await call(db, 'PUT', `/${CLASS_A}`, { name: '再改名' }, ['manage_courses']);
    expect(db.rows('classes')[0]!['is_trial_open']).toBe(false);
  });

  it('POST 帶 false：insert 帶 is_trial_open=false；不帶：不寫（DB 預設 true）', async () => {
    const db = seed();
    const off = await call(
      db,
      'POST',
      '/',
      { courseId: COURSE_A, name: '不試聽班', isTrialOpen: false },
      ['manage_courses'],
    );
    expect(off.status).toBe(201);
    expect(db.rows('classes').find((r) => r['name'] === '不試聽班')?.['is_trial_open']).toBe(false);

    await call(db, 'POST', '/', { courseId: COURSE_A, name: '預設班' }, ['manage_courses']);
    expect(db.rows('classes').find((r) => r['name'] === '預設班')).not.toHaveProperty(
      'is_trial_open',
    );
  });
});

/** A6 新增班級表單有「狀態」：建班時可以直接建成停用；不帶就不寫（DB 預設 true） */
describe('POST /api/classes —— isActive', () => {
  it('帶 false：建成停用；不帶：不寫這個欄位', async () => {
    const db = seed();
    const off = await call(
      db,
      'POST',
      '/',
      { courseId: COURSE_A, name: '停用班', isActive: false },
      ['manage_courses'],
    );
    expect(off.status).toBe(201);
    expect(db.rows('classes').find((r) => r['name'] === '停用班')?.['is_active']).toBe(false);

    await call(db, 'POST', '/', { courseId: COURSE_A, name: '預設班' }, ['manage_courses']);
    expect(db.rows('classes').find((r) => r['name'] === '預設班')).not.toHaveProperty('is_active');
  });
});
