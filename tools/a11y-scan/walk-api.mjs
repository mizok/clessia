// 普通與高級各把管理端每一支 API 真的打一遍（#3705），印出貼 PR 的對照表。畫面那張是另一支腳本，在 #3705 的前端 PR。
//   npx tsx tools/a11y-scan/walk-api.mjs --dry   # 只核對路由數、期望值、真編號、敏感欄位，不登入、不打
//   A11Y_LINKS='{"basic":"<join 連結>","advanced":"…"}' npx tsx tools/a11y-scan/walk-api.mjs
// 帳號（seed-demo）：普通 teacher0008、高級 teacher0009。A11Y_API 同 scan.mjs；資料庫用 WALK_DB（預設本機 supabase）。
// **兩個都只准本機**：寫入會真的送出去。先跑畫面那支（只看不寫），這支排後面。
//
// 整支失敗、不印表：路由數跟對照表不符、登入不成、帳號的權限不是那一級、有一支沒打到。
// 印表但 exit 1（格子寫 ✗）：
//   1. 該擋沒擋、該過沒過、5xx。期望值讀 permission-matrix.md；讀不到寫「沒有期望值」，不算過
//   2. 普通讀得到的內容裡，金額、Email、地址、收款帳戶、原因這些欄位有值，又不在 FINE 裡（布林不驗，只看文字與數字）
//   3. 寫入前後資料庫內容不同
// 寫入送空內容＋不存在的編號：停在驗證（400）或找不到（404），不會真的改到。
// 沒有編號、空內容又驗得過的那幾支，只對「該擋」的那一級送；該過的那一級不送，表上寫明。
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const API = process.env.A11Y_API ?? 'http://localhost:8787';
// 不讀 DATABASE_URL：那個名字在部分機器的全域變數裡是正式站
const DB = process.env.WALK_DB ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
for (const url of [API, DB])
  if (!['localhost', '127.0.0.1'].includes(new URL(url).hostname))
    throw new Error('只准打本機的 API 與資料庫');

const LEVELS = { basic: '普通', advanced: '高級' };
const DRY = process.argv.includes('--dry');
const NOBODY = '00000000-0000-4000-8000-000000000001';

/** 有值就算多給的欄位 */
const SENSITIVE =
  /amount|price|fee|paid|balance|refund|revenue|email|address|paymentInfo|paymentTerms|bank|reason|adjustmentNote|sessionsLeft|remaining/i;
/** 內文裡寫了錢或 Email */
const SENSITIVE_TEXT = /\d[\d,]*\s*元|[\w.+-]+@[\w-]+\.\w/;
/** 名字像、但普通本來就看得到的 */
const FINE = {
  'GET /api/campuses': { address: '分校地址' },
  'GET /api/campuses/:id': { address: '分校地址' },
  'GET /api/classes': { defaultFeeTemplateId: '只有編號，金額另一支' },
  'GET /api/classes/:id': { defaultFeeTemplateId: '只有編號，金額另一支' },
  'GET /api/classes/:id/sessions/preview': { skipReason: '為什麼不產生這堂' },
  'GET /api/sessions': { reason: '課務異動的原因' },
  'GET /api/sessions/changes': { reason: '課務異動的原因' },
  'GET /api/sessions/:id/changes': { reason: '課務異動的原因' },
  'GET /api/sessions/substituted-away': { reason: '課務異動的原因' },
  'GET /api/notifications/:id/schedule-change': { reason: '課務異動的原因' },
  'GET /api/enrollments': { feeTemplateId: '只有編號，金額另一支' },
  'GET /api/leaves': { reason: '請假原因' },
  'GET /api/workbench/today': { reason: '請假原因' },
  'GET /api/checkin-cards/students/:studentId': { cardBlockedReason: '為什麼不能發卡' },
};
/** 這幾支在路由裡才判權限，空內容先停在驗證，分不出擋不擋 */
const UNDECIDABLE = [
  'POST /api/login-links',
  'POST /api/cancelled-unmade/decisions',
  'DELETE /api/cancelled-unmade/keeps',
];
/** 在路由裡判、讀得出結果的 */
const JUDGED = { 'GET /api/cancelled-unmade/member': { basic: false, advanced: true } };
/** 進得去、但示範資料裡回的不是 200 */
const OTHER_STATUS = {
  'GET /api/invoices/:id/refund-proofs/:paymentId': [404, '示範資料的退費沒有退費證明，內容沒驗到'],
  'GET /api/class-settlements/:enrollmentId': [404, '示範資料裡這位不在結算名單，內容沒驗到'],
  'GET /api/notifications/:id/schedule-change': [404, '只看得到自己的通知，示範帳號沒有這種'],
};
/** 老師與家長自己的公告收件匣（同 mount-authz.spec.ts） */
const NOT_FOR_ADMIN = ['GET /api/announcements/inbox', 'POST /api/announcements/read-all'];

// ── 有哪些路由 ──
const loaded = await import('../../apps/api/src/index.ts');
const app = loaded.default.default ?? loaded.default;
const log = console.log;
console.log = () => {}; // Hono 的請求紀錄
const doc = await (await app.request('/openapi.json')).json();
console.log = log;

const indexSrc = readFileSync(join(ROOT, 'apps/api/src/index.ts'), 'utf8');
const mounts = [...indexSrc.matchAll(/^mount\('([^']+)', \w+, (\[[^\]]*\]|\w+)/gm)]
  .filter(([, path, roles]) => path !== '/api/me' && /'admin'|ADMIN_ONLY|ANY_ROLE/.test(roles))
  .map(([, path]) => path);
const routes = [
  ...new Set(
    app.routes
      .filter((r) => r.method !== 'ALL')
      .filter((r) => mounts.some((m) => r.path === m || r.path.startsWith(`${m}/`)))
      .map((r) => `${r.method} ${r.path}`),
  ),
].filter((key) => !NOT_FOR_ADMIN.includes(key));

// ── 期望值：permission-matrix.md 的 API 區塊 ──
const md = readFileSync(
  join(ROOT, 'kb/wiki/specs/sitemap/_shared/permission-matrix.md'),
  'utf8',
).match(/api-levels:start -->([\s\S]*)<!-- api-levels:end/)[1];
const listed = (title) => {
  const part = md.split('### ').find((s) => s.startsWith(title));
  if (!part) throw new Error(`對照表沒有「${title}」那一段`);
  return [...part.matchAll(/^- `([A-Z]+ [^`]+)`/gm)].map((m) => m[1]);
};
const canRead = listed('普通讀得到的');
const cannotRead = listed('普通讀不到的');
const canWrite = listed('普通寫得進去的');
const total = Number(md.match(/管理端共 (\d+) 支/)?.[1]);
if (routes.length !== total)
  throw new Error(`程式裡管理端有 ${routes.length} 支，對照表寫 ${total} 支，先重產對照表`);
const gone = [...canRead, ...cannotRead, ...canWrite].filter((k) => !routes.includes(k));
if (gone.length) throw new Error(`對照表列了不存在的路由：${gone.join('、')}`);

const isRead = (key) => key.startsWith('GET ');
/** true 進得去、false 擋下、null 分不出來、undefined 沒有期望值 */
function expected(key, level) {
  if (UNDECIDABLE.includes(key)) return null;
  if (JUDGED[key]) return JUDGED[key][level];
  if (!isRead(key)) return level === 'advanced' || canWrite.includes(key);
  if (!canRead.includes(key) && !cannotRead.includes(key)) return undefined;
  return level === 'advanced' || canRead.includes(key);
}

const opOf = (key) => {
  const [method, path] = key.split(' ');
  return doc.paths[path.replace(/:([A-Za-z]+)(\{[^}]*\})?/g, '{$1}')]?.[method.toLowerCase()];
};
const deref = (s) => (s?.$ref ? doc.components.schemas[s.$ref.split('/').pop()] : s);
/** 沒有編號、空內容也驗得過：送了可能真的會動作 */
function actsOnEmpty(key) {
  if (key.includes('/:')) return false;
  const op = opOf(key);
  const query = (op?.parameters ?? []).some((p) => p.in === 'query' && p.required);
  const body = deref(op?.requestBody?.content?.['application/json']?.schema);
  return !query && !body?.required?.length;
}

// ── 真的編號：普通那位管的分校裡的示範資料 ──
const { Client } = createRequire(join(ROOT, 'apps/api/package.json'))('pg');
const db = new Client({ connectionString: DB });
await db.connect();
const day = (n) => new Date(Date.now() + 8 * 3600_000 + n * 86400_000).toISOString().slice(0, 10);
const [ids] = (
  await db.query(
    `
  with camp as (
    select coalesce(
      (select sc.campus_id from ba_user u join staff s on s.user_id = u.id
         join staff_campuses sc on sc.staff_id = s.id where u.email = 'teacher0008@demo.clessia.app' limit 1),
      (select campus_id from classes group by 1 order by count(*) desc limit 1)) as id),
  refund as (
    select p.id, p.invoice_id from payment_records p join invoices i on i.id = p.invoice_id
     where p.kind = 'refund' and i.campus_id = (select id from camp) and i.voided_at is null limit 1),
  enr as (
    select e.id, e.student_id, e.class_id, i.id as invoice_id
      from enrollments e join classes c on c.id = e.class_id
      join invoice_items ii on ii.enrollment_id = e.id join invoices i on i.id = ii.invoice_id
     where c.campus_id = (select id from camp) and e.status = 'active' and i.voided_at is null
       and i.campus_id = c.campus_id and exists (
         select 1 from parent_student_relations r where r.student_id = e.student_id)
     order by e.effective_from, e.id limit 1),
  ses as (
    select s.id, s.event_id from sessions s where s.class_id = (select class_id from enr)
       and s.event_id is not null and s.status <> 'cancelled' and s.session_date <= current_date
     order by s.session_date desc limit 1),
  exam as (
    select x.academy_exam_id as id, x.class_id from (
      select to_jsonb(a)->>'exam_id' as academy_exam_id, a.class_id from academy_exam_classes a) x
      join classes c on c.id = x.class_id where c.campus_id = (select id from camp) limit 1)
  select (select id from camp) as campus, (select id from enr) as enrollment,
    (select student_id from enr) as student, (select class_id from enr) as class,
    (select course_id from classes where id = (select class_id from enr)) as course,
    (select invoice_id from enr) as invoice, (select id from refund) as refund,
    (select invoice_id from refund) as "refundInvoice",
    (select s.id from sessions s join classes c on c.id = s.class_id where s.status = 'cancelled'
       and c.campus_id = (select id from camp) order by s.session_date, s.id limit 1) as "cancelledSession",
    (select id from ses) as session, (select event_id from ses) as event,
    (select id from exam) as "academyExam", (select class_id from exam) as "examClass",
    (select id from school_exams order by exam_date desc nulls last limit 1) as "schoolExam",
    (select id from schools order by name limit 1) as school,
    (select parent_id from parent_student_relations where student_id = (select student_id from enr) limit 1) as parent,
    (select s.id from staff s join staff_campuses sc on sc.staff_id = s.id join user_roles r on r.user_id = s.user_id
      where sc.campus_id = (select id from camp) and r.role = 'teacher' and s.status = 'active' order by s.id limit 1) as staff,
    (select l.id from leave_requests l join enrollments e on e.student_id = l.student_id join classes c on c.id = e.class_id
      where c.campus_id = (select id from camp) order by l.start_date desc, l.id limit 1) as leave,
    (select id from classes where campus_id = (select id from camp) and end_date < current_date order by end_date desc limit 1) as "endedClass",
    coalesce((select id from notifications where kind = 'schedule_change' limit 1), $1::uuid) as notification`,
    [NOBODY],
  )
).rows;

/** 網址裡的編號：先看整支，再看最前面那段，再看參數名 */
const BY_ROUTE = {
  '/api/invoices/:id/refund-proofs/:paymentId': { id: 'refundInvoice', paymentId: 'refund' },
  '/api/scores/class/:classId/exam/:examId': { classId: 'examClass', examId: 'academyExam' },
  '/api/leave-streaks/students/:id': { id: 'student' },
  '/api/sessions/:id/makeup-attendees': { id: 'cancelledSession' },
  '/api/classes/:id/reopen-preview': { id: 'endedClass' },
};
const BY_PREFIX = {
  courses: 'course',
  campuses: 'campus',
  schools: 'school',
  staff: 'staff',
  classes: 'class',
  sessions: 'session',
  students: 'student',
  parents: 'parent',
  enrollments: 'enrollment',
  leaves: 'leave',
  'academy-exams': 'academyExam',
  'school-exams': 'schoolExam',
  invoices: 'invoice',
  notifications: 'notification',
};
const BY_NAME = {
  studentId: 'student',
  enrollmentId: 'enrollment',
  classId: 'class',
  eventId: 'event',
  invoiceId: 'invoice',
  teacherId: 'staff',
  sessionIds: 'session',
  studentIds: 'student',
};
const DATES = { from: -14, dateFrom: -14, startDate: 0, date: 0, to: 14, dateTo: 14, endDate: 7 };
/** 規格上可不帶、少了就回 400 的 query */
const EXTRA_QUERY = {
  'GET /api/classes/:id/end-preview': () => `endDate=${day(7)}`,
  'GET /api/sessions/:id/makeup-attendees': () => `date=${day(7)}&startTime=10:00&endTime=11:00`,
  'GET /api/scores/students': () => `classId=${ids.examClass}`,
  'GET /api/meals': () => `date=${day(0)}`,
};
const missing = [];
function readUrl(key) {
  const path = key.slice(4);
  const pick = (name) => {
    const slot =
      BY_ROUTE[path]?.[name] ?? (name === 'id' ? BY_PREFIX[path.split('/')[2]] : BY_NAME[name]);
    if (!ids[slot]) missing.push(`${key} 的 ${name}`);
    return ids[slot];
  };
  const url = path.replace(/:([A-Za-z]+)(\{[^}]*\})?/g, (_, name) => pick(name));
  const query = (opOf(key)?.parameters ?? [])
    .filter((p) => p.in === 'query' && p.required)
    .map((p) => `${p.name}=${p.name in DATES ? day(DATES[p.name]) : pick(p.name)}`);
  if (EXTRA_QUERY[key]) query.push(EXTRA_QUERY[key]());
  return query.length ? `${url}?${query.join('&')}` : url;
}

/** 回應規格裡名字敏感、又不在 FINE 的欄位（最後一段欄位名） */
function declared(key) {
  const out = new Set();
  const walk = (schema, seen) => {
    if (!schema || seen.includes(schema.$ref)) return;
    const next = schema.$ref ? [...seen, schema.$ref] : seen;
    const s = deref(schema);
    for (const k of ['anyOf', 'oneOf', 'allOf']) for (const x of s[k] ?? []) walk(x, next);
    if (s.items) walk(s.items, next);
    for (const [k, v] of Object.entries(s.properties ?? {})) {
      if (SENSITIVE.test(k) && !FINE[key]?.[k]) out.add(k);
      walk(v, next);
    }
  };
  walk(opOf(key)?.responses?.['200']?.content?.['application/json']?.schema, []);
  return [...out];
}
/** 實際回來的內容裡有值的敏感欄位 */
function found(key, value, name = '', out = new Set()) {
  if (Array.isArray(value)) for (const v of value) found(key, v, name, out);
  else if (value && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) found(key, v, k, out);
  else if (value !== null && value !== undefined && value !== '' && typeof value !== 'boolean') {
    if (SENSITIVE.test(name) && !FINE[key]?.[name]) out.add(name);
    else if (typeof value === 'string' && SENSITIVE_TEXT.test(value) && !FINE[key]?.[name])
      out.add(`${name}（內文）`);
  }
  return out;
}

assert.deepEqual(
  [
    ...found('GET /x', {
      data: [{ agreedAmount: 0, email: null, note: '補收 1,200 元', reason: '' }],
    }),
  ],
  ['agreedAmount', 'note（內文）'],
);
assert.deepEqual([...found('GET /api/leaves', { data: [{ reason: '感冒' }] })], []);

const reads = routes.filter(isRead);
const writes = routes.filter((k) => !isRead(k));
const urls = new Map(reads.map((k) => [k, readUrl(k)]));
const noExpect = reads.filter((k) => expected(k, 'basic') === undefined);

if (DRY) {
  console.log(
    `管理端 ${routes.length} 支（讀 ${reads.length}、寫 ${writes.length}），跟對照表同數`,
  );
  console.log(`沒有期望值：${noExpect.join('、') || '無'}`);
  console.log(`示範資料裡找不到編號：${missing.join('、') || '無'}`);
  console.log(`該過的那一級不送：${writes.filter(actsOnEmpty).join('、') || '無'}`);
  console.log(`空內容分不出來、看契約：${UNDECIDABLE.join('、')}`);
  console.log('普通讀得到、規格裡有敏感欄位（跑的時候要是空的）：');
  for (const k of canRead) if (declared(k).length) console.log(`  ${k}：${declared(k).join('、')}`);
  await db.end();
  process.exit(noExpect.length || missing.length ? 1 : 0);
}
if (missing.length) throw new Error(`示範資料裡找不到編號：${missing.join('、')}`);

// ── 登入 ──
const PERMISSIONS = await import('../../apps/api/src/lib/permissions.ts').then((m) => ({
  basic: (m.default ?? m).BASIC_PERMISSIONS,
  advanced: (m.default ?? m).ADVANCED_PERMISSIONS,
}));
const links = JSON.parse(process.env.A11Y_LINKS ?? '{}');
const cookies = {};
for (const level of Object.keys(LEVELS)) {
  if (!links[level]) throw new Error(`缺 A11Y_LINKS.${level}`);
  const token = new URL(links[level]).searchParams.get('t');
  const back = encodeURIComponent('http://localhost:4200/link-line');
  const login = await fetch(
    `${API}/api/auth/magic-link/verify?token=${token}&callbackURL=${back}`,
    {
      redirect: 'manual',
    },
  );
  cookies[level] = login.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  const me = await fetch(`${API}/api/me`, { headers: { cookie: cookies[level] } });
  if (!me.ok)
    throw new Error(`${LEVELS[level]}沒登入成功：/api/me 回 ${me.status}（連結一次有效）`);
  const has = (await me.json()).permissions.filter((p) => p !== 'all_campuses');
  if ([...has].sort().join() !== [...PERMISSIONS[level]].sort().join())
    throw new Error(`這個帳號不是${LEVELS[level]}：權限是 ${has.join('、') || '（空）'}`);
}
async function hit(level, method, url) {
  const res = await fetch(API + url, {
    method,
    headers: { cookie: cookies[level], 'content-type': 'application/json' },
    ...(method === 'GET' ? {} : { body: '{}' }),
  });
  const text = await res.text();
  if (res.status === 401) throw new Error(`${LEVELS[level]}打 ${method} ${url} 時掉了登入`);
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text; // 匯出檔
  }
  return { status: res.status, json };
}
/** 每張表的內容摘要；`ba_*` 是登入自己會動的 */
const snapshot = async () =>
  new Map(
    (
      await db.query(`select table_name as t, (xpath('//h/text()', query_to_xml(format(
          'select md5(coalesce(string_agg(t::text, chr(10) order by t::text), '''')) as h from public.%I t',
          table_name), false, true, '')))[1]::text as h
        from information_schema.tables
       where table_schema = 'public' and table_type = 'BASE TABLE' and table_name not like 'ba\\_%'`)
    ).rows.map((r) => [r.t, r.h]),
  );

// ── 打 ──
const cells = new Map(routes.map((k) => [k, { notes: [] }]));
const problems = [];
let unverified = 0;
const put = (key, level, bad, text) => {
  cells.get(key)[level] = bad ? `✗ ${bad}` : text;
  if (bad) problems.push(`${LEVELS[level]} ${key}：${bad}`);
};
/** 狀態碼對不對；對了回 null */
function wrong(want, status) {
  if (want === undefined) return '沒有期望值';
  if (status >= 500) return `壞掉了（${status}）`;
  if (want && status === 403) return '應該進得去，被擋下（403）';
  if (!want && status !== 403) return `應該擋下，結果是 ${status}`;
  return null;
}

for (const key of reads) {
  const seen = {};
  for (const level of Object.keys(LEVELS)) {
    const want = expected(key, level);
    const { status, json } = await hit(level, 'GET', urls.get(key));
    let bad = wrong(want, status);
    const other = OTHER_STATUS[key];
    if (!bad && want && status !== 200) {
      if (status === other?.[0]) cells.get(key).notes.push(other[1]);
      else bad = `進得去但沒讀到內容（${status}），沒辦法確認`;
    }
    seen[level] = status === 200 ? [...found(key, json)] : [];
    if (!bad && level === 'basic' && seen.basic.length) bad = `多給了：${seen.basic.join('、')}`;
    put(key, level, bad, want ? `✓ 進得去（${status}）` : '✓ 擋下（403）');
  }
  if (expected(key, 'basic') && declared(key).length) {
    // 高級也沒值的欄位，普通是空的證明不了什麼
    const blind = declared(key).filter((k) => !seen.advanced.includes(k));
    const proved = declared(key).filter((k) => seen.advanced.includes(k));
    if (proved.length) cells.get(key).notes.push(`高級有值、普通是空的：${proved.join('、')}`);
    if (blind.length) cells.get(key).notes.push(`示範資料沒有值、沒驗到：${blind.join('、')}`);
  }
}

const before = await snapshot(); // 讀取會補建出勤事件，所以排在讀完之後
for (const key of writes) {
  const [method, path] = key.split(' ');
  const url = path.replace(/:[A-Za-z]+(\{[^}]*\})?/g, NOBODY);
  for (const level of Object.keys(LEVELS)) {
    const want = expected(key, level);
    if (want === null || (want && actsOnEmpty(key))) {
      unverified++;
      put(key, level, null, '— 沒有真的打');
      const why =
        want === null
          ? '權限在路由裡看內容判，空內容分不出來，契約驗'
          : '空內容也會動作，只驗擋不擋';
      if (!cells.get(key).notes.includes(why)) cells.get(key).notes.push(why);
      continue;
    }
    const { status } = await hit(level, method, url);
    put(key, level, wrong(want, status), want ? `✓ 過得了權限（${status}）` : '✓ 擋下（403）');
  }
}
const after = await snapshot();
await db.end();
const changed = [...after].filter(([t, h]) => before.get(t) !== h).map(([t]) => t);
if (changed.length) problems.push(`寫入前後資料庫不同：${changed.join('、')}`);
for (const [key, c] of cells) if (!c.basic || !c.advanced) throw new Error(`${key} 沒打到，不印表`);

const report = [
  `管理端 ${routes.length} 支 API（讀 ${reads.length}、寫 ${writes.length}，程式裡全部），普通與高級的示範帳號各登入一次，每支都打。`,
  '',
  '讀取用示範資料的真編號，普通那份另外看金額、Email、地址、收款帳戶、原因有沒有值。',
  `寫入送空內容與不存在的編號，只驗擋不擋，**不驗存得對不對**；有 ${unverified} 格沒有真的打，備註寫原因。`,
  `寫入前後資料庫${changed.length ? `**不同：${changed.join('、')}**` : '內容相同'}。`,
  '',
  '| 做什麼 | API | 普通 | 高級 | 備註 |',
  '| --- | --- | --- | --- | --- |',
  ...routes.map((key) => {
    const c = cells.get(key);
    const summary = (opOf(key)?.summary ?? '').replaceAll('|', '／');
    return `| ${summary} | \`${key}\` | ${c.basic} | ${c.advanced} | ${c.notes.join('；')} |`;
  }),
].join('\n');
const OUT = join(ROOT, 'tmp/levels-walk');
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'api.md'), report + '\n');
console.log(report);
if (problems.length) console.error(`\n✘ ${problems.length} 處要看：\n  ${problems.join('\n  ')}`);
process.exit(problems.length ? 1 : 0);
