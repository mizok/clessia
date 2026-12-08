import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  DEMO_ADMIN_NAME,
  DEMO_ADMIN_USER_ID,
  DEMO_COVERS,
  LOCAL_DATABASE_URL,
  assertLocalDatabaseUrl,
  KEEP_PARENT_STUDENT_IDS,
  keepDemoParents,
  parseKeepParentIds,
  planDemoUsers,
  resolveDemoTarget,
} from './demo-data.util';

describe('assertLocalDatabaseUrl', () => {
  it.each([
    'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    'postgres://postgres@localhost:5432/postgres',
  ])('本機放行：%s', (url) => expect(assertLocalDatabaseUrl(url)).toBe(url));

  it.each([
    'postgresql://postgres.abc:pw@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres',
    'postgresql://postgres:pw@db.abcdefgh.supabase.co:5432/postgres',
    'postgresql://postgres:pw@10.0.0.5:5432/postgres',
    'postgresql://postgres:pw@0.0.0.0:54322/postgres',
    'postgresql://postgres:pw@127.0.0.1.evil.example:5432/postgres',
    'not a url',
  ])('其他一律拒：%s', (url) => expect(() => assertLocalDatabaseUrl(url)).toThrow());
});

describe('planDemoUsers', () => {
  const staff = [
    { userId: 't5', displayName: '游佩珊' },
    { userId: 't1', displayName: '周雅琳' },
  ];
  const families = [
    { parentName: '張建國', phone: '0911000003', studentIds: ['s1', 's2'], parentUserId: 'p3' },
    { parentName: '游佩珊', phone: '0911000005', studentIds: ['s5'], parentUserId: 't5' },
    { parentName: '葉國峰', phone: '0911000029', studentIds: ['s29'], parentUserId: null },
  ];
  const { updates, creates } = planDemoUsers(staff, families);
  const byId = Object.fromEntries(updates.map((u) => [u.userId, u]));

  it('主任固定名；老師名字取 staff；家長電話對到主要孩子的緊急聯絡電話', () => {
    expect(byId[DEMO_ADMIN_USER_ID].name).toBe(DEMO_ADMIN_NAME);
    expect(byId['t1']).toMatchObject({ name: '周雅琳', phone: expect.stringMatching(/^09\d{8}$/) });
    expect(byId['p3']).toEqual({ userId: 'p3', name: '張建國', phone: '0911000003' });
  });

  it('老師兼家長：只有一筆，電話用家長的', () => {
    expect(updates.filter((u) => u.userId === 't5')).toHaveLength(1);
    expect(byId['t5'].phone).toBe('0911000005');
  });

  it('沒帳號的戶要建：email 由電話推出（重跑找得到同一個）', () => {
    expect(creates).toEqual([
      {
        email: 'demo-parent-0911000029@demo.clessia.app',
        name: '葉國峰',
        phone: '0911000029',
        studentIds: ['s29'],
      },
    ]);
  });

  it('重跑結果一樣', () => expect(planDemoUsers(staff, families)).toEqual({ updates, creates }));
});

describe('demo-data.ts 不對 ba_* 下 SQL（c2）', () => {
  it('原始碼的 SQL 字串裡沒有 ba_', () => {
    const src = readFileSync(resolve(__dirname, 'demo-data.ts'), 'utf8');
    const sqlStrings = src.match(/`[^`]*`/g) ?? [];
    expect(sqlStrings.length).toBeGreaterThan(3);
    for (const s of sqlStrings) expect(s).not.toMatch(/\bba_/);
  });
});

describe('resolveDemoTarget（#2696 遠端旗標）', () => {
  const PROD_DB =
    'postgresql://postgres.abc:pw@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres';
  const LOCAL_VARS = {
    SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_SECRET_KEY: 'sb_secret_local',
  };
  const REMOTE = {
    DEMO_ALLOW_REMOTE: '1',
    DEMO_DATABASE_URL: PROD_DB,
    DEMO_SUPABASE_URL: 'https://abc.supabase.co',
    DEMO_SUPABASE_SECRET_KEY: 'sb_secret_prod',
  };

  it('什麼都沒給：本機 54322＋.dev.vars 的本機 Storage', () => {
    expect(resolveDemoTarget({}, LOCAL_VARS)).toEqual({
      databaseUrl: LOCAL_DATABASE_URL,
      supabaseUrl: 'http://127.0.0.1:54321',
      supabaseKey: 'sb_secret_local',
      remote: false,
    });
  });

  it('沒旗標仍拒非本機：DEMO_DATABASE_URL 指正式站 → 拒', () => {
    expect(() => resolveDemoTarget({ DEMO_DATABASE_URL: PROD_DB }, LOCAL_VARS)).toThrow();
  });

  it('旗標不是 1（true、yes）一律當沒給 → 照樣拒非本機', () => {
    for (const flag of ['true', 'yes', '0', '']) {
      expect(() => resolveDemoTarget({ ...REMOTE, DEMO_ALLOW_REMOTE: flag }, LOCAL_VARS)).toThrow();
    }
  });

  it('不讀 DATABASE_URL：shell 裡有正式站的 DATABASE_URL 也照樣連本機', () => {
    expect(resolveDemoTarget({ DATABASE_URL: PROD_DB }, LOCAL_VARS).databaseUrl).toBe(
      LOCAL_DATABASE_URL,
    );
  });

  it('沒旗標時 .dev.vars 的 SUPABASE_URL 不是本機 → 拒（不會 DB 本機、圖傳正式）', () => {
    expect(() =>
      resolveDemoTarget({}, { ...LOCAL_VARS, SUPABASE_URL: 'https://abc.supabase.co' }),
    ).toThrow(/不是本機/);
  });

  it('有旗標＋三個都給：放行，remote = true', () => {
    expect(resolveDemoTarget(REMOTE, LOCAL_VARS)).toEqual({
      databaseUrl: PROD_DB,
      supabaseUrl: 'https://abc.supabase.co',
      supabaseKey: 'sb_secret_prod',
      remote: true,
    });
  });

  it.each(['DEMO_DATABASE_URL', 'DEMO_SUPABASE_URL', 'DEMO_SUPABASE_SECRET_KEY'])(
    '有旗標但 %s 是空的（未設、空字串、只有空白）→ 拒，訊息寫缺哪個',
    (name) => {
      for (const v of [undefined, '', '   ']) {
        expect(() => resolveDemoTarget({ ...REMOTE, [name]: v }, LOCAL_VARS)).toThrow(name);
      }
    },
  );

  it('有旗標也不拿 DATABASE_URL 補 DEMO_DATABASE_URL 的缺', () => {
    expect(() =>
      resolveDemoTarget({ ...REMOTE, DEMO_DATABASE_URL: undefined, DATABASE_URL: PROD_DB }, {}),
    ).toThrow('DEMO_DATABASE_URL');
  });
});

describe('展示資料的課程封面（#2695）', () => {
  const seedDemo = readFileSync(resolve(__dirname, '../../../../supabase/seed-demo.sql'), 'utf8');

  it('六張檔案都在 supabase/demo-media/courses', () => {
    expect(DEMO_COVERS).toHaveLength(6);
    for (const { file } of DEMO_COVERS) {
      expect(() =>
        readFileSync(resolve(__dirname, '../../../../supabase/demo-media/courses', file)),
      ).not.toThrow();
    }
  });

  it('寫進欄位的四門課，seed-demo 真的有這個課名；國小數學／英文刻意沒配', () => {
    const courses = DEMO_COVERS.map((c) => c.course).filter(Boolean);
    expect(courses).toEqual(['國中數學', '國中英文', '國中國文', '國中自然']);
    for (const name of courses) expect(seedDemo).toContain(`'${name}'`);
    expect(courses).not.toContain('國小數學');
    expect(courses).not.toContain('國小英文');
  });

  it('seed-demo 不寫死機構 id，用 slug = demo 查；找不到只 NOTICE 不 RAISE EXCEPTION（#838）', () => {
    expect(seedDemo).not.toContain('11111111-1111-1111-1111-111111111111');
    expect(seedDemo).toMatch(/SELECT id INTO v_org FROM public\.organizations WHERE slug = 'demo'/);
    // 註解不算（那行註解本身就寫著「不 RAISE EXCEPTION」）
    expect(seedDemo.replace(/--.*$/gm, '')).not.toMatch(/RAISE\s+EXCEPTION/i);
  });
});

describe('保留帳號（#2894）', () => {
  it('清單：env 優先、去空白去重；env 沒設讀檔；都沒有＝空', () => {
    expect(parseKeepParentIds(' a, b ,a,', '["z"]')).toEqual(['a', 'b']);
    expect(parseKeepParentIds(undefined, '["z", "y"]')).toEqual(['z', 'y']);
    expect(parseKeepParentIds('  ', null)).toEqual([]);
  });

  /** 迷你替身：記 parents、關聯、角色三份狀態 */
  function fakeDb(existingParents: Record<string, string> = {}) {
    const parents = new Map(Object.entries(existingParents));
    const relations = new Set<string>();
    const roles = new Set<string>();
    let seq = 0;
    return {
      parents,
      relations,
      roles,
      query: async (sql: string, p: unknown[] = []) => {
        if (sql.startsWith('select id from public.parents'))
          return {
            rows: parents.has(p[1] as string) ? [{ id: parents.get(p[1] as string)! }] : [],
          };
        if (sql.includes('insert into public.parents')) {
          const id = `p${++seq}`;
          parents.set(p[1] as string, id);
          return { rows: [{ id }] };
        }
        if (sql.includes('parent_student_relations'))
          for (const s of p[1] as string[]) relations.add(`${p[0]}|${s}`);
        if (sql.includes('user_roles')) roles.add(p[0] as string);
        return { rows: [] };
      },
    };
  }
  const nameOf = async (id: string) => `名-${id}`;

  it('沒列的補（含孩子與角色）；已列的不重複建 parents', async () => {
    const db = fakeDb({ u2: 'p-old' });
    await keepDemoParents(db, 'org', ['u1', 'u2'], nameOf);
    expect([...db.parents.keys()].sort()).toEqual(['u1', 'u2']);
    expect(db.parents.get('u2')).toBe('p-old');
    expect(db.relations.size).toBe(2 * KEEP_PARENT_STUDENT_IDS.length);
    expect([...db.roles].sort()).toEqual(['u1', 'u2']);
    await keepDemoParents(db, 'org', ['u1', 'u2'], nameOf);
    expect(db.parents.size).toBe(2);
    expect(db.relations.size).toBe(2 * KEEP_PARENT_STUDENT_IDS.length);
  });

  it('清單空：一個查詢都不下', async () => {
    const db = fakeDb();
    const spy = vi.spyOn(db, 'query');
    await keepDemoParents(db, 'org', [], nameOf);
    expect(spy).not.toHaveBeenCalled();
  });

  it('找不到使用者：拋錯', async () => {
    await expect(keepDemoParents(fakeDb(), 'org', ['x'], async () => null)).rejects.toThrow('x');
  });
});
