import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { cardPeriodsOf } from '../../test-utils/card-periods';

import { createChildDb } from '../../lib/child-db';
import { createMultiOrgDb } from '../../test-utils/multi-org-db';

import attendanceRoute from './attendance';

/**
 * #1075：`GET /api/me/attendance/checkins` —— 家長看孩子哪幾天幾點到班。
 * 用真的 `createChildDb` 包 `createMultiOrgDb`：scope、org、兄弟姊妹的過濾都是它的事，這裡驗有沒有接上。
 */

const ORG = 'org-1';
const MINE = '00000000-0000-0000-0000-000000000001';
const SIBLING = '00000000-0000-0000-0000-000000000002';

function seed(
  extraCheckins: Array<Record<string, unknown>> = [],
  responsible: 'admin' | 'teacher' = 'admin',
) {
  return createMultiOrgDb({
    organizations: [{ id: ORG, attendance_responsible: responsible }],
    campuses: [
      { id: 'c-daily', org_id: ORG, name: '文山', card_periods: cardPeriodsOf('daily_checkin') },
      { id: 'c-session', org_id: ORG, name: '景美', card_periods: cardPeriodsOf('per_session') },
    ],
    classes: [
      { id: 'cls-daily', org_id: ORG, campus_id: 'c-daily' },
      { id: 'cls-session', org_id: ORG, campus_id: 'c-session' },
      { id: 'cls-sibling', org_id: ORG, campus_id: 'c-sibling' },
    ],
    enrollments: [
      { id: 'e1', org_id: ORG, student_id: MINE, class_id: 'cls-daily', status: 'withdrawal' },
      { id: 'e2', org_id: ORG, student_id: MINE, class_id: 'cls-session', status: 'active' },
      { id: 'e3', org_id: ORG, student_id: SIBLING, class_id: 'cls-sibling', status: 'active' },
    ],
    user_roles: [
      { user_id: 'u-admin', role: 'admin' },
      { user_id: 'u-admin', role: 'teacher' },
      { user_id: 'u-t', role: 'teacher' },
    ],
    daily_checkins: [
      {
        id: 'k1',
        org_id: ORG,
        campus_id: 'c-daily',
        student_id: MINE,
        checkin_date: '2026-10-21',
        checked_in_at: '2026-10-21T08:42:10+00:00',
        checked_in_by: 'kiosk-user',
        created_at: '2026-10-21T08:42:10+00:00',
      },
      {
        id: 'k0',
        org_id: ORG,
        campus_id: 'c-daily',
        student_id: MINE,
        checkin_date: '2026-10-01',
        checked_in_at: '2026-10-01T08:00:00+00:00',
      },
      {
        // dateTo（10-22）之後的卡：查詢區間外，不能回
        id: 'k4',
        org_id: ORG,
        campus_id: 'c-daily',
        student_id: MINE,
        checkin_date: '2026-10-25',
        checked_in_at: '2026-10-25T08:00:00+00:00',
      },
      {
        id: 'k2',
        org_id: ORG,
        campus_id: 'c-daily',
        student_id: SIBLING,
        checkin_date: '2026-10-21',
        checked_in_at: '2026-10-21T07:00:00+00:00',
      },
      ...extraCheckins,
    ],
  });
}

/** 一條查詢鏈：每一步都回自己，`await`／`maybeSingle` 時回讀取失敗 */
function failing(): unknown {
  const result = { data: null, error: { message: 'boom' } };
  const q: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'neq', 'in', 'gte', 'lte', 'order']) q[m] = () => q;
  q['maybeSingle'] = () => Promise.resolve(result);
  q['then'] = (ok: (v: unknown) => unknown) => Promise.resolve(result).then(ok);
  return q;
}

async function get(
  query: string,
  roles = ['parent'],
  scope: readonly string[] = [MINE, SIBLING],
  failTable?: string,
  extraCheckins: Array<Record<string, unknown>> = [],
  responsible: 'admin' | 'teacher' = 'admin',
) {
  const db = seed(extraCheckins, responsible);
  if (failTable) {
    const client = db.client as unknown as { from: (t: string) => unknown };
    const from = client.from.bind(client);
    client.from = (t: string) => (t === failTable ? failing() : from(t));
  }
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('roles', roles);
    set('studentScope', scope);
    set('childDb', createChildDb(db.client as never, scope, ORG));
    await next();
  });
  app.route('/', attendanceRoute as unknown as Hono);
  const res = await app.request(`/checkins?${query}`);
  return { status: res.status, body: (await res.json()) as any };
}

describe('GET /api/me/attendance/checkins（#1075）', () => {
  it('只回這個孩子、期間內的日期與台北時間 HH:mm；不帶刷卡人等欄位', async () => {
    const { status, body } = await get(`childId=${MINE}&dateFrom=2026-10-10&dateTo=2026-10-22`);

    expect(status).toBe(200);
    // 08:42Z = 台北 16:42；兄弟姊妹的、期間外的都不在（org 由孩子範圍隱含，同列表那支）
    expect(body.data).toEqual([{ date: '2026-10-21', time: '16:42', recordedByRole: null }]);
  });

  // 一人一校一天一筆（12-06）：跨校那天兩張卡 → 一天一列、取最早那張
  it('同一天兩校各一張卡 → 只回一列，時間是較早那張', async () => {
    const { body } = await get(
      `childId=${MINE}&dateFrom=2026-10-10&dateTo=2026-10-22`,
      undefined,
      undefined,
      undefined,
      [
        {
          id: 'k5',
          org_id: ORG,
          campus_id: 'c-session',
          student_id: MINE,
          checkin_date: '2026-10-21',
          checked_in_at: '2026-10-21T06:00:00+00:00',
        },
      ],
    );
    expect(body.data).toEqual([{ date: '2026-10-21', time: '14:00', recordedByRole: null }]);
  });

  // #2863 跨校：到班行要寫哪一校、說明句依分校分寫
  it('cards 每張卡都回、帶分校；campuses 是報過名的分校與點名方式', async () => {
    const { body } = await get(
      `childId=${MINE}&dateFrom=2026-10-10&dateTo=2026-10-22`,
      undefined,
      undefined,
      undefined,
      [
        {
          id: 'k5',
          org_id: ORG,
          campus_id: 'c-session',
          student_id: MINE,
          checkin_date: '2026-10-21',
          checked_in_at: '2026-10-21T06:00:00+00:00',
        },
      ],
    );
    expect(body.cards).toEqual([
      {
        date: '2026-10-21',
        time: '14:00',
        campusId: 'c-session',
        campusName: '景美',
        recordedByRole: null,
      },
      {
        date: '2026-10-21',
        time: '16:42',
        campusId: 'c-daily',
        campusName: '文山',
        recordedByRole: null,
      },
    ]);
    expect(body.campuses).toEqual([
      { id: 'c-daily', name: '文山', mode: 'daily_checkin' },
      { id: 'c-session', name: '景美', mode: 'per_session' },
    ]);
  });

  // 審核席 PA：較晚那張排在後面讀到時，也不能被它蓋掉
  it('同一天另一張卡比較晚 → 時間仍是較早那張', async () => {
    const { body } = await get(
      `childId=${MINE}&dateFrom=2026-10-10&dateTo=2026-10-22`,
      undefined,
      undefined,
      undefined,
      [
        {
          id: 'k6',
          org_id: ORG,
          campus_id: 'c-session',
          student_id: MINE,
          checkin_date: '2026-10-21',
          checked_in_at: '2026-10-21T10:00:00+00:00',
        },
      ],
    );
    expect(body.data).toEqual([{ date: '2026-10-21', time: '16:42', recordedByRole: null }]);
  });

  // #3213：補登（source=manual）的打卡時刻不是到班時刻
  it('補登的卡 time 是 null；同一天另有掃碼卡時 data 取掃碼時刻', async () => {
    const manual = {
      id: 'k7',
      org_id: ORG,
      campus_id: 'c-session',
      student_id: MINE,
      checkin_date: '2026-10-21',
      checked_in_at: '2026-10-21T04:19:00+00:00',
      source: 'manual',
      checked_in_by: 'u-admin',
    };
    const onlyManual = { ...manual, id: 'k8', checkin_date: '2026-10-12' };
    const byTeacher = { ...manual, id: 'k9', checkin_date: '2026-10-13', checked_in_by: 'u-t' };
    const { body } = await get(
      `childId=${MINE}&dateFrom=2026-10-10&dateTo=2026-10-22`,
      undefined,
      undefined,
      undefined,
      [manual, onlyManual, byTeacher],
    );
    expect(body.data).toEqual(
      expect.arrayContaining([
        { date: '2026-10-21', time: '16:42', recordedByRole: null },
        { date: '2026-10-12', time: null, recordedByRole: 'admin' },
        { date: '2026-10-13', time: null, recordedByRole: 'teacher' },
      ]),
    );
    expect(body.cards.map((c: { time: string | null }) => c.time)).toEqual([
      null,
      '16:42',
      null,
      null,
    ]);
  });

  // 會輸的那筆放前面：放後面的話「留第一筆」也會過
  it('同一天兩筆：人工在前掃碼在後 → 取掃碼時刻；行政補登在前老師確認在後 → 算老師確認', async () => {
    const manual = (id: string, date: string, by: string, campusId: string) => ({
      id,
      org_id: ORG,
      campus_id: campusId,
      student_id: MINE,
      checkin_date: date,
      checked_in_at: `${date}T04:19:00+00:00`,
      source: 'manual',
      checked_in_by: by,
    });
    const { body } = await get(
      `childId=${MINE}&dateFrom=2026-10-10&dateTo=2026-10-14`,
      undefined,
      undefined,
      undefined,
      [
        manual('m1', '2026-10-12', 'u-admin', 'c-daily'),
        {
          ...manual('m2', '2026-10-12', 'kiosk-user', 'c-session'),
          checked_in_at: '2026-10-12T08:30:00+00:00',
          source: 'scan',
        },
        manual('m3', '2026-10-13', 'u-admin', 'c-daily'),
        manual('m4', '2026-10-13', 'u-t', 'c-session'),
      ],
    );
    expect(body.data).toEqual([
      { date: '2026-10-13', time: null, recordedByRole: 'teacher' },
      { date: '2026-10-12', time: '16:30', recordedByRole: null },
    ]);
  });

  it('讀打卡人的角色失敗 → 500，不把老師確認的當成行政補登', async () => {
    const { status } = await get(
      `childId=${MINE}&dateFrom=2026-10-10&dateTo=2026-10-14`,
      undefined,
      undefined,
      'user_roles',
      [
        {
          id: 'm5',
          org_id: ORG,
          campus_id: 'c-daily',
          student_id: MINE,
          checkin_date: '2026-10-13',
          checked_in_at: '2026-10-13T04:19:00+00:00',
          source: 'manual',
          checked_in_by: 'u-t',
        },
      ],
    );
    expect(status).toBe(500);
  });

  // #2924 第五輪 T6：隨堂分校的說明句照機構的「誰負責點名」寫，不寫死老師
  it.each(['admin', 'teacher'] as const)(
    'attendanceResponsible：回機構的誰負責點名（%s）',
    async (who) => {
      const { body } = await get(
        `childId=${MINE}&dateFrom=2026-10-10&dateTo=2026-10-22`,
        undefined,
        undefined,
        undefined,
        [],
        who,
      );
      expect(body.attendanceResponsible).toBe(who);
    },
  );

  it('機構設定讀失敗 → 500，不猜誰點名', async () => {
    const { status } = await get(
      `childId=${MINE}&dateFrom=2026-10-10&dateTo=2026-10-22`,
      undefined,
      undefined,
      'organizations',
    );
    expect(status).toBe(500);
  });

  it('campuses：孩子報過名（含已退班）的分校，各帶現在的點名方式', async () => {
    const { body } = await get(`childId=${MINE}&dateFrom=2026-10-10&dateTo=2026-10-22`);

    expect(
      Object.fromEntries(
        (body.campuses as Array<{ id: string; mode: string }>).map((k) => [k.id, k.mode]),
      ),
    ).toEqual({ 'c-daily': 'daily_checkin', 'c-session': 'per_session' });
  });

  it('區間：剛好 366 天放行；367 天、或 dateFrom 晚於 dateTo → 400', async () => {
    expect((await get(`childId=${MINE}&dateFrom=2025-10-22&dateTo=2026-10-22`)).status).toBe(200);
    const tooLong = await get(`childId=${MINE}&dateFrom=2025-10-21&dateTo=2026-10-22`);
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.code).toBe('INVALID_RANGE');
    expect((await get(`childId=${MINE}&dateFrom=2026-10-22&dateTo=2026-10-21`)).status).toBe(400);
  });

  // 讀失敗不能變成 200＋空清單：到班行會被讀成「沒有到班紀錄」或整個消失
  it.each([
    ['daily_checkins', '到班紀錄'],
    ['enrollments', '報名（分校來源）'],
    ['classes', '班級（分校來源）'],
    ['campuses', '分校點名方式'],
  ])('讀 %s 失敗（%s）→ 500 FETCH_CHECKINS_FAILED', async (table) => {
    const { status, body } = await get(
      `childId=${MINE}&dateFrom=2026-10-10&dateTo=2026-10-22`,
      ['parent'],
      [MINE, SIBLING],
      table,
    );

    expect(status).toBe(500);
    expect(body.code).toBe('FETCH_CHECKINS_FAILED');
  });

  it('不是家長 → 403；孩子不在範圍 → 403', async () => {
    const q = `childId=${MINE}&dateFrom=2026-10-10&dateTo=2026-10-22`;
    expect((await get(q, ['admin'])).status).toBe(403);
    expect((await get(q, ['parent'], [SIBLING])).body.code).toBe('CHILD_OUT_OF_SCOPE');
  });
});
