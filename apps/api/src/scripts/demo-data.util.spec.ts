import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  DEMO_ADMIN_NAME,
  DEMO_ADMIN_USER_ID,
  LOCAL_DATABASE_URL,
  assertLocalDatabaseUrl,
  KEEP_PARENT_STUDENT_IDS,
  keepDemoUsers,
  parseKeepUserIds,
  planDemoUsers,
  applyDemoUserUpdates,
  demoStaffPhone,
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

  it('多一位人員、號碼整排往後移：電話不能重複也寫得進去', async () => {
    const phones = new Map<string, string | null>();
    const write = async (id: string, { phone }: { phone: string | null }) => {
      if (phone && [...phones].some(([other, p]) => other !== id && p === phone))
        throw new Error(`電話重複：${phone}`);
      phones.set(id, phone);
    };
    await applyDemoUserUpdates(planDemoUsers(staff, families).updates, write);
    const more = [{ userId: 't0', displayName: '丁一' }, ...staff];
    const next = planDemoUsers(more, families).updates;
    await applyDemoUserUpdates(next, write);
    expect(Object.fromEntries(phones)).toEqual(
      Object.fromEntries(next.map((u) => [u.userId, u.phone])),
    );
  });

  it('不在名單裡的帳號握著的號碼要跳過；名單裡的人自己的舊號碼不算', () => {
    const before = planDemoUsers(staff, families).updates;
    const mine = before.find((u) => u.userId === 't1')!;
    const accounts = [
      { id: 'kept', phone: demoStaffPhone(0) },
      { id: 't1', phone: demoStaffPhone(1) },
    ];
    const after = planDemoUsers(staff, families, accounts).updates;
    expect(after.map((u) => u.phone)).not.toContain(demoStaffPhone(0));
    expect(planDemoUsers(staff, families, [{ id: 't1', phone: mine.phone }]).updates).toEqual(
      before,
    );
    expect(after.some((u) => u.phone === demoStaffPhone(1))).toBe(true);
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
  const REMOTE = { DEMO_ALLOW_REMOTE: '1', DEMO_DATABASE_URL: PROD_DB };

  it('什麼都沒給：本機 54322', () => {
    expect(resolveDemoTarget({})).toEqual({ databaseUrl: LOCAL_DATABASE_URL, remote: false });
  });

  it('沒旗標仍拒非本機：DEMO_DATABASE_URL 指正式站 → 拒', () => {
    expect(() => resolveDemoTarget({ DEMO_DATABASE_URL: PROD_DB })).toThrow();
  });

  it('旗標不是 1（true、yes）一律當沒給 → 照樣拒非本機', () => {
    for (const flag of ['true', 'yes', '0', '']) {
      expect(() => resolveDemoTarget({ ...REMOTE, DEMO_ALLOW_REMOTE: flag })).toThrow();
    }
  });

  it('不讀 DATABASE_URL：shell 裡有正式站的 DATABASE_URL 也照樣連本機', () => {
    expect(resolveDemoTarget({ DATABASE_URL: PROD_DB }).databaseUrl).toBe(LOCAL_DATABASE_URL);
  });

  it('有旗標＋DEMO_DATABASE_URL：放行，remote = true', () => {
    expect(resolveDemoTarget(REMOTE)).toEqual({ databaseUrl: PROD_DB, remote: true });
  });

  it('有旗標但 DEMO_DATABASE_URL 是空的（未設、空字串、只有空白）→ 拒，訊息寫缺哪個', () => {
    for (const v of [undefined, '', '   ']) {
      expect(() => resolveDemoTarget({ ...REMOTE, DEMO_DATABASE_URL: v })).toThrow(
        'DEMO_DATABASE_URL',
      );
    }
  });

  it('有旗標也不拿 DATABASE_URL 補 DEMO_DATABASE_URL 的缺', () => {
    expect(() =>
      resolveDemoTarget({ ...REMOTE, DEMO_DATABASE_URL: undefined, DATABASE_URL: PROD_DB }),
    ).toThrow('DEMO_DATABASE_URL');
  });
});

describe('seed-demo.sql', () => {
  const seedDemo = readFileSync(resolve(__dirname, '../../../../supabase/seed-demo.sql'), 'utf8');

  it('seed-demo 不寫死機構 id，用 slug = demo 查；找不到只 NOTICE 不 RAISE EXCEPTION（#838）', () => {
    expect(seedDemo).not.toContain('11111111-1111-1111-1111-111111111111');
    expect(seedDemo).toMatch(/SELECT id INTO v_org FROM public\.organizations WHERE slug = 'demo'/);
    // 註解不算（那行註解本身就寫著「不 RAISE EXCEPTION」）
    expect(seedDemo.replace(/--.*$/gm, '')).not.toMatch(/RAISE\s+EXCEPTION/i);
  });
});

describe('保留帳號（#2894、#2909）', () => {
  it('清單：env 優先、去空白去重；env 沒設讀檔；都沒有＝空', () => {
    expect(parseKeepUserIds(' a, b ,a,', '["z"]')).toEqual(['a', 'b']);
    expect(parseKeepUserIds(undefined, '["z", "y"]')).toEqual(['z', 'y']);
    expect(parseKeepUserIds('  ', null)).toEqual([]);
  });

  /** 迷你替身：記 parents、關聯、角色、人員四份狀態 */
  function fakeDb(existingParents: Record<string, string> = {}, existingStaff: string[] = []) {
    const parents = new Map(Object.entries(existingParents));
    const relations = new Set<string>();
    const roles = new Set<string>();
    /** user id → 人員列（org、顯示名、狀態）；`on conflict (user_id, org_id) do nothing` */
    const staff = new Map<string, unknown[]>(
      existingStaff.map((u) => [u, ['org', '舊名', 'active']]),
    );
    let seq = 0;
    return {
      parents,
      relations,
      roles,
      staff,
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
        if (sql.includes('insert into public.staff')) {
          expect(sql).toMatch(/on conflict \(user_id, org_id\) do nothing/);
          // 狀態寫在 SQL 字面上：照 SQL 讀，不由替身代填（D2）
          const status = /values \(\$1, \$2, \$3, '(\w+)'\)/.exec(sql)?.[1] ?? null;
          if (!staff.has(p[1] as string)) staff.set(p[1] as string, [p[0], p[2], status]);
        }
        return { rows: [] };
      },
    };
  }
  const nameOf = async (id: string) => `名-${id}`;

  it('沒列的補（含孩子與角色）；已列的不重複建 parents', async () => {
    const db = fakeDb({ u2: 'p-old' });
    await keepDemoUsers(db, 'org', ['u1', 'u2'], nameOf);
    expect([...db.parents.keys()].sort()).toEqual(['u1', 'u2']);
    expect(db.parents.get('u2')).toBe('p-old');
    expect(db.relations.size).toBe(2 * KEEP_PARENT_STUDENT_IDS.length);
    expect([...db.roles].sort()).toEqual(['u1', 'u2']);
    await keepDemoUsers(db, 'org', ['u1', 'u2'], nameOf);
    expect(db.parents.size).toBe(2);
    expect(db.relations.size).toBe(2 * KEEP_PARENT_STUDENT_IDS.length);
  });

  it('#2909 人員列：沒有就補（demo 機構、名字取帳號名、active）；已有的不動；重跑不重複', async () => {
    const db = fakeDb({}, ['u2']);
    await keepDemoUsers(db, 'org', ['u1', 'u2'], nameOf);
    expect(db.staff.get('u1')).toEqual(['org', '名-u1', 'active']);
    expect(db.staff.get('u2')).toEqual(['org', '舊名', 'active']);
    await keepDemoUsers(db, 'org', ['u1', 'u2'], nameOf);
    expect(db.staff.size).toBe(2);
  });

  it('清單空：一個查詢都不下', async () => {
    const db = fakeDb();
    const spy = vi.spyOn(db, 'query');
    await keepDemoUsers(db, 'org', [], nameOf);
    expect(spy).not.toHaveBeenCalled();
  });

  it('找不到使用者：拋錯', async () => {
    await expect(keepDemoUsers(fakeDb(), 'org', ['x'], async () => null)).rejects.toThrow('x');
  });
});
