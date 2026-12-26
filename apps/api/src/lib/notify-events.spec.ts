import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import { notifyNewApplication, notifyRenewalRequest } from './notify-events';

/**
 * #1693 各事件的排入點。替身真的套條件（`createMultiOrgDb`）：拿掉 org 或權限條件，
 * 「別的 org／沒有權限的收不到」那幾條就會紅。收件人推導本身由 `notify.spec.ts` 守。
 */

const A = 'org-a';
const B = 'org-b';

afterEach(() => vi.restoreAllMocks());

describe('notifyNewApplication（公開表單的申請 → 分校範圍＋manage_students 的管理員）', () => {
  const seed = () =>
    createMultiOrgDb({
      classes: [
        { id: 'k1', org_id: A, campus_id: 'c1' },
        { id: 'k2', org_id: A, campus_id: 'c2' },
        // 別的 org 的班，分校 id 剛好是 c2 —— 只有 classes 的 org 條件擋得住
        { id: 'kx', org_id: B, campus_id: 'c2' },
      ],
      courses: [
        { id: 'r1', org_id: A, campus_id: 'c1' },
        { id: 'rx', org_id: B, campus_id: 'c2' },
      ],
      staff: [
        { id: 's-c1', user_id: 'u-c1', org_id: A, status: 'active' },
        { id: 's-c2', user_id: 'u-c2', org_id: A, status: 'active' },
        { id: 's-noperm', user_id: 'u-noperm', org_id: A, status: 'active' },
      ],
      user_roles: [
        { user_id: 'u-c1', role: 'admin', permissions: ['manage_students'] },
        { user_id: 'u-c2', role: 'admin', permissions: ['manage_students'] },
        // 全分校但沒有 manage_students：點進申請頁是 403，不該收
        { user_id: 'u-noperm', role: 'admin', permissions: ['all_campuses'] },
      ],
      staff_campuses: [
        { staff_id: 's-c1', campus_id: 'c1' },
        { staff_id: 's-c2', campus_id: 'c2' },
      ],
      notifications: [],
    });

  const recipients = (db: ReturnType<typeof seed>) =>
    db
      .rows('notifications')
      .map((n) => n['user_id'])
      .sort();

  it('報名：班所在分校、有 manage_students 的管理員收到；內容、去重鍵、連結、不推播', async () => {
    const db = seed();
    await notifyNewApplication(db.client as SupabaseClient, {
      orgId: A,
      applicationId: 'app-1',
      kind: 'enrollment',
      studentName: '王小明',
      classIds: ['k1'],
    });
    expect(db.rows('notifications')).toEqual([
      expect.objectContaining({
        org_id: A,
        user_id: 'u-c1',
        role: 'admin',
        kind: 'application_received',
        dedupe_key: 'application:app-1',
        payload: { title: '新的報名申請', body: '王小明 送出報名申請', url: '/admin/applications' },
        push_status: 'skipped',
        push_error: 'ROLE_PUSH_DISABLED',
      }),
    ]);
  });

  it('跨分校的報名：取聯集', async () => {
    const db = seed();
    await notifyNewApplication(db.client as SupabaseClient, {
      orgId: A,
      applicationId: 'app-2',
      kind: 'enrollment',
      studentName: '王小明',
      classIds: ['k1', 'k2'],
    });
    expect(recipients(db)).toEqual(['u-c1', 'u-c2']);
  });

  it('別的 org 的班不算（就算分校 id 撞到）', async () => {
    const db = seed();
    await notifyNewApplication(db.client as SupabaseClient, {
      orgId: A,
      applicationId: 'app-3',
      kind: 'enrollment',
      studentName: '王小明',
      classIds: ['kx'],
    });
    expect(recipients(db)).toEqual([]);
  });

  it('試聽：看課程所在分校；別的 org 的課程不算', async () => {
    const db = seed();
    await notifyNewApplication(db.client as SupabaseClient, {
      orgId: A,
      applicationId: 'app-4',
      kind: 'trial',
      studentName: '李小華',
      courseIds: ['r1', 'rx'],
    });
    expect(db.rows('notifications')).toEqual([
      expect.objectContaining({
        user_id: 'u-c1',
        payload: { title: '新的試聽申請', body: '李小華 送出試聽申請', url: '/admin/applications' },
      }),
    ]);
  });

  // #3232：分校沒有被指派的人時原本整則沒人收；總管理者（`*`、沒有教職員資料）也收不到
  it('試聽：總管理者沒有教職員列也收到（課程所在分校沒有任何被指派的人）', async () => {
    const db = createMultiOrgDb({
      courses: [{ id: 'r9', org_id: A, campus_id: 'c9' }],
      staff: [],
      ba_user: [{ id: 'u-owner', orgId: A }],
      user_roles: [{ user_id: 'u-owner', role: 'admin', permissions: ['*'] }],
      staff_campuses: [],
      notifications: [],
    });
    await notifyNewApplication(db.client as SupabaseClient, {
      orgId: A,
      applicationId: 'app-9',
      kind: 'trial',
      studentName: '李小華',
      courseIds: ['r9'],
    });
    expect(db.rows('notifications').map((n) => n['user_id'])).toEqual(['u-owner']);
  });

  // #1731：家長 App 送的申請，去重鍵跟公開表單分開；試聽一次多門課合成一則（計畫席 10-19 Q7 (b)）
  it('家長 App 送的：去重鍵 parent_request:<kind>:<id>，多筆合成一則「送出 N 門」', async () => {
    const db = seed();
    await notifyNewApplication(db.client as SupabaseClient, {
      orgId: A,
      applicationId: 'req-1',
      source: 'parent',
      kind: 'trial',
      studentName: '李小華',
      courseIds: ['r1', 'r1'],
      requestCount: 2,
    });
    expect(db.rows('notifications')).toEqual([
      expect.objectContaining({
        user_id: 'u-c1',
        dedupe_key: 'parent_request:trial:req-1',
        payload: {
          title: '新的試聽申請',
          body: '李小華 送出 2 門試聽申請',
          url: '/admin/applications',
        },
      }),
    ]);
  });

  it('查詢失敗不丟例外，只記 [notify] log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = {
      from: () => {
        throw new Error('db down');
      },
    } as unknown as SupabaseClient;
    await expect(
      notifyNewApplication(broken, {
        orgId: A,
        applicationId: 'app-5',
        kind: 'enrollment',
        studentName: '王小明',
        classIds: ['k1'],
      }),
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[notify]'), 'db down');
  });
});

describe('notifyRenewalRequest（#1122 續課異動 → 那個班的分校＋manage_students 的管理員）', () => {
  const seed = () =>
    createMultiOrgDb({
      staff: [
        { id: 's-c1', user_id: 'u-c1', org_id: A, status: 'active' },
        { id: 's-c2', user_id: 'u-c2', org_id: A, status: 'active' },
        { id: 's-noperm', user_id: 'u-noperm', org_id: A, status: 'active' },
        { id: 's-fin', user_id: 'u-fin', org_id: A, status: 'active' },
      ],
      user_roles: [
        { user_id: 'u-c1', role: 'admin', permissions: ['manage_students'] },
        { user_id: 'u-c2', role: 'admin', permissions: ['manage_students'] },
        // 全分校但沒有 manage_students（處理入口在申請頁，進不去）
        { user_id: 'u-noperm', role: 'admin', permissions: ['all_campuses'] },
        // 同分校、只有 manage_finance：擋的是開單，但處理入口不是他的（Q6 (a)）
        { user_id: 'u-fin', role: 'admin', permissions: ['manage_finance'] },
      ],
      staff_campuses: [
        { staff_id: 's-c1', campus_id: 'c1' },
        { staff_id: 's-c2', campus_id: 'c2' },
        { staff_id: 's-fin', campus_id: 'c1' },
      ],
      notifications: [],
    });

  it('只發給該班分校、有 manage_students 的管理員；去重鍵、內容、連結', async () => {
    const db = seed();
    await notifyRenewalRequest(db.client as SupabaseClient, {
      orgId: A,
      requestId: 'rr-1',
      studentName: '王小明',
      campusId: 'c1',
      className: '國二數學 A',
    });
    expect(db.rows('notifications')).toEqual([
      expect.objectContaining({
        org_id: A,
        user_id: 'u-c1',
        role: 'admin',
        kind: 'renewal_request_received',
        dedupe_key: 'renewal_request:rr-1',
        payload: {
          title: '新的續課異動申請',
          body: '王小明 申請異動 國二數學 A，下期自動開單已暫停',
          url: '/admin/applications',
        },
      }),
    ]);
  });
});
