import type { SupabaseClient } from '@supabase/supabase-js';
import type { Context } from 'hono';

import type { AppEnv } from '../index';
import { fetchAllPages } from './fetch-all-pages';
import { shortDate } from './notify-schedule';
import {
  ENROLLMENT_RANGE_COLUMNS,
  isOnDayRoster,
  toEnrollmentRange,
  type EnrollmentRangeRow,
} from './session-roster';

/**
 * 聯絡簿（教務日誌，一班一天）**第一次發布** → 家長與學生本人的站內通知（#2862，計畫席 12-08）。
 *
 * - 收件人：那天在籍（`isEnrolledOn`、不算 void、停權日起不算）的每位學生 ——
 *   他的 active 家長各一則（**一位孩子一則**，去重鍵＝班＋日期＋學生），有帳號且啟用的學生本人一則
 * - 文案「〔班名〕12/8 的聯絡簿已發布」；家長那則標題前面加孩子名（#2924 P2：兩個孩子時收合就看得出是誰的）、點進去切到那個孩子
 * - 內文放**作業安排**（#3309 G3-1，原本是標題再寫一次）：教學紀錄是內部的、家長和學生看不到，不能放
 * - **會推播、可以自己關**（R46，#3399）：寫成 pending 交給排程；關掉的只是手機不跳，這裡照寫。
 *   去重鍵是一班一天，所以發布後再改內容不會再跳
 * - 做發布的人自己不收；不丟例外：發布已成功，失敗只記 `[notify]` log
 * - 走 supabase，用班級 id 查在籍、翻到底
 * - 回寫了通知的**人數**（同一位家長兩個孩子算一位）——老師發布完卡片寫「已發布・通知了 N 位」
 *   （#2924 第五輪 T1），所以路由等它寫完才回應，不丟背景
 */
export const CONTACT_BOOK_PUBLISHED = 'contact_book_published';

export async function notifyContactBookPublished(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly actorUserId: string;
    readonly classId: string;
    readonly className: string;
    readonly date: string;
    /** 日誌的作業安排（家長和學生看得到的那一欄） */
    readonly homework: string;
  },
): Promise<number> {
  const { orgId, classId, date } = input;
  const { rows: data, error } = await fetchAllPages((from, to) =>
    supabase
      .from('enrollments')
      .select(
        `id, ${ENROLLMENT_RANGE_COLUMNS}, students(id, name, user_id, is_active, account_active, parent_student_relations(parents(user_id, org_id, status)))`,
      )
      .eq('org_id', orgId)
      .eq('class_id', classId)
      .neq('status', 'void')
      .lte('effective_from', date)
      .or(`effective_to.is.null,effective_to.gte.${date}`)
      .order('id')
      .range(from, to),
  );
  if (error) throw new Error((error as { message?: string }).message ?? String(error));
  // 那天的課：只有補課而他不在名單上，就不通知（#3471）
  const { data: sessionRows, error: sessionError } = await supabase
    .from('sessions')
    .select('attendee_ids')
    .eq('org_id', orgId)
    .eq('class_id', classId)
    .eq('session_date', date)
    .neq('status', 'cancelled');
  if (sessionError) throw new Error(sessionError.message);
  const attendeeLists = ((sessionRows ?? []) as Array<{ attendee_ids: string[] | null }>).map(
    (s) => s.attendee_ids,
  );

  type Row = EnrollmentRangeRow & {
    students: {
      id: string;
      name: string;
      user_id: string | null;
      is_active: boolean;
      account_active: boolean;
      parent_student_relations: {
        parents: { user_id: string | null; org_id: string; status: string } | null;
      }[];
    } | null;
  };
  const title = `${input.className} ${shortDate(date)} 的聯絡簿已發布`;
  const body = contactBookBody(input.homework);
  const detail = `/parent/schedule?date=${date}&classId=${classId}`;
  const rows = new Map<string, Record<string, unknown>>();
  const push = (
    userId: string,
    role: 'parent' | 'student',
    key: string,
    title: string,
    body: string,
    url: string,
  ) =>
    rows.set(`${userId}|${key}`, {
      org_id: orgId,
      user_id: userId,
      role,
      kind: CONTACT_BOOK_PUBLISHED,
      dedupe_key: key,
      payload: { title, body, url },
    });
  for (const e of data as unknown as Row[]) {
    const st = e.students;
    if (!st || !isOnDayRoster(toEnrollmentRange(e), st.id, date, attendeeLists)) {
      continue;
    }
    if (st.user_id && st.is_active && st.account_active && st.user_id !== input.actorUserId) {
      push(
        st.user_id,
        'student',
        `${CONTACT_BOOK_PUBLISHED}:student:${classId}:${date}`,
        title,
        body,
        detail,
      );
    }
    for (const { parents: p } of st.parent_student_relations ?? []) {
      if (!p?.user_id || p.org_id !== orgId || p.status !== 'active') continue;
      if (p.user_id === input.actorUserId) continue;
      push(
        p.user_id,
        'parent',
        `${CONTACT_BOOK_PUBLISHED}:parent:${classId}:${date}:${st.id}`,
        // #2924 P2：一個家長兩個孩子時，收合的標題就要看得出是誰的
        `${st.name} ${title}`,
        body,
        `${detail}&child=${st.id}`,
      );
    }
  }
  if (rows.size === 0) return 0;

  const { error: writeError } = await supabase
    .from('notifications')
    .upsert([...rows.values()], { onConflict: 'user_id,dedupe_key', ignoreDuplicates: true });
  if (writeError) throw new Error(writeError.message);
  return new Set([...rows.values()].map((r) => r['user_id'])).size;
}

/** 通知內文最多幾個字；全文在點進去的課表裡 */
const BODY_MAX = 200;

/** 通知內文＝作業安排（#3309 G3-1）；沒寫作業就直說，太長截斷 */
export function contactBookBody(homework: string): string {
  const text = homework.trim();
  if (!text) return '這堂沒有作業。';
  return text.length > BODY_MAX ? `${text.slice(0, BODY_MAX - 1)}…` : text;
}

/** 路由用：發布成功之後等它寫完，回通知了幾位。不丟例外：發布已成功，失敗回 null、只記 log */
export function sendContactBookPublished(
  c: Context<AppEnv>,
  input: Omit<Parameters<typeof notifyContactBookPublished>[1], 'orgId' | 'actorUserId'>,
): Promise<number | null> {
  return notifyContactBookPublished(c.get('supabase'), {
    ...input,
    orgId: c.get('orgId'),
    actorUserId: c.get('userId'),
  }).catch((err: unknown) => {
    console.error('[notify] 聯絡簿發布通知失敗（發布已成功）:', err);
    return null;
  });
}
