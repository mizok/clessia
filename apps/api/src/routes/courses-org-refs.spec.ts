import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import coursesApp from './courses';

/**
 * `POST /api/courses` 的分校與科目、`PUT /api/courses/:id` 要換的科目，都要屬於本機構（c1）。
 * 範圍檢查 `isCampusAllowed` 對不受限的管理員（scope null）直接放行，不看分校是哪個機構的；
 * `courses.campus_id`／`subject_id` 只有 FK、不比 org。
 */

const ORG = '00000000-0000-0000-0000-00000000000a';
const OTHER_ORG = '00000000-0000-0000-0000-00000000000b';
const MINE = '00000000-0000-0000-0000-0000000000ca';
const THEIRS = '00000000-0000-0000-0000-0000000000cb';
const MATH = '00000000-0000-0000-0000-0000000000f1';
const ENGLISH = '00000000-0000-0000-0000-0000000000f3';
const THEIR_MATH = '00000000-0000-0000-0000-0000000000f2';
const COURSE = '00000000-0000-0000-0000-000000000001';

function setup(scope: string[] | null, withCourse = false) {
  const db = createMultiOrgDb({
    campuses: [
      { id: MINE, org_id: ORG, name: 'A 校' },
      { id: THEIRS, org_id: OTHER_ORG, name: '別家的分校' },
    ],
    subjects: [
      { id: MATH, org_id: ORG, name: '數學', sort_order: 1 },
      { id: ENGLISH, org_id: ORG, name: '英文', sort_order: 2 },
      { id: THEIR_MATH, org_id: OTHER_ORG, name: '別家的數學', sort_order: 1 },
    ],
    courses: withCourse
      ? [
          {
            id: COURSE,
            org_id: ORG,
            campus_id: MINE,
            subject_id: MATH,
            name: '原本的課',
            is_active: true,
          },
        ]
      : [],
    audit_logs: [],
  });
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', ORG);
    set('userId', 'admin-a');
    set('roles', ['admin']);
    set('permissions', ['*']);
    set('campusScope', scope);
    await next();
  });
  app.route('/', coursesApp);
  const create = (campusId: string, subjectId = MATH) =>
    app.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ campusId, name: '國一數學', subjectId, gradeLevels: ['J1'] }),
    });
  const update = (subjectId: string) =>
    app.request(`/${COURSE}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subjectId }),
    });
  return { db, create, update };
}

describe('POST /api/courses 的分校屬於本機構', () => {
  it('不受限的管理員帶別機構的分校 id → 404，沒有建出課程', async () => {
    const { db, create } = setup(null);
    const res = await create(THEIRS);

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: '分校不存在', code: 'NOT_FOUND' });
    expect(db.rows('courses')).toHaveLength(0);
  });

  it('不存在的分校 id → 404', async () => {
    const { create } = setup(null);
    const res = await create('00000000-0000-0000-0000-0000000000cc');

    expect(res.status).toBe(404);
  });

  it('本機構的分校照常建立（不受限與受限都一樣）', async () => {
    for (const scope of [null, [MINE]]) {
      const { db, create } = setup(scope);
      const res = await create(MINE);

      expect(res.status).toBe(201);
      expect(db.rows('courses')).toEqual([
        expect.objectContaining({ org_id: ORG, campus_id: MINE, name: '國一數學' }),
      ]);
    }
  });

  it('受限管理員帶範圍外的分校仍是 403（範圍檢查在前）', async () => {
    const { db, create } = setup([MINE]);
    const res = await create(THEIRS);

    expect(res.status).toBe(403);
    expect(db.rows('courses')).toHaveLength(0);
  });
});

describe('課程的科目屬於本機構', () => {
  it('POST 帶別機構的科目 id → 404，沒有建出課程', async () => {
    const { db, create } = setup(null);
    const res = await create(MINE, THEIR_MATH);

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: '科目不存在', code: 'NOT_FOUND' });
    expect(db.rows('courses')).toHaveLength(0);
  });

  it('PUT 換成別機構的科目 → 404，課程的科目沒變', async () => {
    const { db, update } = setup(null, true);
    const res = await update(THEIR_MATH);

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: '科目不存在' });
    expect(db.rows('courses')[0]).toMatchObject({ subject_id: MATH });
  });

  it('PUT 換成本機構的科目照常（正控）', async () => {
    const { db, update } = setup(null, true);
    const res = await update(ENGLISH);

    expect(res.status).toBe(200);
    expect(db.rows('courses')[0]).toMatchObject({ subject_id: ENGLISH });
  });
});
