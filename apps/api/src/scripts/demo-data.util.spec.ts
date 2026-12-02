import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEMO_ADMIN_NAME,
  DEMO_ADMIN_USER_ID,
  DEMO_COVERS,
  LOCAL_DATABASE_URL,
  assertLocalDatabaseUrl,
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
