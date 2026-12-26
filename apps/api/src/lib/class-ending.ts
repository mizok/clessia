import type { SupabaseClient } from '@supabase/supabase-js';
import type { PoolClient } from 'pg';

import { resolveCampusScope } from './campus-scope';
import { hasPermission } from './permissions';
import {
  CURRENT_ENROLLMENT_STATUSES,
  currentEnrollmentOr,
  currentEnrollmentSql,
} from './session-roster';
import { RECIPIENTS_SQL, type Recipient } from './staff-digests';
import { addDaysToDateString, taipeiDateOf } from './taipei-date';

/**
 * 班級快結束了（#3362，R26，擁有者 12-25 裁）。
 *
 * - **行政**：結束日前 14 天內，每日排程給班級所在分校、有 `manage_courses` 的管理員一則（收件人判準同
 *   `adminsForCampuses`，#3266）。去重鍵 `class_ending:<班>:<結束日>` —— 結束日改了會再發一次。
 *   沒有在班學生的班不發。
 * - **家長**：不自動收到；行政在班級頁按「通知家長」才發給該班在班學生的家長，每位家長一則。
 *   同一個結束日只發一次（再按回 `already`，畫面寫「已於 M/D 通知家長」），結束日改了可以再發。
 *   「發過了沒」直接查家長那則通知（不另開表，計畫席 12-25）。
 * - 「在班」一律用 #3311 的判準（`currentEnrollmentSql`／`currentEnrollmentOr`）。
 */
export const CLASS_ENDING_NOTICE_DAYS = 14;

/** 結束日在今天～今天＋14 天之內（結束當天還算） */
export const isEndingSoon = (endDate: string | null | undefined, today: string): boolean =>
  !!endDate && endDate >= today && endDate <= addDaysToDateString(today, CLASS_ENDING_NOTICE_DAYS);

const adminKey = (classId: string, endDate: string) => `class_ending:${classId}:${endDate}`;
const parentKey = (classId: string, endDate: string) =>
  `class_ending_parents:${classId}:${endDate}`;
const monthDay = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

export interface EndingCandidate {
  class_id: string;
  org_id: string;
  course_id: string;
  campus_id: string;
  name: string;
  end_date: string;
  students: number;
}

/**
 * `$1` 今天（台北）、`$2` org 範圍（null＝全部）、`$3` 天數。
 * 結束日落在窗內就算（不是只看「剛好第 14 天」）：排程漏跑一天、新開的班結束日本來就在 14 天內、
 * 結束日往前改，都還收得到；去重鍵擋重複。
 */
const CANDIDATES_SQL = `
SELECT * FROM (
  SELECT cl.id AS class_id, cl.org_id, cl.course_id, cl.campus_id, cl.name, cl.end_date::text AS end_date,
         (SELECT count(DISTINCT e.student_id)::int FROM enrollments e
           WHERE e.class_id = cl.id AND e.org_id = cl.org_id AND ${currentEnrollmentSql('e', '$1::date')}) AS students
  FROM classes cl
  WHERE ($2::uuid[] IS NULL OR cl.org_id = ANY($2)) AND cl.is_active
    AND cl.end_date BETWEEN $1::date AND $1::date + $3::int
    AND NOT EXISTS (SELECT 1 FROM notifications n
                     WHERE n.org_id = cl.org_id AND n.dedupe_key = 'class_ending:' || cl.id || ':' || cl.end_date)
) c
WHERE c.students > 0`;

interface AdminRow {
  org_id: string;
  user_id: string;
  dedupe_key: string;
  payload: { title: string; body: string; url: string };
}

/** 每個班 × 收件人一則：`manage_courses`、分校範圍包含班級的分校（`null`＝全分校） */
export function classEndingNotifications(
  candidates: readonly EndingCandidate[],
  recipients: readonly Recipient[],
): AdminRow[] {
  const eligible = recipients
    .filter((r) => hasPermission(r.permissions, 'manage_courses'))
    .map((r) => ({
      ...r,
      scope: resolveCampusScope({
        roles: r.roles,
        permissions: r.permissions,
        assignedCampusIds: r.campus_ids,
      }),
    }));
  return candidates.flatMap((c) => {
    const payload = {
      title: `${c.name} ${monthDay(c.end_date)} 結束`,
      body: `還有 ${c.students} 位在班。要延長結束日或通知家長，到班級頁處理`,
      url: `/admin/courses/${c.course_id}/classes/${c.class_id}`,
    };
    return eligible
      .filter((r) => r.org_id === c.org_id && (r.scope === null || r.scope.includes(c.campus_id)))
      .map((r) => ({
        org_id: c.org_id,
        user_id: r.user_id,
        dedupe_key: adminKey(c.class_id, c.end_date),
        payload,
      }));
  });
}

/** 排入行政的班級結束提醒，回寫進去的筆數。`today` 是台北日期 */
export async function enqueueClassEndingNotices(
  db: PoolClient,
  today: string,
  orgs: string[] | null,
): Promise<number> {
  const { rows: candidates } = await db.query<EndingCandidate>(CANDIDATES_SQL, [
    today,
    orgs,
    CLASS_ENDING_NOTICE_DAYS,
  ]);
  if (candidates.length === 0) return 0;
  const { rows: staff } = await db.query<Recipient>(RECIPIENTS_SQL, [
    [...new Set(candidates.map((c) => c.org_id))],
  ]);
  const rows = classEndingNotifications(candidates, staff);
  if (rows.length === 0) return 0;
  const { rowCount } = await db.query(
    `INSERT INTO notifications (org_id, user_id, role, kind, dedupe_key, payload, push_status, push_error)
     SELECT x.org_id, x.user_id, 'admin', 'class_ending', x.dedupe_key, x.payload, 'skipped', 'ROLE_PUSH_DISABLED'
     FROM unnest($1::uuid[], $2::text[], $3::text[], $4::jsonb[]) AS x(org_id, user_id, dedupe_key, payload)
     ON CONFLICT (user_id, dedupe_key) DO NOTHING`,
    [
      rows.map((r) => r.org_id),
      rows.map((r) => r.user_id),
      rows.map((r) => r.dedupe_key),
      rows.map((r) => JSON.stringify(r.payload)),
    ],
  );
  return rowCount ?? 0;
}

interface ClassRow {
  id: string;
  name: string;
  end_date: string | null;
  is_active: boolean;
}

interface RosterRow {
  student_id: string;
  students: {
    name: string;
    parent_student_relations: Array<{
      parents: { user_id: string | null; org_id: string; status: string } | null;
    }>;
  } | null;
}

async function loadClass(supabase: SupabaseClient, orgId: string, classId: string) {
  const { data, error } = await supabase
    .from('classes')
    .select('id, name, end_date, is_active')
    .eq('id', classId)
    .eq('org_id', orgId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data as ClassRow | null;
}

/** 在班學生（#3311）與他們的家長 */
async function loadRoster(
  supabase: SupabaseClient,
  orgId: string,
  classId: string,
  today: string,
): Promise<RosterRow[]> {
  const { data, error } = await supabase
    .from('enrollments')
    .select(
      'student_id, students(name, parent_student_relations(parents(user_id, org_id, status)))',
    )
    .eq('class_id', classId)
    .eq('org_id', orgId)
    .in('status', CURRENT_ENROLLMENT_STATUSES)
    .or(currentEnrollmentOr(today));
  if (error) throw new Error(error.message);
  return (data ?? []) as unknown as RosterRow[];
}

/** 家長那則最早寫入的台北日期；沒發過是 null */
async function parentsNotifiedOn(
  supabase: SupabaseClient,
  orgId: string,
  key: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('notifications')
    .select('created_at')
    .eq('org_id', orgId)
    .eq('role', 'parent')
    .eq('dedupe_key', key)
    .order('created_at', { ascending: true })
    .limit(1);
  if (error) throw new Error(error.message);
  const first = (data ?? [])[0] as { created_at: string } | undefined;
  return first ? taipeiDateOf(first.created_at) : null;
}

export interface ClassEndingStatus {
  readonly endDate: string;
  /** 在班學生數（#3311 判準） */
  readonly currentCount: number;
  /** 已通知家長的日期（台北）；沒發過是 null */
  readonly parentsNotifiedOn: string | null;
}

/** 班級頁的提示要的資料；不在 14 天窗內、班停用了（跟排程一致）或班不存在回 null */
export async function classEndingStatus(
  supabase: SupabaseClient,
  orgId: string,
  classId: string,
  today: string,
): Promise<ClassEndingStatus | null> {
  const cls = await loadClass(supabase, orgId, classId);
  if (!cls?.is_active || !isEndingSoon(cls.end_date, today)) return null;
  const endDate = cls.end_date!;
  const [roster, notifiedOn] = await Promise.all([
    loadRoster(supabase, orgId, classId, today),
    parentsNotifiedOn(supabase, orgId, parentKey(classId, endDate)),
  ]);
  return {
    endDate,
    currentCount: new Set(roster.map((r) => r.student_id)).size,
    parentsNotifiedOn: notifiedOn,
  };
}

export type NotifyEndingOutcome =
  | { readonly kind: 'not-found' }
  /** 停用的班走停課通知（#3365），不再發「M/D 結束」（計畫席 12-26） */
  | { readonly kind: 'inactive' }
  | { readonly kind: 'not-ending' }
  | { readonly kind: 'already'; readonly notifiedOn: string }
  | { readonly kind: 'no-parents' }
  | { readonly kind: 'sent'; readonly endDate: string; readonly parents: number };

/**
 * 行政按「通知家長」：該班在班學生的家長（本 org、active、有帳號）每人一則，推播照家長通知預設（排程送）。
 * ponytail: 先查再寫不是原子的；兩個人同時按只會兩邊都回 sent，通知本身由 UNIQUE(user_id, dedupe_key) 去重
 */
export async function notifyClassEndingParents(
  supabase: SupabaseClient,
  orgId: string,
  classId: string,
  today: string,
): Promise<NotifyEndingOutcome> {
  const cls = await loadClass(supabase, orgId, classId);
  if (!cls) return { kind: 'not-found' };
  if (!cls.is_active) return { kind: 'inactive' };
  if (!isEndingSoon(cls.end_date, today)) return { kind: 'not-ending' };
  const endDate = cls.end_date!;
  const key = parentKey(classId, endDate);
  const notifiedOn = await parentsNotifiedOn(supabase, orgId, key);
  if (notifiedOn) return { kind: 'already', notifiedOn };

  // 家長 user_id → 他在這班的孩子（名字）
  const children = new Map<string, Set<string>>();
  for (const r of await loadRoster(supabase, orgId, classId, today)) {
    for (const { parents: p } of r.students?.parent_student_relations ?? []) {
      if (!p?.user_id || p.org_id !== orgId || p.status !== 'active') continue;
      children.set(p.user_id, (children.get(p.user_id) ?? new Set()).add(r.students!.name));
    }
  }
  if (children.size === 0) return { kind: 'no-parents' };

  const { error } = await supabase.from('notifications').upsert(
    [...children].map(([userId, names]) => ({
      org_id: orgId,
      user_id: userId,
      role: 'parent',
      kind: 'class_ending',
      dedupe_key: key,
      payload: {
        title: `${cls.name} ${monthDay(endDate)} 結束`,
        body: `${[...names].sort().join('、')} 上的 ${cls.name} 到 ${monthDay(endDate)} 結束。之後要怎麼上課，請找櫃台`,
        url: '/parent/renewal',
      },
    })),
    { onConflict: 'user_id,dedupe_key', ignoreDuplicates: true },
  );
  if (error) throw new Error(error.message);
  return { kind: 'sent', endDate, parents: children.size };
}
