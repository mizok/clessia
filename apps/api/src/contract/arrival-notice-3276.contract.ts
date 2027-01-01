import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { withTx } from '../lib/pg-tx';
import { writeArrivalCancels, writeArrivalNotices, type ArrivalCard } from '../lib/notify-arrival';
import { pushNotifications } from '../lib/push-run';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { toB64u } from '../lib/web-push';
import {
  BORROW_SEED_ADMIN,
  SEED_ADMIN_USER,
  SEED_PARENT_USER,
  SEED_STAFF_USER,
} from '../test-utils/seed-borrow';

/**
 * #3276 到班通知對真 Postgres：收件人、分校模式、去重鍵帶「第幾次」、更正、直送推播。
 *
 * 自己建一個 org（日到班分校、隨堂分校、學生、兩位家長列，其中一位跟學生有關係）；家長帳號借 seed（c2）。
 * 10 秒等待在路由那層（`queueArrivalNotice`），這裡直接叫寫入：「10 秒內復原」＝寫入時卡已經不在。
 * 送出用替身，不打任何推播服務。
 */

const DB = process.env['DATABASE_URL'];
if (!DB && process.env['CONTRACT_REQUIRED']) {
  throw new Error('[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL');
}
const run = DB ? describe : describe.skip;

const P256DH =
  'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
const AUTH = 'BTBZMqHH6r4Tts7J_aSIgg';

run('到班通知對真 Postgres（#3276）', () => {
  const pool = new Pool({ connectionString: DB });
  const today = getCurrentTaipeiDateString();
  let orgId = '';
  let daily = ''; // 日到班分校
  let perSession = ''; // 隨堂點名分校
  let studentId = '';
  let mom = '';
  let stranger = '';
  let admin = ''; // seed 的管理員帳號（行政代刷）
  let teacher = ''; // seed 裡只有 teacher、沒有 admin 角色的帳號（老師「他到了」）
  let noParentRole = ''; // 有帳號、但沒有 parent 角色（#3285 關掉家長身分的人）
  let vapid = { publicKey: '', privateKey: '' };
  const sent: string[] = [];
  const orgs: string[] = [];

  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, params)).rows;
  const one = async (sql: string, params: unknown[]) =>
    (await q<{ id: string }>(`${sql} RETURNING id`, params))[0]!.id;

  const card = async (
    campusId: string | null,
    date = today,
    manual?: { by: string },
  ): Promise<ArrivalCard> => {
    const id = await one(
      `INSERT INTO daily_checkins (org_id, student_id, checkin_date, campus_id, checked_in_at, checked_in_by, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        orgId,
        studentId,
        date,
        campusId,
        `${date}T07:05:00Z`,
        manual?.by ?? null,
        manual ? 'manual' : 'scan',
      ],
    );
    return { orgId, id, studentId, campusId, checkinDate: date };
  };
  const removeCard = (c: ArrivalCard) => q('DELETE FROM daily_checkins WHERE id = $1', [c.id]);
  /** 固定中午：夜間不送（#3399），照真的時鐘跑的話晚上會紅 */
  const arrive = async (c: ArrivalCard, time = '12:00') => {
    const ids = await withTx(pool, (db) => writeArrivalNotices(db, c, today));
    await pushNotifications(pool, ids, {
      vapid,
      subject: 'mailto:contract@example.invalid',
      send: async (url) => {
        sent.push(url);
        return { status: 201 };
      },
      now: new Date(`${today}T${time}:00+08:00`),
    });
    return ids;
  };
  const cancel = (c: ArrivalCard) => withTx(pool, (db) => writeArrivalCancels(db, c, today));
  const rows = () =>
    q<{
      user_id: string;
      dedupe_key: string;
      payload: { title: string; body: string; url: string; topic: string };
      push_status: string;
    }>(
      `SELECT user_id, dedupe_key, payload, push_status FROM notifications
       WHERE org_id = $1 ORDER BY created_at, dedupe_key`,
      [orgId],
    );
  const k = (campusId: string) => `${today}:${campusId}:${studentId}`;

  beforeAll(async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
    ])) as CryptoKeyPair;
    vapid = {
      publicKey: toB64u(
        new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer),
      ),
      privateKey: ((await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey).d!,
    };
    const users = await q<{ user_id: string }>(
      `SELECT DISTINCT ur.user_id FROM user_roles ur JOIN ba_user u ON u.id = ur.user_id
       WHERE ur.role = 'parent' AND ur.${SEED_PARENT_USER} ORDER BY ur.user_id LIMIT 2`,
    );
    expect(users).toHaveLength(2);
    [mom, stranger] = users.map((u) => u.user_id) as [string, string];
    admin = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    teacher = (
      await q<{ user_id: string }>(
        `SELECT t.user_id FROM user_roles t WHERE t.role = 'teacher' AND t.${SEED_STAFF_USER}
           AND NOT EXISTS (SELECT 1 FROM user_roles a WHERE a.user_id = t.user_id AND a.role = 'admin')
         ORDER BY t.user_id LIMIT 1`,
      )
    )[0]!.user_id;
    noParentRole = (
      await q<{ id: string }>(
        `SELECT u.user_id AS id FROM user_roles u
         WHERE u.${SEED_ADMIN_USER}
           AND NOT EXISTS (SELECT 1 FROM user_roles p WHERE p.user_id = u.user_id AND p.role = 'parent')
         ORDER BY u.user_id LIMIT 1`,
      )
    )[0]!.id;
  });

  beforeEach(async () => {
    sent.length = 0;
    orgId = await one(`INSERT INTO organizations (name) VALUES ($1)`, [`c3276-${randomUUID()}`]);
    orgs.push(orgId);
    daily = await one(
      `INSERT INTO campuses (org_id, name, card_periods) VALUES ($1, '晨曦本校', '{(2000-01-01 00:00+08,)}')`,
      [orgId],
    );
    perSession = await one(
      `INSERT INTO campuses (org_id, name, card_periods) VALUES ($1, '二校', '{}')`,
      [orgId],
    );
    studentId = await one(
      `INSERT INTO students (org_id, name, grade) VALUES ($1, '王小明', 'J1')`,
      [orgId],
    );
    for (const userId of [mom, stranger]) {
      const parentId = await one(
        `INSERT INTO parents (org_id, name, user_id, status) VALUES ($1, 'x', $2, 'active')`,
        [orgId, userId],
      );
      if (userId === mom) {
        await q(`INSERT INTO parent_student_relations (parent_id, student_id) VALUES ($1, $2)`, [
          parentId,
          studentId,
        ]);
      }
      await q(
        `INSERT INTO push_subscriptions (org_id, user_id, endpoint, p256dh, auth, vapid_public_key)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          orgId,
          userId,
          `https://fcm.googleapis.com/fcm/send/${randomUUID()}`,
          P256DH,
          AUTH,
          vapid.publicKey,
        ],
      );
    }
  });

  afterAll(async () => {
    for (const org of orgs) {
      await q(
        'DELETE FROM parent_student_relations WHERE parent_id IN (SELECT id FROM parents WHERE org_id = $1)',
        [org],
      );
      for (const t of [
        'notification_preferences',
        'notifications',
        'push_subscriptions',
        'daily_checkins',
        'parents',
        'students',
        'campuses',
      ]) {
        await q(`DELETE FROM ${t} WHERE org_id = $1`, [org]);
      }
      await q('DELETE FROM organizations WHERE id = $1', [org]);
    }
    await pool.end();
  });

  it('刷卡：只發給有關係的家長一則，直接推播；同一天再刷不重發', async () => {
    const c = await card(daily);
    expect(await arrive(c)).toHaveLength(1);
    expect(await rows()).toEqual([
      {
        user_id: mom,
        dedupe_key: `arrival_notice:parent:${k(daily)}:0`,
        payload: {
          title: '王小明 到班了',
          body: '15:05 到晨曦本校',
          url: `/parent/attendance?child=${studentId}`,
          topic: studentId.replace(/-/g, ''),
        },
        push_status: 'sent',
      },
    ]);
    expect(sent).toHaveLength(1);
    expect(await arrive(c)).toEqual([]);
    expect(await rows()).toHaveLength(1);
  });

  // #3265 同一套：人工標的卡不寫時刻，行政代刷＝補登、老師「他到了」＝老師確認（admin 優先）
  it.each([
    ['行政代刷', () => admin, '晨曦本校：已到班（補登）'],
    ['老師「他到了」', () => teacher, '晨曦本校：老師確認到班'],
  ])('%s的卡：內文不寫時刻', async (_label, by, body) => {
    await arrive(await card(daily, today, { by: by() }));
    expect((await rows()).map((r) => r.payload.body)).toEqual([body]);
  });

  it('不發：隨堂點名分校、不限分校的卡、補登前幾天、卡已經不在（10 秒內復原）', async () => {
    expect(await arrive(await card(perSession))).toEqual([]);
    expect(await arrive(await card(null))).toEqual([]);
    expect(await arrive(await card(daily, addDaysToDateString(today, -1)))).toEqual([]);
    const undone = await card(daily);
    await removeCard(undone);
    expect(await arrive(undone)).toEqual([]);
    expect(await cancel(undone)).toEqual([]); // 沒發過到班，就沒有更正
    expect(await rows()).toEqual([]);
  });

  // 收件人只算 active、有 parent 角色的家長（N3、N4）：先把 mom 換成不該收的，再補一位有帳號沒身分的
  it.each(['inactive', 'archived'])('家長列是 %s：不發', async (status) => {
    await q(`UPDATE parents SET status = $2::parent_status WHERE org_id = $1 AND user_id = $3`, [
      orgId,
      status,
      mom,
    ]);
    expect(await arrive(await card(daily))).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  it('有帳號、但沒有 parent 角色（關掉家長身分，#3285）：不發', async () => {
    await q(`UPDATE parents SET status = 'inactive' WHERE org_id = $1 AND user_id = $2`, [
      orgId,
      mom,
    ]);
    const parentId = await one(
      `INSERT INTO parents (org_id, name, user_id, status) VALUES ($1, 'y', $2, 'active')`,
      [orgId, noParentRole],
    );
    await q(`INSERT INTO parent_student_relations (parent_id, student_id) VALUES ($1, $2)`, [
      parentId,
      studentId,
    ]);
    expect(await arrive(await card(daily))).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  it('家長關掉到班通知：手機不跳，站內照樣有（R46，#3399）', async () => {
    await q(
      `INSERT INTO notification_preferences (org_id, user_id, role, kind, enabled)
       VALUES ($1, $2, 'parent', 'arrival_notice', false)`,
      [orgId, mom],
    );
    expect(await arrive(await card(daily))).toHaveLength(1);
    expect(sent).toEqual([]);
    expect((await rows()).map((r) => r.push_status)).toEqual(['skipped']);
  });

  it('晚上 10 點以後到班：先不跳，留著等早上 7 點那輪送', async () => {
    expect(await arrive(await card(daily), '22:00')).toHaveLength(1);
    expect(sent).toEqual([]);
    expect((await rows()).map((r) => r.push_status)).toEqual(['pending']);
  });

  it('發過之後取消：補一則更正（topic 同一個）；取消後再刷是第二次，再發一則到班', async () => {
    const first = await card(daily);
    await arrive(first);
    await removeCard(first);
    expect(await cancel(first)).toHaveLength(1);
    expect(await cancel(first)).toEqual([]); // 同一次取消不重複更正

    const again = await card(daily);
    expect(await arrive(again)).toHaveLength(1);
    const all = await rows();
    expect(all.map((r) => r.dedupe_key)).toEqual([
      `arrival_notice:parent:${k(daily)}:0`,
      `arrival_notice_cancel:parent:${k(daily)}:0`,
      `arrival_notice:parent:${k(daily)}:1`,
    ]);
    expect(all[1]!.payload).toMatchObject({
      title: '王小明 的到班取消了',
      body: '晨曦本校今天的到班紀錄取消了，前一則到班通知不算',
      topic: studentId.replace(/-/g, ''),
    });
    expect(all.every((r) => r.user_id === mom)).toBe(true);
  });
});
