import { Pool, type PoolClient } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import {
  createMakeupSessionInTx,
  lockForMakeupInTx,
  makeupCandidates,
  MakeupError,
  type CreateMakeupInput,
} from '../lib/makeup-session';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';

/**
 * **#3471 ② 排一堂補課的共用寫入**（`lib/makeup-session.ts`）：單堂加補課與整批安排（#3472）都走它。
 *
 * 對真的本機 DB 跑；每一則自己一筆交易、驗完 ROLLBACK，不留資料。
 * 一班：小華、小明從頭在班；小新停課之後才報名；小退已經退班。
 */

const DB = process.env['DATABASE_URL'];
if (!DB && process.env['CONTRACT_REQUIRED']) {
  throw new Error('[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL');
}
const run = DB ? describe : describe.skip;
const pool = DB ? new Pool({ connectionString: DB }) : null;
afterAll(() => pool?.end());

const today = getCurrentTaipeiDateString();
const day = (n: number) => addDaysToDateString(today, n);
const START = day(-60);
const STOPPED = day(-10);
const MAKEUP = day(5);

run('#3471 ② 排補課的共用寫入', () => {
  interface World {
    readonly db: PoolClient;
    readonly org: string;
    readonly user: string;
    readonly classId: string;
    readonly cancelled: string;
    readonly student: Record<'hua' | 'ming' | 'xin' | 'left', string>;
    readonly enrollment: Record<'hua' | 'ming' | 'xin' | 'left', string>;
    readonly insert: (table: string, row: Record<string, unknown>) => Promise<string>;
    readonly session: (date: string, over?: Record<string, unknown>) => Promise<string>;
    readonly q: <T>(sql: string, params?: unknown[]) => Promise<T[]>;
    readonly create: (
      over?: Partial<CreateMakeupInput>,
    ) => ReturnType<typeof createMakeupSessionInTx>;
    readonly candidates: () => Promise<Record<string, [boolean, readonly string[]]>>;
  }

  const world = async (check: (w: World) => Promise<void>) => {
    const db = await pool!.connect();
    const q = async <T>(sql: string, params: unknown[] = []) =>
      (await db.query(sql, params)).rows as T[];
    const insert = async (table: string, row: Record<string, unknown>) => {
      const keys = Object.keys(row);
      const [made] = await q<{ id: string }>(
        `insert into ${table} (${keys.join(', ')})
         values (${keys.map((_, n) => `$${n + 1}`).join(', ')}) returning id`,
        Object.values(row),
      );
      return made!.id;
    };
    try {
      await db.query('BEGIN');
      const user = (await q<{ id: string }>('select id from ba_user order by id limit 1'))[0]!.id;
      const org = await insert('organizations', { name: `c-3471w-${Date.now()}` });
      const campus = await insert('campuses', { org_id: org, name: 'A 校' });
      const subject = await insert('subjects', { org_id: org, name: '數學' });
      const course = await insert('courses', {
        org_id: org,
        campus_id: campus,
        name: '數學',
        subject_id: subject,
      });
      const classId = await insert('classes', {
        org_id: org,
        campus_id: campus,
        course_id: course,
        name: '數學班',
      });
      const student = {} as World['student'];
      const enrollment = {} as World['enrollment'];
      for (const [key, name, from, over] of [
        ['hua', '小華', START, {}],
        ['ming', '小明', START, {}],
        ['xin', '小新', day(-5), {}],
        ['left', '小退', START, { status: 'withdrawal', effective_to: day(-3) }],
      ] as const) {
        student[key] = await insert('students', { org_id: org, name, grade: 'J1' });
        enrollment[key] = await insert('enrollments', {
          org_id: org,
          class_id: classId,
          student_id: student[key],
          status: 'active',
          billing_mode: 'monthly',
          agreed_amount: 3000,
          effective_from: from,
          ...over,
        });
      }
      const session = (date: string, over: Record<string, unknown> = {}) =>
        insert('sessions', {
          org_id: org,
          class_id: classId,
          session_date: date,
          start_time: '18:00',
          end_time: '19:00',
          status: 'scheduled',
          assignment_status: 'unassigned',
          ...over,
        });
      const cancelled = await session(STOPPED, { status: 'cancelled' });
      const create = (over: Partial<CreateMakeupInput> = {}) =>
        createMakeupSessionInTx(db, {
          orgId: org,
          cancelledSessionId: cancelled,
          date: MAKEUP,
          startTime: '18:00',
          endTime: '19:00',
          teacherId: null,
          attendeeIds: [student.hua],
          reason: null,
          userId: user,
          actorName: '行政',
          batchId: null,
          ...over,
        });
      const candidates = async () => {
        const [rows] = await makeupCandidates(db, {
          orgId: org,
          items: [
            { cancelledSessionId: cancelled, date: MAKEUP, startTime: '18:00', endTime: '19:00' },
          ],
        });
        return Object.fromEntries(
          rows!.map(
            (r) => [r.name, [r.checked, r.notes]] as [string, [boolean, readonly string[]]],
          ),
        );
      };
      await check({
        db,
        org,
        user,
        classId,
        cancelled,
        student,
        enrollment,
        insert,
        session,
        q,
        create,
        candidates,
      });
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  };

  const codeOf = (p: Promise<unknown>) =>
    p.then(
      () => 'OK',
      (e: unknown) => {
        if (e instanceof MakeupError) return e.code;
        throw e;
      },
    );

  it('寫成一堂連著停課、帶名單的課；異動兩筆（加開、補課）；重複的人只存一次', () =>
    world(async (w) => {
      const made = await w.create({ attendeeIds: [w.student.hua, w.student.ming, w.student.hua] });
      const [row] = await w.q<Record<string, unknown>>(
        `select class_id, session_date::text as d, status, schedule_id, makeup_for_session_id, attendee_ids
           from sessions where id = $1`,
        [made.sessionId],
      );
      expect(row).toEqual({
        class_id: w.classId,
        d: MAKEUP,
        status: 'scheduled',
        schedule_id: null,
        makeup_for_session_id: w.cancelled,
        attendee_ids: [w.student.hua, w.student.ming],
      });
      const changes = await w.q<{ t: string; reason: string | null; src: string }>(
        `select change_type::text as t, reason, operation_source as src
           from schedule_changes where session_id = $1 order by change_type::text`,
        [made.sessionId],
      );
      expect(changes).toEqual([
        { t: 'creation', reason: null, src: 'single' },
        { t: 'makeup', reason: `補 ${STOPPED} 停課`, src: 'single' },
      ]);
    }));

  it('可以勾誰：補課那天在班的人；停課那天還沒報名的、已退錢的預設不勾；照收過的照勾', () =>
    world(async (w) => {
      expect(await w.candidates()).toEqual({
        小華: [true, []],
        小明: [true, []],
        小新: [false, ['not_enrolled_then']],
      });
      await w.insert('session_waivers', {
        org_id: w.org,
        enrollment_id: w.enrollment.ming,
        session_id: w.cancelled,
        source: 'class_cancel',
        amount: 750,
        decided_at: new Date(),
      });
      await w.insert('session_waivers', {
        org_id: w.org,
        enrollment_id: w.enrollment.hua,
        session_id: w.cancelled,
        source: 'class_cancel',
        amount: 0,
        keep_reason: '已補講義',
        decided_at: new Date(),
      });
      expect(await w.candidates()).toMatchObject({
        小華: [true, []],
        小明: [false, ['refunded']],
      });
    }));

  it('堂數制：還有剩的照勾，用完或還沒登記的預設不勾、仍列出', () =>
    world(async (w) => {
      await w.q("update enrollments set billing_mode = 'session_pack' where id = any($1::uuid[])", [
        [w.enrollment.hua, w.enrollment.ming],
      ]);
      await w.insert('session_packs', {
        org_id: w.org,
        enrollment_id: w.enrollment.hua,
        purchased_count: 8,
        purchased_at: START,
      });
      expect(await w.candidates()).toMatchObject({
        小華: [true, []],
        小明: [false, ['no_sessions_left']],
      });
    }));

  it('排到補課的人，之前記的「不退」拿掉；沒排到的人留著', () =>
    world(async (w) => {
      for (const who of ['hua', 'ming'] as const) {
        await w.insert('session_waivers', {
          org_id: w.org,
          enrollment_id: w.enrollment[who],
          session_id: w.cancelled,
          source: 'class_cancel',
          amount: 0,
          keep_reason: '不補不退',
          decided_at: new Date(),
        });
      }
      const made = await w.create();
      expect(made.clearedKeeps).toEqual([
        { enrollmentId: w.enrollment.hua, sessionId: w.cancelled },
      ]);
      const left = await w.q<{ enrollment_id: string }>(
        'select enrollment_id from session_waivers where org_id = $1',
        [w.org],
      );
      expect(left.map((r) => r.enrollment_id)).toEqual([w.enrollment.ming]);
    }));

  it('不能排的各回自己的代碼', () =>
    world(async (w) => {
      const held = await w.session(day(-9));
      expect(await codeOf(w.create({ cancelledSessionId: w.org }))).toBe('TARGET_NOT_FOUND');
      expect(await codeOf(w.create({ cancelledSessionId: held }))).toBe('TARGET_NOT_CANCELLED');
      expect(await codeOf(w.create({ startTime: '19:00', endTime: '19:00' }))).toBe(
        'INVALID_TIME_RANGE',
      );
      expect(await codeOf(w.create({ attendeeIds: [] }))).toBe('ATTENDEES_REQUIRED');
      expect(await codeOf(w.create({ attendeeIds: [w.student.hua, w.student.left] }))).toBe(
        'ATTENDEE_NOT_ELIGIBLE',
      );
      await w.q('update classes set end_date = $2 where id = $1', [w.classId, day(4)]);
      expect(await codeOf(w.create())).toBe('AFTER_CLASS_END');
      await w.q('update classes set end_date = $2 where id = $1', [w.classId, MAKEUP]);
      await w.q('update classes set is_active = false where id = $1', [w.classId]);
      expect(await codeOf(w.create())).toBe('CLASS_INACTIVE');
      await w.q('update classes set is_active = true where id = $1', [w.classId]);
      expect(await codeOf(w.create())).toBe('OK');
      expect(await codeOf(w.create({ date: day(4) }))).toBe('MAKEUP_TARGET_ALREADY_COVERED');
    }));

  it('撞課：同班重疊的擋、頭尾相接可以；同一時間開始的停課堂也擋；同批先寫的看得到', () =>
    world(async (w) => {
      await w.session(MAKEUP, { start_time: '17:30', end_time: '18:30' });
      expect(await codeOf(w.create())).toBe('CLASS_CONFLICT');
      await w.session(day(6), { status: 'cancelled' });
      expect(await codeOf(w.create({ date: day(6) }))).toBe('CLASS_CONFLICT');
      expect(await codeOf(w.create({ startTime: '18:30', endTime: '19:30' }))).toBe('OK');
      const another = await w.session(day(-8), { status: 'cancelled' });
      expect(
        await codeOf(
          w.create({ cancelledSessionId: another, startTime: '19:00', endTime: '20:00' }),
        ),
      ).toBe('CLASS_CONFLICT');
    }));

  it('收班取消的：班還沒重開不能補，重開了可以', () =>
    world(async (w) => {
      const ending = await w.insert('class_end_runs', {
        org_id: w.org,
        class_id: w.classId,
        end_date: day(-11),
      });
      await w.q('update sessions set class_end_run_id = $2 where id = $1', [w.cancelled, ending]);
      expect(await codeOf(w.create())).toBe('CLASS_NOT_REOPENED');
      await w.q('update class_end_runs set reopened_at = now() where id = $1', [ending]);
      expect(await codeOf(w.create())).toBe('OK');
    }));

  it('整批先鎖：同一位老師同一天，第二批等第一批做完', async () => {
    const [a, b] = [await pool!.connect(), await pool!.connect()];
    const org = '00000000-0000-4000-8000-000000003471';
    const item = { cancelledSessionId: org, date: MAKEUP, teacherId: org };
    try {
      await a.query('BEGIN');
      await b.query('BEGIN');
      await lockForMakeupInTx(a, org, [item]);
      await b.query("set local lock_timeout = '300ms'");
      await expect(lockForMakeupInTx(b, org, [item])).rejects.toMatchObject({ code: '55P03' });
    } finally {
      await a.query('ROLLBACK');
      await b.query('ROLLBACK');
      a.release();
      b.release();
    }
  });
});
