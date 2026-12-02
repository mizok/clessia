import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEMO_ADMIN_NAME,
  DEMO_ADMIN_USER_ID,
  assertLocalDatabaseUrl,
  planDemoUsers,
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
