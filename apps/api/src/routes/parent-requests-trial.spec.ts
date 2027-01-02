import { MealsChangedError } from '../lib/session-meals';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';

/**
 * 安排試聽（12-07 提案第二段）：`POST /api/parent-requests/trial/{id}/schedule` 的路由層 ——
 * 試聽費的權限、交易結果怎麼對成 HTTP、稽核。交易本身（班屬課程、堂屬班、作廢舊單、開試聽單）在
 * `contract/trial-schedule.contract.ts` 對真 Postgres 驗，這裡替身掉。
 */

const h = vi.hoisted(() => ({ schedule: vi.fn() }));
vi.mock('../lib/get-auth', () => ({ getAuth: () => ({ pool: {} }) }));
vi.mock('../lib/trial-schedule', () => ({
  scheduleTrial: (_pool: unknown, input: unknown) => h.schedule(input),
  unscheduleTrial: () => {
    throw new Error('unscheduleTrial 在 parent-requests.spec.ts 測');
  },
}));

const { default: parentRequestsRoute } = await import('./parent-requests');

const ORG = '00000000-0000-0000-0000-00000000000a';
const REQ = '00000000-0000-0000-0000-000000000001';
const CLASS = '00000000-0000-0000-0000-0000000000c1';
const S1 = '00000000-0000-0000-0000-0000000000e1';
const S2 = '00000000-0000-0000-0000-0000000000e2';

const BODY = { classId: CLASS, sessionIds: [S1, S2] };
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

const DONE = {
  status: 'done',
  className: '國一數學 A 班',
  sessions: [
    { id: S1, date: '2026-12-09', startTime: '17:00', endTime: '19:00' },
    { id: S2, date: '2026-12-11', startTime: '17:00', endTime: '19:00' },
  ],
  invoiceId: 'inv-1',
  invoiceNo: 'INV-0001',
  amount: 0,
  dueDate: '2026-12-22',
  voidedInvoiceId: null,
  enrolled: false,
  meals: MEALS,
};

function call(
  opts: { body?: unknown; permissions?: string[]; scope?: readonly string[] | null } = {},
) {
  const db = createMultiOrgDb({ audit_logs: [], profiles: [] });
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', ORG);
    set('userId', 'admin-1');
    set('roles', ['admin']);
    set('permissions', opts.permissions ?? ['manage_students']);
    set('campusScope', opts.scope === undefined ? null : opts.scope);
    await next();
  });
  app.route('/', parentRequestsRoute as unknown as Hono);
  const res = app.request(
    `/trial/${REQ}/schedule`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(opts.body ?? BODY),
    },
    {},
    { waitUntil: () => undefined, passThroughOnException: () => undefined } as never,
  );
  return { db, res };
}

beforeEach(() => {
  h.schedule.mockReset().mockResolvedValue(DONE);
});

describe('POST /api/parent-requests/trial/{id}/schedule', () => {
  it('免費試聽：manage_students 就能安排；交易拿到班、堂、試聽費 0、範圍、台北今天；回試聽單與堂', async () => {
    const { db, res: pending } = call({ scope: ['campus-a'] });
    const res = await pending;
    expect(res.status).toBe(200);
    expect(h.schedule).toHaveBeenCalledWith({
      orgId: ORG,
      userId: 'admin-1',
      requestId: REQ,
      scope: ['campus-a'],
      classId: CLASS,
      sessionIds: [S1, S2],
      fee: 0,
      today: getCurrentTaipeiDateString(),
      batchId: expect.any(String),
    });
    expect(((await res.json()) as any).data).toEqual({
      className: '國一數學 A 班',
      sessions: DONE.sessions,
      invoiceId: 'inv-1',
      invoiceNo: 'INV-0001',
      amount: 0,
      dueDate: '2026-12-22',
      enrolled: false,
      meals: MEALS,
    });
    const audit = db.rows('audit_logs');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ resource_type: 'trial_request', resource_id: REQ });
    expect(audit[0]!['details']).toMatchObject({
      after: { status: 'scheduled', classId: CLASS, sessionDates: ['2026-12-09', '2026-12-11'] },
      invoice_id: 'inv-1',
      amount: 0,
    });
  });

  it('便當：預覽不記稽核；送出帶選擇，稽核記下怎麼選；對不上 409（#3765）', async () => {
    const dry = call({ body: { ...BODY, dryRun: true } });
    expect(((await (await dry.res).json()) as any).data.meals).toEqual(MEALS);
    expect(h.schedule.mock.calls[0]![0]).toMatchObject({ preview: true });
    expect(dry.db.rows('audit_logs')).toHaveLength(0);

    const real = call({ body: { ...BODY, meals: CHOICE } });
    expect((await real.res).status).toBe(200);
    const sent = h.schedule.mock.calls[1]![0] as { batchId: string };
    expect(sent).toMatchObject({ mealChoice: CHOICE });
    expect((real.db.rows('audit_logs')[0]!['details'] as any).meals).toEqual({
      batchId: sent.batchId,
      cancelled: [CHOSEN],
      kept: [],
      restored: [],
      notRestored: [],
    });

    h.schedule.mockRejectedValueOnce(new MealsChangedError());
    const stale = call({ body: { ...BODY, meals: CHOICE } });
    const res = await stale.res;
    expect([res.status, ((await res.json()) as any).code]).toEqual([409, 'MEALS_CHANGED']);
    expect(stale.db.rows('audit_logs')).toHaveLength(0);
  });

  it('收試聽費沒有財務權限：403，不進交易', async () => {
    const res = await call({ body: { ...BODY, fee: 300 } }).res;
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).code).toBe('FINANCE_REQUIRED');
    expect(h.schedule).not.toHaveBeenCalled();
  });

  it('有財務權限可以收試聽費', async () => {
    const res = await call({
      body: { ...BODY, fee: 300 },
      permissions: ['manage_students', 'manage_finance'],
    }).res;
    expect(res.status).toBe(200);
    expect(h.schedule.mock.calls[0]![0]).toMatchObject({ fee: 300 });
  });

  it('改安排：稽核記作廢的舊單', async () => {
    h.schedule.mockResolvedValueOnce({ ...DONE, voidedInvoiceId: 'inv-old' });
    const { db, res } = call();
    expect((await res).status).toBe(200);
    expect(db.rows('audit_logs')[0]!['details']).toMatchObject({ voidedInvoiceId: 'inv-old' });
  });

  it.each([
    [{}, '沒選班'],
    [{ classId: CLASS }, '沒勾堂'],
    [{ classId: CLASS, sessionIds: [] }, '勾 0 堂'],
    [{ ...BODY, fee: -1 }, '試聽費負數'],
    [{ ...BODY, fee: 1.5 }, '試聽費小數'],
  ])('body 不合法（%j，%s）：400，不進交易', async (body: unknown, _label: string) => {
    expect((await call({ body }).res).status).toBe(400);
    expect(h.schedule).not.toHaveBeenCalled();
  });

  it.each([
    ['not-found', 404, 'NOT_FOUND', '找不到這筆申請'],
    ['not-schedulable', 409, 'NOT_SCHEDULABLE', '這筆試聽已經完成或取消，不能再安排'],
    ['class-mismatch', 400, 'CLASS_MISMATCH', '這個班不是這門課的班，請重新選班'],
    ['session-mismatch', 400, 'SESSION_MISMATCH', '有堂不在這個班、已經取消或已經過了，請重新勾選'],
    ['already-in-class', 409, 'ALREADY_IN_CLASS', '他已經在這班，不用再試聽'],
    ['paid', 409, 'TRIAL_INVOICE_PAID', '這張試聽單收過錢，先到帳單處理退款再改安排'],
  ])('交易回 %s → %i %s，講人話，不記稽核', async (status, code, errCode, message) => {
    h.schedule.mockResolvedValueOnce({ status });
    const { db, res } = call();
    const r = await res;
    expect(r.status).toBe(code);
    expect(await r.json()).toEqual({ error: message, code: errCode });
    expect(db.rows('audit_logs')).toHaveLength(0);
  });

  it('交易丟例外：500，不記稽核', async () => {
    h.schedule.mockRejectedValueOnce(new Error('boom'));
    const { db, res } = call();
    expect((await res).status).toBe(500);
    expect(db.rows('audit_logs')).toHaveLength(0);
  });
});
