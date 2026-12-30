import { Pool } from 'pg';
import { applyClassEnd } from './src/lib/class-end';
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const O = '11111111-1111-1111-1111-111111111111';
const q = async (t: string, v: unknown[] = []) => (await pool.query(t, v)).rows;
const one = async (t: string, v: unknown[]) => (await q(t + ' returning id', v))[0].id as string;
async function main() {
  const [{ campus_id: cam, course_id: crs }] = await q("select campus_id, course_id from classes where id='62000000-0000-0000-0000-000000000009'");
  const [{ user_id: adm }] = await q('select user_id from staff where org_id=$1 and user_id is not null limit 1', [O]);
  const DEC = ['02', '04', '09', '11', '16', '18', '23', '25'].map((d) => `2026-12-${d}`);
  const mk = async (id: string, name: string, end: string) => {
    await q('insert into classes(id,org_id,campus_id,course_id,name,start_date,end_date) values($1,$2,$3,$4,$5,$6,$7)', [id, O, cam, crs, name, '2026-09-01', end]);
    const ids = new Map<string, string>();
    for (const d of DEC) {
      const ev = await one("insert into events(org_id,event_type,title,event_date,start_time,end_time,campus_id) values($1,'session',$2,$3,'18:00','20:00',$4)", [O, name, d, cam]);
      await q("insert into sessions(org_id,class_id,session_date,start_time,end_time,status,assignment_status,event_id) values($1,$2,$3,'18:00','20:00','scheduled','unassigned',$4)", [O, id, d, ev]);
      ids.set(d, ev);
    }
    return { id, ids };
  };
  const kid = async (k: string, name: string, o: { status?: string; mode?: string; paid?: number; pack?: boolean; meals?: string[]; bill?: boolean } = {}) => {
    const st = await one("insert into students(org_id,name,grade) values($1,$2,'J2')", [O, name]);
    const en = await one("insert into enrollments(org_id,class_id,student_id,status,billing_mode,agreed_amount,effective_from) values($1,$2,$3,$4,$5,3000,'2026-12-01')", [O, k, st, o.status ?? 'active', o.mode ?? 'monthly']);
    if (o.bill === false) return { st, en };
    const inv = await one("insert into invoices(org_id,campus_id,student_id,issued_at,created_at,created_by) values($1,$2,$3,'2026-12-01','2026-12-01',$4)", [O, cam, st, adm]);
    const item = await one('insert into invoice_items(invoice_id,enrollment_id,type,amount,period_month) values($1,$2,$3,3000,$4)', [inv, en, o.pack ? 'session_pack' : 'tuition', o.pack ? null : '2026-12-01']);
    if (o.pack) await q("insert into session_packs(org_id,enrollment_id,purchased_count,purchased_at,invoice_item_id) values($1,$2,8,'2026-12-01',$3)", [O, en, item]);
    if (o.meals) {
      const m = await one("insert into invoice_items(invoice_id,type,amount) values($1,'meal',$2)", [inv, o.meals.length * 100]);
      for (const d of o.meals) await q('insert into meal_records(org_id,student_id,meal_date,campus_id,ordered,chargeable,unit_price,invoice_item_id) values($1,$2,$3,$4,true,true,100,$5)', [O, st, d, cam, m]);
    }
    if (o.paid) await q("insert into payment_records(org_id,invoice_id,kind,amount,paid_at,method,recorded_by) values($1,$2,'payment',$3,'2026-12-02','cash',$4)", [O, inv, o.paid, adm]);
    return { st, en };
  };
  const a = await mk('62000000-0000-0000-0000-0000000000f1', '國二英文 C 班', '2027-05-30');
  await kid(a.id, '林子晴', { paid: 3000 });
  await kid(a.id, '陳柏宇', { paid: 1000 });
  await kid(a.id, '王品潔', { status: 'pending_payment' });
  await kid(a.id, '張家瑋', { mode: 'package', pack: true, paid: 3000 });
  await kid(a.id, '黃思妤', { paid: 3200, meals: ['2026-12-31', '2027-01-04'] });
  const free = await kid(a.id, '周以安', { status: 'pending_payment', bill: false });
  await q("insert into attendance_records(org_id,event_id,student_id,status) values($1,$2,$3,'present')", [O, a.ids.get('2026-12-02'), free.st]);
  const b = await mk('62000000-0000-0000-0000-0000000000f2', '國三理化 B 班', '2026-12-28');
  await kid(b.id, '李承恩', {});
  await kid(b.id, '許庭瑜', { status: 'pending_payment' });
  const c = await pool.connect();
  for (const [k, end] of [[a.id, '2026-12-15'], [b.id, '2026-12-28']] as const) {
    await c.query('begin');
    await applyClassEnd(c as never, { orgId: O, classId: k, endDate: end, today: end, now: '21:00', deactivate: false, userId: adm, reason: '班級提前結束', batchId: crypto.randomUUID(), actorName: null } as never);
    await c.query('commit');
  }
  c.release();
  console.log('data ok');
  await pool.end();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
