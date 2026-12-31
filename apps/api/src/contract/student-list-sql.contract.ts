import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { loadStudentListViaBuilder } from '../lib/student-list-builder';
import { STUDENT_LIST_SQL } from '../lib/student-list-sql';
import { TEACHER_ROSTER_SQL } from '../lib/teacher-roster-sql';
import { STUDENT_TODAY_SQL } from '../lib/student-today-sql';
import { restBackedSummaryPool } from '../test-utils/rest-backed-summary-pool';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { SEED_STAFF_USER, BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **`GET /api/students` 的兩條路對真 DB 逐欄相同**（#1595 P2 ② 刀 1a，計畫席 11-05 裁定）。
 *
 * SQL（`lib/student-list-sql.ts`）與 query builder（`lib/student-list-builder.ts`，同一份參數）各一份條件。同一組請求各打
 * 一次，回應要**完全相同**：身分（不受限／受限一間／多間／沒指派／老師）× 指定分校（無／一校／二校）×
 * 篩選（年級、在籍、學制不合、卡片兩種、分頁）。fixture 每一筆都是為了讓某個條件寫錯時兩邊分岔：
 * - `onlyC2`：只在二校報名 —— 分校範圍少了就會出現在受限一校的名單
 * - `w`：一校**退班**、二校在籍 —— 受限一校看得到（分校不分狀態）、老師看不到（任課＝同一筆報名＋在籍）
 * - `p2`：老師的班 pending_payment —— 老師看得到（狀態清單少了它就分岔）
 * - `mis`／`misB`：學制不合（國中生讀小學）；`misB` 的學校是**別 org** 的 —— 學校少了 org 條件就會混進來
 * - 卡片：作廢的、今天發的、以前發的、沒卡的
 * - 家長：主要＋次要，電話經 better-auth 建（不直寫 ba_*，c2）；老師看不到電話
 * - 別 org：同名同年級的學生 —— 根表少了 org 條件就會混進來
 */

const URL = process.env['SUPABASE_URL'];
const KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'];
const DB = process.env['DATABASE_URL'];
if ((!URL || !KEY || !DB) && process.env['CONTRACT_REQUIRED']) {
  throw new Error(
    '[contract] CONTRACT_REQUIRED 但沒有 SUPABASE_URL／SUPABASE_SERVICE_ROLE_KEY／DATABASE_URL',
  );
}
const run = URL && KEY && DB ? describe : describe.skip;

/**
 * 家長電話每輪隨機（`ba_user.phone` 是 unique）：寫死的話，中斷過一次（afterAll 沒跑到）或兩輪並行，
 * 下一輪的 beforeAll 就撞 `ba_user_phone_key`，整支 describe 被略過 —— 突變看起來「紅了」，其實斷言一條都沒跑
 */
const PHONE = `09${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`;

const pool = DB ? new Pool({ connectionString: DB }) : null;
afterAll(() => pool?.end());

const ctx = {
  orgId: '',
  adminUser: '',
  teacherUser: '',
  /** 刀 2 的兩位老師（只有退班生／只有待繳費生），見「老師名冊的邊界」那條 */
  edgeTeachers: [] as string[],
  teacher: false,
  campusScope: null as string[] | null,
  usePool: true,
};

vi.mock('../middleware/auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('../middleware/auth')>();
  const { createMiddleware } = await import('hono/factory');
  return {
    ...original,
    authMiddleware: createMiddleware(async (c, next) => {
      const supabase = createServiceClientFromEnv({
        SUPABASE_URL: URL!,
        SUPABASE_SECRET_KEY: KEY!,
      } as never);
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.teacher ? ctx.teacherUser : ctx.adminUser);
      set('roles', [ctx.teacher ? 'teacher' : 'admin']);
      set('permissions', ctx.teacher ? [] : [...PERMISSIONS]);
      set('activeRole', ctx.teacher ? 'teacher' : 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', ctx.teacher ? null : ctx.campusScope);
      // 兩側都給 pool（#2303 之後今日到班沒有 pool 就 500）。builder 側只把本單改寫的兩句換回 REST 鏈
      const real = (sql: string, v: unknown[]) => pool!.query(sql, v);
      set('auth', {
        pool: {
          query: ctx.usePool
            ? real
            : async (sql: string, v: unknown[]) =>
                // 老師範圍（刀 2）與列表（刀 1a／1b）兩句翻回改寫前的 REST 鏈（同單元測試的替身），其餘打真 DB
                sql === STUDENT_LIST_SQL || sql === TEACHER_ROSTER_SQL || sql === STUDENT_TODAY_SQL
                  ? restBackedSummaryPool(supabase as never).query(sql, v)
                  : real(sql, v),
          // authPoolCleanup 每個請求都會呼叫 end，而這裡所有請求共用同一個 pool
          end: async () => undefined,
        },
      });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('GET /api/students：SQL 與 builder 對真 DB 逐欄相同（#1595 P2 ② 刀 1a／1b）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const auth = createAuth(
    {
      DATABASE_URL: DB ?? '',
      BETTER_AUTH_SECRET: 'contract-secret-at-least-32-characters-long',
      BETTER_AUTH_URL: 'http://localhost:8787',
      WEB_URL: 'http://localhost:4200',
      ALLOWED_ORIGINS: '',
      LINE_CLIENT_ID: '',
      LINE_CLIENT_SECRET: '',
    } as never,
    () => undefined,
  );
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const campus: Record<'c1' | 'c2', string> = { c1: '', c2: '' };
  let otherOrg = '';
  /** 別 org 的分校（逐堂點名）：指定它當 campusId 時，模式不能讀到它的設定 */
  let campusOther = '';
  const otherIds: string[] = [];
  const parentUsers: string[] = [];
  /** 乙：掛著別機構家長、本機構三位家長都沒標主要（#3720） */
  let studentB = '';

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    const [teacher, ...edgeTeachers] = await q<{ user_id: string }>(
      `select r.user_id from user_roles r where r.role = 'teacher'
         and not exists (select 1 from user_roles a where a.user_id = r.user_id and a.role = 'admin')
         and r.${SEED_STAFF_USER}
       order by r.user_id limit 3`,
    );
    ctx.edgeTeachers = edgeTeachers.map((t) => t.user_id);
    ctx.adminUser = admin!.user_id;
    ctx.teacherUser = teacher!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#1595 P2② 契約：名冊')", []);
    otherOrg = await one("insert into organizations (name) values ('#1595 P2② 契約：別 org')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const klass: Record<string, string> = {};
    for (const key of ['c1', 'c2'] as const) {
      campus[key] = await one('insert into campuses (org_id, name) values ($1, $2)', [
        ctx.orgId,
        `分校 ${key}`,
      ]);
      const course = await one(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
        [ctx.orgId, campus[key], `數學 ${key}`, subject],
      );
      klass[key] = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, campus[key], course, `班 ${key}`],
      );
    }
    const staff = await one(
      "insert into staff (org_id, user_id, display_name) values ($1, $2, '一校老師')",
      [ctx.orgId, ctx.teacherUser],
    );
    await q(
      `insert into schedules (class_id, weekday, start_time, end_time, teacher_id, effective_from)
       values ($1, 1, '18:00', '19:00', $2, '2026-01-01')`,
      [klass['c1'], staff],
    );
    // 刀 2：二校那班是**前任**（時段已結束）—— 現任／前任判錯，w（二校在籍）就會進老師名冊
    await q(
      `insert into schedules (class_id, weekday, start_time, end_time, teacher_id, effective_from, effective_to)
       values ($1, 2, '18:00', '19:00', $2, '2025-09-01', '2026-01-31')`,
      [klass['c2'], staff],
    );
    // 別 org 的班，時段卻掛本 org 這位老師（FK 不擋）：任課班要經 classes.org_id 收，同 loadTenure
    const campusB = await one(
      "insert into campuses (org_id, name, card_periods) values ($1, '別 org 分校', '{}')",
      [otherOrg],
    );
    campusOther = campusB;
    const subjectB = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      otherOrg,
    ]);
    const courseB = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '別 org 課', $3)",
      [otherOrg, campusB, subjectB],
    );
    const classB = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '別 org 班')",
      [otherOrg, campusB, courseB],
    );
    await q(
      `insert into schedules (class_id, weekday, start_time, end_time, teacher_id, effective_from)
       values ($1, 3, '18:00', '19:00', $2, '2026-01-01')`,
      [classB, staff],
    );
    const school = async (org: string, name: string, level: string | null) =>
      one('insert into schools (org_id, name, level) values ($1, $2, $3::school_level)', [
        org,
        name,
        level,
      ]);
    const elementary = await school(ctx.orgId, '名冊國小', 'elementary');
    const junior = await school(ctx.orgId, '名冊國中', 'junior');
    // 簡稱也要比得到（只有簡稱命中：全名裡沒有「冊中」）
    await q("update schools set short_name = '冊中' where id = $1", [junior]);
    const unknown = await school(ctx.orgId, '名冊未分類', null);
    const elementaryB = await school(otherOrg, '別 org 國小', 'elementary');
    // 別 org 的學校**會**出現在 misB 那列的 `schools`（學生自己的 FK，兩條路都一樣），所以不列進 otherIds

    const student = (name: string, grade: string, schoolId: string | null, active = true) =>
      one(
        'insert into students (org_id, name, grade, school_id, is_active) values ($1, $2, $3, $4, $5)',
        [ctx.orgId, name, grade, schoolId, active],
      );
    const s = {
      a: await student('甲', 'J2', junior),
      a2: await student('甲', 'J2', junior), // 同名：末鍵 id 定序
      b: await student('乙', 'P3', elementary),
      mis: await student('學制不合', 'J1', elementary),
      misB: await student('別 org 學校', 'J1', elementaryB),
      unk: await student('未分類學校', 'S2', unknown),
      off: await student('停用', 'S3', null, false),
      onlyC2: await student('只在二校', 'P6', null),
      w: await student('一校退班', 'S1', null),
      p2: await student('待繳費', 'J3', null),
      none: await student('只在別 org 班', 'P1', null),
      // 「未指派」chip（12-05）：一筆報名都沒有
      free: await student('沒報名', 'P2', null),
    };
    const enroll = async (studentId: string, classId: string, status = 'active') =>
      q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, $4::enrollment_status, 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, classId, studentId, status],
      );
    for (const id of [s.a, s.a2, s.b, s.mis, s.misB, s.unk, s.off]) await enroll(id, klass['c1']!);
    await enroll(s.a, klass['c2']!, 'withdrawal');
    await enroll(s.onlyC2, klass['c2']!);
    await enroll(s.w, klass['c1']!, 'withdrawal');
    await enroll(s.w, klass['c2']!);
    await enroll(s.p2, klass['c1']!, 'pending_payment');
    await enroll(s.none, classB);
    // 只有試聽、沒報名（#3230）：兩條路都要讀得到他的試聽，才判得出不發卡
    await q(
      `insert into trial_requests (org_id, student_id, course_id, status, requested_by)
       select $1, $2, course_id, 'scheduled', $3 from classes where id = $4`,
      [ctx.orgId, s.free, ctx.adminUser, klass['c1']],
    );

    // 刀 2 老師名冊的邊界：
    // - 老師 2：現任班 c3（在二校：只在二校的那位才不會因此進一校範圍）只有一位**退班**生、一校那班是**前任** —— 該是空名冊（提早回空，today 是 null）
    // - 老師 3：現任班 c4 只有一位**待繳費**生 —— 該看得到他
    const edgeCourse = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '邊界課', $3)",
      [ctx.orgId, campus.c1, subject],
    );
    const [c3, c4] = [
      await one(
        "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '班 c3')",
        [ctx.orgId, campus.c2, edgeCourse],
      ),
      await one(
        "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '班 c4')",
        [ctx.orgId, campus.c1, edgeCourse],
      ),
    ];
    for (const [i, current, past] of [
      [0, c3, klass['c1']],
      [1, c4, null],
    ] as const) {
      const st = await one(
        "insert into staff (org_id, user_id, display_name) values ($1, $2, '邊界老師')",
        [ctx.orgId, ctx.edgeTeachers[i]],
      );
      await q(
        `insert into schedules (class_id, weekday, start_time, end_time, teacher_id, effective_from)
         values ($1, 4, '18:00', '19:00', $2, '2026-01-01')`,
        [current, st],
      );
      if (past)
        await q(
          `insert into schedules (class_id, weekday, start_time, end_time, teacher_id, effective_from, effective_to)
           values ($1, 5, '18:00', '19:00', $2, '2025-09-01', '2026-01-31')`,
          [past, st],
        );
    }
    await enroll(s.onlyC2, c3, 'withdrawal');
    // 別 org 的在籍報名掛在老師 2 的現任班（FK 不擋）：老師範圍的報名要限本 org，否則他的名冊不再是空的
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
      [otherOrg, c3, s.w],
    );
    await enroll(s.b, c4, 'pending_payment');

    const card = (studentId: string, issuedAt: string, revoked = false) =>
      q(
        `insert into checkin_cards (org_id, student_id, code, issued_at, revoked_at)
         values ($1, $2, 'CK1-' || upper(substr(md5(random()::text), 1, 16)) -- hex 全在合法字元集內
        , $3::timestamptz, $4)`,
        [ctx.orgId, studentId, issuedAt, revoked ? new Date().toISOString() : null],
      );
    await card(s.a, new Date().toISOString()); // 今天發的
    await card(s.b, '2026-01-02T10:00:00+08:00'); // 以前發的
    await card(s.mis, new Date().toISOString(), true); // 今天發、作廢
    await card(s.unk, '2026-01-02T10:00:00+08:00', true); // 以前發、作廢

    // 家長：甲有主要＋次要。乙四位（#3720）：別機構的一位（FK 不擋；標主要、建立最早、最先寫入），
    // 本機構三位都沒標主要 —— 順序要是乙媽、乙姨（同時建立，照 id）、乙爸（較晚建立），寫入順序刻意相反。
    // 電話經 better-auth 建（c2）
    const [firstId, secondId] = [crypto.randomUUID(), crypto.randomUUID()].sort();
    studentB = s.b;
    for (const [studentId, name, isPrimary, phone, createdAt, relationId] of [
      [s.b, '跨org家長', true, `${PHONE}99`, '2026-01-01', crypto.randomUUID()],
      [s.a, '甲爸', true, `${PHONE}01`, '2026-02-01', crypto.randomUUID()],
      [s.a, '甲媽', false, `${PHONE}02`, '2026-02-01', crypto.randomUUID()],
      [s.b, '乙爸', false, `${PHONE}05`, '2026-03-01', crypto.randomUUID()],
      [s.b, '乙姨', false, `${PHONE}04`, '2026-02-01', secondId],
      [s.b, '乙媽', false, `${PHONE}03`, '2026-02-01', firstId],
    ] as const) {
      const { user } = (await auth.api.createUser({
        body: {
          email: `c1595-${crypto.randomUUID()}@phone.internal`,
          name,
          data: { phone },
        } as never,
      })) as { user: { id: string } };
      parentUsers.push(user.id);
      const parent = await one('insert into parents (org_id, name, user_id) values ($1, $2, $3)', [
        name === '跨org家長' ? otherOrg : ctx.orgId,
        name,
        user.id,
      ]);
      await q(
        `insert into parent_student_relations (parent_id, student_id, relation, is_primary, created_at, id)
         values ($1, $2, $3, $4, $5, $6)`,
        [parent, studentId, isPrimary ? '父' : '母', isPrimary, createdAt, relationId],
      );
    }

    // 今日到班（刀 1b）：日到班模式、一校那班今天 00:00 有課（時間已過，到／沒到都定了）、甲打了卡
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
    await q("update campuses set card_periods = '{(2000-01-01 00:00+08,)}' where org_id = $1", [
      ctx.orgId,
    ]);
    // 到課時間的 fixture 要跟「幾點跑」無關（classifyToday 沒有寬限：到課時間一到就是沒到）：
    // 一校那班今天的課堂 23:59、掛的活動 00:00 —— 到課時間從活動取 → 00:00，沒打卡的一律「沒到」；
    // 讀不到活動的話會變 23:59「還沒到」。只有 23:58–24:00 跑會分不出來
    const event = await one(
      `insert into events (org_id, event_type, title, campus_id, event_date, start_time, end_time)
       values ($1, 'session', '今日活動', $2, $3, '00:00', '00:30')`,
      [ctx.orgId, campus.c1, today],
    );
    await q(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
       values ($1, $2, $3, '23:59', '23:59', 'scheduled', 'unassigned', $4)`,
      [ctx.orgId, klass['c1'], today, event],
    );
    // 別 org 的課堂掛在一校那班（FK 不擋），23:58：同一班多堂時後面那堂蓋過到課時間（sessionByClass），
    // 課堂少了 org 條件，沒打卡的就從「沒到」變「還沒到」
    await q(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '23:58', '23:59', 'scheduled', 'unassigned')`,
      [otherOrg, klass['c1'], today],
    );
    // 二校設成逐堂點名（一校是日到班）：指定二校時沒有今日到班
    await q("update campuses set card_periods = '{}' where id = $1", [campus.c2]);
    await q(
      'insert into daily_checkins (org_id, student_id, checkin_date, checked_in_at) values ($1, $2, $3, now())',
      [ctx.orgId, s.a, today],
    );
    // 到了沒看出勤紀錄、不拿卡推（#3227）：刷卡會寫的那筆這裡直接造
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       values ($1, $2, $3, 'present', 'system')`,
      [ctx.orgId, event, s.a],
    );

    // 別 org：同名同年級
    otherIds.push(
      await one("insert into students (org_id, name, grade) values ($1, '甲', 'J2')", [otherOrg]),
    );
    app = (await import('../index')).default as never;
  }, 60_000);

  afterAll(async () => {
    const authCtx = await auth.$context;
    for (const org of [ctx.orgId, otherOrg].filter(Boolean)) {
      for (const sql of [
        'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
        'delete from invoices where org_id = $1',
        'delete from parent_student_relations where student_id in (select id from students where org_id = $1)',
        'delete from parents where org_id = $1',
        'delete from checkin_cards where org_id = $1',
        'delete from daily_checkins where org_id = $1',
        'delete from attendance_records where org_id = $1',
        'delete from sessions where class_id in (select id from classes where org_id = $1)',
        'delete from sessions where org_id = $1',
        'delete from events where org_id = $1',
        // 別 org 的報名會掛在本 org 的學生上（老師 2 的 fixture），連同一起刪
        'delete from enrollments where org_id = $1 or student_id in (select id from students where org_id = $1)',
        'delete from students where org_id = $1',
        'delete from schools where org_id = $1',
        'delete from schedules where class_id in (select id from classes where org_id = $1)',
        'delete from schedules where teacher_id in (select id from staff where org_id = $1)',
        'delete from classes where org_id = $1',
        'delete from courses where org_id = $1',
        'delete from subjects where org_id = $1',
        'delete from staff where org_id = $1',
        'delete from campuses where org_id = $1',
        'delete from audit_logs where org_id = $1',
        'delete from organizations where id = $1',
      ])
        await q(sql, [org]);
    }
    for (const id of parentUsers) await authCtx.internalAdapter.deleteUser(id);
  }, 60_000);

  /**
   * **範圍的絕對斷言**（#1928 那套：跨校、跨老師不可見）。兩側吃同一份參數，所以 route 把範圍參數算錯
   * （例：老師的任課班沒傳）時兩側一起錯、逐欄比對抓不到 —— 這條直接對名單
   */
  it('範圍：受限一校看得到一校退班的、看不到只在二校的；老師只看得到任課班 active／pending 的', async () => {
    const names = async () =>
      (
        (await hit('/api/students?withToday=false&pageSize=100', true)).body['data'] as Array<{
          name: string;
        }>
      )
        .map((r) => r.name)
        .sort();
    try {
      ctx.campusScope = [campus.c1];
      const c1 = await names();
      expect(c1).toContain('一校退班');
      expect(c1).not.toContain('只在二校');
      ctx.campusScope = [];
      expect(await names()).toEqual([]);
      ctx.campusScope = null;
      ctx.teacher = true;
      expect(await names()).toEqual(
        ['甲', '甲', '乙', '學制不合', '別 org 學校', '未分類學校', '停用', '待繳費'].sort(),
      );
    } finally {
      ctx.teacher = false;
      ctx.campusScope = null;
    }
  });

  const sqlFailures = (log: { mock: { calls: unknown[][] } }) =>
    log.mock.calls.filter((c) => String(c[0]).includes('[students-sql]')).length;

  const hit = async (url: string, usePool: boolean) => {
    ctx.usePool = usePool;
    const res = await app.request(url, {}, env);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  const WHO: Record<string, { teacher: boolean; scope: () => string[] | null }> = {
    all: { teacher: false, scope: () => null },
    one: { teacher: false, scope: () => [campus.c1] },
    many: { teacher: false, scope: () => [campus.c1, campus.c2] },
    none: { teacher: false, scope: () => [] },
    teacher: { teacher: true, scope: () => null },
  };

  it('每種身分 × 指定分校 × 篩選：兩條路回應完全相同，SQL 沒有失敗，別 org 不混入', async () => {
    const log = vi.spyOn(console, 'error');
    // 分校 chip（12-05）：多選＋未指派。`campusIds` 的值、`includeUnassigned` 開不開
    const requested: Record<string, () => string> = {
      none: () => '',
      c1: () => `campusIds=${campus.c1}`,
      c2: () => `campusIds=${campus.c2}`,
      c12: () => `campusIds=${campus.c1},${campus.c2}`,
      un: () => 'includeUnassigned=true',
      c1un: () => `campusIds=${campus.c1}&includeUnassigned=true`,
    };
    const filters = [
      '',
      'grade=J2',
      'isActive=true',
      'isActive=false',
      'schoolMismatch=true',
      'withoutCard=true',
      'cardIssuedToday=true',
      'withoutCard=true&cardIssuedToday=true',
      'pageSize=2&page=2',
      'page=99',
      `search=${encodeURIComponent('甲')}`,
      `search=${encodeURIComponent('媽')}`,
      `search=${encodeURIComponent('國中')}`,
      `search=${encodeURIComponent('名*小')}`,
      `search=${PHONE}03`,
      `search=${encodeURIComponent('冊中')}`,
      // 別 org 的學校（misB 掛著）：學校名搜尋要限本 org，同 builder
      `search=${encodeURIComponent('別 org 國小')}`,
      `search=${PHONE}`, // 本機構的家長都中（前綴）
      `search=${encodeURIComponent('媽')}&searchScope=student_name`,
      // 別 org 家長的名字（#1595 P2 ② 裁定 (c)）：兩條路都要是空 —— builder 少了 parents.org_id 會命中乙
      `search=${encodeURIComponent('跨org家長')}`,
      'today=any',
      'today=arrived',
      'today=missing',
    ];
    const diffs: string[] = [];
    let compared = 0;
    let nonEmpty = 0;
    for (const [wk, who] of Object.entries(WHO))
      for (const [rk, req] of Object.entries(requested))
        for (const f of filters) {
          ctx.teacher = who.teacher;
          ctx.campusScope = who.scope();
          const c = req();
          const qs = ['withToday=false', c, f].filter(Boolean).join('&');
          const url = `/api/students?${qs}`;
          const before = sqlFailures(log);
          const viaSql = await hit(url, true);
          if (sqlFailures(log) !== before) diffs.push(`${wk}|${rk}|${f}：SQL 失敗`);
          const viaBuilder = await hit(url, false);
          compared += 1;
          if (JSON.stringify(viaSql) !== JSON.stringify(viaBuilder)) diffs.push(`${wk}|${rk}|${f}`);
          const text = JSON.stringify(viaSql);
          if (otherIds.some((id) => text.includes(id))) diffs.push(`${wk}|${rk}|${f}：混進別 org`);
          if (((viaSql.body['data'] as unknown[]) ?? []).length > 0) nonEmpty += 1;
        }
    ctx.teacher = false;
    ctx.campusScope = null;
    expect(compared).toBe(690);
    expect(diffs).toEqual([]);
    expect(nonEmpty).toBeGreaterThan(50); // 不是兩邊都空
    // 近 1400 支請求：負載高時會撞預設 30 秒，逾時後 ctx 停在迴圈中途、後面幾條連鎖紅
  }, 240_000);

  it('第一頁（含今日到班）也逐欄相同', async () => {
    for (const who of Object.values(WHO)) {
      ctx.teacher = who.teacher;
      ctx.campusScope = who.scope();
      expect(await hit('/api/students', true)).toEqual(await hit('/api/students', false));
    }
    ctx.teacher = false;
    ctx.campusScope = null;
  });

  it('試聽生：兩條路都回 TRIAL_ONLY（#3230）', async () => {
    ctx.campusScope = null;
    for (const usePool of [true, false]) {
      const { body } = await hit('/api/students?withToday=false&pageSize=100', usePool);
      const rows = body['data'] as Array<{ name: string; cardBlockedReason: string | null }>;
      expect(rows.find((r) => r.name === '沒報名')).toMatchObject({
        cardBlockedReason: 'TRIAL_ONLY',
      });
    }
  });

  it('有資料可比：管理員看得到主要家長電話、有效卡、學制不合；老師看不到電話', async () => {
    ctx.campusScope = null;
    const { body } = await hit('/api/students?withToday=false', true);
    const rows = body['data'] as Array<Record<string, unknown>>;
    const byName = (n: string) => rows.filter((r) => r['name'] === n);
    expect(byName('甲').map((r) => r['primaryParentPhone'])).toContain(`${PHONE}01`);
    expect(byName('乙')[0]!['primaryParentPhone']).toBe(`${PHONE}03`);
    expect(byName('甲').some((r) => r['hasActiveCard'])).toBe(true);
    const mis = (await hit('/api/students?withToday=false&schoolMismatch=true', true)).body;
    expect((mis['data'] as Array<{ name: string }>).map((r) => r.name)).toEqual(['學制不合']);

    // 刀 1b 的篩選真的有命中（不是兩邊都空）
    const names = async (qs: string) =>
      (
        (await hit(`/api/students?withToday=false&${qs}`, true)).body['data'] as Array<{
          name: string;
        }>
      )
        .map((r) => r.name)
        .sort();
    expect(await names('today=arrived')).toEqual(['甲']);
    // 到課時間取活動的 00:00（不是課堂的 23:59）→ 沒打卡的一律「沒到」
    expect((await names('today=missing')).length).toBeGreaterThan(3);
    expect(await names(`search=${PHONE}03`)).toEqual(['乙']);
    expect(await names(`search=${encodeURIComponent('甲媽')}`)).toEqual(['甲']);
    expect(await names(`search=${encodeURIComponent('名冊國中')}`)).toEqual(['甲', '甲']);
    // `*` 是萬用字元；別 org 的國小（misB 的學校）不算
    expect(await names(`search=${encodeURIComponent('名*小')}`)).toEqual(['乙', '學制不合'].sort());

    ctx.teacher = true;
    const t = (await hit('/api/students?withToday=false', true)).body;
    ctx.teacher = false;
    const tRows = t['data'] as Array<Record<string, unknown>>;
    expect(tRows.length).toBeGreaterThan(0);
    expect(tRows.every((r) => r['primaryParentPhone'] === null)).toBe(true);
  });

  it('家長只認本機構、順序固定：名冊兩條路、學生詳情、帳單詳情都一樣（#3720）', async () => {
    ctx.campusScope = null;
    const invoice = await one(
      'insert into invoices (org_id, campus_id, student_id) values ($1, $2, $3)',
      [ctx.orgId, campus.c1, studentB],
    );
    await q("insert into invoice_items (invoice_id, type, amount) values ($1, 'misc', 100)", [
      invoice,
    ]);
    const relations = await q<{ id: string }>(
      'select id from parent_student_relations where student_id = $1',
      [studentB],
    );
    expect(relations).toHaveLength(4); // 別機構那位真的掛著，下面才不是空過
    const expected = ['乙媽', '乙姨', '乙爸'];
    const names = (rows: unknown) => (rows as Array<{ name: string }>).map((p) => p.name);
    // 每輪改寫其中一列，讓資料表裡的先後換掉：沒寫排序的查詢會跟著變
    for (const { id } of [...relations, ...relations]) {
      await q('update parent_student_relations set relation = relation where id = $1', [id]);
      for (const usePool of [true, false]) {
        const { body } = await hit('/api/students?withToday=false&pageSize=100', usePool);
        const row = (body['data'] as Array<Record<string, unknown>>).find(
          (r) => r['name'] === '乙',
        );
        expect(row!['parentNames']).toEqual(expected);
        expect(row!['primaryParentPhone']).toBe(`${PHONE}03`);
        expect(JSON.stringify(body)).not.toContain('跨org家長');
      }
      for (const url of [`/api/students/${studentB}`, `/api/invoices/${invoice}`]) {
        const { status, body } = await hit(url, true);
        expect(status).toBe(200);
        expect(names((body['data'] as Record<string, unknown>)['parents'])).toEqual(expected);
        expect(JSON.stringify(body)).not.toContain(`${PHONE}99`);
      }
    }
  });

  it('家長姓名搜尋只比本 org 的家長：別 org 家長的名字搜不到本 org 的學生（舊碼命中）', async () => {
    const body = (
      await hit(`/api/students?withToday=false&search=${encodeURIComponent('跨org家長')}`, true)
    ).body;
    expect(body['data']).toEqual([]);
    expect((body['summary'] as { total: number }).total).toBe(0);
    // builder（契約的對照組、無 pool 的單元測試）也要守同一條：直接打，不經 route
    const supabase = createServiceClientFromEnv({
      SUPABASE_URL: URL!,
      SUPABASE_SECRET_KEY: KEY!,
    } as never);
    const viaBuilder = await loadStudentListViaBuilder(supabase as never, {
      orgId: ctx.orgId,
      campusIds: null,
      studentIds: null,
      grade: null,
      isActive: null,
      schoolMismatch: false,
      withoutCard: false,
      cardIssuedToday: false,
      cardDayStart: '2026-01-01T00:00:00+08:00',
      cardDayEnd: '2026-01-02T00:00:00+08:00',
      limit: 20,
      offset: 0,
      withPhone: false,
      search: '跨org家長',
      searchRelated: true,
      searchPhone: false,
      todayIds: null,
      unassigned: false,
    });
    expect([viaBuilder.rows, viaBuilder.total]).toEqual([[], 0]);
  });

  it('受限管理員帶搜尋也不碰 REST（舊碼：家長、學校前置查詢＋列表＋計數）', async () => {
    const realFetch = globalThis.fetch;
    let rest = 0;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (String(input instanceof Request ? input.url : input).includes('/rest/v1/')) rest += 1;
      return realFetch(input, init);
    });
    try {
      ctx.campusScope = [campus.c1];
      const res = await hit(
        `/api/students?withToday=false&search=${encodeURIComponent('媽')}`,
        true,
      );
      expect(res.status).toBe(200);
      expect((res.body['data'] as unknown[]).length).toBeGreaterThan(0);
      expect(rest).toBe(0);
    } finally {
      spy.mockRestore();
      ctx.campusScope = null;
    }
  });

  it('老師名冊的邊界（刀 2）：只有退班生的現任班＝空、只有待繳費生的現任班看得到，兩條路相同', async () => {
    const main = ctx.teacherUser;
    ctx.teacher = true;
    try {
      const seen: string[][] = [];
      for (const user of ctx.edgeTeachers) {
        ctx.teacherUser = user;
        for (const url of ['/api/students', '/api/students?withToday=false']) {
          const viaSql = await hit(url, true);
          expect(viaSql).toEqual(await hit(url, false));
        }
        seen.push(
          ((await hit('/api/students', true)).body['data'] as Array<{ name: string }>).map(
            (r) => r.name,
          ),
        );
      }
      expect(seen).toEqual([[], ['乙']]);
    } finally {
      ctx.teacherUser = main;
      ctx.teacher = false;
    }
  });

  it('今日到班只算老師自己任課班的課（#1100 #51）：老師 3 的學生今天只在別人的班有課 → null', async () => {
    const main = ctx.teacherUser;
    ctx.teacher = true;
    ctx.teacherUser = ctx.edgeTeachers[1]!;
    try {
      const { body } = await hit('/api/students', true);
      const rows = body['data'] as Array<{ name: string; todayStatus?: unknown }>;
      expect(rows.map((r) => r.name)).toEqual(['乙']);
      expect(rows[0]!.todayStatus).toBeNull();
      // 對照：管理員看乙，今天一校那班有課 → 有狀態（不是 null），上一條才不是無腦通過
      ctx.teacher = false;
      const admin = (await hit(`/api/students?search=${encodeURIComponent('乙')}`, true)).body;
      expect((admin['data'] as Array<{ todayStatus?: unknown }>)[0]!.todayStatus).not.toBeNull();
    } finally {
      ctx.teacherUser = main;
      ctx.teacher = false;
    }
  });

  /** chip 的絕對斷言：兩側同一份參數時一起錯也抓得到（同上面範圍那條） */
  it('分校 chip（12-05）：未指派＝一筆報名都沒有；人數只數在籍、不吃篩選、只數本 org 的分校；老師沒有', async () => {
    const get = async (qs: string) => (await hit(`/api/students?withToday=false&${qs}`, true)).body;
    const names = (body: Record<string, unknown>) =>
      (body['data'] as Array<{ name: string }>).map((r) => r.name).sort();
    const chips = (body: Record<string, unknown>) =>
      (body['summary'] as { campusCounts: unknown }).campusCounts;
    try {
      expect(names(await get('includeUnassigned=true'))).toEqual(['沒報名']);
      expect(names(await get(`campusIds=${campus.c2}&includeUnassigned=true`))).toEqual(
        ['甲', '只在二校', '一校退班', '沒報名'].sort(),
      );
      // 在籍 11 位（「停用」不算）；一校 8（含一校退班、待繳費、別 org 學校）、二校 3（含退班的甲）；
      // 「只在別 org 班」算進全部，但別 org 的分校不出現
      const all = {
        total: 11,
        unassigned: 1,
        byCampus: { [campus.c1]: 8, [campus.c2]: 3 },
      };
      expect(chips(await get(''))).toEqual(all);
      // 不吃篩選
      expect(chips(await get(`grade=J2&campusIds=${campus.c2}&isActive=false`))).toEqual(all);
      ctx.campusScope = [campus.c1];
      expect(chips(await get(''))).toEqual({
        total: 8,
        unassigned: null,
        byCampus: { [campus.c1]: 8 },
      });
      // 受限者勾未指派不生效：只勾未指派＝零筆（不是退回他的全部）
      expect(names(await get('includeUnassigned=true'))).toEqual([]);
      ctx.campusScope = null;
      ctx.teacher = true;
      expect(chips(await get(''))).toBeNull();
    } finally {
      ctx.teacher = false;
      ctx.campusScope = null;
    }
  });

  it('點名模式：指定分校看分校設定（二校逐堂點名 → 沒有今日到班），別 org 的分校設定讀不到', async () => {
    const today = async (qs: string) =>
      ((await hit(`/api/students?${qs}`, true)).body['summary'] as { today: unknown } | undefined)
        ?.today;
    expect(await today(`campusIds=${campus.c1}`)).not.toBeNull();
    expect(await today(`campusIds=${campus.c2}`)).toBeNull();
    // 多選：逐間看，有日到班分校就算、只算那幾間（#2735 B）
    expect(await today(`campusIds=${campus.c1},${campus.c2}`)).not.toBeNull();
    // 別 org 的分校：讀不到＝隨堂點名（12-05 拿掉機構層後沒有預設可退）→ 沒有今日到班
    expect(await today(`campusIds=${campusOther}`)).toBeNull();
  });

  it('第一頁（含今日到班）也不碰 REST：受限管理員、老師（舊碼：模式＋課堂 2–3 支）', async () => {
    const realFetch = globalThis.fetch;
    let rest = 0;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (String(input instanceof Request ? input.url : input).includes('/rest/v1/')) rest += 1;
      return realFetch(input, init);
    });
    try {
      ctx.campusScope = [campus.c1];
      const a = await hit('/api/students', true);
      ctx.campusScope = null;
      ctx.teacher = true;
      const t = await hit('/api/students', true);
      expect([a.status, t.status]).toEqual([200, 200]);
      expect((a.body['summary'] as { today: unknown }).today).not.toBeNull();
      expect(rest).toBe(0);
    } finally {
      spy.mockRestore();
      ctx.campusScope = null;
      ctx.teacher = false;
    }
  });

  it('老師的列表不碰 REST（舊碼：staff → schedules → enrollments 三波）', async () => {
    const realFetch = globalThis.fetch;
    let rest = 0;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (String(input instanceof Request ? input.url : input).includes('/rest/v1/')) rest += 1;
      return realFetch(input, init);
    });
    try {
      ctx.teacher = true;
      const res = await hit('/api/students?withToday=false', true);
      expect(res.status).toBe(200);
      expect((res.body['data'] as unknown[]).length).toBeGreaterThan(0);
      expect(rest).toBe(0);
    } finally {
      spy.mockRestore();
      ctx.teacher = false;
    }
  });

  it('受限管理員的列表不碰 REST（舊碼：列表＋在籍數＋12 支章節）', async () => {
    const realFetch = globalThis.fetch;
    let rest = 0;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (String(input instanceof Request ? input.url : input).includes('/rest/v1/')) rest += 1;
      return realFetch(input, init);
    });
    try {
      ctx.campusScope = [campus.c1];
      const res = await hit('/api/students?withToday=false', true);
      expect(res.status).toBe(200);
      expect(rest).toBe(0);
    } finally {
      spy.mockRestore();
      ctx.campusScope = null;
    }
  });
});
