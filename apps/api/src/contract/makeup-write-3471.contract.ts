import { Pool, type PoolClient } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { saveDecisionsInTx, undecidedSessions } from '../lib/cancelled-unmade';
import {
  createMakeupSessionInTx,
  designateMakeupInTx,
  replaceAttendeesInTx,
  lockForMakeupInTx,
  makeupCandidates,
  MakeupError,
  previewRefundTwice,
  suspendedOnDay,
  type CreateMakeupInput,
} from '../lib/makeup-session';
import { packsLeft } from '../lib/session-pack-sql';
import { cardPeriodsOf } from '../test-utils/card-periods';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { planSettlement } from '../lib/withdraw-settlement';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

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
      const user = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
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
      // 收班時沒收、帳單還沒調整的：標出來、照勾
      await w.q("update session_waivers set source = 'class_end' where enrollment_id = $1", [
        w.enrollment.ming,
      ]);
      expect((await w.candidates())['小明']).toEqual([true, ['class_end_unbilled']]);
    }));

  it('課提早幾天停的：停課以後才報名的，上課那天已經在班上也不算要補；補登報名、起算日在停課以前的照勾', () =>
    world(async (w) => {
      // 上課日十天前，二十天前就先停了
      await w.insert('schedule_changes', {
        org_id: w.org,
        session_id: w.cancelled,
        change_type: 'cancellation',
        created_at: `${day(-20)}T12:00:00+08:00`,
      });
      const joined = async (who: 'xin' | 'ming', from: string, created: string) =>
        w.q('update enrollments set effective_from = $2, created_at = $3 where id = $1', [
          w.enrollment[who],
          from,
          `${created}T12:00:00+08:00`,
        ]);
      await joined('xin', day(-15), day(-15));
      await joined('ming', day(-30), day(-15));
      const picked = Object.entries(await w.candidates())
        .filter(([, [on]]) => on)
        .map(([name]) => name);
      expect(picked.sort()).toEqual(['小明', '小華'].sort());
    }));

  it('停掉的那堂自己就是補課：名單上沒有的人另寫原因，停課那天停權的也是；停課以後才報名的照原本的', () =>
    world(async (w) => {
      await w.q('update sessions set attendee_ids = $2 where id = $1', [
        w.cancelled,
        [w.student.hua],
      ]);
      await w.insert('enrollment_pauses', {
        org_id: w.org,
        enrollment_id: w.enrollment.ming,
        kind: 'suspended',
        started_at: day(-20),
        ended_at: day(-8),
      });
      // 二十天前就停了；小新十五天前才報名，那堂上課時已經在班上
      await w.insert('schedule_changes', {
        org_id: w.org,
        session_id: w.cancelled,
        change_type: 'cancellation',
        created_at: `${day(-20)}T12:00:00+08:00`,
      });
      await w.q(
        `update enrollments set effective_from = case when id = $2 then $3::date else $4::date end,
                created_at = case when id = $2 then $3::date else $4::date end
          where id = any($1::uuid[])`,
        [Object.values(w.enrollment), w.enrollment.xin, day(-15), day(-30)],
      );
      expect(await w.candidates()).toEqual({
        小華: [true, []],
        小明: [false, ['not_listed_then']],
        小新: [false, ['not_enrolled_then']],
      });
    }));

  it('停課那天停權的、補課那天停權的都不算要補；還沒繳費但照收學費的照算', () =>
    world(async (w) => {
      const pause = (who: 'hua' | 'ming', over: Record<string, unknown>) =>
        w.insert('enrollment_pauses', {
          org_id: w.org,
          enrollment_id: w.enrollment[who],
          kind: 'suspended',
          ...over,
        });
      await pause('hua', { started_at: day(-20), ended_at: day(-8) });
      await pause('ming', { kind: 'unpaid', started_at: null, ended_at: day(-8) });
      expect(await w.candidates()).toMatchObject({
        小華: [false, ['suspended_then']],
        小明: [true, []],
      });
      const onDay = () =>
        suspendedOnDay(w.db, {
          orgId: w.org,
          sessionId: w.cancelled,
          date: MAKEUP,
          startTime: '18:00',
          endTime: '19:00',
        });
      expect(await onDay()).toEqual([]);
      await pause('ming', { started_at: day(-1), ended_at: null });
      expect(await onDay()).toEqual(['小明']);
      expect(Object.keys(await w.candidates())).not.toContain('小明');
    }));

  it('家長沒有帳號、停用的標得出來，學生本人有帳號不算；財務選過「不退」的也標', () =>
    world(async (w) => {
      const marks = async () => {
        const [rows] = await makeupCandidates(w.db, {
          orgId: w.org,
          items: [
            { cancelledSessionId: w.cancelled, date: MAKEUP, startTime: '18:00', endTime: '19:00' },
          ],
        });
        const hua = rows!.find((r) => r.name === '小華')!;
        // 退過錢的不是「不退」
        expect(rows!.find((r) => r.name === '小明')!.decision).toBeNull();
        return [hua.parentReachable, hua.decision];
      };
      await w.insert('session_waivers', {
        org_id: w.org,
        enrollment_id: w.enrollment.ming,
        session_id: w.cancelled,
        source: 'class_cancel',
        amount: 750,
        decided_at: new Date(),
      });
      expect(await marks()).toEqual([false, null]);
      await w.q('update students set user_id = $2 where id = $1', [w.student.hua, w.user]);
      expect(await marks()).toEqual([false, null]);
      const parent = await w.insert('parents', { org_id: w.org, name: '華媽', user_id: w.user });
      await w.insert('parent_student_relations', {
        parent_id: parent,
        student_id: w.student.hua,
      });
      expect(await marks()).toEqual([true, null]);
      await w.q("update parents set status = 'inactive' where id = $1", [parent]);
      await w.insert('session_waivers', {
        org_id: w.org,
        enrollment_id: w.enrollment.hua,
        session_id: w.cancelled,
        source: 'class_cancel',
        amount: 0,
        keep_reason: '已補講義',
        decided_at: new Date(),
      });
      expect(await marks()).toEqual([false, 'keep']);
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
          // 沒有 decided_by 的列：稽核沿用建立的人（#3624）
          created_by: w.user,
        });
      }
      const made = await w.create();
      expect(made.clearedKeeps).toEqual([
        { enrollmentId: w.enrollment.hua, sessionId: w.cancelled },
      ]);
      // 稽核在同一筆交易、只有一筆（#3624：不再在 commit 後另記）：系統句＋哪一堂補課＋原本的不退原因
      expect(
        await w.q(
          `select resource_id, user_name, details - 'decidedAt' as details from audit_logs
            where org_id = $1 and action = 'cancelled_unmade_keep_undo'`,
          [w.org],
        ),
      ).toEqual([
        {
          resource_id: w.enrollment.hua,
          user_name: '行政',
          details: {
            sessionIds: [w.cancelled],
            note: '排到補課',
            keepReason: '不補不退',
            decidedBy: w.user,
            makeupSessionId: made.sessionId,
          },
        },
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

  /** 班上到昨天結束：還在籍的人都跟著班退班、留下快照 */
  const endClass = async (w: World) => {
    const run_id = await w.insert('class_end_runs', {
      org_id: w.org,
      class_id: w.classId,
      end_date: day(-1),
    });
    await w.q('update classes set end_date = $2 where id = $1', [w.classId, day(-1)]);
    await w.q(
      `insert into enrollment_end_snapshots (org_id, run_id, enrollment_id, status, effective_to)
       select org_id, $2, id, status, effective_to from enrollments where class_id = $1 and status = 'active'`,
      [w.classId, run_id],
    );
    await w.q(
      "update enrollments set status = 'withdrawal', effective_to = $2 where class_id = $1 and status = 'active'",
      [w.classId, day(-1)],
    );
  };
  /** 小華又報名同一班；回新的報名 */
  const enrollAgain = (w: World, from: string) =>
    w.insert('enrollments', {
      org_id: w.org,
      class_id: w.classId,
      student_id: w.student.hua,
      status: 'active',
      billing_mode: 'monthly',
      agreed_amount: 3000,
      effective_from: from,
    });
  /** 小華停課之後自己退班，隔天又報名 */
  const rejoin = async (w: World) => {
    await w.q("update enrollments set status = 'withdrawal', effective_to = $2 where id = $1", [
      w.enrollment.hua,
      day(-7),
    ]);
    return enrollAgain(w, day(-6));
  };

  describe('把單獨加開的課指定成補課', () => {
    /** 加開一堂；`came` 有來、`absent` 點了沒來，都沒給就是還沒點名 */
    const added = async (w: World, date: string, came: string[] = [], absent: string[] = []) => {
      const event = await w.insert('events', {
        org_id: w.org,
        event_type: 'session',
        title: '課',
        event_date: date,
        start_time: '18:00',
        end_time: '19:00',
      });
      const id = await w.session(date, { event_id: event });
      await w.insert('schedule_changes', {
        org_id: w.org,
        session_id: id,
        change_type: 'creation',
      });
      for (const student of [...came, ...absent]) {
        await w.insert('attendance_records', {
          org_id: w.org,
          event_id: event,
          student_id: student,
          status: came.includes(student) ? 'present' : 'absent',
          recorded_by_role: 'admin',
        });
      }
      return id;
    };
    const designate = (w: World, sessionId: string, attendeeIds: string[], target = w.cancelled) =>
      designateMakeupInTx(w.db, {
        orgId: w.org,
        sessionId,
        cancelledSessionId: target,
        attendeeIds,
        userId: w.user,
        actorName: '行政',
      });
    const who = async (w: World, sessionId: string, date: string) => {
      const [rows] = await makeupCandidates(w.db, {
        orgId: w.org,
        items: [
          {
            cancelledSessionId: w.cancelled,
            date,
            startTime: '18:00',
            endTime: '19:00',
            sessionId,
          },
        ],
      });
      return Object.fromEntries(rows!.map((r) => [r.name, [r.checked, r.attended]]));
    };
    const refund = (w: World, key: 'hua' | 'ming') =>
      w.insert('session_waivers', {
        org_id: w.org,
        enrollment_id: w.enrollment[key],
        session_id: w.cancelled,
        source: 'class_cancel',
        amount: 750,
        decided_at: new Date(),
      });

    it('連結、名單、一筆補課異動；排到的人「不退」拿掉', () =>
      world(async (w) => {
        await w.insert('session_waivers', {
          org_id: w.org,
          enrollment_id: w.enrollment.hua,
          session_id: w.cancelled,
          source: 'class_cancel',
          amount: 0,
          keep_reason: '不補不退',
          decided_at: new Date(),
        });
        const id = await added(w, MAKEUP);
        const made = await designate(w, id, [w.student.hua, w.student.hua]);
        expect(made.clearedKeeps).toEqual([
          { enrollmentId: w.enrollment.hua, sessionId: w.cancelled },
        ]);
        expect(
          await w.q(
            'select makeup_for_session_id as m, attendee_ids as a from sessions where id = $1',
            [id],
          ),
        ).toEqual([{ m: w.cancelled, a: [w.student.hua] }]);
        expect(
          await w.q(
            "select reason from schedule_changes where session_id = $1 and change_type = 'makeup'",
            [id],
          ),
        ).toEqual([{ reason: `補 ${STOPPED} 停課` }]);
      }));

    it('平常排定的課不行，刪了固定課表也一樣；訊息寫去哪一堂按加開補課', () =>
      world(async (w) => {
        const regular = await w.session(MAKEUP);
        const [, m, d] = STOPPED.split('-').map(Number);
        await expect(designate(w, regular, [w.student.hua])).rejects.toMatchObject({
          code: 'NOT_SINGLY_ADDED',
          message: `這是平常排定的課，不能當補課。請到 ${m}/${d} 停課那堂按「加開補課」。`,
        });
      }));

    it('其他不能指定的各回自己的代碼', () =>
      world(async (w) => {
        const hua = [w.student.hua];
        const id = await added(w, MAKEUP);
        const held = await w.session(day(-9));
        expect(await codeOf(designate(w, w.org, hua))).toBe('SESSION_NOT_FOUND');
        expect(await codeOf(designate(w, id, hua, w.org))).toBe('TARGET_NOT_FOUND');
        expect(await codeOf(designate(w, id, hua, held))).toBe('TARGET_NOT_CANCELLED');
        expect(await codeOf(designate(w, id, []))).toBe('ATTENDEES_REQUIRED');
        expect(await codeOf(designate(w, id, [w.student.hua, w.student.left]))).toBe(
          'ATTENDEE_NOT_ELIGIBLE',
        );
        const stopped = await added(w, day(6));
        await w.q("update sessions set status = 'cancelled' where id = $1", [stopped]);
        expect(await codeOf(designate(w, stopped, hua))).toBe('SESSION_CANCELLED');
        const [cls] = await w.q<{ campus_id: string; course_id: string }>(
          'select campus_id, course_id from classes where id = $1',
          [w.classId],
        );
        const other = await w.insert('classes', { org_id: w.org, name: '別班', ...cls });
        const elsewhere = await w.session(STOPPED, { class_id: other, status: 'cancelled' });
        expect(await codeOf(designate(w, id, hua, elsewhere))).toBe('DIFFERENT_CLASS');
        const ending = await w.insert('class_end_runs', {
          org_id: w.org,
          class_id: w.classId,
          end_date: day(-11),
        });
        await w.q('update sessions set class_end_run_id = $2 where id = $1', [w.cancelled, ending]);
        expect(await codeOf(designate(w, id, hua))).toBe('CLASS_NOT_REOPENED');
        await w.q('update class_end_runs set reopened_at = now() where id = $1', [ending]);
        expect(await codeOf(designate(w, id, hua))).toBe('OK');
        // 同一堂再存一次可以（改名單），別堂就不行
        expect(await codeOf(designate(w, id, [w.student.ming]))).toBe('OK');
        expect(await codeOf(designate(w, await added(w, day(7)), hua))).toBe(
          'MAKEUP_TARGET_ALREADY_COVERED',
        );
      }));

    it('已經上完的：名單只有出席的（退過錢的也算），沒來的回停課清單；有出席的不能拿掉', () =>
      world(async (w) => {
        const { hua, ming, xin } = w.student;
        const id = await added(w, day(-2), [hua, xin], [ming]);
        await refund(w, 'hua');
        expect(await who(w, id, day(-2))).toEqual({
          小華: [true, true],
          小明: [false, false],
          小新: [true, true],
        });
        expect(await codeOf(designate(w, id, [ming]))).toBe('ATTENDEE_ALREADY_CAME');
        expect(await codeOf(designate(w, id, [hua, xin]))).toBe('OK');
        const asked = await undecidedSessions(w.db, { orgId: w.org, sessionIds: [w.cancelled] });
        expect(asked.map((u) => u.studentId)).toEqual([ming]);
        // 清的只有「不退」，退過的錢還在
        expect(
          await w.q('select amount from session_waivers where org_id = $1', [w.org]),
        ).toHaveLength(1);
      }));

    it('上完還沒點名的不能指定：整堂沒點、只點一部分各寫各的；點完就可以，沒來的也能加進來', () =>
      world(async (w) => {
        const { hua, ming, xin } = w.student;
        const none = await added(w, day(-2));
        await expect(designate(w, none, [hua])).rejects.toMatchObject({
          code: 'ATTENDANCE_NOT_TAKEN',
          message: '這堂課還沒有點名。請先點名，再指定成補課。',
        });
        const some = await added(w, day(-1), [hua]);
        await expect(designate(w, some, [hua])).rejects.toMatchObject({
          code: 'ATTENDANCE_NOT_TAKEN',
          message: expect.stringMatching(
            /^小[明新]、小[明新]還沒有點名。請先點完，再指定成補課。$/,
          ),
        });
        const all = await added(w, day(-4), [hua], [ming, xin, w.student.left]);
        expect(await codeOf(designate(w, all, [hua, ming]))).toBe('OK');
      }));

    it('上完、那天有人停權、其他人都點了：指定得了，不會卡在停權的人沒點名', () =>
      world(async (w) => {
        const { hua, xin, left } = w.student;
        await w.insert('enrollment_pauses', {
          org_id: w.org,
          enrollment_id: w.enrollment.ming,
          kind: 'suspended',
          started_at: day(-6),
          ended_at: null,
        });
        const id = await added(w, day(-4), [hua], [xin, left]);
        expect(Object.keys(await who(w, id, day(-4)))).not.toContain('小明');
        expect(await codeOf(designate(w, id, [hua]))).toBe('OK');
      }));

    it('刷卡分校：那天有人刷過卡，沒紀錄就是沒來；整間沒人刷要先點名', () =>
      world(async (w) => {
        const [cls] = await w.q<{ campus_id: string }>(
          'select campus_id from classes where id = $1',
          [w.classId],
        );
        await w.q('update campuses set card_periods = $2 where id = $1', [
          cls!.campus_id,
          cardPeriodsOf('daily_checkin'),
        ]);
        const id = await added(w, day(-2), [w.student.hua]);
        expect(await codeOf(designate(w, id, [w.student.hua]))).toBe('ATTENDANCE_NOT_TAKEN');
        await w.insert('daily_checkins', {
          org_id: w.org,
          campus_id: cls!.campus_id,
          student_id: w.student.hua,
          checkin_date: day(-2),
          source: 'scan',
        });
        expect(await who(w, id, day(-2))).toMatchObject({
          小華: [true, true],
          小明: [false, false],
        });
        expect(await codeOf(designate(w, id, [w.student.hua]))).toBe('OK');
      }));

    it('改名單：後來退了錢的還在名單上，再加別人存得了；後來才報名的沒有被加進去', () =>
      world(async (w) => {
        const { hua, ming } = w.student;
        const id = await added(w, MAKEUP);
        await designate(w, id, [hua]);
        await refund(w, 'hua');
        expect(await who(w, id, MAKEUP)).toEqual({
          小華: [true, false],
          小明: [false, false],
          小新: [false, false],
        });
        const made = await replaceAttendeesInTx(w.db, {
          orgId: w.org,
          sessionId: id,
          attendeeIds: [hua, ming],
          userId: w.user,
          actorName: '行政',
        });
        expect([made.added, made.removed]).toEqual([[ming], []]);
        expect(await w.q('select attendee_ids as a from sessions where id = $1', [id])).toEqual([
          { a: [hua, ming] },
        ]);
      }));

    it('還沒上、換補另一堂：也照存過的名單，不重新算', () =>
      world(async (w) => {
        const other = await w.session(day(-12), { status: 'cancelled' });
        const id = await added(w, MAKEUP);
        await designate(w, id, [w.student.ming], other);
        expect(await who(w, id, MAKEUP)).toEqual({
          小華: [false, false],
          小明: [true, false],
          小新: [false, false],
        });
      }));

    /**
     * 停兩堂、補一堂，先指錯、上完才換成補另一堂（反方席 12-31）：`w.cancelled` 是原本補的，
     * `other` 是該補的。正確都是只退一堂。
     */
    describe('上完才換補另一堂', () => {
      const HELD = day(-2);
      const swapped = async (
        w: World,
        roster: string[],
        came: string[],
        before: (other: string, id: string) => Promise<unknown> = async () => undefined,
      ) => {
        const other = await w.session(day(-12), { status: 'cancelled' });
        const everyone = [w.student.hua, w.student.ming, w.student.xin];
        const id = await added(
          w,
          HELD,
          came,
          everyone.filter((x) => !came.includes(x)),
        );
        await designate(w, id, roster);
        await before(other, id);
        const [people] = await makeupCandidates(w.db, {
          orgId: w.org,
          items: [
            {
              cancelledSessionId: other,
              date: HELD,
              startTime: '18:00',
              endTime: '19:00',
              sessionId: id,
            },
          ],
        });
        const picked = people!.filter((p) => p.checked).map((p) => p.studentId);
        const preview = await previewRefundTwice(w.db, {
          orgId: w.org,
          sessionId: id,
          to: other,
          studentIds: people!.map((p) => p.studentId),
        });
        const made = await designate(w, id, picked, other);
        const twice = made.swap!.refundTwice;
        // 存檔前後同一份：畫面拿預覽挑「有勾的」，要等於真的換了之後的
        expect([...preview].filter((x) => picked.includes(x)).sort()).toEqual(
          twice.map((r) => r.studentId).sort(),
        );
        return { other, id, people: people!, picked, made, twice };
      };
      const waive = (w: World, sessionId: string, over: Record<string, unknown> = {}) =>
        w.insert('session_waivers', {
          org_id: w.org,
          enrollment_id: w.enrollment.hua,
          session_id: sessionId,
          source: 'class_cancel',
          amount: 375,
          decided_at: new Date(),
          ...over,
        });
      const asked = async (w: World, sessionId: string) =>
        (await undecidedSessions(w.db, { orgId: w.org, sessionIds: [sessionId] })).map(
          (u) => u.studentId,
        );
      const waivers = (w: World) =>
        w.q('select session_id, amount from session_waivers where org_id = $1 order by 1', [w.org]);

      it('名單照原本的；沒排到的人，換過去那堂仍在停課清單', () =>
        world(async (w) => {
          const { hua, ming } = w.student;
          const s = await swapped(w, [hua], [hua]);
          expect(s.picked).toEqual([hua]);
          expect(await asked(w, s.other)).toEqual([ming]);
          expect((await asked(w, w.cancelled)).sort()).toEqual([hua, ming].sort());
          expect(s.made.swap).toMatchObject({ fromDate: STOPPED, toDate: day(-12) });
          expect(s.twice).toEqual([]);
        }));

      it('換過去那堂選過「不退」：拿掉，只剩原本那堂在清單', () =>
        world(async (w) => {
          const { hua } = w.student;
          const s = await swapped(w, [hua], [hua], (other) =>
            waive(w, other, { amount: 0, keep_reason: '不補不退' }),
          );
          expect(await waivers(w)).toEqual([]);
          expect(await asked(w, s.other)).not.toContain(hua);
          expect(await asked(w, w.cancelled)).toContain(hua);
          expect(s.twice).toEqual([]);
        }));

      it('換過去那堂退過錢：有來、勾了沒來都要提醒；退的錢不動、原本那堂回清單', () =>
        world(async (w) => {
          const { hua, ming } = w.student;
          const s = await swapped(w, [hua, ming], [hua], async (other) => {
            await waive(w, other);
            await waive(w, other, { enrollment_id: w.enrollment.ming });
          });
          expect(s.picked.sort()).toEqual([hua, ming].sort());
          expect(s.twice).toEqual(
            expect.arrayContaining([
              { studentId: hua, name: '小華', refunded: true },
              { studentId: ming, name: '小明', refunded: true },
            ]),
          );
          expect(await waivers(w)).toEqual([
            { session_id: s.other, amount: 375 },
            { session_id: s.other, amount: 375 },
          ]);
          expect((await asked(w, w.cancelled)).sort()).toEqual([hua, ming].sort());
        }));

      it('上課前就對補課請假的不提醒：那堂不照收，兩堂都退是對的', () =>
        world(async (w) => {
          const { hua } = w.student;
          const s = await swapped(w, [hua], [], async (other) => {
            await waive(w, other);
            await w.insert('leave_requests', {
              org_id: w.org,
              student_id: hua,
              start_date: HELD,
              end_date: HELD,
              reason: '家裡有事',
              submitted_by: w.user,
              submitted_by_role: 'admin',
              created_at: `${day(-3)}T10:00:00+08:00`,
            });
          });
          expect(s.picked).toEqual([hua]);
          expect(await asked(w, w.cancelled)).toContain(hua);
          expect(s.twice).toEqual([]);
        }));

      it('開帳時因停權沒收的也要提醒，名單上有標；作廢的帳單不算', () =>
        world(async (w) => {
          const { hua, ming } = w.student;
          const bill = async (who: 'hua' | 'ming', sessionId: string) => {
            const [cls] = await w.q<{ campus_id: string }>(
              'select campus_id from classes where id = $1',
              [w.classId],
            );
            const invoice = await w.insert('invoices', {
              org_id: w.org,
              campus_id: cls!.campus_id,
              student_id: w.student[who],
            });
            await w.insert('invoice_items', {
              invoice_id: invoice,
              type: 'tuition',
              enrollment_id: w.enrollment[who],
              amount: 2625,
              period_month: `${day(-12).slice(0, 7)}-01`,
              suspended_session_ids: [sessionId],
            });
            return invoice;
          };
          const s = await swapped(w, [hua, ming], [hua, ming], async (other) => {
            await bill('hua', other);
            const voided = await bill('ming', other);
            await w.q("update invoices set voided_at = now(), void_reason = '開錯' where id = $1", [
              voided,
            ]);
          });
          expect(s.people.map((p) => [p.name, p.notes])).toEqual(
            expect.arrayContaining([
              ['小華', ['suspended_unbilled']],
              ['小明', []],
            ]),
          );
          expect(s.twice).toEqual([{ studentId: hua, name: '小華', refunded: false }]);
        }));

      it('換過去那堂是班級結束時沒收的：也要提醒，寫沒收過錢', () =>
        world(async (w) => {
          const { hua } = w.student;
          const s = await swapped(w, [hua], [hua], (other) =>
            waive(w, other, { source: 'class_end' }),
          );
          expect(s.picked).toEqual([hua]);
          expect(await asked(w, w.cancelled)).toContain(hua);
          expect(s.twice).toEqual([{ studentId: hua, name: '小華', refunded: false }]);
        }));

      it('班已經結束：名單上的人還勾得到，換過去那堂退過錢的照樣提醒', () =>
        world(async (w) => {
          const { hua, ming } = w.student;
          const s = await swapped(w, [hua, ming], [hua], async (other) => {
            await waive(w, other);
            await endClass(w);
          });
          expect(s.picked.sort()).toEqual([hua, ming].sort());
          expect((await asked(w, w.cancelled)).sort()).toEqual([hua, ming].sort());
          expect(s.twice).toEqual([{ studentId: hua, name: '小華', refunded: true }]);
        }));

      it('自己退班後又報名同一班：名單只列一次、用新的報名；停課那堂退班時就決定了，不回清單、不提醒', () =>
        world(async (w) => {
          const { hua } = w.student;
          let now = '';
          const s = await swapped(w, [hua], [hua], async (other) => {
            await waive(w, other);
            now = await rejoin(w);
          });
          expect(
            s.people.filter((p) => p.studentId === hua).map((p) => [p.enrollmentId, p.notes]),
          ).toEqual([[now, ['refunded']]]);
          expect(await asked(w, w.cancelled)).not.toContain(hua);
          expect(s.twice).toEqual([]);
        }));

      it('跟著班結束、班恢復後又報名同一班：兩筆報名只列一次、只提醒一次', () =>
        world(async (w) => {
          const { hua } = w.student;
          const s = await swapped(w, [hua], [hua], async (other) => {
            await waive(w, other);
            await endClass(w);
            await w.q('update class_end_runs set reopened_at = now() where class_id = $1', [
              w.classId,
            ]);
            await w.q('update classes set end_date = $2 where id = $1', [w.classId, day(30)]);
            await enrollAgain(w, today);
          });
          expect(s.people.filter((p) => p.studentId === hua).map((p) => p.notes)).toEqual([
            ['refunded'],
          ]);
          expect((await asked(w, w.cancelled)).filter((x) => x === hua)).toEqual([hua]);
          expect(s.twice).toEqual([{ studentId: hua, name: '小華', refunded: true }]);
        }));

      it('原本那堂退過錢：換了兩堂都不再問，只退過一堂，不用提醒', () =>
        world(async (w) => {
          const { hua } = w.student;
          const s = await swapped(w, [hua], [hua], () => waive(w, w.cancelled));
          expect(await asked(w, s.other)).not.toContain(hua);
          expect(await asked(w, w.cancelled)).not.toContain(hua);
          expect(await waivers(w)).toEqual([{ session_id: w.cancelled, amount: 375 }]);
          expect(s.twice).toEqual([]);
        }));

      it('兩堂都退過錢：原本那堂不會回停課清單，不用提醒', () =>
        world(async (w) => {
          const { hua } = w.student;
          const s = await swapped(w, [hua], [hua], async (other) => {
            await waive(w, other);
            await waive(w, w.cancelled);
          });
          expect(s.picked).toEqual([hua]);
          expect(await asked(w, w.cancelled)).not.toContain(hua);
          expect(s.twice).toEqual([]);
        }));

      it('買堂數的：剩餘堂數不變、出席還在；刷卡分校不在名單上的人也不會多扣', () =>
        world(async (w) => {
          const { hua } = w.student;
          const both = [w.enrollment.hua, w.enrollment.ming];
          await w.q(
            "update enrollments set billing_mode = 'session_pack' where id = any($1::uuid[])",
            [both],
          );
          const [campus] = await w.q<{ id: string }>(
            'update campuses set card_periods = $2 where org_id = $1 returning id',
            [w.org, cardPeriodsOf('daily_checkin')],
          );
          // 那天有人刷過卡，沒刷的才算缺席、扣堂
          await w.insert('daily_checkins', {
            org_id: w.org,
            campus_id: campus!.id,
            student_id: hua,
            checkin_date: HELD,
            checked_in_at: `${HELD}T17:50:00+08:00`,
            checked_in_by: w.user,
            source: 'scan',
          });
          for (const enrollment_id of both) {
            await w.insert('session_packs', {
              org_id: w.org,
              enrollment_id,
              purchased_count: 8,
              purchased_at: START,
            });
          }
          const read = async () => {
            const lefts = await packsLeft(w.db, { orgId: w.org, enrollmentIds: both, today });
            return both.map((e) => lefts.get(e));
          };
          let before: unknown;
          const s = await swapped(w, [hua], [hua], async () => {
            before = await read();
          });
          expect(before).toEqual([7, 8]);
          expect(await read()).toEqual(before);
          expect(
            await w.q(
              `select ar.status::text as s from attendance_records ar
                 join sessions x on x.event_id = ar.event_id where x.id = $1`,
              [s.id],
            ),
          ).toEqual([{ s: 'present' }]);
        }));

      it('只改名單、第一次指定：沒有換補，不提醒', () =>
        world(async (w) => {
          const id = await added(w, HELD, [w.student.hua], [w.student.ming, w.student.xin]);
          await refund(w, 'hua');
          const to = w.cancelled;
          const preview = () =>
            previewRefundTwice(w.db, {
              orgId: w.org,
              sessionId: id,
              to,
              studentIds: [w.student.hua],
            });
          expect((await preview()).size).toBe(0);
          expect((await designate(w, id, [w.student.hua])).swap).toBeNull();
          expect((await preview()).size).toBe(0);
          expect((await designate(w, id, [w.student.hua])).swap).toBeNull();
        }));
    });

    it('還沒上的：照加補課的預設，停課後才報名的不勾', () =>
      world(async (w) => {
        const id = await added(w, MAKEUP);
        await refund(w, 'ming');
        expect(await who(w, id, MAKEUP)).toEqual({
          小華: [true, false],
          小明: [false, false],
          小新: [false, false],
        });
      }));
  });

  describe('改補課名單', () => {
    /** 一堂補課（帶點名事件），名單先是 `list` */
    const makeupOn = async (w: World, date: string, list: string[]) => {
      const event = await w.insert('events', {
        org_id: w.org,
        event_type: 'session',
        title: '課',
        event_date: date,
        start_time: '18:00',
        end_time: '19:00',
      });
      const id = await w.session(date, {
        event_id: event,
        makeup_for_session_id: w.cancelled,
        attendee_ids: list,
      });
      const mark = (student: string, status: string) =>
        w.insert('attendance_records', {
          org_id: w.org,
          event_id: event,
          student_id: student,
          status,
          recorded_by_role: 'admin',
        });
      const records = () =>
        w.q<{ student_id: string; status: string }>(
          'select student_id, status::text as status from attendance_records where event_id = $1',
          [event],
        );
      return { id, mark, records };
    };
    const replace = (w: World, sessionId: string, attendeeIds: string[]) =>
      replaceAttendeesInTx(w.db, {
        orgId: w.org,
        sessionId,
        attendeeIds,
        userId: w.user,
        actorName: '行政',
      });
    const leave = (w: World, student: string, date: string) =>
      w.insert('leave_requests', {
        org_id: w.org,
        student_id: student,
        start_date: date,
        end_date: date,
        reason: '家裡有事',
        submitted_by: w.user,
        submitted_by_role: 'admin',
      });

    it('加進來的有請假就記上，拿掉的清掉請假與缺席；沒動到的人不變', () =>
      world(async (w) => {
        const { hua, ming, xin } = w.student;
        const m = await makeupOn(w, MAKEUP, [hua, ming]);
        await m.mark(hua, 'on_leave');
        await m.mark(ming, 'absent');
        await leave(w, xin, MAKEUP);
        await leave(w, ming, MAKEUP);
        const [people] = await makeupCandidates(w.db, {
          orgId: w.org,
          items: [
            {
              cancelledSessionId: w.cancelled,
              date: MAKEUP,
              startTime: '18:00',
              endTime: '19:00',
              sessionId: m.id,
            },
          ],
        });
        expect(people!.filter((p) => p.onLeave).map((p) => p.studentId)).toEqual([hua]);
        const made = await replace(w, m.id, [ming, xin]);
        expect([made.added, made.removed]).toEqual([[xin], [hua]]);
        expect(made.addedEnrollments).toEqual([w.enrollment.xin]);
        expect(made.removedEnrollments).toEqual([w.enrollment.hua]);
        const left = await m.records();
        expect(left).toHaveLength(2);
        expect(left).toContainEqual({ student_id: ming, status: 'absent' });
        expect(left).toContainEqual({ student_id: xin, status: 'on_leave' });
      }));

    it('拿掉的人那天沒別的課，還沒開帳的餐一起取消；有別的課、已開帳、今天的不動', () =>
      world(async (w) => {
        const { hua, ming } = w.student;
        const [cls] = await w.q<{ campus_id: string; course_id: string }>(
          'select campus_id, course_id from classes where id = $1',
          [w.classId],
        );
        const meal = (student: string, date: string, over: Record<string, unknown> = {}) =>
          w.insert('meal_records', {
            org_id: w.org,
            student_id: student,
            campus_id: cls!.campus_id,
            meal_date: date,
            ordered: true,
            unit_price: 80,
            ...over,
          });
        const ordered = async (id: string) =>
          (
            await w.q<{ ordered: boolean }>('select ordered from meal_records where id = $1', [id])
          )[0]!.ordered;

        const meals = async (sessionId: string, date: string) => {
          const [people] = await makeupCandidates(w.db, {
            orgId: w.org,
            items: [
              {
                cancelledSessionId: w.cancelled,
                date,
                startTime: '18:00',
                endTime: '19:00',
                sessionId,
              },
            ],
          });
          return Object.fromEntries(people!.map((p) => [p.name, p.meal]));
        };
        const future = await makeupOn(w, MAKEUP, [hua, ming]);
        const mine = await meal(hua, MAKEUP);
        const kept = await meal(ming, MAKEUP);
        expect(await meals(future.id, MAKEUP)).toEqual({
          小華: 'cancel',
          小明: 'cancel',
          小新: null,
        });
        const made = await replace(w, future.id, [ming]);
        expect([...made.cancelledMeals]).toEqual([[hua, [MAKEUP]]]);
        expect([await ordered(mine), await ordered(kept)]).toEqual([false, true]);

        // 那天別班還有課：小明不動
        const other = await w.insert('classes', { org_id: w.org, name: '別班', ...cls });
        await w.insert('enrollments', {
          org_id: w.org,
          class_id: other,
          student_id: ming,
          status: 'active',
          billing_mode: 'monthly',
          agreed_amount: 3000,
          effective_from: START,
        });
        await w.session(MAKEUP, { class_id: other, start_time: '10:00', end_time: '11:00' });
        expect((await meals(future.id, MAKEUP))['小明']).toBeNull();
        expect([...(await replace(w, future.id, [hua])).cancelledMeals]).toEqual([]);
        expect(await ordered(kept)).toBe(true);

        await w.q('update sessions set makeup_for_session_id = null where id = $1', [future.id]);
        const now = await makeupOn(w, today, [hua, ming]);
        const todays = await meal(hua, today);
        expect((await meals(now.id, today))['小華']).toBe('today');
        expect([...(await replace(w, now.id, [ming])).cancelledMeals]).toEqual([]);
        expect(await ordered(todays)).toBe(true);
      }));

    it('已經開帳的餐不動', () =>
      world(async (w) => {
        const { hua, ming } = w.student;
        const m = await makeupOn(w, MAKEUP, [hua, ming]);
        const [cls] = await w.q<{ campus_id: string }>(
          'select campus_id from classes where id = $1',
          [w.classId],
        );
        const invoice = await w.insert('invoices', {
          org_id: w.org,
          student_id: hua,
          campus_id: cls!.campus_id,
          issued_at: today,
          due_date: today,
          created_by: w.user,
        });
        const item = await w.insert('invoice_items', {
          invoice_id: invoice,
          type: 'meal',
          amount: 80,
        });
        const id = await w.insert('meal_records', {
          org_id: w.org,
          student_id: hua,
          campus_id: cls!.campus_id,
          meal_date: MAKEUP,
          ordered: true,
          unit_price: 80,
          invoice_item_id: item,
        });
        const [people] = await makeupCandidates(w.db, {
          orgId: w.org,
          items: [
            {
              cancelledSessionId: w.cancelled,
              date: MAKEUP,
              startTime: '18:00',
              endTime: '19:00',
              sessionId: m.id,
            },
          ],
        });
        expect(people!.find((p) => p.studentId === hua)!.meal).toBe('billed');
        expect([...(await replace(w, m.id, [ming])).cancelledMeals]).toEqual([]);
        expect(await w.q('select ordered from meal_records where id = $1', [id])).toEqual([
          { ordered: true },
        ]);
      }));

    it('上完了仍可加人，「不退」拿掉；已出席的不能拿掉、不能到 0 位', () =>
      world(async (w) => {
        const { hua, ming } = w.student;
        const m = await makeupOn(w, day(-2), [hua]);
        await m.mark(hua, 'present');
        await w.insert('session_waivers', {
          org_id: w.org,
          enrollment_id: w.enrollment.ming,
          session_id: w.cancelled,
          source: 'class_cancel',
          amount: 0,
          keep_reason: '不補不退',
          decided_at: new Date(),
        });
        expect(await codeOf(replace(w, m.id, [ming]))).toBe('ATTENDEE_ALREADY_CAME');
        expect(await codeOf(replace(w, m.id, []))).toBe('ATTENDEES_REQUIRED');
        expect((await replace(w, m.id, [hua, ming])).clearedKeeps).toEqual([
          { enrollmentId: w.enrollment.ming, sessionId: w.cancelled },
        ]);
      }));

    it('下課後才登記請假：拿掉以後回停課清單，堂數不扣', () =>
      world(async (w) => {
        const { hua, ming, xin } = w.student;
        await w.q("update enrollments set billing_mode = 'session_pack' where id = $1", [
          w.enrollment.xin,
        ]);
        await w.insert('session_packs', {
          org_id: w.org,
          enrollment_id: w.enrollment.xin,
          purchased_count: 8,
          purchased_at: START,
        });
        const left = async () =>
          (await packsLeft(w.db, { orgId: w.org, enrollmentIds: [w.enrollment.xin], today })).get(
            w.enrollment.xin,
          );
        const asked = async () =>
          (await undecidedSessions(w.db, { orgId: w.org, sessionIds: [w.cancelled] })).map(
            (u) => u.studentId,
          );
        const m = await makeupOn(w, day(-2), [hua, ming, xin]);
        await m.mark(hua, 'present');
        for (const late of [ming, xin]) {
          await leave(w, late, day(-2));
          await m.mark(late, 'on_leave');
        }
        expect(await asked()).not.toContain(ming);
        expect(await codeOf(replace(w, m.id, [hua]))).toBe('OK');
        expect(await asked()).toContain(ming);
        expect(await left()).toBe(8);
      }));

    it('班已經結束：結束前上完的補課仍可加人、拿掉沒來的人', () =>
      world(async (w) => {
        const { hua, ming, xin } = w.student;
        const m = await makeupOn(w, day(-2), [hua, ming]);
        await m.mark(hua, 'present');
        await endClass(w);
        const made = await replace(w, m.id, [hua, xin]);
        expect([made.added, made.removed]).toEqual([[xin], [ming]]);
        expect(await codeOf(replace(w, m.id, [xin]))).toBe('ATTENDEE_ALREADY_CAME');
      }));

    it('退班後又報名同一班：加進名單只算一位，舊報名的「不退」一起拿掉', () =>
      world(async (w) => {
        const { hua, ming } = w.student;
        await w.insert('session_waivers', {
          org_id: w.org,
          enrollment_id: w.enrollment.hua,
          session_id: w.cancelled,
          source: 'class_cancel',
          amount: 0,
          keep_reason: '不補不退',
          decided_at: new Date(),
        });
        await rejoin(w);
        const m = await makeupOn(w, MAKEUP, [ming]);
        const made = await replace(w, m.id, [hua, ming]);
        expect(made.added).toEqual([hua]);
        expect(made.clearedKeeps).toEqual([
          { enrollmentId: w.enrollment.hua, sessionId: w.cancelled },
        ]);
        expect(await w.q('select 1 from session_waivers where org_id = $1', [w.org])).toEqual([]);
      }));

    it('沒有名單的課、停課的、別人機構的不能改；解除連結後留著名單的可以改', () =>
      world(async (w) => {
        const { hua, ming, left } = w.student;
        const plain = await w.session(day(6));
        expect(await codeOf(replace(w, plain, [hua]))).toBe('NO_ATTENDEE_LIST');
        expect(await codeOf(replace(w, w.org, [hua]))).toBe('SESSION_NOT_FOUND');
        const m = await makeupOn(w, MAKEUP, [hua]);
        expect(await codeOf(replace(w, m.id, [left]))).toBe('ATTENDEE_NOT_ELIGIBLE');
        await w.q('update sessions set makeup_for_session_id = null where id = $1', [m.id]);
        expect(await codeOf(replace(w, m.id, [hua, ming]))).toBe('OK');
        await w.q("update sessions set status = 'cancelled' where id = $1", [m.id]);
        expect(await codeOf(replace(w, m.id, [hua]))).toBe('SESSION_CANCELLED');
      }));

    it.each(['退班', '停權'] as const)(
      '名單上的人後來%s：再改名單不算拿掉，請假紀錄與餐不動、名單留著他',
      (why) =>
        world(async (w) => {
          const { hua, ming, xin } = w.student;
          const m = await makeupOn(w, MAKEUP, [hua, ming]);
          await m.mark(ming, 'on_leave');
          const [cls] = await w.q<{ campus_id: string }>(
            'select campus_id from classes where id = $1',
            [w.classId],
          );
          const meal = await w.insert('meal_records', {
            org_id: w.org,
            student_id: ming,
            campus_id: cls!.campus_id,
            meal_date: MAKEUP,
            ordered: true,
            unit_price: 80,
          });
          if (why === '退班') {
            await w.q(
              "update enrollments set status = 'withdrawal', effective_to = $2 where id = $1",
              [w.enrollment.ming, today],
            );
          } else {
            await w.q("update enrollments set status = 'suspended' where id = $1", [
              w.enrollment.ming,
            ]);
          }
          const made = await replace(w, m.id, [hua, xin]);
          expect([made.added, made.removed, made.removedEnrollments]).toEqual([[xin], [], []]);
          expect([...made.cancelledMeals]).toEqual([]);
          expect(await w.q('select ordered from meal_records where id = $1', [meal])).toEqual([
            { ordered: true },
          ]);
          expect(await m.records()).toEqual([{ student_id: ming, status: 'on_leave' }]);
          const [row] = await w.q<{ a: string[] }>(
            'select attendee_ids as a from sessions where id = $1',
            [m.id],
          );
          expect(new Set(row!.a)).toEqual(new Set([hua, xin, ming]));
        }),
    );

    it('指定時沒勾的人，那天的餐也一起取消', () =>
      world(async (w) => {
        const { hua, ming } = w.student;
        const id = await w.session(MAKEUP);
        await w.insert('schedule_changes', {
          org_id: w.org,
          session_id: id,
          change_type: 'creation',
        });
        const [cls] = await w.q<{ campus_id: string }>(
          'select campus_id from classes where id = $1',
          [w.classId],
        );
        await w.insert('meal_records', {
          org_id: w.org,
          student_id: ming,
          campus_id: cls!.campus_id,
          meal_date: MAKEUP,
          ordered: true,
          unit_price: 80,
        });
        const made = await designateMakeupInTx(w.db, {
          orgId: w.org,
          sessionId: id,
          cancelledSessionId: w.cancelled,
          attendeeIds: [hua],
          userId: w.user,
          actorName: null,
        });
        expect([...made.cancelledMeals]).toEqual([[ming, [MAKEUP]]]);
      }));
  });

  it('補課上課前就請假不扣堂；上課後才補的、一般課的照班級設定扣', () =>
    world(async (w) => {
      const { hua } = w.student;
      await w.q('update classes set leave_deducts_session = true where id = $1', [w.classId]);
      await w.insert('session_packs', {
        org_id: w.org,
        enrollment_id: w.enrollment.hua,
        purchased_count: 10,
        purchased_at: START,
      });
      const onLeave = async (date: string, over: Record<string, unknown>, status = 'on_leave') => {
        const event = await w.insert('events', {
          org_id: w.org,
          event_type: 'session',
          title: '課',
          event_date: date,
          start_time: '18:00',
          end_time: '19:00',
        });
        await w.session(date, { event_id: event, ...over });
        await w.insert('attendance_records', {
          org_id: w.org,
          event_id: event,
          student_id: hua,
          status,
          recorded_by_role: 'admin',
        });
      };
      const leaveAt = (date: string, createdAt: string) =>
        w.insert('leave_requests', {
          org_id: w.org,
          student_id: hua,
          start_date: date,
          end_date: date,
          reason: '家裡有事',
          submitted_by: w.user,
          submitted_by_role: 'admin',
          created_at: createdAt,
        });
      const left = async () =>
        (await packsLeft(w.db, { orgId: w.org, enrollmentIds: [w.enrollment.hua], today })).get(
          w.enrollment.hua,
        );
      /** 每堂補課各補一堂停課 */
      const makeup = async (n: number) => ({
        attendee_ids: [hua],
        makeup_for_session_id: await w.session(day(-20 - n), { status: 'cancelled' }),
      });
      // 出勤只有缺席、沒有任何請假列：補課上課前就請了的不扣，沒請假的照扣
      await onLeave(day(-5), await makeup(1), 'absent');
      expect(await left()).toBe(9);
      await leaveAt(day(-5), `${day(-6)}T10:00:00+08:00`);
      expect(await left()).toBe(10);
      // 上課前一刻請的：不扣
      await onLeave(day(-4), await makeup(2));
      await leaveAt(day(-4), `${day(-4)}T17:59:00+08:00`);
      expect(await left()).toBe(10);
      // 上課那一刻起才請的：扣
      await onLeave(day(-3), await makeup(3));
      await leaveAt(day(-3), `${day(-3)}T18:00:00+08:00`);
      expect(await left()).toBe(9);
      // 一般課提早請的：照班級設定扣
      await onLeave(day(-2), {});
      await leaveAt(day(-2), `${day(-4)}T10:00:00+08:00`);
      expect(await left()).toBe(8);
      // 有來的照扣
      await onLeave(day(-6), await makeup(4), 'present');
      await leaveAt(day(-6), `${day(-7)}T10:00:00+08:00`);
      expect(await left()).toBe(7);
      // 拿掉的是缺席那筆、不是別堂的請假：請假不扣的班只剩有來的那堂扣
      await w.q('update classes set leave_deducts_session = false where id = $1', [w.classId]);
      expect(await left()).toBe(9);
    }));

  describe('排到補課、上課前就請假', () => {
    const leaveOf = (w: World, student: string, date: string, createdAt: string) =>
      w.insert('leave_requests', {
        org_id: w.org,
        student_id: student,
        start_date: date,
        end_date: date,
        reason: '家裡有事',
        submitted_by: w.user,
        submitted_by_role: 'admin',
        created_at: createdAt,
      });
    const asked = async (w: World) =>
      (await undecidedSessions(w.db, { orgId: w.org, sessionIds: [w.cancelled] })).map((u) => [
        u.studentId,
        u.makeupSessionId,
      ]);
    const keep = (w: World, enrollmentId: string) =>
      saveDecisionsInTx(w.db, {
        orgId: w.org,
        userId: w.user,
        userName: '行政',
        reason: '家長同意照收',
        today,
        choice: 'keep',
        rows: [{ enrollmentId, sessionIds: [w.cancelled] }],
      });
    const HOUR = 3_600_000;
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();

    it('回到停課名單；決定不退就不再問，之後另外請的再問一次；刪掉假單、人有來就不問', () =>
      world(async (w) => {
        const { hua, ming } = w.student;
        const event = await w.insert('events', {
          org_id: w.org,
          event_type: 'session',
          title: '課',
          event_date: MAKEUP,
          start_time: '18:00',
          end_time: '19:00',
        });
        const makeup = await w.session(MAKEUP, {
          makeup_for_session_id: w.cancelled,
          attendee_ids: [hua, ming],
          event_id: event,
        });
        expect(await asked(w)).toEqual([]);
        await leaveOf(w, hua, MAKEUP, at(-3 * HOUR));
        expect(await asked(w)).toEqual([[hua, makeup]]);

        await keep(w, w.enrollment.hua);
        await w.q('update session_waivers set decided_at = $2 where session_id = $1', [
          w.cancelled,
          at(-2 * HOUR),
        ]);
        expect(await asked(w)).toEqual([]);
        await w.q('delete from leave_requests where org_id = $1', [w.org]);
        expect(await asked(w)).toEqual([]);
        await leaveOf(w, hua, MAKEUP, at(-HOUR));
        expect(await asked(w)).toEqual([[hua, makeup]]);
        // 再決定一次：舊的那列換成新的
        await keep(w, w.enrollment.hua);
        expect(
          await w.q('select enrollment_id as e from session_waivers where session_id = $1', [
            w.cancelled,
          ]),
        ).toEqual([{ e: w.enrollment.hua }]);
        // 舊的那列拿掉也留稽核（#3624）：系統句、原本的原因
        expect(
          await w.q<{ details: Record<string, unknown> }>(
            `select details from audit_logs
              where org_id = $1 and action = 'cancelled_unmade_keep_undo'`,
            [w.org],
          ),
        ).toEqual([
          {
            details: expect.objectContaining({
              sessionIds: [w.cancelled],
              note: '補課請假，重新決定',
              keepReason: '家長同意照收',
              decidedBy: w.user,
            }),
          },
        ]);
        expect(await asked(w)).toEqual([]);

        await leaveOf(w, ming, MAKEUP, at(-HOUR));
        expect(await asked(w)).toEqual([[ming, makeup]]);
        await w.insert('attendance_records', {
          org_id: w.org,
          event_id: event,
          student_id: ming,
          status: 'present',
          recorded_by_role: 'admin',
        });
        expect(await asked(w)).toEqual([]);
      }));

    it('上課後才請的不問；退過錢的不再問', () =>
      world(async (w) => {
        const { hua, ming } = w.student;
        const date = day(-2);
        const makeup = await w.session(date, {
          makeup_for_session_id: w.cancelled,
          attendee_ids: [hua, ming],
        });
        await leaveOf(w, hua, date, `${date}T18:00:00+08:00`);
        expect(await asked(w)).toEqual([]);
        await leaveOf(w, ming, date, `${date}T17:59:00+08:00`);
        expect(await asked(w)).toEqual([[ming, makeup]]);
        await w.insert('session_waivers', {
          org_id: w.org,
          enrollment_id: w.enrollment.ming,
          session_id: w.cancelled,
          source: 'class_cancel',
          amount: 750,
          decided_at: `${day(-5)}T10:00:00+08:00`,
        });
        expect(await asked(w)).toEqual([]);
      }));

    it('補課又停課：排進補課時拿掉的「不退」不會回來，重新問；沒排到、決定過的照舊', () =>
      world(async (w) => {
        const { hua, ming } = w.student;
        const people = async () => (await asked(w)).map(([id]) => id).sort();
        expect(await people()).toEqual([hua, ming].sort());
        await keep(w, w.enrollment.hua);
        await keep(w, w.enrollment.ming);
        expect(await people()).toEqual([]);
        const { sessionId } = await w.create({ attendeeIds: [hua] });
        expect(await people()).toEqual([]);
        await w.q("update sessions set status = 'cancelled' where id = $1", [sessionId]);
        // 對停掉的那堂請過假也一樣：是補課停了，不是他請假
        await leaveOf(w, hua, MAKEUP, at(-HOUR));
        expect(await asked(w)).toEqual([[hua, null]]);
      }));

    it('期中退班：上課前請假的那堂不算有上；沒請假、上課後才請的照算', () =>
      world(async (w) => {
        const [cls] = await w.q<{ campus_id: string; course_id: string }>(
          'select campus_id, course_id from classes where id = $1',
          [w.classId],
        );
        const classId = await w.insert('classes', { org_id: w.org, name: '十月班', ...cls });
        const enrollmentId = await w.insert('enrollments', {
          org_id: w.org,
          class_id: classId,
          student_id: w.student.hua,
          status: 'active',
          billing_mode: 'monthly',
          agreed_amount: 3000,
          effective_from: '2026-10-01',
          created_at: '2026-10-01T00:00:00+08:00',
        });
        const invoice = await w.insert('invoices', {
          org_id: w.org,
          student_id: w.student.hua,
          campus_id: cls!.campus_id,
          issued_at: '2026-10-01',
          due_date: '2026-10-10',
          created_by: w.user,
          created_at: '2026-10-01T09:00:00+08:00',
        });
        await w.insert('invoice_items', {
          invoice_id: invoice,
          enrollment_id: enrollmentId,
          type: 'tuition',
          amount: 3000,
          period_month: '2026-10-01',
        });
        const add = (date: string, over: Record<string, unknown> = {}) =>
          w.session(date, { class_id: classId, ...over });
        await add('2026-10-06');
        const stopped = await add('2026-10-13', { status: 'cancelled' });
        await add('2026-10-20');
        await add('2026-10-27');
        await add('2026-10-18', {
          makeup_for_session_id: stopped,
          attendee_ids: [w.student.hua],
        });
        const usage = async () => {
          const res = await planSettlement(w.db, {
            orgId: w.org,
            enrollmentId,
            today: '2026-10-20',
            now: '23:00',
            lastDay: '2026-10-20',
          });
          if (!res.ok) throw new Error(res.reason);
          return res.plan.invoices.map((i) => [i.usage.used, i.usage.total]);
        };
        expect(await usage()).toEqual([[3, 4]]);
        const late = await leaveOf(w, w.student.hua, '2026-10-18', '2026-10-19T10:00:00+08:00');
        expect(await usage()).toEqual([[3, 4]]);
        await w.q('delete from leave_requests where id = $1', [late]);
        await leaveOf(w, w.student.hua, '2026-10-18', '2026-10-15T10:00:00+08:00');
        expect(await usage()).toEqual([[2, 4]]);
      }));
  });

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
