import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import coursesApp from './courses';

/**
 * `POST /api/courses` 的分校要屬於本機構（c1）。範圍檢查 `isCampusAllowed` 對不受限的管理員
 * （scope null）直接放行，不看分校是哪個機構的；`courses.campus_id` 只有 FK、不比 org。
 */

const ORG = '00000000-0000-0000-0000-00000000000a';
const OTHER_ORG = '00000000-0000-0000-0000-00000000000b';
const MINE = '00000000-0000-0000-0000-0000000000ca';
const THEIRS = '00000000-0000-0000-0000-0000000000cb';
const MATH = '00000000-0000-0000-0000-0000000000f1';

function setup(scope: string[] | null) {
  const db = createMultiOrgDb({
    campuses: [
      { id: MINE, org_id: ORG, name: 'A 校' },
      { id: THEIRS, org_id: OTHER_ORG, name: '別家的分校' },
    ],
    subjects: [{ id: MATH, org_id: ORG, name: '數學', sort_order: 1 }],
    courses: [],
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
  const create = (campusId: string) =>
    app.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ campusId, name: '國一數學', subjectId: MATH, gradeLevels: ['J1'] }),
    });
  return { db, create };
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
