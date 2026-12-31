import { Hono } from 'hono';
import { restBackedSummaryPool } from '../test-utils/rest-backed-summary-pool';
import { describe, expect, it } from 'vitest';

import * as studentsRoute from './students';

describe('buildStudentSummary', () => {
  it('counts active students from rows', () => {
    const buildStudentSummary = (studentsRoute as Record<string, unknown>)[
      'buildStudentSummary'
    ] as
      | ((
          rows: Array<{ is_active: boolean }>,
          total: number,
        ) => {
          total: number;
          activeCount: number;
        })
      | undefined;

    expect(buildStudentSummary).toBeTypeOf('function');

    const result = buildStudentSummary?.(
      [{ is_active: true }, { is_active: false }, { is_active: true }],
      3,
    );

    expect(result).toEqual({ total: 3, activeCount: 2 });
  });
});

describe('toStudentResponse', () => {
  it('maps snake_case DB row to camelCase response', () => {
    const toStudentResponse = (studentsRoute as Record<string, unknown>)['toStudentResponse'] as
      | ((row: Record<string, unknown>, parentNames?: string[]) => Record<string, unknown>)
      | undefined;

    expect(toStudentResponse).toBeTypeOf('function');

    const row = {
      id: 'abc-123',
      org_id: 'org-456',
      name: '林子璿',
      grade: 'J1',
      schools: {
        id: 'school-1',
        name: '台北市立文山國中',
        short_name: '文山',
      },
      birthday: '2010-05-15',
      gender: 'male',
      phone: null,
      address: null,
      emergency_contact_name: '林志明',
      emergency_contact_phone: '0912345678',
      notes: null,
      is_active: true,
      created_at: '2026-03-16T00:00:00Z',
      updated_at: '2026-03-16T00:00:00Z',
    };

    const result = toStudentResponse?.(row, ['林志明']);

    expect(result).toMatchObject({
      id: 'abc-123',
      orgId: 'org-456',
      name: '林子璿',
      grade: 'J1',
      school: {
        id: 'school-1',
        name: '台北市立文山國中',
        shortName: '文山',
      },
      birthday: '2010-05-15',
      gender: 'male',
      emergencyContactName: '林志明',
      emergencyContactPhone: '0912345678',
      isActive: true,
      parentNames: ['林志明'],
    });
  });

  it('handles null optional fields', () => {
    const toStudentResponse = (studentsRoute as Record<string, unknown>)['toStudentResponse'] as
      | ((row: Record<string, unknown>, parentNames?: string[]) => Record<string, unknown>)
      | undefined;

    const row = {
      id: 'abc-123',
      org_id: 'org-456',
      name: '林子璿',
      grade: 'J1',
      schools: null,
      birthday: null,
      gender: null,
      phone: null,
      address: null,
      emergency_contact_name: null,
      emergency_contact_phone: null,
      notes: null,
      is_active: false,
      created_at: '2026-01-01',
      updated_at: '2026-01-01',
    };

    const result = toStudentResponse?.(row);

    expect(result?.['birthday']).toBeNull();
    expect(result?.['gender']).toBeNull();
    expect(result?.['school']).toBeNull();
    expect(result?.['emergencyContactName']).toBeNull();
    expect(result?.['parentNames']).toEqual([]);
  });
});

describe('buildStudentSearchClause', () => {
  it('uses student name only when search scope is student_name', () => {
    const buildStudentSearchClause = (studentsRoute as Record<string, unknown>)[
      'buildStudentSearchClause'
    ] as
      ((search: string, matchedStudentIds: string[], searchScope?: string) => string) | undefined;

    expect(buildStudentSearchClause).toBeTypeOf('function');
    expect(buildStudentSearchClause?.('劉', ['student-1'], 'student_name')).toBe('name.ilike.%劉%');
  });

  it('includes parent matches in default scope', () => {
    const buildStudentSearchClause = (studentsRoute as Record<string, unknown>)[
      'buildStudentSearchClause'
    ] as
      ((search: string, matchedStudentIds: string[], searchScope?: string) => string) | undefined;

    expect(buildStudentSearchClause?.('劉', ['student-1'], 'default')).toBe(
      'name.ilike.%劉%,id.in.(student-1)',
    );
  });
});

/**
 * 分校歸屬的語意守衛（#438 裁決，`kb/wiki/rules/enrollment-rules.md` 第 8 節）。
 *
 * **這組測試釘的是一個「刻意不濾」的決定**，而那種決定在程式碼裡長得跟漏寫一模一樣 ——
 * #438 的工單本身就是把它讀成 bug 開出來的。裁決之後只補了文件與註解，那只擋得住
 * 「願意停下來讀的人」；下一個人若把 `campusNames` 也加上 status 過濾，**沒有任何東西
 * 會紅**。所以規則要放在守護點旁邊：改壞就紅，而不是靠 review 抓。
 *
 * 為什麼打整支 handler 而不是測純函式：這條規則活在 handler 的 map 裡（`campusNames` /
 * `classNames` 兩段推導都不是 exported 函式），而 charter 那條「驗證要打到出錯的那一層」
 * 已經數到第七次 —— 抽一支純函式出來測，測的是抽出來的那份，不是路由實際跑的那份。
 *
 * 同一筆資料同時斷言兩個方向（**同形輸入、相反輸出**）：同一張 `withdrawal` 報名
 * **要**出現在 `campusNames`、**不要**出現在 `classNames`。只斷言其中一邊的話，
 * 「兩處都不濾」與「兩處都濾」各有一種寫法可以矇混過關。
 */
describe('GET /api/students —— 退班報名仍算分校歸屬，但不算在籍班級（#438）', () => {
  const ORG = '00000000-0000-0000-0000-0000000000aa';

  function studentRow() {
    return {
      id: '00000000-0000-0000-0000-0000000000c1',
      org_id: ORG,
      name: '王小明',
      grade: 'G7',
      schools: null,
      birthday: null,
      gender: null,
      phone: null,
      email: null,
      address: null,
      emergency_contact_name: null,
      emergency_contact_phone: null,
      notes: null,
      is_active: true,
      created_at: '2026-03-01T00:00:00Z',
      updated_at: '2026-03-01T00:00:00Z',
      parent_student_relations: [],
      enrollments: [
        {
          id: 'e-withdrawn',
          status: 'withdrawal',
          classes: {
            id: 'c-1',
            name: '國一數學A',
            campus_id: 'campus-1',
            campuses: { name: '中正分校', card_periods: '{}' },
          },
        },
        {
          id: 'e-active',
          status: 'active',
          classes: {
            id: 'c-2',
            name: '國一英文B',
            campus_id: 'campus-2',
            campuses: { name: '大安分校', card_periods: '{}' },
          },
        },
      ],
    };
  }

  /** 只實作這支 handler 用到的鏈：select/eq/order/range 各自回自己，await 時給資料 */
  const inCalls: Array<{ column: string; values: string[] }> = [];
  /**
   * 逐支查詢的記錄。**`inCalls` 是全部 `.in()` 混在一起的**，
   * 分不出「主清單下的」與「activeCount 那支獨立 count 下的」——
   * 而 #815 第 2 節漏的正好只有後者，所以要能分開看。
   *
   * 分法：`activeCount` 是唯一用 `{ count: 'exact', head: true }` 的查詢。
   */
  const queries: Array<{ head: boolean; ins: Array<{ column: string; values: string[] }> }> = [];

  function fakeSupabase(rows: ReturnType<typeof studentRow>[]) {
    function newBuilder() {
      const record = { head: false, ins: [] as Array<{ column: string; values: string[] }> };
      queries.push(record);

      const builder: Record<string, unknown> = {};
      const chain = () => builder as never;
      Object.assign(builder, {
        select: (_columns?: string, options?: { head?: boolean }) => {
          record.head = options?.head === true;
          return chain();
        },
        eq: () => chain(),
        // 記錄欄位與值：分校範圍靠這條下到查詢上，而替身回的是固定 fixture，
        // 「有下」與「沒下」在回傳值上完全一樣（charter：改測送出去的查詢長什麼樣）
        in: (column: string, values: readonly string[]) => {
          inCalls.push({ column, values: [...values] });
          record.ins.push({ column, values: [...values] });
          return chain();
        },
        or: () => chain(),
        // 有效到班卡的 embed 過濾（#2053）
        is: () => chain(),
        order: () => chain(),
        range: () => chain(),
        // 查詢是被 `await` 的（不是靠最後一個方法回 Promise），所以替身要是 thenable
        then: (resolve: (value: { data: unknown; count: number; error: null }) => unknown) =>
          resolve({ data: rows, count: rows.length, error: null }),
      });

      return builder;
    }

    // **每次 `from()` 要是新的一支** —— 共用一個 builder 的話所有查詢的條件會疊在一起，
    // 「哪一支下了什麼」從定義上分不出來
    return { from: () => newBuilder() };
  }

  async function listStudents(campusScope: readonly string[] | null = null) {
    const client = fakeSupabase([studentRow()]);
    const app = new Hono();
    app.use('*', async (c, next) => {
      // 裸 Hono 沒有 AppEnv 的 Variables 型別，照 invoices.spec.ts 的先例轉一次
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', client);
      // 今日到班的在籍／打卡／請假走 pg（#1595 P2 ①）：替身把 SQL 翻回改寫前的 REST 鏈
      set('auth', { pool: restBackedSummaryPool(client as never) });
      set('orgId', ORG);
      set('userId', 'user-1');
      // admin —— 讓 resolveStudentScope 回不縮限的範圍，這組測的是 campusNames 不是授權
      set('roles', ['admin']);
      set('campusScope', campusScope);
      await next();
    });
    app.route('/', studentsRoute.default as unknown as Hono);

    // 這組測的是 campusNames／分校條件，不是今日到班（#1314 SL1）—— 關掉它，`.in` 的記錄才只有原本那幾支
    const res = await app.request('/?withToday=false');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<{ campusNames: string[]; classNames: string[]; hasEnrollments: boolean }>;
    };

    return body.data[0];
  }

  it('withdrawal 的分校**留在** campusNames —— 退班學生對分校主任是現在進行式的工作對象', async () => {
    const student = await listStudents();

    // 中正分校那筆報名已經 withdrawal，但分校歸屬看的是「這個分校收過他」
    expect(student.campusNames).toEqual(['中正分校', '大安分校']);
  });

  it('同一筆 withdrawal 的班名**不在** classNames —— 在籍才算，兩個欄位刻意相反', async () => {
    const student = await listStudents();

    expect(student.classNames).toEqual(['國一英文B']);
    // 同形輸入、相反輸出：同一張報名在上一條要出現、在這條不能出現。
    // 兩條一起才排除得掉「兩處都濾」與「兩處都不濾」這兩種一致但錯的實作
    expect(student.classNames).not.toContain('國一數學A');
  });

  it('hasEnrollments 也不濾 —— 它是刪除守門，退班的報名一樣是引用', async () => {
    const student = await listStudents();

    expect(student.hasEnrollments).toBe(true);
  });

  /**
   * 分校範圍有沒有下到查詢上（#515 下半）。
   *
   * 學生的分校歸屬來自 `enrollments → classes.campus_id`，所以受限管理員的列表要先
   * 用那條關聯撈出「這些分校的學生 id」再取交集（`students.ts:334-352`）。
   * **這裡斷言的是那支查詢的形狀** —— 替身回的是固定 fixture，條件下對下錯回一樣的東西。
   */
  describe('GET /api/students —— 受限管理員的分校範圍要下到查詢上', () => {
    // #1928：不再先撈範圍內學生 id（那份清單進 URL 會 414），分校條件直接下在學生查詢的 embed 上
    it('帶著他管的分校下在學生查詢的 embed 上，欄位是 scope_campus.classes.campus_id', async () => {
      await listStudents(['campus-1']);

      expect(inCalls).toContainEqual({
        column: 'scope_campus.classes.campus_id',
        values: ['campus-1'],
      });
      expect(inCalls.some((call) => call.column === 'id')).toBe(false);
    });

    it('不受分校限制時不下這個條件（確認上一條不是無腦通過）', async () => {
      inCalls.length = 0;
      await listStudents(null);

      expect(inCalls.some((call) => call.column === 'scope_campus.classes.campus_id')).toBe(false);
    });
  });

  /**
   * **#815 第 2 節：`activeCount` 是一支獨立的 count 查詢，而它只濾了 `org_id`。**
   *
   * 主清單有套分校範圍（上面兩條釘著），但儀表板的「在籍學生」卡片讀的是
   * `summary.activeCount` —— 所以只被指派一個分校的管理員，**儀表板說 69、
   * 他自己的學生頁說 0**。原本註解裡的「全量」是指「不受 `isActive` filter 影響」，
   * 而它連分校也一起不受影響了：一個字面成立、範圍過寬的實作。
   *
   * 洩漏的是計數不是紀錄，但它跟第 1 節同一族 —— 「有一處算了 scope，另一處自己推論」。
   */
  describe('GET /api/students —— activeCount 也要套分校範圍（#815）', () => {
    it('受限管理員的 activeCount 那支 count 查詢有下分校範圍（#1928 起是 embed 條件）', async () => {
      queries.length = 0;
      await listStudents(['campus-1']);

      const countQuery = queries.find((q) => q.head);
      expect(countQuery).toBeDefined();
      expect(countQuery?.ins.some((call) => call.column === 'scope_campus.classes.campus_id')).toBe(
        true,
      );
    });

    it('不受分校限制時那支 count 不下範圍條件（確認上一條不是無腦通過）', async () => {
      queries.length = 0;
      await listStudents(null);

      const countQuery = queries.find((q) => q.head);
      expect(countQuery).toBeDefined();
      expect(countQuery?.ins.some((call) => call.column === 'scope_campus.classes.campus_id')).toBe(
        false,
      );
    });
  });
});

/**
 * #1138 H1：全站搜尋打家長電話（3 碼以上數字）也要找得到學生。
 * 家長電話住在 `ba_user.phone`（20260317000003 把 parents.phone 移走了），
 * 所以是 ba_user → parents.user_id → parent_student_relations → student id，併進同一個 `or`。
 * 替身回固定 fixture，**斷言送出去的查詢長什麼樣**（哪張表、什麼條件、or 帶了哪些 id）。
 */
describe('GET /api/students?search= —— 家長電話比對（#1138）', () => {
  const ORG = '00000000-0000-0000-0000-0000000000aa';
  type Call = { table: string; op: string; args: unknown[] };

  async function search(
    q: string | null,
    scope?: string,
    role: 'admin' | 'teacher' = 'admin',
    extra: Record<string, unknown[]> = {},
  ) {
    const calls: Call[] = [];
    const fixtures: Record<string, unknown[]> = {
      ba_user: [{ id: 'u-1' }],
      parent_student_relations: [{ student_id: 's-phone' }],
      students: [],
      staff: [{ id: 'st-1' }],
      schedules: [{ class_id: 'c-1' }],
      // class_id 要有：老師範圍走 SQL 時（刀 2）是依「現任班」濾報名，替身的資料要像真的
      enrollments: [{ student_id: 's-1', class_id: 'c-1', status: 'active' }],
      ...extra,
    };
    const client = {
      from: (table: string) => {
        const b: Record<string, unknown> = {};
        for (const op of ['select', 'eq', 'in', 'or', 'is', 'order', 'range', 'ilike'])
          b[op] = (...args: unknown[]) => {
            calls.push({ table, op, args });
            return b;
          };
        b['maybeSingle'] = () =>
          Promise.resolve({ data: (fixtures[table] ?? [])[0] ?? null, error: null });
        b['then'] = (resolve: (v: unknown) => unknown) =>
          resolve({ data: fixtures[table] ?? [], count: 0, error: null });
        return b;
      },
    };
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', client);
      // 今日到班的在籍／打卡／請假走 pg（#1595 P2 ①）：替身把 SQL 翻回改寫前的 REST 鏈
      set('auth', { pool: restBackedSummaryPool(client as never) });
      set('orgId', ORG);
      set('userId', 'user-1');
      set('roles', [role]);
      set('campusScope', null);
      await next();
    });
    app.route('/', studentsRoute.default as unknown as Hono);
    const qs = new URLSearchParams({
      ...(q ? { search: q } : {}),
      ...(scope ? { searchScope: scope } : {}),
    });
    const res = await app.request(`/?${qs}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ primaryParentPhone?: string | null }> };
    return Object.assign(calls, { data: body.data });
  }

  it('打 3 碼以上數字：查 ba_user.phone，經家長（限本機構）找到學生，併進 or', async () => {
    const calls = await search('5678');

    expect(calls).toContainEqual({ table: 'ba_user', op: 'ilike', args: ['phone', '%5678%'] });
    expect(calls).toContainEqual({
      table: 'parent_student_relations',
      op: 'in',
      args: ['parents.user_id', ['u-1']],
    });
    expect(calls).toContainEqual({
      table: 'parent_student_relations',
      op: 'eq',
      args: ['parents.org_id', ORG],
    });
    const or = calls.find((c) => c.table === 'students' && c.op === 'or');
    expect(String(or?.args[0])).toContain('s-phone');
  });

  it('不到 3 碼、或不是純數字：不查電話（確認上一條不是無腦通過）', async () => {
    for (const q of ['56', '王5678']) {
      const calls = await search(q);
      expect(calls.some((c) => c.table === 'ba_user')).toBe(false);
    }
  });

  it('只搜學生名（student_name）時不查電話', async () => {
    const calls = await search('5678', 'student_name');
    expect(calls.some((c) => c.table === 'ba_user')).toBe(false);
  });

  describe('primaryParentPhone（搜尋結果第二行要電話；計畫席裁 A：只有管理員拿得到）', () => {
    const student = {
      id: 's-1',
      org_id: ORG,
      name: '王小明',
      grade: 'G7',
      schools: null,
      is_active: true,
      created_at: '2026-03-01',
      updated_at: '2026-03-01',
      enrollments: [],
      parent_student_relations: [
        {
          is_primary: false,
          relation: 'father',
          parents: { id: 'p-2', name: '王爸', user_id: 'u-2', org_id: ORG },
        },
        {
          is_primary: true,
          relation: 'mother',
          parents: { id: 'p-1', name: '王媽', user_id: 'u-1', org_id: ORG },
        },
      ],
    };
    const extra = { students: [student], ba_user: [{ id: 'u-1', phone: '0912345678' }] };

    it('管理員：查主要家長（is_primary 優先）的 ba_user.phone', async () => {
      const res = await search(null, undefined, 'admin', extra);

      expect(res).toContainEqual({ table: 'ba_user', op: 'in', args: ['id', ['u-1']] });
      expect(res.data[0].primaryParentPhone).toBe('0912345678');
    });

    it('老師：不查電話、回 null（確認上一條不是無腦通過）', async () => {
      const res = await search(null, undefined, 'teacher', extra);

      expect(res.some((c) => c.table === 'ba_user')).toBe(false);
      expect(res.data[0].primaryParentPhone).toBeNull();
    });
  });
});
