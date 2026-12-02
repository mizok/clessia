import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import invoicesRoute from './invoices';

/**
 * `GET /api/invoices` 每列帶 `lastContactAt`（#2651 N-10）：這位學生的家長最近一次被聯絡（contact_logs 最新一筆）。
 * contact_logs 不綁帳單（計畫席 12-02 裁）—— 儀表板為沒到班打的電話也算。沒聯絡過是 null；讀不到回 500，不假裝「還沒聯絡」。
 */

const ORG = 'org-a';
const invoice = (id: string, studentId: string) => ({
  id,
  org_id: ORG,
  invoice_no: null,
  student_id: studentId,
  issued_at: '2026-03-01',
  // 已過期：推導路徑（dueState=overdue）也撈得到這幾張
  due_date: '2026-03-01',
  note: null,
  voided_at: null,
  students: { name: studentId, grade: null },
  invoice_items: [],
  payment_records: [],
});
const log = (studentId: string, at: string, org = ORG) => ({
  id: `${studentId}-${at}`,
  org_id: org,
  student_id: studentId,
  channel: 'phone',
  created_at: at,
});

async function list(failContacts = false, path = '/') {
  const db = createMultiOrgDb({
    invoices: [invoice('i1', 's1'), invoice('i2', 's1'), invoice('i3', 's2')],
    contact_logs: [
      log('s1', '2026-03-05T10:00:00+08:00'),
      log('s1', '2026-03-09T17:42:00+08:00'),
      log('s1', '2026-03-07T09:00:00+08:00'),
      log('s2', '2026-03-10T09:00:00+08:00', 'org-b'), // 別 org 不算
    ],
  });
  const base = db.client as unknown as { from: (t: string) => unknown };
  const client = failContacts
    ? {
        from: (t: string) =>
          t === 'contact_logs'
            ? new Proxy(
                {},
                {
                  get: (_t, prop) =>
                    prop === 'then'
                      ? (resolve: (v: unknown) => unknown) =>
                          resolve({ data: null, error: { message: 'boom' } })
                      : function chain(this: unknown) {
                          return this;
                        },
                },
              )
            : base.from(t),
      }
    : db.client;
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', client);
    set('orgId', ORG);
    set('userId', 'u1');
    set('roles', ['admin']);
    set('campusScope', null);
    await next();
  });
  app.route('/', invoicesRoute);
  return app.request(path);
}

describe('GET /api/invoices 的 lastContactAt（#2651 N-10）', () => {
  it('每列是這位學生最新一筆聯絡；同一位學生的每張都一樣；沒聯絡過（含別 org 的紀錄）是 null', async () => {
    const res = await list();
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<{ id: string; lastContactAt: string | null }>;
    };
    const byId = Object.fromEntries(body.data.map((r) => [r.id, r.lastContactAt]));
    expect(byId).toEqual({
      i1: '2026-03-09T17:42:00+08:00',
      i2: '2026-03-09T17:42:00+08:00',
      i3: null,
    });
  });

  it('推導路徑（dueState=overdue，撈到底再分頁）也帶同一份 lastContactAt', async () => {
    const res = await list(false, '/?dueState=overdue');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<{ id: string; lastContactAt: string | null }>;
    };
    expect(Object.fromEntries(body.data.map((r) => [r.id, r.lastContactAt]))).toEqual({
      i1: '2026-03-09T17:42:00+08:00',
      i2: '2026-03-09T17:42:00+08:00',
      i3: null,
    });
  });

  it('依學生分組（/by-student，逾期章用的那支）：組與組內各張都帶這位學生的 lastContactAt', async () => {
    const res = await list(false, '/by-student?dueState=overdue');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<{
        studentId: string;
        lastContactAt: string | null;
        invoices: Array<{ id: string; lastContactAt: string | null }>;
      }>;
    };
    expect(
      body.data.map((g) => [
        g.studentId,
        g.lastContactAt,
        g.invoices.map((i) => [i.id, i.lastContactAt]),
      ]),
    ).toEqual([
      [
        's1',
        '2026-03-09T17:42:00+08:00',
        [
          ['i1', '2026-03-09T17:42:00+08:00'],
          ['i2', '2026-03-09T17:42:00+08:00'],
        ],
      ],
      ['s2', null, [['i3', null]]],
    ]);
  });

  it.each([
    ['DB 分頁路徑', '/'],
    ['推導路徑（dueState=overdue）', '/?dueState=overdue'],
    ['依學生分組', '/by-student?dueState=overdue'],
  ])(
    '%s：聯絡紀錄讀不到回 500 LIST_FAILED，不回一份全是「還沒聯絡」的清單',
    async (_name, path) => {
      const res = await list(true, path);
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ code: 'LIST_FAILED' });
    },
  );
});
