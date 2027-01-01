import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMultiOrgDb, withMaxRows } from '../test-utils/multi-org-db';
import { notifyRosterChange, notifyScheduleChange, retryParentNotice } from './notify-schedule';

/**
 * #1693 課務異動 → 任課老師。替身真的套條件（`createMultiOrgDb`）：拿掉 org 條件或分組，
 * 「別的 org／別班的老師收不到」就會紅。收件人的 SQL 語意由 `contract/notify.contract.ts` 對真 DB 驗。
 */

const A = 'org-a';
const B = 'org-b';

// 種子的課在 10/20–10/27：停在那之前，課都還沒上
beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-19T04:00:00Z') }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const seed = () =>
  createMultiOrgDb({
    sessions: [
      {
        id: 'ses-1',
        org_id: A,
        class_id: 'k1',
        session_date: '2026-10-27',
        teacher_id: 'st-main',
        classes: { name: '數學 A 班' },
      },
      {
        id: 'ses-2',
        org_id: A,
        class_id: 'k1',
        session_date: '2026-10-20',
        teacher_id: 'st-main',
        classes: { name: '數學 A 班' },
      },
      {
        id: 'ses-3',
        org_id: A,
        class_id: 'k2',
        session_date: '2026-10-21',
        teacher_id: 'st-k2',
        classes: { name: '英文 B 班' },
      },
      // 別的 org 的課堂，老師卻是本 org 的人 —— 只有 sessions 的 org 條件擋得住
      {
        id: 'ses-x',
        org_id: B,
        class_id: 'k9',
        session_date: '2026-10-22',
        teacher_id: 'st-k2',
        classes: { name: '別人的班' },
      },
    ],
    schedules: [
      { class_id: 'k1', teacher_id: 'st-main', classes: { org_id: A } },
      { class_id: 'k2', teacher_id: 'st-k2', classes: { org_id: A } },
    ],
    staff: [
      { id: 'st-main', user_id: 'u-main', org_id: A, status: 'active' },
      { id: 'st-k2', user_id: 'u-k2', org_id: A, status: 'active' },
      { id: 'st-sub', user_id: 'u-sub', org_id: A, status: 'active' },
    ],
    user_roles: [
      { user_id: 'u-main', role: 'teacher' },
      { user_id: 'u-k2', role: 'teacher' },
      { user_id: 'u-sub', role: 'teacher' },
    ],
    notifications: [],
  });

const sent = (db: ReturnType<typeof seed>) =>
  db
    .rows('notifications')
    .map((n) => `${n['user_id']}|${(n['payload'] as { body: string }).body}`)
    .sort();

describe('notifyScheduleChange（#1693：課務異動 → 任課老師，一批一班一則）', () => {
  it('同一批跨兩班：每班的老師只收自己班那則；內容、去重鍵、連結、不推播', async () => {
    const db = seed();
    await notifyScheduleChange(db.client as SupabaseClient, {
      orgId: A,
      actorUserId: 'u-admin',
      rows: [
        { session_id: 'ses-1', change_type: 'cancellation', batch_id: 'b1' },
        { session_id: 'ses-2', change_type: 'cancellation', batch_id: 'b1' },
        { session_id: 'ses-3', change_type: 'cancellation', batch_id: 'b1' },
      ],
    });
    expect(sent(db)).toEqual(['u-k2|英文 B 班 10/21 停課', 'u-main|數學 A 班 10/20 等 2 堂停課']);
    expect(db.rows('notifications').find((n) => n['user_id'] === 'u-main')).toMatchObject({
      org_id: A,
      role: 'teacher',
      kind: 'schedule_change',
      dedupe_key: 'schedule_change:b1:k1',
      // #2924 P2：標題寫班、日期、異動（收合時看得出哪班哪天）
      payload: { title: '數學 A 班 10/20 等 2 堂 停課', url: '/teacher/schedule' },
      push_status: 'skipped',
      push_error: 'ROLE_PUSH_DISABLED',
    });
  });

  // 每一種的標題與內文都要斷言：換老師（assign_teacher）不是 DB 的 enum，是路由自己湊的列，
  // 只有這裡守得住它的文字（二讀 @aa973ca3 抓到）
  it.each([
    ['reschedule', '調課'],
    ['substitute', '代課'],
    ['cancellation', '停課'],
    ['uncancel', '復課'],
    ['time_change', '改時間'],
    ['makeup', '補課'],
    ['creation', '加開課堂'],
    ['assign_teacher', '換老師'],
  ] as const)(
    '%s → 標題「英文 B 班 10/21 %s」（#2924 P2），內文帶班名、日期與種類',
    async (kind, label) => {
      const db = seed();
      await notifyScheduleChange(db.client as SupabaseClient, {
        orgId: A,
        actorUserId: 'u-admin',
        rows: [{ session_id: 'ses-3', change_type: kind }],
      });
      expect(db.rows('notifications').map((n) => n['payload'])).toEqual([
        {
          title: `英文 B 班 10/21 ${label}`,
          body: `英文 B 班 10/21 ${label}`,
          url: '/teacher/schedule',
        },
      ]);
    },
  );

  it('代課：原老師與代課老師都收（代課老師不是任課老師也收）', async () => {
    const db = seed();
    await notifyScheduleChange(db.client as SupabaseClient, {
      orgId: A,
      actorUserId: 'u-admin',
      rows: [
        {
          session_id: 'ses-3',
          change_type: 'substitute',
          original_teacher_id: 'st-k2',
          substitute_teacher_id: 'st-sub',
        },
      ],
    });
    expect(sent(db)).toEqual(['u-k2|英文 B 班 10/21 代課', 'u-sub|英文 B 班 10/21 代課']);
  });

  it('做異動的人自己不收', async () => {
    const db = seed();
    await notifyScheduleChange(db.client as SupabaseClient, {
      orgId: A,
      actorUserId: 'u-main',
      rows: [{ session_id: 'ses-1', change_type: 'reschedule' }],
    });
    expect(sent(db)).toEqual([]);
  });

  it('別的 org 的課堂不算（就算老師是本 org 的人）', async () => {
    const db = seed();
    await notifyScheduleChange(db.client as SupabaseClient, {
      orgId: A,
      actorUserId: 'u-admin',
      rows: [{ session_id: 'ses-x', change_type: 'cancellation' }],
    });
    expect(sent(db)).toEqual([]);
  });

  it('單堂沒有 batch_id：每次一顆新的鍵（同一堂改兩次收兩則）', async () => {
    const db = seed();
    const once = () =>
      notifyScheduleChange(db.client as SupabaseClient, {
        orgId: A,
        actorUserId: 'u-admin',
        rows: [{ session_id: 'ses-3', change_type: 'time_change' }],
      });
    await once();
    await once();
    expect(sent(db)).toEqual(['u-k2|英文 B 班 10/21 改時間', 'u-k2|英文 B 班 10/21 改時間']);
  });

  it('查詢失敗不丟例外，只記 [notify] log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = {
      from: () => {
        throw new Error('db down');
      },
    } as unknown as SupabaseClient;
    await expect(
      notifyScheduleChange(broken, {
        orgId: A,
        actorUserId: 'u-admin',
        rows: [{ session_id: 'ses-1', change_type: 'cancellation' }],
      }),
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[notify]'), 'db down');
  });
});

/**
 * #1023（使用者 10-23 裁定）：課務異動也發給管理員，依分校範圍。計畫席裁：要 `basic_operations`
 * （同請假通知 leave_received）、種類跟老師同一組全部發。判準就是 `adminsForCampuses`。
 */
describe('notifyScheduleChange → 管理員（#1023：依班的分校範圍）', () => {
  const seedAdmins = () =>
    createMultiOrgDb({
      sessions: [
        {
          id: 'ses-c1',
          org_id: A,
          class_id: 'k1',
          session_date: '2026-10-27',
          teacher_id: 'st-dual',
          classes: { name: '數學 A 班', campus_id: 'c1' },
        },
        {
          id: 'ses-c2',
          org_id: A,
          class_id: 'k2',
          session_date: '2026-10-21',
          teacher_id: 'st-k2',
          classes: { name: '英文 B 班', campus_id: 'c2' },
        },
      ],
      schedules: [
        { class_id: 'k1', teacher_id: 'st-dual', classes: { org_id: A } },
        { class_id: 'k2', teacher_id: 'st-k2', classes: { org_id: A } },
      ],
      staff: [
        { id: 'st-k2', user_id: 'u-k2', org_id: A, status: 'active' },
        { id: 'st-dual', user_id: 'u-dual', org_id: A, status: 'active' },
        { id: 'st-c1', user_id: 'u-c1', org_id: A, status: 'active' },
        { id: 'st-c2', user_id: 'u-c2', org_id: A, status: 'active' },
        { id: 'st-all', user_id: 'u-all', org_id: A, status: 'active' },
        { id: 'st-fin', user_id: 'u-fin', org_id: A, status: 'active' },
        { id: 'st-act', user_id: 'u-act', org_id: A, status: 'active' },
      ],
      user_roles: [
        { user_id: 'u-k2', role: 'teacher' },
        // 同時是 k1 的任課老師與 c1 的管理員
        { user_id: 'u-dual', role: 'teacher' },
        { user_id: 'u-dual', role: 'admin', permissions: ['basic_operations'] },
        { user_id: 'u-c1', role: 'admin', permissions: ['basic_operations'] },
        { user_id: 'u-c2', role: 'admin', permissions: ['basic_operations'] },
        // 全部分校：不需要 staff_campuses
        { user_id: 'u-all', role: 'admin', permissions: ['basic_operations', 'all_campuses'] },
        // 只管財務：範圍內但沒有 basic_operations
        { user_id: 'u-fin', role: 'admin', permissions: ['manage_finance'] },
        { user_id: 'u-act', role: 'admin', permissions: ['basic_operations'] },
      ],
      staff_campuses: [
        { staff_id: 'st-dual', campus_id: 'c1' },
        { staff_id: 'st-c1', campus_id: 'c1' },
        { staff_id: 'st-c2', campus_id: 'c2' },
        { staff_id: 'st-fin', campus_id: 'c1' },
        { staff_id: 'st-act', campus_id: 'c1' },
      ],
      notifications: [],
    });

  const adminRows = (db: ReturnType<typeof seedAdmins>) =>
    db.rows('notifications').filter((n) => n['role'] === 'admin');
  const adminSent = (db: ReturnType<typeof seedAdmins>) =>
    adminRows(db)
      .map((n) => `${n['user_id']}|${(n['payload'] as { body: string }).body}`)
      .sort();

  const run = (db: ReturnType<typeof seedAdmins>, sessionId: string, actor = 'u-act') =>
    notifyScheduleChange(db.client as SupabaseClient, {
      orgId: A,
      actorUserId: actor,
      rows: [{ session_id: sessionId, change_type: 'cancellation', batch_id: 'b1' }],
    });

  it('c1 的班：c1 的管理員與全部分校的管理員收到；別分校、沒有 basic_operations、做異動的人都收不到', async () => {
    const db = seedAdmins();
    await run(db, 'ses-c1');
    expect(adminSent(db)).toEqual([
      'u-all|數學 A 班 10/27 停課',
      'u-c1|數學 A 班 10/27 停課',
      'u-dual|數學 A 班 10/27 停課',
    ]);
  });

  it('c2 的班：只有 c2 的管理員與全部分校的管理員', async () => {
    const db = seedAdmins();
    await run(db, 'ses-c2');
    expect(adminSent(db)).toEqual(['u-all|英文 B 班 10/21 停課', 'u-c2|英文 B 班 10/21 停課']);
  });

  it('同一批跨兩間分校：每間的管理員只收自己分校那個班；全部分校的兩則都收', async () => {
    const db = seedAdmins();
    await notifyScheduleChange(db.client as SupabaseClient, {
      orgId: A,
      actorUserId: 'u-act',
      rows: [
        { session_id: 'ses-c1', change_type: 'cancellation', batch_id: 'b1' },
        { session_id: 'ses-c2', change_type: 'cancellation', batch_id: 'b1' },
      ],
    });
    expect(adminSent(db)).toEqual([
      'u-all|數學 A 班 10/27 停課',
      'u-all|英文 B 班 10/21 停課',
      'u-c1|數學 A 班 10/27 停課',
      'u-c2|英文 B 班 10/21 停課',
      'u-dual|數學 A 班 10/27 停課',
    ]);
  });

  it('管理員那則：role admin、去重鍵加 admin: 前綴、連到課務異動頁、不推播', async () => {
    const db = seedAdmins();
    await run(db, 'ses-c1');
    expect(adminRows(db).find((n) => n['user_id'] === 'u-c1')).toMatchObject({
      org_id: A,
      role: 'admin',
      kind: 'schedule_change',
      dedupe_key: 'schedule_change:admin:b1:k1',
      payload: { title: '數學 A 班 10/27 停課', url: '/admin/changes' },
      push_status: 'skipped',
      push_error: 'ROLE_PUSH_DISABLED',
    });
  });

  it('同時是老師和管理員：兩個收件匣各一則（去重鍵不同，UNIQUE(user_id, dedupe_key) 不會吃掉一則）', async () => {
    const db = seedAdmins();
    await run(db, 'ses-c1');
    const mine = db
      .rows('notifications')
      .filter((n) => n['user_id'] === 'u-dual')
      .map((n) => `${n['role']}|${n['dedupe_key']}`)
      .sort();
    expect(mine).toEqual(['admin|schedule_change:admin:b1:k1', 'teacher|schedule_change:b1:k1']);
  });

  it('做異動的人就算在範圍內也不收（換一個人做，他就收得到）', async () => {
    const db = seedAdmins();
    await run(db, 'ses-c1', 'u-c1');
    expect(adminSent(db).map((s) => s.split('|')[0])).not.toContain('u-c1');
    expect(adminSent(db).map((s) => s.split('|')[0])).toContain('u-act');
  });

  it('管理員那批查詢失敗：老師那批照寫，不丟例外', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const db = seedAdmins();
    const client = db.client as SupabaseClient;
    const flaky = {
      from: (t: string) => {
        if (t === 'staff_campuses') throw new Error('campuses down');
        return client.from(t);
      },
    } as unknown as SupabaseClient;
    await notifyScheduleChange(flaky, {
      orgId: A,
      actorUserId: 'u-act',
      rows: [{ session_id: 'ses-c2', change_type: 'cancellation', batch_id: 'b1' }],
    });
    expect(db.rows('notifications').map((n) => `${n['role']}|${n['user_id']}`)).toEqual([
      'teacher|u-k2',
    ]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[notify]'), 'campuses down');
  });
});

/**
 * #1100 #49：課務異動 → 該班家長（v1 不推播；同一位家長兩個孩子同班只收一則、兩個名字都列）。
 * 髒資料每一筆只讓一個條件擋住：拿掉哪個條件就會多一位家長收到。
 */
describe('notifyScheduleChange → 家長（#1100 #49）', () => {
  const par = (user_id: string | null, over: Record<string, unknown> = {}) => ({
    parents: { user_id, org_id: A, status: 'active', ...over },
  });
  const enr = (
    class_id: string,
    name: string,
    parents: ReturnType<typeof par>[],
    over: Record<string, unknown> = {},
  ) => ({
    org_id: A,
    class_id,
    status: 'active',
    effective_from: '2026-09-01',
    effective_to: null,
    students: { id: `st-${name}`, name, parent_student_relations: parents },
    ...over,
  });

  const seedWithParents = () => {
    const db = seed();
    return createMultiOrgDb({
      ...Object.fromEntries(
        ['sessions', 'schedules', 'staff', 'user_roles', 'notifications'].map((t) => [
          t,
          [...db.rows(t)],
        ]),
      ),
      enrollments: [
        // 王家兩個孩子都在 k1 → 一則、兩個名字
        enr('k1', '王小明', [par('u-wang')]),
        enr('k1', '王小美', [par('u-wang')]),
        // 林家：k1 一位、k2 一位 → 兩則（各班各一）
        enr('k1', '林大同', [par('u-lin')]),
        enr('k2', '林小同', [par('u-lin')]),
        // 只讓一個條件擋住的髒資料
        enr('k1', '已退班', [par('u-left')], { effective_to: '2026-10-01' }), // 異動日前就離開
        enr('k1', '還沒來', [par('u-later')], { effective_from: '2026-11-01' }), // 異動日後才加入
        enr('k1', '作廢的', [par('u-void')], { status: 'void' }),
        enr('k1', '別 org 家長', [par('u-other-org', { org_id: B })]),
        enr('k1', '停用家長', [par('u-inactive', { status: 'inactive' })]),
        enr('k1', '沒帳號', [par(null)]),
        enr('k1', '做異動的人', [par('u-admin')]),
        enr('k9', '別 org 的班', [par('u-b')], { org_id: B }),
        // 在整批的日期窗（10/20–10/27）裡，但 k1 那兩堂（10/20、10/27）都不在籍 —— 只有逐堂判在籍擋得住
        enr('k1', '中間短暫', [par('u-between')], {
          effective_from: '2026-10-22',
          effective_to: '2026-10-25',
        }),
        // 報名列的 org 是別人的（髒資料），家長是本 org 的 —— 只有 enrollments 的 org 條件擋得住
        enr('k1', '別 org 的報名', [par('u-wrong-org-enr')], { org_id: B }),
      ],
    });
  };

  const parentSent = (db: ReturnType<typeof createMultiOrgDb>) =>
    db
      .rows('notifications')
      .filter((n) => n['role'] === 'parent')
      .map((n) => `${n['user_id']}|${(n['payload'] as { body: string }).body}`)
      .sort();

  const run = (db: ReturnType<typeof createMultiOrgDb>, actorUserId = 'u-admin') =>
    notifyScheduleChange(db.client as SupabaseClient, {
      orgId: A,
      actorUserId,
      rows: [
        { session_id: 'ses-1', change_type: 'reschedule', batch_id: 'b1' },
        { session_id: 'ses-2', change_type: 'reschedule', batch_id: 'b1' },
        { session_id: 'ses-3', change_type: 'reschedule', batch_id: 'b1' },
      ],
    });

  it('那幾堂當天在籍的學生的家長：一班一則，同一位家長兩個孩子同班只一則、兩個名字都列', async () => {
    const db = seedWithParents();
    await run(db);
    expect(parentSent(db)).toEqual([
      'u-lin|林大同 數學 A 班 10/20 等 2 堂 調課',
      'u-lin|林小同 英文 B 班 10/21 調課',
      'u-wang|王小明、王小美 數學 A 班 10/20 等 2 堂 調課',
    ]);
  });

  it('role parent、kind schedule_change、去重鍵加 parent: 前綴、連家長課表、帶 sessionIds、排進推播', async () => {
    const db = seedWithParents();
    await run(db);
    expect(
      db.rows('notifications').find((n) => n['user_id'] === 'u-wang' && n['role'] === 'parent'),
    ).toMatchObject({
      org_id: A,
      kind: 'schedule_change',
      dedupe_key: 'schedule_change:parent:b1:k1',
      payload: {
        title: '數學 A 班 10/20 等 2 堂 調課',
        url: '/parent/schedule',
        sessionIds: ['ses-1', 'ses-2'],
      },
      push_status: 'pending',
      push_error: null,
    });
  });

  it('一個孩子 → url 帶 ?child= 那個孩子；兩個孩子同班 → 不帶（不知道該切誰）（#2497）', async () => {
    const db = seedWithParents();
    await run(db);
    const urls = db
      .rows('notifications')
      .filter((n) => n['role'] === 'parent')
      .map((n) => `${n['user_id']}|${(n['payload'] as { url: string }).url}`)
      .sort();
    expect(urls).toEqual([
      'u-lin|/parent/schedule?child=st-林大同',
      'u-lin|/parent/schedule?child=st-林小同',
      'u-wang|/parent/schedule',
    ]);
  });

  it('同一批重送：不重複', async () => {
    const db = seedWithParents();
    await run(db);
    await run(db);
    expect(parentSent(db)).toHaveLength(3);
  });

  it('在籍超過 1000 筆（PostgREST max_rows）：翻到底，最後一位家長也收得到', async () => {
    const base = seed();
    const many = Array.from({ length: 1001 }, (_, i) => ({
      ...enr('k1', `生${i}`, [par(`u-p${i}`)]),
      id: `e-${String(i).padStart(4, '0')}`,
    }));
    const db = createMultiOrgDb({
      ...Object.fromEntries(
        ['sessions', 'schedules', 'staff', 'user_roles', 'notifications'].map((t) => [
          t,
          [...base.rows(t)],
        ]),
      ),
      enrollments: many,
    });
    await notifyScheduleChange(withMaxRows(db.client, 1000) as SupabaseClient, {
      orgId: A,
      actorUserId: 'u-admin',
      rows: [{ session_id: 'ses-1', change_type: 'cancellation', batch_id: 'b-big' }],
    });
    const parents = db.rows('notifications').filter((n) => n['role'] === 'parent');
    expect(parents).toHaveLength(1001);
    expect(parents.some((n) => n['user_id'] === 'u-p1000')).toBe(true);
  });

  it('家長那批查詢失敗：老師那批照寫，不丟例外', async () => {
    const db = seedWithParents();
    const client = db.client as unknown as { from: (t: string) => Record<string, unknown> };
    const from = client.from.bind(client);
    client.from = (t: string) => {
      if (t === 'enrollments') throw new Error('boom');
      return from(t);
    };
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await run(db);
    expect(db.rows('notifications').some((n) => n['role'] === 'teacher')).toBe(true);
    expect(parentSent(db)).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[notify]'), 'boom');
  });

  // #2759：家長那段的結果寫回 schedule_changes，畫面靠它寫「已通知 N 人（家長與學生…）」／「通知沒發出去」
  describe('寫回通知數（#2759）', () => {
    const withChanges = (
      changes: Record<string, unknown>[],
      notifications: Record<string, unknown>[] = [],
    ) => {
      const base = seedWithParents();
      return createMultiOrgDb({
        ...Object.fromEntries(
          ['sessions', 'schedules', 'staff', 'user_roles', 'enrollments'].map((t) => [
            t,
            [...base.rows(t)],
          ]),
        ),
        notifications,
        schedule_changes: changes,
      });
    };
    const change = (id: string, session_id: string, over: Record<string, unknown> = {}) => ({
      id,
      org_id: A,
      session_id,
      change_type: 'reschedule',
      batch_id: 'b1',
      notified_count: null,
      notify_error: null,
      created_at: '2026-10-19T00:00:00Z',
      ...over,
    });
    const counts = (db: ReturnType<typeof createMultiOrgDb>) =>
      db
        .rows('schedule_changes')
        .map((r) => `${r['id']}|${r['notified_count']}|${r['notify_error']}`)
        .sort();

    it('批次：每列寫該列課堂所屬班的家長數（k1 王、林兩位；k2 林一位），別 org 同 batch 的列不動', async () => {
      const db = withChanges([
        change('c1', 'ses-1'),
        change('c2', 'ses-2'),
        change('c3', 'ses-3'),
        change('cx', 'ses-x', { org_id: B }),
      ]);
      await run(db);
      expect(counts(db)).toEqual(['c1|2|null', 'c2|2|null', 'c3|1|null', 'cx|null|null']);
    });

    it('家長那段失敗：寫進 notify_error（不吞），通知數不動', async () => {
      const db = withChanges([change('c1', 'ses-1'), change('c3', 'ses-3')]);
      const client = db.client as unknown as { from: (t: string) => Record<string, unknown> };
      const from = client.from.bind(client);
      client.from = (t: string) => {
        if (t === 'enrollments') throw new Error('boom');
        return from(t);
      };
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await run(db);
      expect(counts(db)).toEqual(['c1|null|boom', 'c3|null|boom']);
    });

    it('老師／管理員那段失敗：家長照收、通知數照寫回（不擋家長）', async () => {
      const db = withChanges([change('c1', 'ses-1'), change('c3', 'ses-3')]);
      const client = db.client as unknown as { from: (t: string) => Record<string, unknown> };
      const from = client.from.bind(client);
      client.from = (t: string) => {
        if (t === 'schedules') throw new Error('staff boom');
        return from(t);
      };
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await run(db);
      expect(db.rows('notifications').some((n) => n['role'] === 'teacher')).toBe(false);
      expect(parentSent(db)).toHaveLength(3);
      expect(counts(db)).toEqual(['c1|2|null', 'c3|1|null']);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('老師／管理員失敗'), 'staff boom');
    });

    it('重發時發送那段失敗：那幾列寫進 notify_error、丟例外給路由（回 500）', async () => {
      const db = withChanges([change('c1', 'ses-1'), change('c3', 'ses-3')]);
      const client = db.client as unknown as { from: (t: string) => Record<string, unknown> };
      const from = client.from.bind(client);
      client.from = (t: string) => {
        if (t === 'enrollments') throw new Error('boom');
        return from(t);
      };
      await expect(
        retryParentNotice(db.client as SupabaseClient, {
          orgId: A,
          actorUserId: 'u-admin',
          changeId: 'c1',
          campusScope: null,
        }),
      ).rejects.toThrow('boom');
      expect(counts(db)).toEqual(['c1|null|boom', 'c3|null|boom']);
    });

    it('單堂：去重鍵用那一列的 id（重發才算得出同一把鍵），寫回那一列', async () => {
      const db = withChanges([
        change('c-old', 'ses-3', { batch_id: null, change_type: 'cancellation' }),
        change('c-new', 'ses-3', {
          batch_id: null,
          change_type: 'cancellation',
          created_at: '2026-10-20T00:00:00Z',
        }),
      ]);
      await notifyScheduleChange(db.client as SupabaseClient, {
        orgId: A,
        actorUserId: 'u-admin',
        rows: [{ session_id: 'ses-3', change_type: 'cancellation' }],
      });
      expect(
        db
          .rows('notifications')
          .filter((n) => n['role'] === 'parent')
          .map((n) => n['dedupe_key']),
      ).toEqual(['schedule_change:parent:c-new:k2']);
      expect(counts(db)).toEqual(['c-new|1|null', 'c-old|null|null']);
    });

    it('重發：只補沒收到的人（已收到的不再一則），整批寫回新的數、清掉錯誤；老師不重發', async () => {
      const db = withChanges(
        [
          change('c1', 'ses-1', { notify_error: 'boom' }),
          change('c2', 'ses-2', { notify_error: 'boom' }),
          change('c3', 'ses-3', { notify_error: 'boom' }),
        ],
        // 上次只寫進王家那則
        [
          {
            org_id: A,
            user_id: 'u-wang',
            role: 'parent',
            kind: 'schedule_change',
            dedupe_key: 'schedule_change:parent:b1:k1',
            payload: { body: '舊的那則' },
          },
        ],
      );
      const result = await retryParentNotice(db.client as SupabaseClient, {
        orgId: A,
        actorUserId: 'u-admin',
        changeId: 'c3',
        campusScope: null,
      });
      // #3309 G1-2：回這次新寫進去的則數；u-wang 那則已經在（去重鍵撞到）不算
      expect(result).toEqual({ sent: 2 });
      expect(parentSent(db)).toEqual([
        'u-lin|林大同 數學 A 班 10/20 等 2 堂 調課',
        'u-lin|林小同 英文 B 班 10/21 調課',
        'u-wang|舊的那則',
      ]);
      expect(db.rows('notifications').some((n) => n['role'] === 'teacher')).toBe(false);
      expect(counts(db)).toEqual(['c1|2|null', 'c2|2|null', 'c3|1|null']);
    });

    it('受限管理員重發一批跨分校的異動：只補自己分校那班，別分校那班的人與數都不動；點別分校的列 → out-of-scope', async () => {
      const db = withChanges([
        change('c1', 'ses-1', { notify_error: 'boom' }),
        change('c3', 'ses-3', { notify_error: 'boom' }),
      ]);
      const client = db.client as unknown as { from: (t: string) => Record<string, unknown> };
      // 替身的 sessions 沒有分校：k1 放 c1、k2 放 c2（只改這支查詢的結果）
      for (const s of db.rows('sessions') as Record<string, unknown>[]) {
        (s['classes'] as Record<string, unknown>)['campus_id'] =
          s['class_id'] === 'k1' ? 'c1' : 'c2';
      }
      const scoped = (changeId: string) =>
        retryParentNotice(client as unknown as SupabaseClient, {
          orgId: A,
          actorUserId: 'u-admin',
          changeId,
          campusScope: ['c2'],
        });
      expect(await scoped('c1')).toBe('out-of-scope');
      expect(parentSent(db)).toEqual([]);
      expect(await scoped('c3')).toEqual({ sent: 1 });
      expect(parentSent(db)).toEqual(['u-lin|林小同 英文 B 班 10/21 調課']);
      expect(counts(db)).toEqual(['c1|null|boom', 'c3|1|null']);
    });

    it('重發別 org 的異動：找不到，不發', async () => {
      const db = withChanges([change('cx', 'ses-x', { org_id: B })]);
      const result = await retryParentNotice(db.client as SupabaseClient, {
        orgId: A,
        actorUserId: 'u-admin',
        changeId: 'cx',
        campusScope: null,
      });
      expect(result).toBe('not-found');
      expect(db.rows('notifications')).toEqual([]);
    });
  });

  // 學生帳號 v1（擁有者 12-07）：有帳號、在籍、帳號啟用的學生本人也收一則；內文不寫名字
  describe('學生本人', () => {
    const stu = (
      class_id: string,
      name: string,
      student: Record<string, unknown>,
      over: Record<string, unknown> = {},
    ) => {
      const e = enr(class_id, name, [par(`u-p-${name}`)], over);
      return {
        ...e,
        students: { ...e.students, is_active: true, account_active: true, ...student },
      };
    };
    const seedWithStudents = () => {
      const db = seed();
      return createMultiOrgDb({
        ...Object.fromEntries(
          ['sessions', 'schedules', 'staff', 'user_roles', 'notifications'].map((t) => [
            t,
            [...db.rows(t)],
          ]),
        ),
        enrollments: [
          stu('k1', '有帳號', { user_id: 'u-st' }, { id: 'e-st' }),
          // 同一位學生兩筆報名（同班）→ 只一則
          stu('k1', '有帳號', { user_id: 'u-st' }),
          stu('k1', '沒帳號', { user_id: null }),
          stu('k1', '帳號停用', { user_id: 'u-st-off', account_active: false }),
          stu('k1', '學生停用', { user_id: 'u-st-gone', is_active: false }),
          stu('k1', '已退班', { user_id: 'u-st-left' }, { effective_to: '2026-10-01' }),
        ],
      });
    };
    const studentSent = (db: ReturnType<typeof createMultiOrgDb>) =>
      db.rows('notifications').filter((n) => n['role'] === 'student');

    it('只有在籍、帳號啟用的那一位；同一位多筆報名只一則', async () => {
      const db = seedWithStudents();
      await run(db);
      expect(studentSent(db).map((n) => n['user_id'])).toEqual(['u-st']);
    });

    it('role student、去重鍵 student: 前綴、內文不寫名字、連課表、排進推播', async () => {
      const db = seedWithStudents();
      await run(db);
      expect(studentSent(db)[0]).toMatchObject({
        org_id: A,
        kind: 'schedule_change',
        dedupe_key: 'schedule_change:student:b1:k1',
        payload: {
          title: '數學 A 班 10/20 等 2 堂 調課',
          body: '數學 A 班 10/20 等 2 堂 調課',
          url: '/parent/schedule',
          sessionIds: ['ses-1', 'ses-2'],
        },
        push_status: 'pending',
      });
    });

    // 擁有者 1/1：補課還沒上完，請家長不能來要請假（#3471）
    it.each([
      ['還沒上的補課', 'makeup', '2026-10-19T04:00:00Z', true],
      ['上完才連結的補課', 'makeup', '2026-10-28T04:00:00Z', false],
      ['停課', 'cancellation', '2026-10-19T04:00:00Z', false],
    ] as const)(
      '%s：家長與學生那句「不能來的話」，老師沒有；上完的補課改寫不用再來',
      async (_n, change_type, now, has) => {
        vi.setSystemTime(new Date(now));
        const db = seedWithStudents();
        await notifyScheduleChange(db.client as SupabaseClient, {
          orgId: A,
          actorUserId: 'u-admin',
          rows: [{ session_id: 'ses-1', change_type }],
        });
        const bodies = (role: string) =>
          db
            .rows('notifications')
            .filter((n) => n['role'] === role)
            .map((n) => (n['payload'] as { body: string }).body.includes('不能來的話，'));
        expect(new Set([...bodies('parent'), ...bodies('student')])).toEqual(new Set([has]));
        expect(bodies('student')).toHaveLength(1);
        const told = (role: string) =>
          db
            .rows('notifications')
            .filter((n) => n['role'] === role)
            .map((n) => n['payload'] as { title: string; body: string });
        if (change_type === 'makeup' && !has) {
          const body = '10/27 上的數學 A 班算補課，不用再來一次。';
          expect(told('student')).toMatchObject([{ title: '數學 A 班 10/27 算補課', body }]);
          expect(told('parent').every((n) => n.body.endsWith(` ${body}`))).toBe(true);
        }
        expect(new Set(bodies('teacher'))).toEqual(new Set([false]));
      },
    );

    it('一則講兩個孩子、或一次好幾堂：連課表，寫到「請假」登記；學生本人請家長請假', async () => {
      const kid = (name: string, parent: string) =>
        enr('k1', name, [par(parent)], { id: `e-${name}` });
      const send = async (ids: string[]) => {
        const base = seed();
        const slots = { start_time: '18:00:00', end_time: '19:00:00' };
        const db = createMultiOrgDb({
          ...Object.fromEntries(
            ['schedules', 'staff', 'user_roles', 'notifications'].map((t) => [
              t,
              [...base.rows(t)],
            ]),
          ),
          sessions: base.rows('sessions').map((s) => ({ ...s, ...slots })),
          enrollments: [kid('甲', 'u-兩個'), kid('乙', 'u-兩個'), kid('丙', 'u-一個')],
        });
        await notifyScheduleChange(db.client as SupabaseClient, {
          orgId: A,
          actorUserId: 'u-admin',
          rows: ids.map((session_id) => ({ session_id, change_type: 'makeup' as const })),
        });
        return Object.fromEntries(
          db
            .rows('notifications')
            .filter((n) => n['role'] === 'parent')
            .map((n) => [n['user_id'], n['payload'] as { body: string; url: string }]),
        );
      };
      const toForm = '。不能來的話，請在上課前到「請假」登記。沒有請假又沒來，這堂課還是算上過。';
      const one = await send(['ses-1']);
      expect(one['u-兩個']).toMatchObject({
        body: expect.stringMatching(new RegExp(`${toForm}$`)),
        url: '/parent/schedule',
      });
      expect(one['u-一個']).toMatchObject({
        body: '丙 數學 A 班 10/27 補課。不能來的話，請在上課前請假。沒有請假又沒來，這堂課還是算上過。',
        url: '/parent/attendance?leave=1&date=2026-10-27&start=18:00&end=19:00&child=st-丙',
      });
      const many = await send(['ses-1', 'ses-2']);
      expect(many['u-一個']).toMatchObject({
        body: expect.stringMatching(new RegExp(`${toForm}$`)),
        url: '/parent/schedule?child=st-丙',
      });
    });

    // #3471：補課不用他來。課照上，不能寫停課；上完了不發
    it.each([
      ['還沒上', '2026-10-19T04:00:00Z', 1],
      ['已經上完', '2026-10-28T04:00:00Z', 0],
    ] as const)('補課不用來（%s）：家長寫孩子名與取消的餐，學生本人不寫餐', async (_n, now, n) => {
      vi.setSystemTime(new Date(now));
      const db = seedWithStudents();
      await notifyRosterChange(db.client as SupabaseClient, {
        orgId: A,
        actorUserId: 'u-admin',
        sessionId: 'ses-1',
        added: new Set(),
        removed: new Set(['e-st']),
        cancelledMeals: new Map([['st-有帳號', ['2026-10-27']]]),
      });
      const bodies = (role: string) =>
        db
          .rows('notifications')
          .filter((r) => r['role'] === role)
          .map((r) => r['payload'] as { title: string; body: string });
      const title = '數學 A 班 10/27 不用來';
      expect(bodies('parent')).toMatchObject(
        Array(n).fill({
          title,
          body: '有帳號 10/27 這堂補課不用來。訂的 1 份便當（10/27）已取消，不會收費',
        }),
      );
      expect(bodies('student')).toMatchObject(
        Array(n).fill({ title, body: '10/27 這堂補課不用來' }),
      );
      expect(db.rows('notifications')).toHaveLength(n * 2);
    });

    it('動手的人就是學生本人 → 他不收（同家長、老師）', async () => {
      const db = seedWithStudents();
      await run(db, 'u-st');
      expect(studentSent(db)).toEqual([]);
    });

    // #2924 A1（計畫席 12-09 裁 b）：寫回的通知數＝家長＋學生本人，畫面寫「已通知 N 人（家長與學生…）」
    it('寫回的通知數含學生本人：k1 四位家長＋一位學生＝5', async () => {
      const base = seedWithStudents();
      const db = createMultiOrgDb({
        ...Object.fromEntries(
          ['sessions', 'schedules', 'staff', 'user_roles', 'notifications', 'enrollments'].map(
            (t) => [t, [...base.rows(t)]],
          ),
        ),
        schedule_changes: [
          { id: 'c1', org_id: A, session_id: 'ses-1', batch_id: 'b1', notified_count: null },
        ],
      });
      await run(db);
      const parents = db.rows('notifications').filter((n) => n['role'] === 'parent').length;
      expect(parents).toBe(4);
      expect(db.rows('schedule_changes')[0]!['notified_count']).toBe(parents + 1);
    });

    it('家長照收（學生那則是另外一則，不取代家長的）', async () => {
      const db = seedWithStudents();
      await run(db);
      expect(
        db
          .rows('notifications')
          .filter((n) => n['role'] === 'parent')
          .map((n) => n['user_id']),
      ).toContain('u-p-有帳號');
    });
  });
});
