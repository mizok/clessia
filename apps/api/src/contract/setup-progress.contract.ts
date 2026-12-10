import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { Hono } from 'hono';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import setupProgressRoute from '../routes/setup-progress';
import { BORROW_SEED_ADMIN, SEED_STAFF_USER, SEED_ADMIN_ID } from '../test-utils/seed-borrow';

/**
 * 建置進度（#2970）對真 PostgREST＋真 DB：每一步的 head count 判準、
 * `schedules … classes!inner(org_id)` 的關聯在 PostgREST 上不歧義、略過寫回與 CHECK。
 * 自己建一個空機構，一步步加資料；seed 機構什麼都有，拿來證明「別的機構不影響」。
 * 操作人借 seed 擁有者（c2 不寫 ba_*），只在本機構建 staff 列，跑完整個機構刪掉。
 */

const URL = process.env['SUPABASE_URL'];
const KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'];
const DB = process.env['DATABASE_URL'];
if (!(URL && KEY && DB) && process.env['CONTRACT_REQUIRED']) {
  throw new Error(
    '[contract] CONTRACT_REQUIRED 但沒有 SUPABASE_URL／SUPABASE_SERVICE_ROLE_KEY／DATABASE_URL',
  );
}
const run = URL && KEY && DB ? describe : describe.skip;

type Progress = { steps: { key: string; done: boolean; skipped: boolean }[]; complete: boolean };

run('建置進度對真 DB（#2970）', () => {
  const pool = new Pool({ connectionString: DB });
  let orgId = '';
  let userId = '';
  let campusId = '';
  let classId = '';

  const one = async (sql: string, params: unknown[]) =>
    (await pool.query<{ id: string }>(`${sql} RETURNING id`, params)).rows[0]!.id;

  const call = async (method: string, path: string, body?: unknown) => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', createClient(URL!, KEY!));
      set('orgId', orgId);
      set('userId', userId);
      set('roles', ['admin']);
      set('permissions', ['*']);
      set('campusScope', null);
      await next();
    });
    app.route('/', setupProgressRoute as unknown as Hono);
    const res = await app.request(path, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Progress };
  };
  const done = async () => {
    const { status, body } = await call('GET', '/');
    expect(status).toBe(200);
    return Object.fromEntries(body.steps.map((s) => [s.key, s.done]));
  };

  beforeAll(async () => {
    userId = (await pool.query<{ user_id: string }>(BORROW_SEED_ADMIN)).rows[0]!.user_id;
    orgId = await one('INSERT INTO organizations (name) VALUES ($1)', [`c2970-${randomUUID()}`]);
    // 建機構的人自己就是一筆 staff
    await pool.query(
      `INSERT INTO staff (org_id, user_id, status, display_name) VALUES ($1, $2, 'active', '擁有者')`,
      [orgId, userId],
    );
  });

  afterAll(async () => {
    if (orgId) {
      await pool.query(
        'DELETE FROM schedules WHERE class_id IN (SELECT id FROM classes WHERE org_id = $1)',
        [orgId],
      );
      for (const t of ['classes', 'courses', 'subjects', 'staff', 'audit_logs', 'campuses']) {
        await pool.query(`DELETE FROM ${t} WHERE org_id = $1`, [orgId]);
      }
      await pool.query('DELETE FROM organizations WHERE id = $1', [orgId]);
    }
    await pool.end();
  });

  it('空機構：八步都沒完成——seed 機構的資料不算進來；只有自己一位 staff 不算人員完成', async () => {
    expect(await done()).toEqual({
      campuses: false,
      courses: false,
      classes: false,
      feeTemplates: false,
      schools: false,
      staff: false,
      students: false,
      enrollments: false,
    });
  });

  it('只建分校：只有分校完成', async () => {
    campusId = await one(`INSERT INTO campuses (org_id, name) VALUES ($1, '總校')`, [orgId]);
    const d = await done();
    expect(d['campuses']).toBe(true);
    expect(Object.values(d).filter(Boolean)).toHaveLength(1);
  });

  it('建了課程和班但沒排時段：班與時段仍未完成；排了時段才完成', async () => {
    const subjectId = await one(`INSERT INTO subjects (org_id, name) VALUES ($1, '數學')`, [orgId]);
    const courseId = await one(
      `INSERT INTO courses (org_id, campus_id, subject_id, name) VALUES ($1, $2, $3, '國二數學')`,
      [orgId, campusId, subjectId],
    );
    classId = await one(
      `INSERT INTO classes (org_id, campus_id, course_id, name) VALUES ($1, $2, $3, 'A 班')`,
      [orgId, campusId, courseId],
    );
    let d = await done();
    expect(d['courses']).toBe(true);
    expect(d['classes']).toBe(false);

    await pool.query(
      `INSERT INTO schedules (class_id, weekday, start_time, end_time) VALUES ($1, 1, '18:00', '20:00')`,
      [classId],
    );
    d = await done();
    expect(d['classes']).toBe(true);
  });

  it('多一位自己以外的人員：人員才完成', async () => {
    const other = (
      await pool.query<{ user_id: string }>(
        `select user_id from user_roles where ${SEED_STAFF_USER} and user_id <> '${SEED_ADMIN_ID}' order by user_id limit 1`,
      )
    ).rows[0]!.user_id;
    await pool.query(
      `INSERT INTO staff (org_id, user_id, status, display_name) VALUES ($1, $2, 'active', '老師')`,
      [orgId, other],
    );
    expect((await done())['staff']).toBe(true);
  });

  it('PUT 略過學校：回傳與 DB 一致；取消略過也是', async () => {
    let res = await call('PUT', '/skipped', { key: 'schools', skipped: true });
    expect(res.status).toBe(200);
    expect(res.body.steps.find((s) => s.key === 'schools')).toEqual({
      key: 'schools',
      done: false,
      skipped: true,
    });
    let row = await pool.query('SELECT setup_skipped FROM organizations WHERE id = $1', [orgId]);
    expect(row.rows[0].setup_skipped).toEqual(['schools']);

    res = await call('PUT', '/skipped', { key: 'schools', skipped: false });
    expect(res.status).toBe(200);
    expect(res.body.steps.find((s) => s.key === 'schools')!.skipped).toBe(false);
    row = await pool.query('SELECT setup_skipped FROM organizations WHERE id = $1', [orgId]);
    expect(row.rows[0].setup_skipped).toEqual([]);
  });

  it('非白名單的步驟不能略過：API 400（不是 500）、DB 的 CHECK 也擋', async () => {
    const res = await call('PUT', '/skipped', { key: 'courses', skipped: true });
    expect(res.status).toBe(400);
    await expect(
      pool.query(`UPDATE organizations SET setup_skipped = '{courses}' WHERE id = $1`, [orgId]),
    ).rejects.toThrow(/organizations_setup_skipped_check/);
  });
});
