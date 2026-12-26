import { createClient } from '@supabase/supabase-js';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  classEndingStatus,
  enqueueClassEndingNotices,
  notifyClassEndingParents,
} from '../lib/class-ending';
import { runPush } from '../lib/push-run';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN, SEED_PARENT_USER } from '../test-utils/seed-borrow';

/**
 * #3362（R26）班級結束前 14 天對真 DB：
 * - 排程（從 runPush 進去）只發行政（manage_courses、分校範圍），結束日在今天～今天＋14 才發、第 15 天不發，
 *   沒在班學生、停用的班不發；
 *   同一個結束日再跑不重發，結束日改了會再發
 * - 家長不自動收到；按「通知家長」才發，在班學生的家長每人一則（結束日過了的報名不算）；
 *   停用的家長、別機構的家長列不收；同一個結束日第二次回 already（帶日期）；沒有家長帳號回 no-parents；
 *   停用的班回 inactive、別機構的班回 not-found，都不寫通知
 * - 班級頁的提示（classEndingStatus）：窗內給結束日、在班人數、通知日；窗外與停用的班是 null
 *
 * 自己建 org；管理員借 seed 擁有者、家長借 seed 家長帳號（只建本 org 的 staff／parents 列，c2），跑完刪掉。
 */

const DB = process.env['DATABASE_URL'];
const URL = process.env['SUPABASE_URL'];
const KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'];
if (!DB && process.env['CONTRACT_REQUIRED']) {
  throw new Error('[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL');
}
const run = DB && URL && KEY ? describe : describe.skip;

run('班級結束前 14 天通知對真 DB（#3362）', () => {
  const pool = new Pool({ connectionString: DB });
  const sb = createClient(URL!, KEY!, { auth: { persistSession: false } });
  const today = getCurrentTaipeiDateString();
  let orgId = '';
  let otherOrg = '';
  let otherClass = '';
  let adminId = '';
  let parentA = '';
  let parentB = '';
  let campus = '';
  let course = '';
  const cls: Record<string, string> = {};

  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, params)).rows;
  const one = async (sql: string, params: unknown[]) =>
    (await q<{ id: string }>(`${sql} RETURNING id`, params))[0]!.id;
  const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  /** 每日排程的入口（push 沒設＝只排入不送）；接線拿掉這裡就看不到行政那則 */
  const cron = () => runPush(pool, { orgIds: [orgId], today, batchSize: 10, push: null });
  const enqueue = async () => {
    const db = await pool.connect();
    try {
      return await enqueueClassEndingNotices(db, today, [orgId]);
    } finally {
      db.release();
    }
  };
  const rows = async () =>
    q<{ role: string; user_id: string; dedupe_key: string }>(
      `SELECT role::text, user_id, dedupe_key FROM notifications
        WHERE org_id = $1 AND kind = 'class_ending' ORDER BY role, dedupe_key, user_id`,
      [orgId],
    );
  const klass = (name: string, endInDays: number, isActive = true) =>
    one(
      `INSERT INTO classes (org_id, campus_id, course_id, name, end_date, is_active)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [orgId, campus, course, name, addDaysToDateString(today, endInDays), isActive],
    );
  /** 一位學生報這班；`parent` 給了就掛那位家長；`effectiveTo` 給了就是那天結束的報名 */
  const enroll = async (classId: string, name: string, parent?: string, effectiveTo?: string) => {
    const student = await one(`INSERT INTO students (org_id, name, grade) VALUES ($1, $2, 'J1')`, [
      orgId,
      name,
    ]);
    await q(
      `INSERT INTO enrollments (org_id, class_id, student_id, status, effective_from, effective_to)
       VALUES ($1, $2, $3, 'active', $4, $5)`,
      [orgId, classId, student, addDaysToDateString(today, -60), effectiveTo ?? null],
    );
    if (parent) {
      await q(`INSERT INTO parent_student_relations (parent_id, student_id) VALUES ($1, $2)`, [
        parent,
        student,
      ]);
    }
  };

  beforeAll(async () => {
    orgId = await one(`INSERT INTO organizations (name) VALUES ($1)`, [`c3362-${Date.now()}`]);
    [{ user_id: adminId }] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    await q(
      `INSERT INTO staff (org_id, user_id, status, display_name) VALUES ($1, $2, 'active', '測試管理員')`,
      [orgId, adminId],
    );
    const parents = await q<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM user_roles WHERE role = 'parent' AND ${SEED_PARENT_USER} ORDER BY user_id LIMIT 4`,
    );
    expect(parents).toHaveLength(4);
    parentA = await one(
      `INSERT INTO parents (org_id, name, user_id, status) VALUES ($1, '家長甲', $2, 'active')`,
      [orgId, parents[0]!.user_id],
    );
    parentB = await one(
      `INSERT INTO parents (org_id, name, user_id, status) VALUES ($1, '家長乙', $2, 'active')`,
      [orgId, parents[1]!.user_id],
    );
    const parentOff = await one(
      `INSERT INTO parents (org_id, name, user_id, status) VALUES ($1, '停用家長', $2, 'inactive')`,
      [orgId, parents[2]!.user_id],
    );
    // 別機構：一個 14 天內結束、有在班學生的班；一位家長列掛到本機構的學生（relation 沒有 org 防線）
    otherOrg = await one(`INSERT INTO organizations (name) VALUES ($1)`, [`c3362o-${Date.now()}`]);
    const outsider = await one(
      `INSERT INTO parents (org_id, name, user_id, status) VALUES ($1, '別家家長', $2, 'active')`,
      [otherOrg, parents[3]!.user_id],
    );
    const oCampus = await one(`INSERT INTO campuses (org_id, name) VALUES ($1, '別校')`, [
      otherOrg,
    ]);
    const oSubject = await one(`INSERT INTO subjects (org_id, name) VALUES ($1, '英文')`, [
      otherOrg,
    ]);
    const oCourse = await one(
      `INSERT INTO courses (org_id, campus_id, name, subject_id) VALUES ($1, $2, '別家英文', $3)`,
      [otherOrg, oCampus, oSubject],
    );
    otherClass = await one(
      `INSERT INTO classes (org_id, campus_id, course_id, name, end_date) VALUES ($1, $2, $3, '別家班', $4)`,
      [otherOrg, oCampus, oCourse, addDaysToDateString(today, 5)],
    );
    const oStudent = await one(
      `INSERT INTO students (org_id, name, grade) VALUES ($1, '別家生', 'J1')`,
      [otherOrg],
    );
    await q(
      `INSERT INTO enrollments (org_id, class_id, student_id, status, effective_from)
       VALUES ($1, $2, $3, 'active', $4)`,
      [otherOrg, otherClass, oStudent, addDaysToDateString(today, -60)],
    );
    await q(`INSERT INTO parent_student_relations (parent_id, student_id) VALUES ($1, $2)`, [
      outsider,
      oStudent,
    ]);

    campus = await one(`INSERT INTO campuses (org_id, name) VALUES ($1, '分校')`, [orgId]);
    const subject = await one(`INSERT INTO subjects (org_id, name) VALUES ($1, '數學')`, [orgId]);
    course = await one(
      `INSERT INTO courses (org_id, campus_id, name, subject_id) VALUES ($1, $2, '國二數學', $3)`,
      [orgId, campus, subject],
    );

    cls['d14'] = await klass('第14天', 14);
    await enroll(cls['d14'], '甲生', parentA);
    await enroll(cls['d14'], '乙生', parentB);
    await enroll(cls['d14'], '甲弟', parentA); // 同一位家長兩個孩子：一則
    await enroll(cls['d14'], '庚生', parentOff); // 停用的家長：不收
    await enroll(cls['d14'], '辛生', outsider); // 別機構的家長列：不收
    // 報名昨天結束、家長乙：不算在班，家長乙不該收到這班的
    cls['d3'] = await klass('第3天', 3);
    await enroll(cls['d3'], '丙生', parentA);
    await enroll(cls['d3'], '丁生', parentB, addDaysToDateString(today, -1));
    cls['d15'] = await klass('第15天', 15);
    await enroll(cls['d15'], '戊生', parentA);
    cls['empty'] = await klass('沒學生', 5);
    cls['noParent'] = await klass('沒家長', 7);
    await enroll(cls['noParent'], '己生');
    // 停用的班：在窗內、有在班學生與家長，排程、提示、通知都不該有
    cls['off'] = await klass('停用班', 4, false);
    await enroll(cls['off'], '壬生', parentA);
  });

  afterAll(async () => {
    for (const org of [orgId, otherOrg].filter(Boolean)) {
      for (const t of ['notifications', 'enrollments', 'classes', 'courses', 'subjects']) {
        await q(`DELETE FROM ${t} WHERE org_id = $1`, [org]);
      }
      await q(
        `DELETE FROM parent_student_relations WHERE parent_id IN (SELECT id FROM parents WHERE org_id = $1)
            OR student_id IN (SELECT id FROM students WHERE org_id = $1)`,
        [org],
      );
    }
    for (const org of [orgId, otherOrg].filter(Boolean)) {
      for (const t of ['parents', 'students', 'staff', 'campuses']) {
        await q(`DELETE FROM ${t} WHERE org_id = $1`, [org]);
      }
      await q(`DELETE FROM organizations WHERE id = $1`, [org]);
    }
    await pool.end();
  });

  it('每日排程：14 天內有在班學生的班發給行政，第 15 天、沒學生、停用的班不發，家長一則都沒有；再跑不重發', async () => {
    await cron();
    const key = (c: string, days: number) =>
      `class_ending:${cls[c]}:${addDaysToDateString(today, days)}`;
    const expected = [key('d14', 14), key('d3', 3), key('noParent', 7)]
      .sort()
      .map((k) => ({ role: 'admin', user_id: adminId, dedupe_key: k }));
    expect(await rows()).toEqual(expected);
    await cron();
    expect(await rows()).toEqual(expected);
  });

  it('班級頁的提示：窗內給結束日、在班人數、還沒通知；窗外、停用的、別機構的班是 null', async () => {
    expect(await classEndingStatus(sb, orgId, cls['d14']!, today)).toEqual({
      endDate: addDaysToDateString(today, 14),
      currentCount: 5,
      parentsNotifiedOn: null,
    });
    // 丁生的報名昨天結束：不算
    expect(await classEndingStatus(sb, orgId, cls['d3']!, today)).toEqual({
      endDate: addDaysToDateString(today, 3),
      currentCount: 1,
      parentsNotifiedOn: null,
    });
    expect(await classEndingStatus(sb, orgId, cls['d15']!, today)).toBeNull();
    expect(await classEndingStatus(sb, orgId, cls['off']!, today)).toBeNull();
    expect(await classEndingStatus(sb, orgId, otherClass, today)).toBeNull();
  });

  it('行政那則的內容：班名、結束日、在班人數，連到班級頁', async () => {
    const [n] = await q<{ payload: { title: string; body: string; url: string } }>(
      `SELECT payload FROM notifications WHERE org_id = $1 AND dedupe_key = $2`,
      [orgId, `class_ending:${cls['d3']}:${addDaysToDateString(today, 3)}`],
    );
    const end = addDaysToDateString(today, 3);
    expect(n!.payload).toEqual({
      title: `第3天 ${Number(end.slice(5, 7))}/${Number(end.slice(8, 10))} 結束`,
      body: '還有 1 位在班。要延長結束日或通知家長，到班級頁處理',
      url: `/admin/courses/${course}/classes/${cls['d3']}`,
    });
  });

  it('通知家長：在班學生的家長每人一則（同家長兩個孩子一則），停用的、別機構的家長不收；第二次回 already 帶今天', async () => {
    const end = addDaysToDateString(today, 14);
    expect(await notifyClassEndingParents(sb, orgId, cls['d14']!, today)).toEqual({
      kind: 'sent',
      endDate: end,
      parents: 2,
    });
    const users = await q<{ id: string; user_id: string }>(
      `SELECT id, user_id FROM parents WHERE id = ANY($1)`,
      [[parentA, parentB]],
    );
    const userOf = (id: string) => users.find((u) => u.id === id)!.user_id;
    const parentRows = (await rows()).filter((r) => r.role === 'parent');
    expect(parentRows.map((r) => r.user_id).sort()).toEqual(
      [userOf(parentA), userOf(parentB)].sort(),
    );
    expect(new Set(parentRows.map((r) => r.dedupe_key))).toEqual(
      new Set([`class_ending_parents:${cls['d14']}:${end}`]),
    );
    const [mine] = await q<{ payload: { title: string; body: string; url: string } }>(
      `SELECT payload FROM notifications WHERE org_id = $1 AND role = 'parent' AND user_id = $2`,
      [orgId, userOf(parentA)],
    );
    expect(mine!.payload).toEqual({
      title: `第14天 ${md(end)} 結束`,
      body: `甲弟、甲生 上的 第14天 到 ${md(end)} 結束。之後要怎麼上課，請找櫃台`,
      url: '/parent/renewal',
    });
    expect((await classEndingStatus(sb, orgId, cls['d14']!, today))?.parentsNotifiedOn).toBe(today);
    expect(await notifyClassEndingParents(sb, orgId, cls['d14']!, today)).toEqual({
      kind: 'already',
      notifiedOn: today,
    });
  });

  it('報名已經結束的學生，家長不收', async () => {
    expect(await notifyClassEndingParents(sb, orgId, cls['d3']!, today)).toMatchObject({
      kind: 'sent',
      parents: 1,
    });
    const [{ user_id: aUser }] = await q<{ user_id: string }>(
      `SELECT user_id FROM parents WHERE id = $1`,
      [parentA],
    );
    const got = (await rows()).filter(
      (r) => r.role === 'parent' && r.dedupe_key.includes(cls['d3']!),
    );
    expect(got.map((r) => r.user_id)).toEqual([aUser]);
  });

  it('沒有家長帳號回 no-parents；不在 14 天內回 not-ending', async () => {
    expect(await notifyClassEndingParents(sb, orgId, cls['noParent']!, today)).toEqual({
      kind: 'no-parents',
    });
    expect(await notifyClassEndingParents(sb, orgId, cls['d15']!, today)).toEqual({
      kind: 'not-ending',
    });
  });

  it('停用的班回 inactive、別機構的班回 not-found，都不寫通知', async () => {
    expect(await notifyClassEndingParents(sb, orgId, cls['off']!, today)).toEqual({
      kind: 'inactive',
    });
    expect(await notifyClassEndingParents(sb, orgId, otherClass, today)).toEqual({
      kind: 'not-found',
    });
    const written = await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM notifications WHERE dedupe_key LIKE ANY($1)`,
      [[`%${cls['off']}%`, `%${otherClass}%`]],
    );
    expect(written[0]!.n).toBe(0);
  });

  it('結束日改了：排程再發一則行政、家長可以再通知', async () => {
    const newEnd = addDaysToDateString(today, 10);
    await q(`UPDATE classes SET end_date = $1 WHERE id = $2`, [newEnd, cls['d14']]);
    expect(await enqueue()).toBe(1);
    expect(await notifyClassEndingParents(sb, orgId, cls['d14']!, today)).toEqual({
      kind: 'sent',
      endDate: newEnd,
      parents: 2,
    });
  });
});
