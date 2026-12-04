import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/taipei-date', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/taipei-date')>()),
  getCurrentTaipeiDateString: () => '2026-10-08',
}));

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import invoicesRoute from './invoices';

/**
 * `GET /api/invoices/by-student`（#2651 N-9）：跟列表同一組條件，依學生分組；**分頁單位是學生**。
 * 組內依到期日、組間依最早到期日（最該先追的在第 1 頁）；尚欠＝各張 total − 已收淨額。
 */

const ORG = '00000000-0000-0000-0000-00000000000a';
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const S1 = id(901);
const S2 = id(902);
const S3 = id(903);

const invoice = (n: number, student: string, dueDate: string | null, paid = 0, voided = false) => ({
  id: id(n),
  org_id: ORG,
  student_id: student,
  issued_at: '2026-09-01',
  due_date: dueDate,
  voided_at: voided ? '2026-09-02T00:00:00Z' : null,
  note: null,
  created_at: '2026-09-01T00:00:00Z',
  updated_at: '2026-09-01T00:00:00Z',
  students: { name: { [S1]: '甲', [S2]: '乙', [S3]: '丙' }[student], grade: 'J2' },
  invoice_items: [{ id: id(n * 10), type: 'tuition', amount: '1000' }],
  payment_records: paid ? [{ id: id(n * 10 + 1), kind: 'payment', amount: String(paid) }] : [],
});

async function get(path: string) {
  const db = createMultiOrgDb({
    invoices: [
      invoice(1, S1, '2026-09-20'),
      invoice(7, S1, null), // 甲還沒發收費袋的一張：未繳清時在組內最後，逾期時不在
      invoice(2, S1, '2026-08-01', 400), // 甲最早到期的，部分繳
      invoice(3, S2, '2026-07-01'), // 乙只有一張，但比甲早
      invoice(4, S2, '2026-12-01'), // 乙的這張還沒到期：不在逾期組裡
      invoice(5, S3, '2026-10-01', 1000), // 丙繳清：不在任何未繳的組裡
      invoice(6, S3, '2026-07-15', 0, true), // 丙作廢一張：不欠（#898），尚欠不能算它的全額
    ],
  });
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', ORG);
    set('userId', 'admin-a');
    set('roles', ['admin']);
    set('permissions', ['*']);
    set('campusScope', null);
    await next();
  });
  app.route('/', invoicesRoute as unknown as Hono);
  const res = await app.request(path);
  return { status: res.status, body: (await res.json()) as any };
}

describe('GET /api/invoices/by-student（#2651 N-9）', () => {
  it('逾期：一組一位學生，組間依最早到期日、組內依到期日；張數、尚欠、最早到期日；total 是學生數', async () => {
    const { status, body } = await get('/by-student?dueState=overdue');
    expect(status).toBe(200);
    expect(
      body.data.map((g: any) => ({
        studentId: g.studentId,
        studentName: g.studentName,
        studentGrade: g.studentGrade,
        count: g.count,
        oldestDueDate: g.oldestDueDate,
        outstanding: g.outstanding,
        invoices: g.invoices.map((i: { id: string }) => i.id),
      })),
    ).toEqual([
      {
        studentId: S2,
        studentName: '乙',
        studentGrade: 'J2',
        count: 1,
        oldestDueDate: '2026-07-01',
        outstanding: 1000,
        invoices: [id(3)],
      },
      {
        studentId: S1,
        studentName: '甲',
        studentGrade: 'J2',
        count: 2,
        oldestDueDate: '2026-08-01',
        outstanding: 1600,
        invoices: [id(2), id(1)],
      },
    ]);
    // outstanding＝全部組的尚欠（逾期章頭的金額，跟位數、張數同一支，#2735）
    expect(body.meta).toEqual({
      total: 2,
      invoiceCount: 3,
      outstanding: 2600,
      page: 1,
      pageSize: 20,
    });
  });

  it('分頁單位是學生：每頁 1 位，第 2 頁是甲、total 仍是 2', async () => {
    const { body } = await get('/by-student?dueState=overdue&pageSize=1&page=2');
    expect(body.data.map((g: any) => g.studentName)).toEqual(['甲']);
    // 金額也是全部組的，不是這一頁（第 2 頁只有甲的 1600）
    expect(body.meta).toMatchObject({
      total: 2,
      invoiceCount: 3,
      outstanding: 2600,
      page: 2,
      pageSize: 1,
    });
  });

  it('未繳清（outstanding）：乙的兩張同組（含還沒到期的）、甲沒有到期日的那張排最後；繳清的丙不在', async () => {
    const { body } = await get('/by-student?outstanding=true');
    expect(
      body.data.map((g: any) => [g.studentName, g.invoices.map((i: { id: string }) => i.id)]),
    ).toEqual([
      ['乙', [id(3), id(4)]],
      // 沒有到期日的排組內最後（null 比任何日期晚）
      ['甲', [id(2), id(1), id(7)]],
    ]);
  });

  it('不帶篩選：作廢單留在組裡（同列表），但尚欠不算它 —— 丙一張繳清一張作廢，欠 0', async () => {
    const { body } = await get('/by-student');
    const bing = body.data.find((g: any) => g.studentId === S3);
    expect(bing.invoices.map((i: { id: string }) => i.id).sort()).toEqual([id(5), id(6)]);
    expect(bing.outstanding).toBe(0);
    expect(body.data.find((g: any) => g.studentId === S1).outstanding).toBe(2600);
  });

  it('搜尋空字串：空清單（同列表）', async () => {
    const { status, body } = await get('/by-student?search=%20');
    expect(status).toBe(200);
    expect(body).toEqual({
      data: [],
      meta: { total: 0, invoiceCount: 0, outstanding: 0, page: 1, pageSize: 20 },
    });
  });
});
