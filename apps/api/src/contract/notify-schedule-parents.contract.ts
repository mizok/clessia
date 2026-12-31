import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { createAuth } from '../auth';
import { notifyScheduleChange } from '../lib/notify-schedule';
import { SEED_ORG_ID } from '../test-utils/seed-borrow';

/**
 * #1100 #49：課務異動 → 家長，對**真的** PostgREST 跑（巢狀 embed `students → parent_student_relations
 * → parents`、`.or(effective_to.is.null,…)` 替身都不會驗），收件人要跟「同一題用 SQL 獨立算一次」逐人相同。
 * 用一顆新的 batch id 寫進 seed 的 org，測完把這顆鍵的通知（老師、管理員、家長）全部刪掉。
 */
const DB = process.env['DATABASE_URL'];
const URL = process.env['SUPABASE_URL'];
const KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'];
if ((!DB || !URL || !KEY) && process.env['CONTRACT_REQUIRED']) {
  throw new Error(
    '[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL／SUPABASE_URL／SUPABASE_SERVICE_ROLE_KEY',
  );
}
const run = DB && URL && KEY ? describe : describe.skip;

/** 停權日（含）起的課不通知（R46，#3399）；沒記日期的當一直停權 */
const SUSPENDED = `(e.status = 'suspended'
  AND (e.status_changed_at IS NULL OR s.session_date >= e.status_changed_at))`;

run('課務異動 → 家長（#1100 #49）對真 DB', () => {
  const pool = new Pool({ connectionString: DB });
  const supabase = createClient(URL!, KEY!, { auth: { persistSession: false } });
  const batch = randomUUID();
  afterAll(async () => {
    await pool.query('DELETE FROM notifications WHERE dedupe_key LIKE $1', [`%${batch}%`]);
    await pool.end();
  });

  it('收件人＝那堂當天在籍（非作廢、沒停權）學生的 active 家長，跟 SQL 逐人相同', async () => {
    // 挑一堂「有在籍學生且學生有家長帳號」的課，班上有停權學生的優先：課堂 id 每次重建都不同，
    // 只照 id 挑的話，要剛好抽到那幾堂才驗得到停權（2026-12-26 main 因此偶發紅）。
    // 只挑 seed 機構的：全庫挑會挑到別支契約正在用的課，還往它的機構寫通知（#3708）
    const { rows: picked } = await pool.query<{ id: string; org_id: string }>(
      `SELECT s.id, s.org_id::text
       FROM sessions s
       JOIN enrollments e ON e.class_id = s.class_id AND e.org_id = s.org_id AND e.status <> 'void'
         AND e.effective_from <= s.session_date
         AND (e.effective_to IS NULL OR e.effective_to >= s.session_date)
       JOIN parent_student_relations r ON r.student_id = e.student_id
       JOIN parents p ON p.id = r.parent_id AND p.org_id = s.org_id AND p.status = 'active'
       WHERE s.org_id = $1
       GROUP BY s.id, s.org_id
       HAVING count(DISTINCT p.user_id) FILTER (WHERE NOT ${SUSPENDED}) >= 2
       ORDER BY bool_or(${SUSPENDED}) DESC, s.id LIMIT 1`,
      [SEED_ORG_ID],
    );
    expect(picked.length).toBe(1); // seed 沒有就什麼都沒驗到
    const { id: sessionId, org_id: orgId } = picked[0]!;

    const { rows: expected } = await pool.query<{ user_id: string }>(
      `SELECT DISTINCT p.user_id
       FROM sessions s
       JOIN enrollments e ON e.class_id = s.class_id AND e.org_id = s.org_id AND e.status <> 'void'
         AND e.effective_from <= s.session_date
         AND (e.effective_to IS NULL OR e.effective_to >= s.session_date)
       JOIN parent_student_relations r ON r.student_id = e.student_id
       JOIN parents p ON p.id = r.parent_id AND p.org_id = s.org_id AND p.status = 'active'
       WHERE s.id = $1 AND s.org_id = $2 AND p.user_id IS NOT NULL AND NOT ${SUSPENDED}
       ORDER BY 1`,
      [sessionId, SEED_ORG_ID],
    );

    await notifyScheduleChange(supabase, {
      orgId,
      actorUserId: 'nobody',
      rows: [{ session_id: sessionId, change_type: 'cancellation', batch_id: batch }],
    });

    const { rows: got } = await pool.query<{ user_id: string; payload: { sessionIds: string[] } }>(
      `SELECT user_id, payload FROM notifications
       WHERE role = 'parent' AND kind = 'schedule_change' AND dedupe_key LIKE $1
       ORDER BY user_id`,
      [`schedule_change:parent:${batch}:%`],
    );
    expect(got.map((r) => r.user_id)).toEqual(expected.map((r) => r.user_id));
    expect(got.every((r) => r.payload.sessionIds.includes(sessionId))).toBe(true);
  });

  // 學生帳號 v1：巢狀 embed 多帶 students.user_id／is_active／account_active，替身不驗欄位名。
  // **全部自建**（機構、班、課、學生、帳號），不借 seed：借 seed 帳號掛學生、切 account_active 時，
  // 並行的 identity-sql 契約會把那個帳號讀成停用（#2874 審核席退件）。帳號走 createUser、不給 orgId
  // 也不給角色 —— identity-sql 只掃「有 orgId 且有角色／人員／家長列」的帳號，碰不到它。
  it('在籍學生有帳號 → 本人也收一則（role student）；學生停用或帳號停用就不收', async () => {
    const auth = createAuth(
      {
        DATABASE_URL: DB ?? '',
        BETTER_AUTH_SECRET: 'contract-secret-at-least-32-characters-long',
        BETTER_AUTH_URL: 'http://localhost:8787',
        WEB_URL: 'http://localhost:4200',
        ALLOWED_ORIGINS: '',
        LINE_CLIENT_ID: '',
        LINE_CLIENT_SECRET: '',
      } as never,
      () => undefined,
    );
    const q = async <T>(text: string, values: unknown[] = []) =>
      (await pool.query(text, values)).rows as T[];
    let orgId: string | undefined;
    let userId: string | undefined;
    try {
      [{ id: orgId }] = await q<{ id: string }>(
        "insert into organizations (name) values ('契約：課務異動給學生本人') returning id",
      );
      const [campus] = await q<{ id: string }>(
        "insert into campuses (org_id, name, card_periods) values ($1, 'A 校', '{}') returning id",
        [orgId],
      );
      const [subject] = await q<{ id: string }>(
        "insert into subjects (org_id, name) values ($1, '數學') returning id",
        [orgId],
      );
      const [course] = await q<{ id: string }>(
        "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3) returning id",
        [orgId, campus!.id, subject!.id],
      );
      const [klass] = await q<{ id: string }>(
        "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '數學班') returning id",
        [orgId, campus!.id, course!.id],
      );
      const [session] = await q<{ id: string }>(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, '2026-12-01', '18:00', '19:00', 'scheduled', 'unassigned') returning id`,
        [orgId, klass!.id],
      );
      const { user } = (await auth.api.createUser({
        body: { email: `c-student-notify-${randomUUID()}@example.com`, name: '學生本人' },
      })) as { user: { id: string } };
      userId = user.id;
      const [student] = await q<{ id: string }>(
        "insert into students (org_id, name, grade, user_id) values ($1, '學生本人', 'J1', $2) returning id",
        [orgId, userId],
      );
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [orgId, klass!.id, student!.id],
      );

      const studentNotes = async (b: string) =>
        (
          await q<{ user_id: string }>(
            `select user_id from notifications
             where role = 'student' and kind = 'schedule_change' and dedupe_key like $1`,
            [`schedule_change:student:${b}:%`],
          )
        ).map((r) => r.user_id);
      for (const [isActive, accountActive, expected] of [
        [true, true, [userId]],
        [true, false, []],
        [false, true, []],
      ] as const) {
        await q('update students set is_active = $1, account_active = $2 where id = $3', [
          isActive,
          accountActive,
          student!.id,
        ]);
        const b = `${batch}-${isActive}-${accountActive}`;
        await notifyScheduleChange(supabase, {
          orgId: orgId!,
          actorUserId: 'nobody',
          rows: [{ session_id: session!.id, change_type: 'cancellation', batch_id: b }],
        });
        expect(
          await studentNotes(b),
          `is_active=${isActive} account_active=${accountActive}`,
        ).toEqual(expected);
      }
    } finally {
      if (orgId) {
        for (const sql of [
          'delete from notifications where org_id = $1',
          'delete from sessions where org_id = $1',
          'delete from enrollments where org_id = $1',
          'delete from students where org_id = $1',
          'delete from classes where org_id = $1',
          'delete from courses where org_id = $1',
          'delete from subjects where org_id = $1',
          'delete from campuses where org_id = $1',
          'delete from organizations where id = $1',
        ]) {
          await q(sql, [orgId]);
        }
      }
      if (userId) await (await auth.$context).internalAdapter.deleteUser(userId);
    }
  }, 60_000);
});
