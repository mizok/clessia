import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { printCards, reissueCard, revokeCard } from '../lib/checkin-cards';

/**
 * #1100 #42：到班卡的 SQL 對**真的** Postgres 跑 —— org／分校範圍、交易、
 * 「一位學生只有一張有效卡」（部分唯一索引）、卡片 org＝學生 org。替身驗不出這些。
 *
 * 自己建兩個 org 的資料、測完逐張刪掉（見 afterAll），不碰 seed。
 */

const DB = process.env['DATABASE_URL'];
if (!DB && process.env['CONTRACT_REQUIRED']) {
  throw new Error('[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL');
}
const run = DB ? describe : describe.skip;

run('到班卡對真 Postgres（#1100 #42）', () => {
  const pool = new Pool({ connectionString: DB });
  const orgs: string[] = [];

  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, params)).rows;
  const one = async (sql: string, params: unknown[]) =>
    (await q<{ id: string }>(`${sql} RETURNING id`, params))[0]!.id;

  /** 一個 org、一個分校、一個班；`student()` 建一位報名這班的學生 */
  async function org() {
    const orgId = await one(`INSERT INTO organizations (name) VALUES ($1)`, [
      `c42-${randomUUID()}`,
    ]);
    orgs.push(orgId);
    const campusId = await one(`INSERT INTO campuses (org_id, name) VALUES ($1, 'x')`, [orgId]);
    const subjectId = await one(`INSERT INTO subjects (org_id, name) VALUES ($1, 'x')`, [orgId]);
    const klass = async (campus: string) => {
      const courseId = await one(
        `INSERT INTO courses (org_id, campus_id, subject_id, name) VALUES ($1, $2, $3, 'x')`,
        [orgId, campus, subjectId],
      );
      return one(
        `INSERT INTO classes (org_id, campus_id, course_id, name) VALUES ($1, $2, $3, 'x')`,
        [orgId, campus, courseId],
      );
    };
    const classId = await klass(campusId);
    const enroll = (studentId: string, cls: string, status = 'active') =>
      q(`INSERT INTO enrollments (org_id, class_id, student_id, status) VALUES ($1, $2, $3, $4)`, [
        orgId,
        cls,
        studentId,
        status,
      ]);
    /** 隨堂點名的分校一間、一個班（#3241） */
    const perSessionClass = async () =>
      klass(
        await one(
          `INSERT INTO campuses (org_id, name, attendance_mode) VALUES ($1, 'y', 'per_session')`,
          [orgId],
        ),
      );
    const student = async (name = 'x', cls: string | null = classId) => {
      const id = await one(`INSERT INTO students (org_id, name, grade) VALUES ($1, $2, 'J1')`, [
        orgId,
        name,
      ]);
      if (cls) await enroll(id, cls);
      return id;
    };
    // userId 是 ba_user 的 FK；契約不建使用者（c2），所以用 null 不行 —— 借 seed 裡任一個
    const [user] = await q<{ id: string }>(
      `SELECT id FROM ba_user WHERE email LIKE '%@demo.clessia.app' ORDER BY email LIMIT 1`,
    );
    const actor = { orgId, userId: user!.id, scope: null as readonly string[] | null };
    return { orgId, campusId, classId, student, enroll, perSessionClass, actor };
  }
  const cardsOf = (studentId: string) =>
    q<{ org_id: string; code: string; revoked_at: Date | null; revoke_reason: string | null }>(
      `SELECT org_id, code, revoked_at, revoke_reason FROM checkin_cards
        WHERE student_id = $1 ORDER BY issued_at`,
      [studentId],
    );

  afterAll(async () => {
    // 子表先刪（students／classes 的 org FK 不是 CASCADE）
    for (const table of [
      'trial_requests',
      'checkin_cards',
      'enrollments',
      'students',
      'classes',
      'courses',
      'subjects',
      'campuses',
    ]) {
      await q(`DELETE FROM ${table} WHERE org_id = ANY($1::uuid[])`, [orgs]);
    }
    await q(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [orgs]);
    await pool.end();
  });

  it('第一次印＝開卡（org 用學生的 org）；再印＝同一張，不換碼', async () => {
    const a = await org();
    const s = await a.student();
    const first = await printCards(pool, a.actor, [s], true);
    const again = await printCards(pool, a.actor, [s], false);

    expect(first).toMatchObject({ ok: true, cards: [{ studentId: s, issued: true }] });
    expect(again).toMatchObject({ ok: true, cards: [{ issued: false }] });
    const [card] = await cardsOf(s);
    expect(first.ok && first.cards[0]!.code).toBe(card!.code);
    expect(again.ok && again.cards[0]!.code).toBe(card!.code);
    expect(card!.org_id).toBe(a.orgId);
  });

  it('不能新開卡：批次裡「停用沒卡」不算需要新開，略過他、照印在學有卡的（#2706）', async () => {
    const a = await org();
    const [live, goneNoCard] = [await a.student(), await a.student('停用沒卡')];
    await printCards(pool, a.actor, [live], true);
    await q(`UPDATE students SET is_active = false WHERE id = $1`, [goneNoCard]);

    const out = await printCards(pool, a.actor, [goneNoCard, live], false);
    expect(out).toMatchObject({ ok: true });
    expect(out.ok && out.skipped.map((x) => x.studentId)).toEqual([goneNoCard]);
    expect(out.ok && out.cards.map((c) => c.studentId)).toEqual([live]);
    expect(await cardsOf(goneNoCard)).toHaveLength(0);
  });

  it('不能新開而有人沒卡：整批不動（有卡的那位也不算印過）', async () => {
    const a = await org();
    const [has, none] = [await a.student(), await a.student()];
    await printCards(pool, a.actor, [has], true);

    const out = await printCards(pool, a.actor, [has, none], false);
    expect(out).toEqual({ ok: false, reason: 'NEEDS_ISSUE', studentIds: [none] });
    expect(await cardsOf(none)).toHaveLength(0);
  });

  it('純隨堂學生（#3241）：印卡與補發都擋、不開卡；作廢照常；混校、退掉日到班那班的各照在籍判', async () => {
    const a = await org();
    const perSession = await a.perSessionClass();
    const only = await a.student('純隨堂', perSession);
    const mixed = await a.student('混校', perSession);
    await a.enroll(mixed, a.classId);
    const leftDaily = await a.student('退掉日到班', perSession);
    await a.enroll(leftDaily, a.classId, 'withdrawal');
    const pending = await a.student('日到班待繳費', perSession);
    await a.enroll(pending, a.classId, 'pending_payment');
    const none = await a.student('沒報名', null);

    const blocked = { ok: false, reason: 'BLOCKED', code: 'PER_SESSION_ONLY' };
    expect(await printCards(pool, a.actor, [only], true)).toMatchObject(blocked);
    expect(await reissueCard(pool, a.actor, only, 'x')).toEqual(blocked);
    expect(await cardsOf(only)).toHaveLength(0);

    const all = [only, mixed, leftDaily, pending, none];
    const out = await printCards(pool, a.actor, all, true);
    expect(out.ok && out.cards.map((c) => c.studentId)).toEqual([mixed, pending, none]);
    expect(out.ok && out.skipped.map((s) => [s.studentId, s.reason]).sort()).toEqual(
      [
        [only, 'PER_SESSION_ONLY'],
        [leftDaily, 'PER_SESSION_ONLY'],
      ].sort(),
    );
    // 沒有新開權限：略過的人不算「需要新開」
    expect(await printCards(pool, a.actor, [only, mixed], false)).toMatchObject({ ok: true });

    // 範圍只含隨堂那校的主任：混校學生在另一校要刷卡，照樣印得出來
    const [{ campus_id }] = (await q<{ campus_id: string }>(
      'SELECT campus_id FROM classes WHERE id = $1',
      [perSession],
    )) as [{ campus_id: string }];
    const scoped = { ...a.actor, scope: [campus_id] };
    expect(await printCards(pool, scoped, [mixed], false)).toMatchObject({ ok: true });

    // 發過卡後分校改成隨堂：卡要收得回來
    await q(`UPDATE campuses SET attendance_mode = 'per_session' WHERE id = $1`, [a.campusId]);
    expect(await printCards(pool, a.actor, [mixed], true)).toMatchObject(blocked);
    expect(await revokeCard(pool, a.actor, mixed, '收回')).toMatchObject({ ok: true });
  });

  it('只有試聽、沒有報名（#3230）：印卡與補發都擋；還沒排定的、報了名的、退過班的照常', async () => {
    const a = await org();
    const trial = async (name: string, status: string, cls: string | null = null) => {
      const id = await a.student(name, cls);
      await q(
        `INSERT INTO trial_requests (org_id, student_id, course_id, class_id, status, requested_by)
         SELECT $1, $2, course_id, id, $3::trial_request_status, $4 FROM classes WHERE id = $5`,
        [a.orgId, id, status, a.actor.userId, a.classId],
      );
      return id;
    };
    const scheduled = await trial('已排定', 'scheduled');
    const completed = await trial('試聽完', 'completed');
    const pending = await trial('還沒排', 'pending');
    const cancelled = await trial('取消了', 'cancelled');
    const enrolled = await trial('報了名', 'completed', a.classId);
    const left = await trial('退過班', 'scheduled');
    await a.enroll(left, a.classId, 'withdrawal');

    const blocked = { ok: false, reason: 'BLOCKED', code: 'TRIAL_ONLY' };
    expect(await printCards(pool, a.actor, [scheduled], true)).toMatchObject(blocked);
    expect(await reissueCard(pool, a.actor, scheduled, 'x')).toEqual(blocked);
    const all = [scheduled, completed, pending, cancelled, enrolled, left];
    const out = await printCards(pool, a.actor, all, true);
    expect(out.ok && out.cards.map((c) => c.studentId)).toEqual([
      pending,
      cancelled,
      enrolled,
      left,
    ]);
    expect(out.ok && out.skipped.map((s) => s.reason)).toEqual(['TRIAL_ONLY', 'TRIAL_ONLY']);
    expect(await cardsOf(scheduled)).toHaveLength(0);

    // 報名後恢復可發
    await a.enroll(scheduled, a.classId, 'pending_payment');
    expect(await printCards(pool, a.actor, [scheduled], true)).toMatchObject({ ok: true });
  });

  it('整批都略過、停用的排在純隨堂前面：回不用到班卡那個原因（#3241）', async () => {
    const a = await org();
    const perSession = await a.perSessionClass();
    // 學生依 id 上鎖、排序：停用的固定取 id 小的，「取第一個原因」的寫法才一定會錯
    const [gone, only] = [
      await a.student('x', perSession),
      await a.student('x', perSession),
    ].sort() as [string, string];
    await q(`UPDATE students SET is_active = false WHERE id = $1`, [gone]);

    const out = await printCards(pool, a.actor, [gone, only], true);
    expect(out).toEqual({
      ok: false,
      reason: 'BLOCKED',
      code: 'PER_SESSION_ONLY',
      studentIds: [gone, only],
    });
  });

  it('別 org 的學生：整批 404，誰都沒開卡（卡片 org＝學生 org）', async () => {
    const [a, b] = [await org(), await org()];
    const mine = await a.student();
    const theirs = await b.student();

    expect(await printCards(pool, a.actor, [mine, theirs], true)).toEqual({
      ok: false,
      reason: 'NOT_FOUND',
    });
    expect(await reissueCard(pool, a.actor, theirs, 'x')).toEqual({
      ok: false,
      reason: 'NOT_FOUND',
    });
    expect(await cardsOf(mine)).toHaveLength(0);
    expect(await cardsOf(theirs)).toHaveLength(0);
  });

  it('分校範圍外：跟不存在一樣 404；範圍內照常', async () => {
    const a = await org();
    const s = await a.student();
    const outside = { ...a.actor, scope: [randomUUID()] };
    const inside = { ...a.actor, scope: [a.campusId] };

    expect(await printCards(pool, outside, [s], true)).toMatchObject({ ok: false });
    expect(await revokeCard(pool, outside, s, 'x')).toEqual({ ok: false, reason: 'NOT_FOUND' });
    expect(await printCards(pool, inside, [s], true)).toMatchObject({ ok: true });
  });

  it('補發：舊卡作廢（記理由）＋新卡有效，同一位學生只剩一張有效卡', async () => {
    const a = await org();
    const s = await a.student();
    const printed = await printCards(pool, a.actor, [s], true);
    const out = await reissueCard(pool, a.actor, s, '遺失');

    expect(out).toMatchObject({ ok: true, revokedCode: printed.ok && printed.cards[0]!.code });
    const cards = await cardsOf(s);
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({ revoke_reason: '遺失' });
    expect(cards[0]!.revoked_at).not.toBeNull();
    expect(cards[1]).toMatchObject({ revoked_at: null, code: out.ok && out.code });
  });

  it('停用學生（#2706）：批次略過他們照印其他人；全是停用才失敗；補發擋、作廢仍可', async () => {
    const a = await org();
    const live = await a.student('在學');
    const gone = await a.student('停用');
    await printCards(pool, a.actor, [gone], true); // 停用前先有一張卡
    // 停用而且從沒有過卡：批次不能替他開新卡（開了就是替停用學生發有效憑證）
    const goneNoCard = await a.student('停用沒卡');
    await q(`UPDATE students SET is_active = false WHERE id = ANY($1::uuid[])`, [
      [gone, goneNoCard],
    ]);

    const batch = await printCards(pool, a.actor, [gone, goneNoCard, live], true);
    expect(batch).toMatchObject({ ok: true });
    expect(batch.ok && batch.skipped.map((x) => x.studentId).sort()).toEqual(
      [gone, goneNoCard].sort(),
    );
    expect(batch.ok && batch.cards.map((c) => c.studentId)).toEqual([live]);
    expect(await cardsOf(goneNoCard)).toHaveLength(0);
    expect((await cardsOf(gone)).filter((c) => !c.revoked_at)).toHaveLength(1); // 原本那張沒被動

    expect(await printCards(pool, a.actor, [gone], true)).toMatchObject({
      ok: false,
      reason: 'BLOCKED',
      code: 'STUDENT_INACTIVE',
    });
    expect(await reissueCard(pool, a.actor, gone, '遺失')).toMatchObject({
      ok: false,
      reason: 'BLOCKED',
      code: 'STUDENT_INACTIVE',
    });
    expect((await cardsOf(gone)).filter((c) => !c.revoked_at)).toHaveLength(1);
    expect(await revokeCard(pool, a.actor, gone, '退班')).toMatchObject({ ok: true });
  });

  it('並行補發：只留一張有效卡（學生列鎖＋部分唯一索引）', async () => {
    const a = await org();
    const s = await a.student();
    await printCards(pool, a.actor, [s], true);

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => reissueCard(pool, a.actor, s, '並行')),
    );
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    const active = (await cardsOf(s)).filter((k) => k.revoked_at === null);
    expect(active).toHaveLength(1);
  });

  it('作廢：沒有有效卡回 NO_ACTIVE_CARD；作廢後再印＝開新卡', async () => {
    const a = await org();
    const s = await a.student();
    expect(await revokeCard(pool, a.actor, s, 'x')).toEqual({
      ok: false,
      reason: 'NO_ACTIVE_CARD',
    });
    await printCards(pool, a.actor, [s], true);
    expect(await revokeCard(pool, a.actor, s, '退班')).toMatchObject({ ok: true });
    expect(await printCards(pool, a.actor, [s], false)).toMatchObject({
      ok: false,
      reason: 'NEEDS_ISSUE',
    });
  });
});
