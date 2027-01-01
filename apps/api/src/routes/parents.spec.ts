import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// **靜態 import，不要在 test body 裡動態 import。**
// 原本兩個測試各寫 `await import('./parents')`，於是**模組轉譯的時間被算進
// 5 秒的 test timeout**。這支路由檔很大，轉譯本身就要好幾秒 —— 本機連跑三次
// 分別是 2.5s 過、3.0s 過、5.0s **失敗**。
// 隨機紅在跟改動無關的地方，比慢更貴：它會讓所有人開始不信任 CI。
// #877：建帳號那條路要 `auth.api.createUser`，所以整支檔案共用一個假的 Better Auth。
// **只有「建新帳號」的分支會叫到它** —— matched 到既有家長的那幾支測試走不到這裡，
// 所以這個 mock 不會改變它們的行為。
const createdUsers: string[] = [];
const removedUsers: string[] = [];
/** #1845：設了就讓 createUser 丟這個訊息（模擬帳號已存在，走 retry 那條路） */
const authState = { createUserError: null as string | null, noPool: false };
/**
 * #1843：改孩子走 `auth.pool` 的交易。替身依 SQL 回答 —— 預設「學生都在本 org、都在範圍」，
 * 個別測試改 `pgState`。真正的 SQL 語意在 `contract/parent-children.contract.ts` 對真 Postgres 驗。
 */
const pgState = {
  parentFound: true,
  current: [] as string[],
  inOrg: null as string[] | null, // null＝傳進來的都算
  inScope: null as string[] | null,
  /** 命中的 SQL 丟例外（模擬交易中途失敗） */
  throwOn: null as RegExp | null,
  sent: [] as string[],
  parentInsert23505: false,
};
const pgAnswer = (sql: string, params: unknown[] = []) => {
  pgState.sent.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
  if (pgState.throwOn?.test(sql)) throw new Error('pg boom');
  const ids = (params[0] ?? []) as string[];
  if (/FROM parents WHERE id/.test(sql)) return pgState.parentFound ? [{ id: params[0] }] : [];
  if (/FROM parent_student_relations r/.test(sql))
    return pgState.current.map((student_id) => ({ student_id }));
  if (/FROM students WHERE/.test(sql))
    return ids.filter((i) => !pgState.inOrg || pgState.inOrg.includes(i)).map((id) => ({ id }));
  // #1844：設為家長的交易建出來的那一列（parentInsert23505：模擬另一個請求先建好了）
  if (/^\s*INSERT INTO parents/.test(sql) && pgState.parentInsert23505)
    throw Object.assign(new Error('duplicate key'), { code: '23505' });
  if (/^\s*INSERT INTO parents/.test(sql))
    return [
      {
        id: 'new-parent',
        user_id: params[0],
        org_id: params[1],
        name: params[2],
        notes: params[3],
        status: 'active',
        created_at: '2026-10-22T00:00:00Z',
        updated_at: '2026-10-22T00:00:00Z',
      },
    ];
  // #1845：批次匯入的學生走交易建
  if (/^\s*INSERT INTO students/.test(sql)) return [{ id: 'new-student' }];
  if (/FROM enrollments e/.test(sql))
    return ids
      .filter((i) => !pgState.inScope || pgState.inScope.includes(i))
      .map((student_id) => ({ student_id }));
  return [];
};
const fakePgPool = {
  query: async (sql: string, params?: unknown[]) => ({ rows: pgAnswer(sql, params) }),
  connect: async () => ({
    query: async (sql: string, params?: unknown[]) => ({ rows: pgAnswer(sql, params) }),
    release: () => undefined,
  }),
};
/** #2899：依呼叫順序改寫鎖座位／開單的結果（空＝走真的，對 pg 替身） —— 例：試跑過了、正式那次額滿（競態） */
const enrollQueue = vi.hoisted(() => ({
  seats: [] as Array<Record<string, unknown>>,
  invoice: [] as Array<Record<string, unknown>>,
}));
vi.mock('../lib/class-seats', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/class-seats')>();
  return {
    ...orig,
    lockClassSeats: (...args: Parameters<typeof orig.lockClassSeats>) =>
      enrollQueue.seats.length
        ? Promise.resolve(enrollQueue.seats.shift() as never)
        : orig.lockClassSeats(...args),
  };
});

/**
 * #2849：匯入時報名走 `batchEnrollInTx`（開單算法與名額判斷在 `contract/parents-scope-2493` 對真 DB 驗）。
 * 這裡替成可設的結果，驗「試跑在建帳號之前、不成就什麼都不建」
 */
const enrollState = {
  outcome: null as null | { status: string },
  /** 依呼叫順序回（null＝照預設）；用完退回 `outcome` —— 例：試跑成、正式那次失敗（競態） */
  queue: [] as Array<null | Record<string, unknown>>,
  calls: 0,
};
// #2849 的批次報名與 #2899 的單筆開單在同一個模組，一支 mock 兩個都替
vi.mock('../lib/enrollment-first-invoice', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/enrollment-first-invoice')>();
  return {
    ...orig,
    enrollWithFirstInvoice: (...args: Parameters<typeof orig.enrollWithFirstInvoice>) =>
      enrollQueue.invoice.length
        ? Promise.resolve(enrollQueue.invoice.shift() as never)
        : orig.enrollWithFirstInvoice(...args),
    batchEnrollInTx: async (_db: unknown, input: { studentIds: string[] }) => {
      enrollState.calls++;
      return (
        enrollState.queue.shift() ??
        enrollState.outcome ?? {
          status: 'done',
          enrolled: input.studentIds.map((studentId) => ({
            studentId,
            enrollmentId: 'e',
            invoiceId: 'i',
            invoiceNo: null,
            amount: 1000,
            dueDate: '2026-12-22',
          })),
        }
      );
    },
  };
});

// #3762 新增前先問：同名查詢另外有契約（same-name-*-3762）；這裡的替身排好了查詢順序，當作沒有同名
vi.mock('../lib/same-name-students', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/same-name-students')>()),
  findSameNameStudents: async () => ({ students: [], hiddenElsewhere: false }),
}));

vi.mock('../lib/get-auth', () => ({
  getAuth: () => ({
    // #1845：noPool＝連線池不在（pg-pool-writes 規則 6）
    get pool() {
      return authState.noPool ? undefined : fakePgPool;
    },
    api: {
      createUser: async ({ body }: { body: { email: string } }) => {
        if (authState.createUserError) throw new Error(authState.createUserError);
        const id = `ba-new-${createdUsers.length + 1}`;
        createdUsers.push(body.email);
        return { user: { id } };
      },
      removeUser: async ({ body }: { body: { userId: string } }) => {
        removedUsers.push(body.userId);
      },
      // 建立成功的回應帶一次性登入連結（`mintLoginLinkForRequest`）；不寄信，url 由 hook 交回 ——
      // 這裡什麼都不交回，回應的 `loginUrl` 是 null，測的是回應的其餘欄位
      signInMagicLink: async () => undefined,
    },
  }),
}));

import parentsRoute, { toParentResponse } from './parents';

describe('toParentResponse', () => {
  it('maps snake_case DB row to camelCase, email 優先作為 loginAccount', () => {
    const row = {
      id: 'parent-uuid',
      user_id: 'ba-user-id',
      org_id: 'org-uuid',
      name: '林志明',
      phone: '0912345678',
      email: 'lin@example.com',
      status: 'active',
      notes: null,
      created_at: '2026-03-17T00:00:00Z',
      updated_at: '2026-03-17T00:00:00Z',
    };

    const result = toParentResponse(row, 2);
    expect(result).toMatchObject({
      id: 'parent-uuid',
      userId: 'ba-user-id',
      orgId: 'org-uuid',
      name: '林志明',
      phone: '0912345678',
      email: 'lin@example.com',
      loginAccount: 'lin@example.com',
      status: 'active',
      studentCount: 2,
    });
  });

  it('無 email 時 loginAccount 使用 phone', () => {
    const row = {
      id: 'parent-uuid',
      user_id: 'ba-user-id',
      org_id: 'org-uuid',
      name: '陳淑芬',
      phone: '0987654321',
      email: null,
      status: 'inactive',
      notes: null,
      created_at: '2026-03-17T00:00:00Z',
      updated_at: '2026-03-17T00:00:00Z',
    };

    const result = toParentResponse(row, 0);
    expect(result.loginAccount).toBe('0987654321');
  });
});

/**
 * **#816：`parents.ts` 原本完全沒有 campus-scope**（`grep -n campus` 回空）——
 * 只被指派一間分校的管理員看得到全機構家長的姓名與 email。
 *
 * 家長身上沒有 `campus_id`，所以範圍要走三跳：
 * `parent_student_relations` → `students` → `enrollments` → `classes.campus_id`（三層 `!inner`，
 * #1374 起一支查詢；原本是先撈報名再撈關聯，兩支都吃 `max_rows`），再 `.in('id', …)` 縮家長清單。
 *
 * 斷言的是**送出去的查詢長什麼樣**，不是回傳值 —— 替身回固定 fixture，
 * 「有下條件」與「沒下條件」在回傳值上完全一樣。
 */
describe('GET /api/parents —— 分校範圍（#816）', () => {
  interface QueryRecord {
    readonly table: string;
    columns: string;
    head?: boolean;
    readonly eqs: Array<{ column: string; value: unknown }>;
    readonly ins: Array<{ column: string; values: string[] }>;
    readonly neqs: Array<{ column: string; value: string }>;
    readonly orders: string[];
    readonly ors: string[];
    readonly isNull: string[];
  }

  // ba_user 的 fixture（每條 spec 自己設；預設空＝查不到 user）
  let baUserRows: Array<Record<string, unknown>> = [];
  // 孩子的報名（#2801 childrenUnenrolled）；預設有一筆
  let kidEnrollments: unknown[] = [{ id: 'enr-1' }];
  // 關聯查詢失敗（#2801 二讀 P5）
  let relFails = false;

  function fakeSupabase(queries: QueryRecord[]) {
    return {
      from(table: string) {
        const record: QueryRecord = {
          table,
          columns: '',
          eqs: [],
          ins: [],
          neqs: [],
          orders: [],
          ors: [],
          isNull: [],
        };
        queries.push(record);

        const builder: Record<string, unknown> = {};
        const chain = () => builder as never;
        Object.assign(builder, {
          select: (columns?: string, options?: { head?: boolean }) => {
            record.columns = columns ?? '';
            record.head = options?.head;
            return chain();
          },
          eq: (column: string, value: unknown) => {
            record.eqs.push({ column, value });
            return chain();
          },
          neq: (column: string, value: string) => {
            record.neqs.push({ column, value });
            return chain();
          },
          or: (filter: string) => {
            record.ors.push(filter);
            return chain();
          },
          is: (column: string) => {
            record.isNull.push(column);
            return chain();
          },
          order: (column: string) => {
            record.orders.push(column);
            return chain();
          },
          range: () => chain(),
          ilike: () => chain(),
          in: (column: string, values: readonly string[]) => {
            record.ins.push({ column, values: [...values] });
            return chain();
          },
          then: (resolve: (value: { data: unknown[]; count: number; error: null }) => unknown) => {
            // 每張表回剛好夠讓下一跳有輸入的最小 fixture
            const data =
              table === 'parents'
                ? [{ id: 'parent-1', user_id: 'user-1', org_id: 'org-1', name: '家長一' }]
                : table === 'ba_user'
                  ? baUserRows
                  : table === 'enrollments'
                    ? [{ student_id: 'student-1' }]
                    : table === 'campuses'
                      ? [{ id: 'campus-1' }]
                      : table === 'parent_student_relations'
                        ? [
                            {
                              parent_id: 'parent-1',
                              students: {
                                id: 'student-1',
                                name: '學生一',
                                grade: 'J1',
                                enrollments: kidEnrollments,
                              },
                            },
                          ]
                        : [];
            if (table === 'parent_student_relations' && relFails)
              return resolve({ data: null, count: 0, error: { message: 'boom' } } as never);
            return resolve({ data, count: data.length, error: null });
          },
        });

        return builder;
      },
    };
  }

  async function listParents(campusScope: readonly string[] | null, search = '') {
    const queries: QueryRecord[] = [];
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', fakeSupabase(queries));
      set('orgId', 'org-1');
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('campusScope', campusScope);
      await next();
    });
    app.route('/', parentsRoute as unknown as Hono);

    // **第三個參數是 env** —— handler 會讀 `c.env.PLACEHOLDER_EMAIL_DOMAIN`
    // 來判斷 email 是不是佔位信箱，裸 Hono 的 `c.env` 沒有值，不給就是 500
    const res = await app.request(
      `/${search}`,
      {},
      { PLACEHOLDER_EMAIL_DOMAIN: 'placeholder.invalid' },
    );
    expect(res.status).toBe(200);
    lastBody = await res.json();

    return queries;
  }
  let lastBody: { data: Array<Record<string, unknown>> } = { data: [] };

  // #1008：規格「封存預設隱藏」。opt-in 參數，其他呼叫端（學生表單）行為不變。
  it('excludeArchived=true → 家長清單加上 status != archived；沒帶就不加', async () => {
    const withFlag = await listParents(null, '?excludeArchived=true');
    const listQuery = withFlag.find((q) => q.table === 'parents' && q.columns === '*');
    expect(listQuery?.neqs).toContainEqual({ column: 'status', value: 'archived' });

    const without = await listParents(null);
    expect(without.find((q) => q.table === 'parents' && q.columns === '*')?.neqs).toEqual([]);
  });

  // #1314 PA1：前端依狀態分章，翻頁時每章要連續 —— 先依狀態（enum 宣告序
  // active→inactive→archived）再依姓名。只排姓名的話同一頁啟用與停用混排。
  it('列表先依 status 再依 name 排序（分章翻頁連續）', async () => {
    const queries = await listParents(null);
    const listQuery = queries.find((q) => q.table === 'parents' && q.columns === '*');
    expect(listQuery?.orders).toEqual(['status', 'name']);
  });

  it('受限管理員：分校條件直接下在 parents 的三層 embed 上，不帶家長 id 清單（K4：id 進 URL 會 414）', async () => {
    const queries = await listParents(['campus-1']);

    // 條件下在最底層的 `classes.campus_id` —— select 必須三層都是 `!inner`，否則條件傳不上來、
    // 範圍外的家長整列留著（#815 那個洞）
    const listQuery = queries.find((q) => q.table === 'parents' && !q.head);
    expect(listQuery?.columns).toContain(
      'parent_student_relations!inner(students!inner(enrollments!inner(classes!inner(campus_id))))',
    );
    expect(listQuery?.ins).toContainEqual({
      column: 'scope_rel.students.enrollments.classes.campus_id',
      values: ['campus-1'],
    });
    expect(listQuery?.ins.some((call) => call.column === 'id')).toBe(false);
  });

  it('不受分校限制時三跳都不做（確認上一條不是無腦通過）', async () => {
    const queries = await listParents(null);

    // chip 人數那幾支（不含封存的 head count）本來就逐校數，不算
    expect(
      queries.some(
        (q) => q.columns.includes('classes!inner') && !q.neqs.some((n) => n.value === 'archived'),
      ),
    ).toBe(false);
    const listQuery = queries.find((q) => q.table === 'parents' && q.columns === '*');
    expect(listQuery?.ins).toEqual([]);
  });

  // #1338：上方統計要跟列表同一個範圍，否則受限管理員看到的是全 org 的人數。
  // 交給 DB 數（head count），撈列回來數會被 max_rows（1000）靜默截斷
  const summaryQueries = (queries: QueryRecord[]) =>
    queries.filter((q) => q.table === 'parents' && q.head === true && q.neqs.length === 0);
  const chipQueries = (queries: QueryRecord[]) =>
    queries.filter((q) => q.table === 'parents' && q.head === true && q.neqs.length > 0);

  it('summary：每個狀態一支 head count，受限時都帶同一個分校條件', async () => {
    const summary = summaryQueries(await listParents(['campus-1']));

    expect(summary.map((q) => q.eqs.find((e) => e.column === 'status')?.value).sort()).toEqual([
      'active',
      'archived',
      'inactive',
    ]);
    expect(
      summary.every((q) =>
        q.ins.some((call) => call.column === 'scope_rel.students.enrollments.classes.campus_id'),
      ),
    ).toBe(true);
  });

  it('summary：不受限時不帶分校條件', async () => {
    const summary = summaryQueries(await listParents(null));

    expect(summary).toHaveLength(3);
    expect(summary.every((q) => q.ins.length === 0)).toBe(true);
  });

  // 分校 chip（12-05）：多值 campusIds＋includeUnassigned，家長的分校＝孩子報名的分校
  describe('分校 chip', () => {
    const SCOPE_COL = 'scope_rel.students.enrollments.classes.campus_id';
    const C1 = '00000000-0000-0000-0000-0000000000c1';
    const C2 = '00000000-0000-0000-0000-0000000000c2';
    const listOf = (queries: QueryRecord[]) =>
      queries.find((q) => q.table === 'parents' && !q.head)!;

    it('勾兩間：清單與統計都只帶那兩間（inner embed）', async () => {
      const queries = await listParents(null, `?campusIds=${C1},${C2}`);
      expect(listOf(queries).columns).toContain('parent_student_relations!inner(');
      expect(listOf(queries).ins).toContainEqual({ column: SCOPE_COL, values: [C1, C2] });
      expect(summaryQueries(queries).every((q) => q.ins.some((i) => i.column === SCOPE_COL))).toBe(
        true,
      );
    });

    it('不受限＋未指派：分校改 left embed，再 or「分校有」或「孩子一筆報名都沒有」', async () => {
      const queries = await listParents(null, `?campusIds=${C1}&includeUnassigned=true`);
      const list = listOf(queries);
      expect(list.columns).toContain(', scope_rel:parent_student_relations(students!inner(');
      expect(list.columns).toContain('any_rel:parent_student_relations(');
      expect(list.ins).toContainEqual({ column: SCOPE_COL, values: [C1] });
      expect(list.ors).toContain('scope_rel.not.is.null,any_rel.is.null');
    });

    it('只勾未指派：分校條件是空清單＋or（只剩沒報名的）', async () => {
      const list = listOf(await listParents(null, '?includeUnassigned=true'));
      expect(list.ins).toContainEqual({ column: SCOPE_COL, values: [] });
      expect(list.ors).toContain('scope_rel.not.is.null,any_rel.is.null');
    });

    it('受限管理員帶未指派：不給（照舊 inner，沒有 any_rel）', async () => {
      const list = listOf(await listParents(['campus-1'], '?includeUnassigned=true'));
      expect(list.columns).not.toContain('any_rel');
      expect(list.ins).toContainEqual({ column: SCOPE_COL, values: [] });
    });

    it('summary.campusCounts：不受限有全部、未指派與各校；未指派用反向 join（any_rel is null）', async () => {
      const queries = await listParents(null);
      expect(
        (lastBody as unknown as { summary: { campusCounts: unknown } }).summary.campusCounts,
      ).toEqual({ total: 1, unassigned: 1, byCampus: { 'campus-1': 1 } });
      expect(chipQueries(queries).some((q) => q.isNull.includes('any_rel'))).toBe(true);
    });

    it('summary.campusCounts：受限只數自己的分校、沒有未指派', async () => {
      const queries = await listParents(['campus-1']);
      expect(
        (lastBody as unknown as { summary: { campusCounts: unknown } }).summary.campusCounts,
      ).toEqual({ total: 1, unassigned: null, byCampus: { 'campus-1': 1 } });
      expect(queries.some((q) => q.table === 'campuses')).toBe(false);
      expect(chipQueries(queries).some((q) => q.isNull.length > 0)).toBe(false);
    });
  });

  // #1314 PA2：孩子名字要能點進學生檔案 —— 列表帶 id，不只名字
  it('每列帶 students[{ id, name, grade }]（grade：#1314 (b)）', async () => {
    await listParents(null);
    expect(lastBody.data[0]?.['students']).toEqual([
      { id: 'student-1', name: '學生一', grade: 'J1' },
    ]);
  });

  // #1314「還沒登入過」：來源是 ba_user.emailVerified（建帳號 false，首次登入才 true）
  describe('hasLoggedIn（只讀 ba_user.emailVerified）', () => {
    afterEach(() => {
      baUserRows = [];
    });

    it('emailVerified=false → hasLoggedIn=false（還沒登入過）', async () => {
      baUserRows = [{ id: 'user-1', email: 'a@x.com', phone: null, emailVerified: false }];
      await listParents(null);
      expect(lastBody.data[0]?.['hasLoggedIn']).toBe(false);
    });

    it('emailVerified=null（欄位沒值）→ hasLoggedIn=false：只有明確的 true 才算登入過', async () => {
      baUserRows = [{ id: 'user-1', email: 'a@x.com', phone: null, emailVerified: null }];
      await listParents(null);
      expect(lastBody.data[0]?.['hasLoggedIn']).toBe(false);
    });

    it('emailVerified=true → hasLoggedIn=true', async () => {
      baUserRows = [{ id: 'user-1', email: 'a@x.com', phone: null, emailVerified: true }];
      await listParents(null);
      expect(lastBody.data[0]?.['hasLoggedIn']).toBe(true);
    });

    it('查不到 ba_user → true（不顯示小標，寧可漏報不誤報）', async () => {
      baUserRows = [];
      await listParents(null);
      expect(lastBody.data[0]?.['hasLoggedIn']).toBe(true);
    });

    it('撈的是 ba_user.emailVerified，不是 ba_session／ba_account', async () => {
      baUserRows = [{ id: 'user-1', email: 'a@x.com', phone: null, emailVerified: false }];
      const queries = await listParents(null);
      expect(queries.find((q) => q.table === 'ba_user')?.columns).toContain('emailVerified');
      expect(queries.some((q) => q.table === 'ba_session' || q.table === 'ba_account')).toBe(false);
    });
  });

  describe('childrenUnenrolled（列上「孩子未報名」，#2801）', () => {
    afterEach(() => {
      kidEnrollments = [{ id: 'enr-1' }];
      relFails = false;
    });

    it('讀關聯失敗 → false（寧可漏報不誤報，不把每位家長都標成孩子未報名）', async () => {
      relFails = true;
      await listParents(null);
      expect(lastBody.data[0]?.['childrenUnenrolled']).toBe(false);
    });

    it('孩子有報名 → false', async () => {
      await listParents(null);
      expect(lastBody.data[0]?.['childrenUnenrolled']).toBe(false);
    });

    it('孩子一筆報名都沒有 → true', async () => {
      kidEnrollments = [];
      await listParents(null);
      expect(lastBody.data[0]?.['childrenUnenrolled']).toBe(true);
    });

    it('撈關聯時連孩子的報名一起撈（同一支查詢）', async () => {
      const queries = await listParents(null);
      expect(
        queries.find((q) => q.table === 'parent_student_relations' && q.ins.length)?.columns,
      ).toContain('enrollments(id)');
    });
  });

  // 原本先撈全 org 家長 id 再撈關聯：家長破千時被 max_rows 截斷，後面的人孩子數靜默變 0
  it('關聯只撈本頁家長，不撈全 org 家長 id', async () => {
    const queries = await listParents(null);
    const relQuery = queries.find((q) => q.table === 'parent_student_relations');
    expect(relQuery?.ins).toEqual([{ column: 'parent_id', values: ['parent-1'] }]);
    // summary 的 head count 也是 select('id')（#1338），要排除
    expect(queries.some((q) => q.table === 'parents' && q.columns === 'id' && !q.head)).toBe(false);
  });
});

/**
 * **#821：`GET /` 套了範圍（#816），其餘 8 個端點沒有。**
 *
 * `lib/campus-scope.ts` 的檔頭自己反對「一個守得住的畫面加其餘全部守不住的畫面」——
 * 那比全都不守更糟，它讓人相信系統有隔離。
 *
 * 越權回 **403**（計畫席裁定）：跟既有的 `campusRequestGuard` 一致，不另創 404 語意。
 * 「洩漏 id 存在」在這個 app 不成立 —— id 是 UUID，沒有列舉價值。
 */
describe('parents 的單筆端點 —— 越權回 403（#821）', () => {
  const OTHER_CAMPUS_PARENT = '99999999-9999-4999-8999-999999999999';

  /**
   * 替身按表回最小 fixture。關鍵是 **`parent_student_relations` 回空** ——
   * 也就是「受限管理員的分校裡沒有任何家長」，所以 `OTHER_CAMPUS_PARENT` 不在範圍內。
   */
  function fakeSupabase() {
    const builder: Record<string, unknown> = {};
    const chain = () => builder as never;
    Object.assign(builder, {
      select: () => chain(),
      eq: () => chain(),
      in: () => chain(),
      or: () => chain(),
      order: () => chain(),
      range: () => chain(),
      update: () => chain(),
      insert: () => chain(),
      ilike: () => chain(),
      single: () => Promise.resolve({ data: { id: OTHER_CAMPUS_PARENT }, error: null }),
      maybeSingle: () =>
        Promise.resolve({
          data: { id: OTHER_CAMPUS_PARENT, user_id: 'user-x', status: 'active' },
          error: null,
        }),
      then: (resolve: (value: { data: unknown[]; count: number; error: null }) => unknown) =>
        resolve({ data: [], count: 0, error: null }),
    });

    return { from: () => builder };
  }

  async function request(
    method: string,
    path: string,
    campusScope: readonly string[] | null,
    body?: unknown,
  ) {
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', fakeSupabase());
      set('orgId', 'org-1');
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('campusScope', campusScope);
      await next();
    });
    app.route('/', parentsRoute as unknown as Hono);

    return app.request(
      path,
      {
        method,
        ...(body === undefined
          ? {}
          : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
      },
      { PLACEHOLDER_EMAIL_DOMAIN: 'placeholder.invalid' },
    );
  }

  const endpoints: Array<{ name: string; method: string; path: string; body?: unknown }> = [
    { name: 'GET /{id}', method: 'GET', path: `/${OTHER_CAMPUS_PARENT}` },
    {
      name: 'PUT /{id}',
      method: 'PUT',
      path: `/${OTHER_CAMPUS_PARENT}`,
      body: { name: '改名', studentIds: [] },
    },
    { name: 'PATCH /{id}/activate', method: 'PATCH', path: `/${OTHER_CAMPUS_PARENT}/activate` },
    { name: 'PATCH /{id}/deactivate', method: 'PATCH', path: `/${OTHER_CAMPUS_PARENT}/deactivate` },
    { name: 'PATCH /{id}/archive', method: 'PATCH', path: `/${OTHER_CAMPUS_PARENT}/archive` },
  ];

  for (const ep of endpoints) {
    it(`${ep.name}：受限管理員打別校家長 → 403`, async () => {
      const res = await request(ep.method, ep.path, ['campus-1'], ep.body);

      expect(res.status).toBe(403);
    });

    // 反向對照：不受分校限制的管理員前後都進得去（403 不是無條件回的）
    it(`${ep.name}：不受分校限制時不擋`, async () => {
      const res = await request(ep.method, ep.path, null, ep.body);

      expect(res.status).not.toBe(403);
    });
  }
});

/**
 * **#821 的第 9 項：`POST /batch-import` 不只建立新家長。**
 *
 * 同名同聯絡時它會 **match 到既有家長**，然後在那個家長底下建學生
 * （`:1625` 起的重複學生檢查就是在既有家長底下做的）——
 * 所以受限管理員的匯入可以把學生掛到一位他看不到的別校家長底下。
 * **那是寫入越權，比讀取嚴重。**
 *
 * 處置：**該筆失敗，不是整批失敗**。批次匯入既有的語意是逐筆
 * `results.push({ status })`，整批擋掉會讓一個越權列把其餘合法的列關在外面。
 */
/** 受限者匯入一定要選班（#2849） */
const ENROLL = {
  classId: '77777777-7777-4777-8777-777777777777',
  billingMode: 'monthly',
  feeTemplateId: '55555555-5555-4555-8555-555555555555',
};

describe('POST /batch-import —— matched 到別校既有家長時該筆失敗（#821）', () => {
  const OTHER_PARENT = '88888888-8888-4888-8888-888888888888';

  /** 按表回 fixture：`ba_user` 有 match、`parents` 回既有家長，好走到 2b 那條路 */
  function fakeSupabase() {
    return {
      from(table: string) {
        const builder: Record<string, unknown> = {};
        const chain = () => builder as never;
        Object.assign(builder, {
          select: () => chain(),
          eq: () => chain(),
          in: () => chain(),
          or: () => chain(),
          order: () => chain(),
          range: () => chain(),
          limit: () => chain(),
          ilike: () => chain(),
          update: () => chain(),
          insert: () => chain(),
          upsert: () => chain(),
          delete: () => chain(),
          maybeSingle: () =>
            Promise.resolve({
              data:
                table === 'parents' ? { id: OTHER_PARENT, name: '林小美', user_id: 'ba-1' } : null,
              error: null,
            }),
          single: () => Promise.resolve({ data: { id: OTHER_PARENT }, error: null }),
          then: (resolve: (value: { data: unknown[]; error: null }) => unknown) =>
            resolve({
              // `ba_user` 用電話對到一個既有帳號 → 進 2b；其餘表回空
              data: table === 'ba_user' ? [{ id: 'ba-1', phone: '0912345678', email: null }] : [],
              error: null,
            }),
        });

        return builder;
      },
    };
  }

  async function importOne(campusScope: readonly string[] | null) {
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', fakeSupabase());
      set('orgId', 'org-1');
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('campusScope', campusScope);
      await next();
    });
    app.route('/', parentsRoute as unknown as Hono);

    const res = await app.request(
      '/batch-import',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          rows: [
            {
              parentName: '林小美',
              parentPhone: '0912345678',
              studentName: '林小華',
              studentGrade: 'J1',
              studentSchool: '大安國中',
            },
          ],
          ...(campusScope ? { enroll: ENROLL } : {}),
        }),
      },
      { PLACEHOLDER_EMAIL_DOMAIN: 'placeholder.invalid' },
    );

    return (await res.json()) as {
      results?: Array<{ status: string; error?: string }>;
      data?: { results?: Array<{ status: string; error?: string }> };
    };
  }

  const resultsOf = (body: Awaited<ReturnType<typeof importOne>>) =>
    body.results ?? body.data?.results ?? [];

  it('受限管理員：matched 到範圍外的家長 → 該筆 failed，錯誤說得出原因', async () => {
    const results = resultsOf(await importOne(['campus-1']));

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('failed');
    expect(results[0].error).toContain('不在你分校範圍內');
  });

  // 反向對照：不受分校限制時這條路不擋（failed 不是無條件回的）
  it('不受分校限制時同一筆不被這條守衛擋掉', async () => {
    const results = resultsOf(await importOne(null));

    expect(results.some((r) => r.error?.includes('不在你分校範圍內'))).toBe(false);
  });
});

/**
 * **#821 第 8 項（計畫席裁定 C 案）：`POST /batch-check` 套範圍，但警告不含姓名。**
 *
 * 它原本回「系統已有同名家長『X』」——**對受限管理員洩漏別校家長的姓名**。
 * 三個選項的權衡寫在 #821 的留言：
 *
 * - A 套範圍（警告整個消失）→ 跨分校重複家長變得**建得出來且零訊號**
 * - B 不套 → 就是 #816 認定的那種洩漏
 * - **C 套範圍 ＋ 不含姓名的警告** → 防重複與不洩漏都成立
 *
 * C 有兩半，兩半都要測：
 * 1. 範圍外的同名家長**不能當 mergeTarget** —— 否則 check 說「可以合併」而
 *    `batch-import` 會擋，**兩支端點對同一筆資料給出相反的答案**
 * 2. 那則警告**不含姓名**
 */
describe('POST /batch-check —— 範圍外的同名家長不具名、不可合併（#821 C 案）', () => {
  const OTHER_PARENT = '77777777-7777-4777-8777-777777777777';
  const OTHER_PARENT_NAME = '陳美玲';

  function fakeSupabase() {
    return {
      from(table: string) {
        const builder: Record<string, unknown> = {};
        const chain = () => builder as never;
        Object.assign(builder, {
          select: () => chain(),
          eq: () => chain(),
          in: () => chain(),
          or: () => chain(),
          order: () => chain(),
          limit: () => chain(),
          range: () => chain(),
          ilike: () => chain(),
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
          then: (resolve: (value: { data: unknown[]; error: null }) => unknown) =>
            resolve({
              data:
                table === 'parents'
                  ? [{ id: OTHER_PARENT, name: OTHER_PARENT_NAME, user_id: 'ba-9' }]
                  : table === 'ba_user'
                    ? // 聯絡方式**相符** —— 所以在沒有範圍限制時這一筆是「可合併」
                      [{ id: 'ba-9', phone: '0955000111', email: null }]
                    : // `parent_student_relations` 回空有兩個作用：範圍查詢算出
                      // 「一個家長都不在範圍內」，而 Step 3.5 也沒有既有學生
                      [],
              error: null,
            }),
        });

        return builder;
      },
    };
  }

  async function check(campusScope: readonly string[] | null) {
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', fakeSupabase());
      set('orgId', 'org-1');
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('campusScope', campusScope);
      await next();
    });
    app.route('/', parentsRoute as unknown as Hono);

    const res = await app.request(
      '/batch-check',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          rows: [
            {
              parentName: OTHER_PARENT_NAME,
              parentPhone: '0955000111',
              studentName: '陳小安',
              studentGrade: 'P5',
              studentSchool: '大安國小',
            },
          ],
        }),
      },
      { PLACEHOLDER_EMAIL_DOMAIN: 'placeholder.invalid' },
    );
    expect(res.status).toBe(200);

    return (await res.json()) as {
      warnings: Array<{ type: string; message: string }>;
      errors: Array<{ type: string; message: string }>;
    };
  }

  it('受限管理員：警告仍然出現（重複防得住），但不含那位家長的姓名', async () => {
    const body = await check(['campus-1']);

    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0].message).not.toContain(OTHER_PARENT_NAME);
    expect(body.warnings[0].message).toContain('請洽總管理者');
  });

  it('受限管理員：範圍外的同名家長不算「可合併」—— 否則跟 batch-import 的答案相反', async () => {
    const body = await check(['campus-1']);

    expect(body.warnings[0].type).toBe('same_name_exists');
    expect(body.warnings[0].type).not.toBe('merging_with_existing');
  });

  // 反向對照：不受分校限制時同一組資料是「可合併」且看得到姓名
  it('不受分校限制時照舊 —— 可合併，而且警告具名', async () => {
    const body = await check(null);

    expect(body.warnings[0].type).toBe('merging_with_existing');
  });
});

/**
 * **#877：UI 建出來的家長沒有 `user_roles`，登入連結必然 422、家長端也進不去。**
 *
 * `parents.ts` 全檔零 `user_roles` 寫入，而 `staff.ts` 有 13 處 ——
 * **兩條建帳號的路，一條插角色一條不插。**
 *
 * 這兩條測試釘的是「**建完帳號之後有沒有寫那一列**」，而不是端點回 200 ——
 * 原本的行為就是回 200 而且畫面上一切正常，**壞掉的地方要下一次登入才看得見**。
 * （同族：#876 的 toast 說「已停用」而網路上送的是 DELETE。）
 */
describe('建立家長要一併給 parent 角色（#877）', () => {
  /** 記下所有 `from(<table>).insert(<rows>)`，好斷言 `user_roles` 那一列真的被寫了 */
  function fakeSupabase(inserts: Array<{ table: string; rows: unknown }>) {
    return {
      from(table: string) {
        const builder: Record<string, unknown> = {};
        const chain = () => builder as never;
        Object.assign(builder, {
          select: () => chain(),
          eq: () => chain(),
          in: () => chain(),
          or: () => chain(),
          order: () => chain(),
          range: () => chain(),
          limit: () => chain(),
          ilike: () => chain(),
          update: () => chain(),
          upsert: () => chain(),
          delete: () => chain(),
          insert: (rows: unknown) => {
            inserts.push({ table, rows });
            // `user_roles` 的 insert 沒有接 `.select()`，所以它自己就是 thenable
            return Object.assign(chain(), {
              then: (resolve: (v: { data: null; error: null }) => unknown) =>
                resolve({ data: null, error: null }),
            });
          },
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
          single: () => Promise.resolve({ data: { id: 'new-parent-1' }, error: null }),
          then: (resolve: (value: { data: unknown[]; error: null }) => unknown) =>
            resolve({ data: [], error: null }),
        });

        return builder;
      },
    };
  }

  function appWith(
    inserts: Array<{ table: string; rows: unknown }>,
    campusScope: readonly string[] | null = null,
  ) {
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', fakeSupabase(inserts));
      set('orgId', 'org-1');
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('campusScope', campusScope);
      await next();
    });
    app.route('/', parentsRoute as unknown as Hono);
    return app;
  }

  const roleRowsIn = (inserts: Array<{ table: string; rows: unknown }>) =>
    inserts.filter((i) => i.table === 'user_roles').map((i) => i.rows);

  // #2899：單筆新增的家長列、角色、關聯改成一個交易（`lib/parent-create.ts`），角色不再經 PostgREST
  it('單筆新增：建完帳號寫入 user_roles(parent)，跟家長列同一個交易', async () => {
    const inserts: Array<{ table: string; rows: unknown }> = [];
    pgState.sent = [];

    await appWith(inserts).request(
      '/',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '王小明的媽媽', email: 'qa-877-single@example.test' }),
      },
      { PLACEHOLDER_EMAIL_DOMAIN: 'placeholder.invalid' },
    );

    expect(pgState.sent).toEqual([
      'BEGIN',
      'INSERT INTO parents',
      'INSERT INTO user_roles',
      'COMMIT',
    ]);
    expect(roleRowsIn(inserts)).toEqual([]);
  });

  /**
   * #1198：成功回應原本是「建立前的快照」—— `phone: null`、`studentCount: 0`，
   * 而 ba_user 已經寫了電話、關聯表也已經寫了孩子。前端用回應更新列表就會畫錯值。
   */
  it('單筆新增：回應帶建立時的手機與孩子數，不是空快照', async () => {
    const inserts: Array<{ table: string; rows: unknown }> = [];

    const res = await appWith(inserts).request(
      '/',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: '王小明的媽媽',
          phone: '0912345678',
          studentIds: [
            '00000000-0000-4000-8000-000000000001',
            '00000000-0000-4000-8000-000000000002',
          ],
        }),
      },
      // 回應帶登入連結 —— 鑄連結要 WEB_URL
      { PLACEHOLDER_EMAIL_DOMAIN: 'placeholder.invalid', WEB_URL: 'http://localhost:4200' },
    );
    const { data } = (await res.json()) as any;

    expect(res.status).toBe(201);
    expect(data).toMatchObject({
      phone: '0912345678',
      // 只有手機的家長，ba_user 的 email 是佔位字串 —— 不外露（同 GET 的處理）
      email: null,
      loginAccount: '0912345678',
      studentCount: 2,
    });
  });

  it('單筆新增：有 email 時回 email', async () => {
    const res = await appWith([]).request(
      '/',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '林媽媽', email: 'qa-1198@example.test' }),
      },
      // 回應帶登入連結 —— 鑄連結要 WEB_URL
      { PLACEHOLDER_EMAIL_DOMAIN: 'placeholder.invalid', WEB_URL: 'http://localhost:4200' },
    );
    const { data } = (await res.json()) as any;

    expect(data).toMatchObject({ email: 'qa-1198@example.test', phone: null, studentCount: 0 });
  });

  /**
   * #2899：建家長時同一個交易新建學生（公開申請一鍵轉入）。真 DB 的寫入（關係字、報名＋第一張、試聽申請、
   * 同交易回滾）在 `contract/parent-create-2899.contract.ts`；這裡釘入口的擋法
   */
  describe('新建學生、報名、試聽（#2899）', () => {
    const NEW_STUDENT = { name: '林小華', grade: 'J1' };
    const ENROLL = {
      classId: '77777777-7777-4777-8777-777777777777',
      billingMode: 'monthly',
      feeTemplateId: '55555555-5555-4555-8555-555555555555',
    };
    const send = (campusScope: readonly string[] | null, extra: Record<string, unknown>) =>
      appWith([], campusScope).request(
        '/',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: '林媽媽', email: 'qa-2899@example.test', ...extra }),
        },
        { PLACEHOLDER_EMAIL_DOMAIN: 'placeholder.invalid', WEB_URL: 'http://localhost:4200' },
      );
    beforeEach(() => {
      createdUsers.length = 0;
      pgState.sent = [];
    });

    it('報名沒帶新學生 → 400，沒建帳號', async () => {
      const res = await send(null, { enroll: ENROLL });
      expect(res.status).toBe(400);
      expect(createdUsers).toEqual([]);
    });

    it('受限者只帶新學生（沒報名）→ 400 CHILDREN_REQUIRED，說新學生報名後才算他的分校', async () => {
      const res = await send(['campus-1'], { newStudent: NEW_STUDENT, relation: '母' });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code: string; error: string };
      expect(body.code).toBe('CHILDREN_REQUIRED');
      expect(body.error).toContain('新學生報名後才算你的分校');
      expect(createdUsers).toEqual([]);
    });

    it('受限者帶報名：過了孩子必填；班查不到（範圍外）→ 試跑擋下 404，沒建帳號、試跑回滾', async () => {
      const res = await send(['campus-1'], { newStudent: NEW_STUDENT, enroll: ENROLL });
      expect(res.status).toBe(404);
      expect(((await res.json()) as { code: string }).code).toBe('CLASS_NOT_FOUND');
      expect(createdUsers).toEqual([]);
      expect(pgState.sent).toEqual([
        'BEGIN',
        'INSERT INTO students',
        'SELECT max_students, campus_id,',
        'ROLLBACK',
      ]);
    });

    it('同時帶報名和試聽 → 400（只能擇一），沒建帳號', async () => {
      const res = await send(null, {
        newStudent: NEW_STUDENT,
        enroll: ENROLL,
        trial: { courseId: '66666666-6666-4666-8666-666666666666' },
      });
      expect(res.status).toBe(400);
      expect(createdUsers).toEqual([]);
      expect(pgState.sent).toEqual([]);
    });

    it('試跑過了、正式寫入時才額滿（跟別人同時報）→ 400 OVER_QUOTA，家長、學生、關聯、報名整個回滾', async () => {
      enrollQueue.seats = [
        { status: 'ok', campusId: 'campus-1' },
        { status: 'over-quota', quota: 1, currentActive: 1, adding: 1 },
      ];
      enrollQueue.invoice = [{ status: 'done', invoiceNo: 'INV-1', amount: 3100 }];
      const res = await send(null, { newStudent: NEW_STUDENT, enroll: ENROLL });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('OVER_QUOTA');
      expect(enrollQueue.seats).toEqual([]);
      // 試跑一段回滾；正式那段寫到一半也回滾，沒有 COMMIT
      expect(pgState.sent).not.toContain('COMMIT');
      expect(pgState.sent.at(-1)).toBe('ROLLBACK');
      expect(pgState.sent).toContain('INSERT INTO parents');
    });

    it('不受限、新學生＋關係：家長、角色、學生、關聯一個交易', async () => {
      const res = await send(null, { newStudent: NEW_STUDENT, relation: '父' });
      expect(res.status).toBe(201);
      expect(pgState.sent).toEqual([
        'BEGIN',
        'INSERT INTO parents',
        'INSERT INTO user_roles',
        'INSERT INTO students',
        'INSERT INTO parent_student_relations',
        'COMMIT',
      ]);
      expect(((await res.json()) as { newStudentId: string }).newStudentId).toBe('new-student');
    });
  });

  // #2801：沒掛孩子的家長不在任何分校範圍內，受限管理員建完自己就找不回來
  describe('受限管理員沒掛孩子不給建（#2801）', () => {
    const post = (
      campusScope: readonly string[] | null,
      inserts: Array<{ table: string; rows: unknown }>,
    ) =>
      appWith(inserts, campusScope).request(
        '/',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: '林媽媽', email: 'qa-2801@example.test', studentIds: [] }),
        },
        { PLACEHOLDER_EMAIL_DOMAIN: 'placeholder.invalid', WEB_URL: 'http://localhost:4200' },
      );

    it('受限者：400 CHILDREN_REQUIRED，寫給人看的理由，什麼都沒建', async () => {
      const inserts: Array<{ table: string; rows: unknown }> = [];
      const res = await post(['campus-1'], inserts);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: '你只看得到孩子在你分校有報名的家長，先掛上孩子才找得回來',
        code: 'CHILDREN_REQUIRED',
      });
      expect(inserts).toEqual([]);
    });

    it('不受限者：沒孩子照樣建得出來（201）', async () => {
      const inserts: Array<{ table: string; rows: unknown }> = [];
      pgState.sent = [];
      const res = await post(null, inserts);

      expect(res.status).toBe(201);
      expect(pgState.sent).toContain('INSERT INTO user_roles');
    });
  });

  it('批次匯入：每建一個新家長就寫一列 user_roles(parent)', async () => {
    const inserts: Array<{ table: string; rows: unknown }> = [];

    await appWith(inserts).request(
      '/batch-import',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          rows: [
            {
              parentName: '陳大文',
              parentEmail: 'qa-877-import@example.test',
              studentName: '陳小華',
              studentGrade: 'J1',
              studentSchool: '大安國中',
            },
          ],
        }),
      },
      { PLACEHOLDER_EMAIL_DOMAIN: 'placeholder.invalid' },
    );

    expect(roleRowsIn(inserts)).toEqual([
      { user_id: expect.stringMatching(/^ba-new-/), role: 'parent', permissions: [] },
    ]);
  });
});

/**
 * #1843：改孩子原本「先刪全部再插入」、沒有交易，插入失敗時親子關聯全部消失；
 * 也沒驗學生屬於本 org、在不在受限管理員的範圍。交易本身的回滾在 contract 驗，這裡守路由層：
 * 驗不過時回對的碼、**名字也沒改**（孩子先處理），而且不再經 PostgREST 刪關聯。
 */
describe('改孩子的授權與交易（#1843）', () => {
  const PARENT = '11111111-1111-4111-8111-111111111111';
  const KID = '22222222-2222-4222-8222-222222222222';
  const OTHER_ORG_KID = '33333333-3333-4333-8333-333333333333';

  const resetPg = () =>
    Object.assign(pgState, {
      parentFound: true,
      current: [],
      inOrg: null,
      inScope: null,
      throwOn: null,
      sent: [],
    });
  // 前面的 describe（#1845 起批次匯入也走 pg）會在 sent 留下 INSERT —— 進來先清
  beforeEach(resetPg);
  afterEach(resetPg);

  /** 記下所有 PostgREST 的寫入；`parent_student_relations` 讀回空，家長在範圍內 */
  function fakeSupabase(writes: string[]) {
    const from = (table: string) => {
      const builder: Record<string, unknown> = {};
      const chain = () => builder as never;
      Object.assign(builder, {
        select: () => chain(),
        eq: () => chain(),
        in: () => chain(),
        order: () => chain(),
        range: () => chain(),
        update: () => (writes.push(`update ${table}`), chain()),
        insert: () => (writes.push(`insert ${table}`), chain()),
        delete: () => (writes.push(`delete ${table}`), chain()),
        single: () =>
          Promise.resolve({
            data: { id: PARENT, user_id: 'user-x', name: '林媽媽', status: 'active' },
            error: null,
          }),
        maybeSingle: () => Promise.resolve({ data: { id: PARENT }, error: null }),
        then: (resolve: (v: { data: unknown[]; error: null }) => unknown) =>
          resolve({
            data: table === 'parent_student_relations' ? [{ parent_id: PARENT }] : [],
            error: null,
          }),
      });
      return builder;
    };
    return { from };
  }

  async function call(method: 'PUT' | 'POST', body: unknown, scope: readonly string[] | null) {
    const writes: string[] = [];
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', fakeSupabase(writes));
      set('orgId', 'org-1');
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('campusScope', scope);
      await next();
    });
    app.route('/', parentsRoute as unknown as Hono);
    const res = await app.request(
      method === 'PUT' ? `/${PARENT}` : '/',
      { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } },
      { PLACEHOLDER_EMAIL_DOMAIN: 'placeholder.invalid', WEB_URL: 'http://localhost:4200' },
    );
    return { res, writes };
  }

  it('PUT：別 org 的學生 → 404 STUDENT_NOT_FOUND，名字沒改、沒有任何寫入', async () => {
    pgState.inOrg = [KID];
    const { res, writes } = await call(
      'PUT',
      { name: '改名', studentIds: [KID, OTHER_ORG_KID] },
      null,
    );
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe('STUDENT_NOT_FOUND');
    expect(writes).toEqual([]);
    expect(pgState.sent.some((s) => /^(DELETE|INSERT)/.test(s))).toBe(false);
  });

  it('PUT：受限管理員加範圍外的學生 → 403 STUDENT_OUT_OF_SCOPE，名字沒改', async () => {
    pgState.inScope = [];
    const { res, writes } = await call('PUT', { name: '改名', studentIds: [KID] }, ['campus-1']);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('STUDENT_OUT_OF_SCOPE');
    expect(writes).toEqual([]);
  });

  it('PUT：已經掛著的範圍外孩子原樣存回 → 不擋（沒有新加的就不驗範圍）', async () => {
    pgState.current = [KID, OTHER_ORG_KID];
    pgState.inScope = [OTHER_ORG_KID];
    const { res } = await call('PUT', { studentIds: [KID, OTHER_ORG_KID] }, ['campus-1']);
    expect(res.status).toBe(200);
  });

  // #2801：同 POST —— 受限者改完範圍內一個孩子都不剩，家長會掉出他的範圍、找不回來
  it('PUT：受限管理員把孩子清空、或只留範圍外的 → 400 CHILDREN_REQUIRED，沒有刪除、名字沒改', async () => {
    for (const [current, studentIds] of [
      [[KID], []],
      [[KID, OTHER_ORG_KID], [OTHER_ORG_KID]],
    ] as const) {
      resetPg();
      pgState.current = [...current];
      pgState.inScope = [KID];
      const { res, writes } = await call('PUT', { name: '改名', studentIds }, ['campus-1']);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: '你只看得到孩子在你分校有報名的家長，至少要留一位在你分校有報名的孩子',
        code: 'CHILDREN_REQUIRED',
      });
      expect(pgState.sent.some((s) => /^DELETE/.test(s))).toBe(false);
      expect(writes).toEqual([]);
    }
  });

  it('PUT：不受限者把孩子清空照常（200）', async () => {
    pgState.current = [KID];
    const { res } = await call('PUT', { studentIds: [] }, null);
    expect(res.status).toBe(200);
  });

  it('PUT：受限管理員拿掉範圍外的孩子 → 403，沒有刪除', async () => {
    pgState.current = [KID, OTHER_ORG_KID];
    pgState.inScope = [KID];
    const { res, writes } = await call('PUT', { studentIds: [KID] }, ['campus-1']);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('STUDENT_OUT_OF_SCOPE');
    expect(pgState.sent.some((s) => /^DELETE/.test(s))).toBe(false);
    expect(writes).toEqual([]);
  });

  it('PUT：成功走交易（BEGIN … COMMIT），不再經 PostgREST 刪／插關聯', async () => {
    pgState.current = [OTHER_ORG_KID];
    const { res, writes } = await call('PUT', { studentIds: [KID] }, null);
    expect(res.status).toBe(200);
    expect(pgState.sent[0]).toBe('BEGIN');
    expect(pgState.sent.at(-1)).toBe('COMMIT');
    expect(pgState.sent.filter((s) => /^(DELETE|INSERT)/.test(s))).toEqual([
      'DELETE FROM parent_student_relations',
      'INSERT INTO parent_student_relations',
    ]);
    expect(writes.filter((w) => w.endsWith('parent_student_relations'))).toEqual([]);
  });

  it('PUT：交易中途丟例外 → 500，ROLLBACK，名字沒改（不當成成功）', async () => {
    pgState.current = [OTHER_ORG_KID];
    pgState.throwOn = /^\s*INSERT INTO parent_student_relations/;
    const { res, writes } = await call('PUT', { name: '改名', studentIds: [KID] }, null);
    expect(res.status).toBe(500);
    expect(((await res.json()) as { code: string }).code).toBe('UPDATE_RELATIONS_FAILED');
    expect(pgState.sent.at(-1)).toBe('ROLLBACK');
    expect(writes).toEqual([]);
  });

  it('PUT：受限管理員但範圍是空的（沒有任何分校）加孩子 → 403', async () => {
    const { res, writes } = await call('PUT', { name: '改名', studentIds: [KID] }, []);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('STUDENT_OUT_OF_SCOPE');
    expect(writes).toEqual([]);
  });

  it('POST：驗孩子時丟例外 → 500，沒建帳號（不當成驗過）', async () => {
    pgState.throwOn = /FROM students WHERE/;
    const before = createdUsers.length;
    const { res, writes } = await call(
      'POST',
      { name: '新家長', phone: '0912000997', studentIds: [KID] },
      null,
    );
    expect(res.status).toBe(500);
    expect(((await res.json()) as { code: string }).code).toBe('CHECK_STUDENTS_FAILED');
    expect(createdUsers.length).toBe(before);
    expect(writes).toEqual([]);
  });

  it('POST：別 org 的學生 → 404，在建帳號之前就擋（沒建任何東西）', async () => {
    pgState.inOrg = [];
    const before = createdUsers.length;
    const { res, writes } = await call(
      'POST',
      { name: '新家長', phone: '0912000999', studentIds: [OTHER_ORG_KID] },
      null,
    );
    expect(res.status).toBe(404);
    expect(createdUsers.length).toBe(before);
    expect(writes).toEqual([]);
  });

  it('POST：受限管理員掛範圍外的學生 → 403，沒建任何東西', async () => {
    pgState.inScope = [];
    const before = createdUsers.length;
    const { res, writes } = await call(
      'POST',
      { name: '新家長', phone: '0912000998', studentIds: [KID] },
      ['campus-1'],
    );
    expect(res.status).toBe(403);
    expect(createdUsers.length).toBe(before);
    expect(writes).toEqual([]);
  });
});

/**
 * #1844：家長頁新增家長時，Email／手機已經是本機構教職員的帳號 —— 確認後一次設為家長。
 * 判斷順序的每一格在 `lib/staff-as-parent.spec.ts`；交易的回滾與唯一鍵在
 * `contract/staff-as-parent.contract.ts` 對真 Postgres 驗。這裡守路由層：碼、確認的往返、
 * 不建新帳號、不發登入連結，以及交易真的被叫到。
 */
describe('POST /api/parents —— 把本機構教職員設為家長（#1844）', () => {
  const KID = '22222222-2222-4222-8222-222222222222';
  const TEACHER = 'u-teacher';

  /** 這張表的查詢回 error（#1844 二讀：查既有帳號任一支失敗 → 退回原本建帳號的流程） */
  let failingTable: string | null = null;
  const accounts = {
    ba_user: [] as Array<Record<string, unknown>>,
    user_roles: [] as Array<Record<string, unknown>>,
    staff: [] as Array<Record<string, unknown>>,
    parents: [] as Array<Record<string, unknown>>,
  };
  const teacher = (over: { staffStatus?: string; orgId?: string; userId?: string } = {}) => {
    const userId = over.userId ?? TEACHER;
    accounts.ba_user = [
      {
        id: userId,
        orgId: over.orgId ?? 'org-1',
        name: '帳號名',
        email: 'wang@example.com',
        phone: null,
        username: null,
      },
    ];
    accounts.user_roles = [{ user_id: userId, role: 'teacher' }];
    accounts.staff = [
      { user_id: userId, display_name: '王老師', status: over.staffStatus ?? 'active' },
    ];
    accounts.parents = [];
  };

  // createdUsers 是整支檔共用的（前面建帳號的測試會留紀錄）
  beforeEach(() => {
    createdUsers.length = 0;
  });
  afterEach(() => {
    Object.assign(accounts, { ba_user: [], user_roles: [], staff: [], parents: [] });
    Object.assign(pgState, {
      parentFound: true,
      current: [],
      inOrg: null,
      inScope: null,
      sent: [],
      parentInsert23505: false,
      throwOn: null,
    });
    failingTable = null;
    createdUsers.length = 0;
  });

  /** 查既有帳號的四張表回 `accounts`；其餘照最小可用回應 */
  function fakeSupabase(writes: string[]) {
    const from = (table: string) => {
      const builder: Record<string, unknown> = {};
      const chain = () => builder as never;
      const rows = () => (accounts as Record<string, unknown[]>)[table] ?? [];
      Object.assign(builder, {
        select: () => chain(),
        eq: () => chain(),
        in: () => chain(),
        or: () => chain(),
        update: () => (writes.push(`update ${table}`), chain()),
        insert: () => (writes.push(`insert ${table}`), chain()),
        delete: () => (writes.push(`delete ${table}`), chain()),
        single: () => Promise.resolve({ data: null, error: null }),
        maybeSingle: () => Promise.resolve({ data: null, error: null }),
        then: (resolve: (v: { data: unknown[] | null; error: unknown }) => unknown) =>
          resolve(
            table === failingTable
              ? { data: null, error: { message: 'boom' } }
              : { data: rows(), error: null },
          ),
      });
      return builder;
    };
    return { from };
  }

  async function post(
    body: Record<string, unknown>,
    opts: { userId?: string; permissions?: string[]; scope?: readonly string[] | null } = {},
  ) {
    const writes: string[] = [];
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', fakeSupabase(writes));
      set('orgId', 'org-1');
      set('userId', opts.userId ?? 'admin-1');
      set('roles', ['admin']);
      set('permissions', opts.permissions ?? ['manage_students']);
      set('campusScope', opts.scope ?? null);
      await next();
    });
    app.route('/', parentsRoute as unknown as Hono);
    const res = await app.request(
      '/',
      {
        method: 'POST',
        body: JSON.stringify({ name: '表單上的名字', email: 'wang@example.com', ...body }),
        headers: { 'content-type': 'application/json' },
      },
      { PLACEHOLDER_EMAIL_DOMAIN: 'placeholder.invalid', WEB_URL: 'http://localhost:4200' },
    );
    return { res, json: (await res.json()) as Record<string, any>, writes };
  }

  it('沒帶確認 → 409 STAFF_ACCOUNT_EXISTS（userId、教職員姓名），沒建帳號、沒寫任何東西', async () => {
    teacher();
    const { res, json, writes } = await post({ studentIds: [KID] });
    expect(res.status).toBe(409);
    expect(json).toMatchObject({
      code: 'STAFF_ACCOUNT_EXISTS',
      details: { userId: TEACHER, staffName: '王老師' },
    });
    expect(createdUsers).toEqual([]);
    expect(writes).toEqual([]);
    expect(pgState.sent).toEqual([]);
  });

  it('帶確認 → 201：一個交易（家長列用教職員姓名、parent 角色、孩子），不建帳號、loginUrl 是 null', async () => {
    teacher();
    const { res, json, writes } = await post({ studentIds: [KID], linkExistingUserId: TEACHER });
    expect(res.status).toBe(201);
    expect(json['loginUrl']).toBeNull();
    expect(json['data']).toMatchObject({ userId: TEACHER, name: '王老師', studentCount: 1 });
    expect(createdUsers).toEqual([]);
    expect(writes.filter((w) => w !== 'insert audit_logs')).toEqual([]);
    expect(pgState.sent[0]).toBe('BEGIN');
    expect(pgState.sent).toContain('INSERT INTO parents');
    expect(pgState.sent).toContain('INSERT INTO user_roles');
    expect(pgState.sent).toContain('INSERT INTO parent_student_relations');
    expect(pgState.sent.at(-1)).toBe('COMMIT');
  });

  it('#2899 帶確認＋新建學生 → 孩子數含新學生（既有 1＋新 1）', async () => {
    teacher();
    const { res, json } = await post({
      studentIds: [KID],
      linkExistingUserId: TEACHER,
      newStudent: { name: '新來的', grade: 'J1' },
    });
    expect(res.status).toBe(201);
    expect(json['data']).toMatchObject({ studentCount: 2 });
    expect(json['newStudentId']).toBe('new-student');
    expect(pgState.sent).toContain('INSERT INTO students');
  });

  it('確認的 id 跟現在對到的人不一樣 → 409 LINK_TARGET_CHANGED，沒寫', async () => {
    teacher();
    const { res, json } = await post({ linkExistingUserId: 'someone-else' });
    expect(res.status).toBe(409);
    expect(json['code']).toBe('LINK_TARGET_CHANGED');
    expect(pgState.sent).toEqual([]);
  });

  it('帶確認、但現在已經對不到既有帳號 → 409 LINK_TARGET_CHANGED，不會改去建一個新帳號', async () => {
    const { res, json } = await post({ linkExistingUserId: TEACHER });
    expect(res.status).toBe(409);
    expect(json['code']).toBe('LINK_TARGET_CHANGED');
    expect(createdUsers).toEqual([]);
  });

  it('受限管理員勾了範圍外的孩子 → 403 STUDENT_OUT_OF_SCOPE，交易裡什麼都沒寫', async () => {
    teacher();
    pgState.inScope = [];
    const { res, json } = await post(
      { studentIds: [KID], linkExistingUserId: TEACHER },
      { scope: ['campus-1'] },
    );
    expect(res.status).toBe(403);
    expect(json['code']).toBe('STUDENT_OUT_OF_SCOPE');
    // 驗不過就在寫任何東西之前返回（同 #1843）：交易裡沒有任何 INSERT
    expect(pgState.sent.filter((q) => q.startsWith('INSERT'))).toEqual([]);
  });

  it('對到自己、沒有 * → 403 SELF_LINK_FORBIDDEN，不給確認框；持有 * → 照常走到確認', async () => {
    teacher({ userId: 'admin-1' });
    const denied = await post({}, { userId: 'admin-1' });
    expect(denied.res.status).toBe(403);
    expect(denied.json['code']).toBe('SELF_LINK_FORBIDDEN');

    const allowed = await post({}, { userId: 'admin-1', permissions: ['*'] });
    expect(allowed.json['code']).toBe('STAFF_ACCOUNT_EXISTS');
  });

  it('已經有家長資料 → 409 PARENT_ALREADY_EXISTS，帶 parentId 讓畫面指去編輯；別機構 → DUPLICATE_EMAIL', async () => {
    teacher();
    accounts.parents = [{ id: 'p-1', user_id: TEACHER, name: '王老師', status: 'archived' }];
    const existing = await post({});
    expect(existing.res.status).toBe(409);
    expect(existing.json).toMatchObject({
      code: 'PARENT_ALREADY_EXISTS',
      details: { parentId: 'p-1', status: 'archived' },
    });

    teacher({ orgId: 'org-2' });
    const other = await post({});
    expect(other.json['code']).toBe('DUPLICATE_EMAIL');
    expect(other.json).not.toHaveProperty('details');
  });

  it('教職員已停用 → 409 STAFF_NOT_ACTIVE', async () => {
    teacher({ staffStatus: 'inactive' });
    const { res, json } = await post({ linkExistingUserId: TEACHER });
    expect(res.status).toBe(409);
    expect(json['code']).toBe('STAFF_NOT_ACTIVE');
    expect(pgState.sent).toEqual([]);
  });

  // #1844 二讀：matchedBy 要分得出是手機對到的 —— 否則前端把錯誤寫在 Email 欄
  it('只用手機對到別機構的帳號 → DUPLICATE_PHONE（不是 DUPLICATE_EMAIL）', async () => {
    teacher({ orgId: 'org-2' });
    accounts.ba_user[0]!['phone'] = '0912345678';
    const { res, json } = await post({ email: undefined, phone: '0912345678' });
    expect(res.status).toBe(409);
    expect(json['code']).toBe('DUPLICATE_PHONE');
  });

  it.each(['user_roles', 'staff', 'parents'])(
    '查既有帳號時 %s 讀失敗 → 退回原本流程（照常建新帳號），不會走到設為家長',
    async (table) => {
      teacher();
      failingTable = table;
      const { json } = await post({});
      // 有退回原本流程：叫了 createUser（真環境裡它會對既有帳號回 409）。之後的步驟是這個替身做不完的，不在這支驗
      expect(createdUsers).toEqual(['wang@example.com']);
      expect(json['code']).not.toBe('STAFF_ACCOUNT_EXISTS');
      // 設為家長那條不建帳號；叫了 createUser 就是走新帳號那條（#2899 起兩條都在交易裡寫 parents）
      expect(createdUsers).toHaveLength(1);
    },
  );

  // #2924 S3 同一個洞：Better Auth 實際回「User already exists」，原本落到 400「建立帳號失敗」
  it('沒對到既有帳號、createUser 回「User already exists」→ 409：填 Email／只填手機各一句', async () => {
    authState.createUserError = 'User already exists. Use another email.';
    try {
      const byEmail = await post({});
      expect(byEmail.res.status).toBe(409);
      expect(byEmail.json).toMatchObject({
        error: '這個 Email 已經有帳號，換一個',
        code: 'DUPLICATE_EMAIL',
      });
      const byPhone = await post({ email: undefined, phone: '0912345678' });
      expect(byPhone.res.status).toBe(409);
      expect(byPhone.json).toMatchObject({
        error: '這支手機已經有帳號，換一支',
        code: 'DUPLICATE_PHONE',
      });
    } finally {
      authState.createUserError = null;
    }
  });

  it('兩個人同時把同一個帳號設為家長：後到的撞唯一鍵 → 409 PARENT_ALREADY_EXISTS，不是 500', async () => {
    teacher();
    pgState.parentInsert23505 = true;
    const { res, json } = await post({ linkExistingUserId: TEACHER });
    expect(res.status).toBe(409);
    expect(json['code']).toBe('PARENT_ALREADY_EXISTS');
  });
});

/**
 * #1845：批次匯入的兩個洞。
 * 1. 建帳號撞到既有帳號後的 retry 路徑會 match 到既有家長，原本只驗 org、沒驗分校範圍 ——
 *    受限管理員靠它能把孩子掛到範圍外的家長名下（2b 那條有驗）。
 * 2. 學生與關聯原本兩個 PostgREST 請求、靠 best-effort 刪除回滾；現在一個交易。
 */
describe('POST /batch-import —— retry 路徑驗範圍、學生＋關聯一個交易（#1845）', () => {
  const EXISTING = '66666666-6666-4666-8666-666666666666';
  let baCalls = 0;
  /** 送出的 eq 條件（`表.欄=值`）—— 替身不照條件過濾，所以斷言送出去的條件 */
  let eqs: string[] = [];
  /** 這位家長底下已經有孩子（走查重複學生那支） */
  let existingKid = false;

  beforeEach(() => {
    baCalls = 0;
    eqs = [];
    existingKid = false;
    Object.assign(enrollState, { outcome: null, queue: [], calls: 0 });
    authState.createUserError = 'User already registered';
    Object.assign(pgState, { throwOn: null, sent: [] });
  });
  afterEach(() => {
    authState.createUserError = null;
    authState.noPool = false;
    Object.assign(pgState, { throwOn: null, sent: [] });
  });

  /** 前兩次查 ba_user 對不到（#3301 的電話反查、2a → 走 2c 建帳號）→ createUser 撞重複 → 第三次查到既有帳號 */
  function fakeSupabase(writes: string[]) {
    return {
      from(table: string) {
        const builder: Record<string, unknown> = {};
        const chain = () => builder as never;
        Object.assign(builder, {
          select: () => chain(),
          eq: (col: string, val: unknown) => (eqs.push(`${table}.${col}=${val}`), chain()),
          in: () => chain(),
          or: () => chain(),
          order: () => chain(),
          range: () => chain(),
          limit: () => chain(),
          insert: () => (writes.push(`insert ${table}`), chain()),
          upsert: () => chain(),
          delete: () => (writes.push(`delete ${table}`), chain()),
          maybeSingle: () =>
            Promise.resolve({
              data: table === 'parents' ? { id: EXISTING, name: '林小美' } : null,
              error: null,
            }),
          then: (resolve: (value: { data: unknown[]; error: null }) => unknown) =>
            resolve({
              data:
                table === 'ba_user'
                  ? baCalls++ > 1
                    ? [{ id: 'ba-existing' }]
                    : []
                  : table === 'parent_student_relations' && existingKid
                    ? [{ student_id: 's-old' }]
                    : [],
              error: null,
            }),
        });
        return builder;
      },
    };
  }

  async function importOne(
    campusScope: readonly string[] | null,
    enroll: unknown = campusScope ? ENROLL : undefined,
  ) {
    const writes: string[] = [];
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', fakeSupabase(writes));
      set('orgId', 'org-1');
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('campusScope', campusScope);
      await next();
    });
    app.route('/', parentsRoute as unknown as Hono);
    const res = await app.request(
      '/batch-import',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          rows: [
            {
              parentName: '林小美',
              parentPhone: '0912345678',
              studentName: '林小華',
              studentGrade: 'J1',
              studentSchool: '大安國中',
            },
          ],
          ...(enroll ? { enroll } : {}),
        }),
      },
      { PLACEHOLDER_EMAIL_DOMAIN: 'placeholder.invalid' },
    );
    const body = (await res.json()) as {
      studentsCreated: number;
      code?: string;
      results: Array<{ status: string; error?: string; parentId?: string }>;
    };
    return { status: res.status, body, writes };
  }

  // #2849：受限者匯入的孩子沒報名，匯入完自己找不回來 —— 一定要選他範圍內的班
  it('受限管理員沒選班 → 400 CLASS_REQUIRED，什麼都沒查、沒建', async () => {
    const { status, body, writes } = await importOne(['campus-1'], null);
    expect(status).toBe(400);
    expect(body.code).toBe('CLASS_REQUIRED');
    expect(baCalls).toBe(0);
    expect(enrollState.calls).toBe(0);
    expect(writes).toEqual([]);
    expect(pgState.sent).toEqual([]);
  });

  it.each([
    [{ status: 'not-found' }, 404, 'CLASS_NOT_FOUND'],
    [{ status: 'over-quota', quota: 1, currentActive: 1, adding: 1 }, 400, 'OVER_QUOTA'],
    [
      {
        status: 'no-billing-period',
        day: '2026-10-05',
        beforeOpening: true,
        calendarName: '學期制',
      },
      409,
      'NO_BILLING_PERIOD',
    ],
    [{ status: 'no-lessons-left', message: '沒有課了' }, 400, 'NO_LESSONS_LEFT'],
  ])('報名試跑不成（%o）→ %i，在建任何帳號之前、試跑整個回滾', async (outcome, code, errCode) => {
    enrollState.outcome = outcome;
    const { status, body, writes } = await importOne(['campus-1']);
    expect(status).toBe(code);
    expect(body.code).toBe(errCode);
    expect(baCalls).toBe(0);
    expect(writes).toEqual([]);
    expect(pgState.sent).toEqual(['BEGIN', 'INSERT INTO students', 'ROLLBACK']);
  });

  it('試跑過了、正式報名才不成（跟別人同時報滿）→ 400，孩子、關係、報名都回滾', async () => {
    enrollState.queue = [null, { status: 'over-quota', quota: 1, currentActive: 1, adding: 1 }];
    const { status, body } = await importOne(null, ENROLL);
    expect(status).toBe(400);
    expect(body.code).toBe('OVER_QUOTA');
    expect(enrollState.calls).toBe(2);
    expect(pgState.sent).toEqual([
      'BEGIN',
      'INSERT INTO students',
      'ROLLBACK',
      'BEGIN',
      'INSERT INTO students',
      'INSERT INTO parent_student_relations',
      'ROLLBACK',
    ]);
  });

  it('試跑成了：試跑回滾，之後孩子＋關係＋報名在同一個交易，回報名人數與合計', async () => {
    // 不受限也可以選班：retry 對到既有家長 → 孩子走報名那條
    const { status, body } = await importOne(null, ENROLL);
    expect(status).toBe(200);
    expect(enrollState.calls).toBe(2);
    expect(pgState.sent).toEqual([
      'BEGIN',
      'INSERT INTO students',
      'ROLLBACK',
      'BEGIN',
      'INSERT INTO students',
      'INSERT INTO parent_student_relations',
      'COMMIT',
    ]);
    expect(body).toMatchObject({ studentsCreated: 1, enrolledCount: 1, invoicedTotal: 1000 });
  });

  it('不受限可以不選班（只建人）', async () => {
    const { status, body } = await importOne(null, null);
    expect(status).toBe(200);
    expect(body.studentsCreated).toBe(1);
  });

  it('受限管理員：retry 對到範圍外的既有家長 → 該筆 failed，什麼都沒寫', async () => {
    const { body, writes } = await importOne(['campus-1']);
    expect(body.results).toEqual([
      expect.objectContaining({
        status: 'failed',
        error: expect.stringContaining('不在你分校範圍內'),
      }),
    ]);
    expect(body.studentsCreated).toBe(0);
    expect(writes).toEqual([]);
    // 只有報名試跑（整個回滾）
    expect(pgState.sent).toEqual(['BEGIN', 'INSERT INTO students', 'ROLLBACK']);
  });

  it('不受限：retry 對到既有家長 → 學生與關聯在同一個交易裡建，不經 PostgREST', async () => {
    const { body, writes } = await importOne(null);
    expect(body.results).toEqual([
      expect.objectContaining({ status: 'success', parentId: EXISTING }),
    ]);
    expect(body.studentsCreated).toBe(1);
    expect(pgState.sent).toEqual([
      'BEGIN',
      'INSERT INTO students',
      'INSERT INTO parent_student_relations',
      'COMMIT',
    ]);
    expect(writes.filter((w) => /students|parent_student_relations/.test(w))).toEqual([]);
  });

  // #2924 S3 同一個洞：Better Auth 實際回「User already exists」也要走 retry 對既有家長，不是整筆失敗
  it('createUser 回「User already exists」→ 一樣走 retry 對到既有家長', async () => {
    authState.createUserError = 'User already exists. Use another email.';
    const { body } = await importOne(null);
    expect(body.results).toEqual([
      expect.objectContaining({ status: 'success', parentId: EXISTING }),
    ]);
  });

  it('查重複學生只查本 org 的學生（#1845 順手修）', async () => {
    existingKid = true;
    await importOne(null);
    expect(eqs).toContain('students.org_id=org-1');
  });

  it('連線池不在 → 該筆 failed（建立學生失敗），什麼都沒寫', async () => {
    authState.noPool = true;
    const { body, writes } = await importOne(null);
    expect(body.results).toEqual([
      expect.objectContaining({ status: 'failed', error: '建立學生失敗，請稍後再試' }),
    ]);
    expect(body.studentsCreated).toBe(0);
    expect(pgState.sent).toEqual([]);
    expect(writes.filter((w) => /students|parent_student_relations/.test(w))).toEqual([]);
  });

  it('關聯插入失敗 → 整個交易回滾、該筆 failed、不算建了學生', async () => {
    pgState.throwOn = /INSERT INTO parent_student_relations/;
    const { body, writes } = await importOne(null);
    expect(body.results).toEqual([
      expect.objectContaining({ status: 'failed', error: '建立學生失敗，請稍後再試' }),
    ]);
    expect(body.studentsCreated).toBe(0);
    expect(pgState.sent).toContain('ROLLBACK');
    expect(pgState.sent).not.toContain('COMMIT');
    // 不再靠 best-effort 刪學生
    expect(writes).not.toContain('delete students');
  });
});

/**
 * #2525：Step 2 查不到任何同名家長時原本提早回空結果，Step 5 的電話／Email 反查根本不跑 ——
 * 匯入「新名字＋別人已經在用的電話」時預檢說沒問題，要到真的匯入才失敗（#2232 要這個檢查不能無聲失效）。
 * 替身分得出兩次 `parents` 查詢：只有用 `user_id` 反查的那次（Step 5）才回別人的家長，同名查詢（Step 2）是空的。
 */
describe('POST /batch-check —— 沒有同名家長也要做電話／Email 反查（#2525）', () => {
  const OWNER = '王大明';

  function fakeSupabase() {
    return {
      from(table: string) {
        let byUserId = false;
        const builder: Record<string, unknown> = {};
        const chain = () => builder as never;
        Object.assign(builder, {
          select: () => chain(),
          eq: () => chain(),
          in: (column: string) => {
            if (column === 'user_id') byUserId = true;
            return chain();
          },
          or: () => chain(),
          order: () => chain(),
          limit: () => chain(),
          range: () => chain(),
          ilike: () => chain(),
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
          then: (resolve: (value: { data: unknown[]; error: null }) => unknown) =>
            resolve({
              data:
                table === 'parents'
                  ? byUserId
                    ? [{ id: 'p-owner', name: OWNER, user_id: 'ba-owner' }]
                    : [] // Step 2：沒有任何同名家長
                  : table === 'ba_user'
                    ? [{ id: 'ba-owner', phone: '0955000222', email: null, username: null }]
                    : [],
              error: null,
            }),
        });
        return builder;
      },
    };
  }

  it('新名字＋別人的電話：預檢回 contact_belongs_to_another_parent，不是空結果', async () => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', fakeSupabase());
      set('orgId', 'org-1');
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('campusScope', null);
      await next();
    });
    app.route('/', parentsRoute as unknown as Hono);

    const res = await app.request(
      '/batch-check',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rows: [{ parentName: '全新的名字', parentPhone: '0955000222' }] }),
      },
      { PLACEHOLDER_EMAIL_DOMAIN: 'placeholder.invalid' },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      warnings: unknown[];
      errors: Array<{ rowIndex: number; type: string; message: string }>;
    };
    expect(body.errors).toEqual([
      expect.objectContaining({ rowIndex: 0, type: 'contact_belongs_to_another_parent' }),
    ]);
    expect(body.warnings).toEqual([]);
  });
});

describe('PUT /api/parents/:id —— 改帳號的 Email／電話（#3705）', () => {
  const PARENT = '44444444-4444-4444-8444-444444444444';

  interface Fx {
    readonly userId?: string | null;
    readonly roles?: Array<{ role: string; permissions?: string[] }>;
    readonly rolesError?: boolean;
    readonly accountError?: boolean;
    readonly account?: { email: string | null; phone: string | null };
  }

  function fakeSupabase(fx: Fx, writes: string[]) {
    const from = (table: string) => {
      const builder: Record<string, unknown> = {};
      const chain = () => builder as never;
      Object.assign(builder, {
        select: () => chain(),
        eq: () => chain(),
        in: () => chain(),
        order: () => chain(),
        range: () => chain(),
        update: () => (writes.push(`update ${table}`), chain()),
        insert: () => (writes.push(`insert ${table}`), chain()),
        delete: () => (writes.push(`delete ${table}`), chain()),
        single: () =>
          Promise.resolve({
            data: {
              id: PARENT,
              user_id: fx.userId === undefined ? 'target' : fx.userId,
              name: '林媽媽',
              status: 'active',
            },
            error: null,
          }),
        maybeSingle: () =>
          Promise.resolve(
            table === 'ba_user'
              ? fx.accountError
                ? { data: null, error: { message: 'boom' } }
                : { data: fx.account ?? { email: 'old@example.com', phone: '0911' }, error: null }
              : { data: null, error: null },
          ),
        then: (resolve: (v: unknown) => unknown) =>
          resolve(
            table === 'user_roles'
              ? fx.rolesError
                ? { data: null, error: { message: 'boom' } }
                : { data: fx.roles ?? [{ role: 'parent', permissions: [] }], error: null }
              : { data: [], error: null },
          ),
      });
      return builder;
    };
    return { from };
  }

  async function put(fx: Fx, permissions: string[], body: unknown) {
    const writes: string[] = [];
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', fakeSupabase(fx, writes));
      set('orgId', 'org-1');
      set('userId', 'caller');
      set('roles', ['admin']);
      set('permissions', permissions);
      set('campusScope', null);
      await next();
    });
    app.route('/', parentsRoute as unknown as Hono);
    const res = await app.request(
      `/${PARENT}`,
      {
        method: 'PUT',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      },
      { PLACEHOLDER_EMAIL_DOMAIN: 'placeholder.invalid', WEB_URL: 'http://localhost:4200' },
    );
    const json = (await res.json().catch(() => ({}))) as { code?: string };
    return { status: res.status, code: json.code, writes };
  }

  it.each([
    ['讀角色', { rolesError: true }],
    ['讀帳號', { accountError: true }],
  ] as const)('%s失敗 → 500，什麼都沒寫', async (_label, fx) => {
    const r = await put(fx, ['*'], { email: 'new@example.com' });
    expect(r.status).toBe(500);
    expect(r.writes).toEqual([]);
  });

  it('家長兼老師：只有 manage_students 改他的 Email → 403 FORBIDDEN，什麼都沒寫', async () => {
    const roles = [{ role: 'parent' }, { role: 'teacher' }];
    const r = await put({ roles }, ['manage_students'], { email: 'new@example.com' });
    expect(r).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(r.writes).toEqual([]);
  });

  it('家長兼管理員、權限比呼叫者多：改 Email → 403 EXCEEDS_OWN', async () => {
    const roles = [{ role: 'parent' }, { role: 'admin', permissions: ['manage_finance'] }];
    const r = await put({ roles }, ['manage_students', 'manage_roles'], {
      email: 'new@example.com',
    });
    expect(r).toMatchObject({ status: 403, code: 'EXCEEDS_OWN' });
    expect(r.writes).toEqual([]);
  });

  it('家長兼擁有者：只改電話 → 403 OWNER_SELF_ONLY；原樣送回不擋', async () => {
    const roles = [{ role: 'parent' }, { role: 'admin', permissions: ['*'] }];
    const changed = await put({ roles }, ['*'], { phone: '0922' });
    expect(changed).toMatchObject({ status: 403, code: 'OWNER_SELF_ONLY' });
    expect(changed.writes).toEqual([]);

    const same = await put({ roles }, ['*'], { email: 'old@example.com', phone: '0911' });
    expect(same.status).not.toBe(403);
  });

  it('還沒有帳號的家長（user_id 是 null）：只有 manage_students 改 Email 不擋', async () => {
    const r = await put({ userId: null }, ['manage_students'], { email: 'new@example.com' });
    expect(r.status).not.toBe(403);
    expect(r.status).not.toBe(500);
  });
});
