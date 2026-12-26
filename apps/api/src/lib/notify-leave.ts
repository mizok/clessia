import type { SupabaseClient } from '@supabase/supabase-js';
import type { Context } from 'hono';

import type { AppEnv } from '../index';
import { isCancelledSession } from './cancelled-session';
import { fetchAllPages } from './fetch-all-pages';
import { inChunks } from './in-chunks';
import { LEAVE_WINDOW_COLUMNS, leaveCoversSession, toLeaveWindow } from './leave-covers-session';
import { adminsForCampuses, notify, teachersForSessionGroups } from './notify';
import { groupByClass, shortDate } from './notify-schedule';
import { hasSessionEndedByNow } from './session-end-time';
import {
  ENROLLED_STATUS_OR,
  ENROLLED_STATUSES,
  ENROLLMENT_RANGE_COLUMNS,
  isEnrolledOn,
  toEnrollmentRange,
  type EnrollmentRangeRow,
} from './session-roster';
import { waitUntilFrom } from './wait-until';

/**
 * 有學生請了老師的課 → 那幾堂的老師（#1693 `leave_for_my_class`）。
 *
 * - 掛在管理員代請假（`POST /api/leaves`）與編輯假單新增的堂（`PATCH`，只傳新增的）；家長端請假（#1695）上線時用同一支
 * - `sessionIds` 是 `applyLeaveAttendance` 算出來蓋到的那幾堂（綁定堂次、時間窗、在籍都算過），不另算
 * - 依班分組、每班一則：老師只收自己班的；做這件事的人自己不收
 * - 不丟例外：假單已經寫入，失敗只記 `[notify]` log
 */
/** 這一組裡日期最早的那堂（同日取 id 小的），當作這一批的識別 */
function firstSessionId(g: { readonly dates: string[]; readonly sessionIds: string[] }): string {
  return g.sessionIds
    .map((id, i) => [g.dates[i]!, id] as const)
    .sort(([da, a], [db, b]) => da.localeCompare(db) || a.localeCompare(b))[0]![1];
}

export async function notifyLeaveForTeachers(
  supabase: SupabaseClient,
  input: { readonly orgId: string; readonly actorUserId: string } & LeaveNotice,
): Promise<void> {
  try {
    await sendLeaveNotices(supabase, input.orgId, input.actorUserId, [input]);
  } catch (err) {
    console.error('[notify] 請假通知失敗（假單已寫入）:', err instanceof Error ? err.message : err);
  }
}

interface LeaveNotice {
  readonly leaveId: string;
  readonly studentName: string;
  readonly sessionIds: readonly string[];
}

/** 一張假、一班一則。查詢句數固定，不隨假單張數成長（Workers 一次請求的 subrequest 有上限） */
async function sendLeaveNotices(
  supabase: SupabaseClient,
  orgId: string,
  actorUserId: string,
  leaves: readonly LeaveNotice[],
): Promise<void> {
  const allIds = [...new Set(leaves.flatMap((l) => l.sessionIds))];
  if (allIds.length === 0) return;
  const byClass = await groupByClass(
    supabase,
    orgId,
    allIds.map((id) => ({ session_id: id })),
  );
  const groups = new Map(
    leaves.flatMap((leave) =>
      [...byClass].flatMap(([classId, g]) => {
        const mine = g.sessionIds.flatMap((id, i) =>
          leave.sessionIds.includes(id) ? [{ id, date: g.dates[i]! }] : [],
        );
        if (mine.length === 0) return [];
        const group = {
          leave,
          classId,
          name: g.name,
          dates: mine.map((m) => m.date),
          sessionIds: mine.map((m) => m.id),
        };
        return [[`${leave.leaveId}:${classId}`, group] as const];
      }),
    ),
  );
  if (groups.size === 0) return;
  const recipients = await teachersForSessionGroups(supabase, orgId, groups, {
    excludeUserId: actorUserId,
  });
  await notify(
    supabase,
    [...groups].flatMap(([key, g]) => {
      const { leaveId, studentName } = g.leave;
      const first = shortDate([...g.dates].sort()[0]!);
      const count = g.dates.length > 1 ? ` 等 ${g.dates.length} 堂` : '';
      return (recipients.get(key) ?? []).map((userId) => ({
        orgId,
        userId,
        role: 'teacher' as const,
        kind: 'leave_for_my_class' as const,
        // 同一張假可以延長好幾次，每次只通知新增的堂：鍵帶這一批最早那堂，
        // 重送同一批仍然去重，延長（新的堂）就是新的一則
        dedupeKey: `leave:${leaveId}:${g.classId}:${firstSessionId(g)}`,
        // 標題就寫是誰、哪一班、哪天：老師在通知列表一眼看得到，不用點開（#2501）
        title: `${studentName}（${g.name}）請假 ${first}${count}`,
        body: `${studentName} 請假：${g.name} ${first}${count}`,
        url: '/teacher/schedule',
        leaveSessionIds: g.sessionIds,
      }));
    }),
  );
}

/**
 * 課堂**後來才**出現在假期裡（加開、整批產生、調課、改時間、復課）→ 補發請假通知給那幾堂的老師（#3307）。
 * 建假當下沒有這堂，`notifyLeaveForTeachers` 發不到。
 *
 * - 哪張假蓋到哪一堂用跟點名名單同一份判準（`leaveCoversSession`、`isEnrolledOn`）；停課的、已上完的不發
 * - 這張假已經通知過、沒有釋出的堂不再發：在假期內搬來搬去、同一次重送都是 0 則
 * - 不丟例外：課堂已經寫入，失敗只記 `[notify]` log
 */
export async function notifyLeavesOnSessions(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly actorUserId: string;
    readonly sessionIds: readonly string[];
  },
): Promise<void> {
  try {
    const covered = await leavesOnSessions(supabase, input.orgId, [...new Set(input.sessionIds)]);
    if (covered.length === 0) return;
    const { data, error } = await inChunks<{ dedupe_key: string; payload: LeaveNotePayload }>(
      covered.map((l) => l.leaveId),
      (part) =>
        supabase
          .from('notifications')
          .select('dedupe_key, payload')
          .eq('org_id', input.orgId)
          .eq('kind', 'leave_for_my_class')
          .or(part.map((id) => `dedupe_key.like."leave:${id}:*"`).join(',')),
      // 一個條件約 90 bytes，40 個一段，不會撞網址長度上限
      Array.from({ length: Math.ceil(covered.length / 40) }, (_, i) =>
        covered.slice(i * 40, (i + 1) * 40).map((l) => l.leaveId),
      ),
    );
    if (error) throw new Error(error.message);
    const told = new Set(
      data.flatMap((n) => {
        const leaveId = n.dedupe_key.split(':')[1];
        const released = n.payload.releasedSessionIds ?? [];
        return (n.payload.leaveSessionIds ?? [])
          .filter((id) => !released.includes(id))
          .map((id) => `${leaveId}:${id}`);
      }),
    );
    await sendLeaveNotices(
      supabase,
      input.orgId,
      input.actorUserId,
      covered.map((l) => ({
        ...l,
        sessionIds: l.sessionIds.filter((id) => !told.has(`${l.leaveId}:${id}`)),
      })),
    );
  } catch (err) {
    console.error(
      '[notify] 補發請假通知失敗（課堂已寫入）:',
      err instanceof Error ? err.message : err,
    );
  }
}

/** 這幾堂各被哪些假蓋到，依假單分組 */
async function leavesOnSessions(
  supabase: SupabaseClient,
  orgId: string,
  sessionIds: readonly string[],
): Promise<LeaveNotice[]> {
  const sessions = await inChunks<{
    id: string;
    class_id: string;
    session_date: string;
    start_time: string;
    end_time: string;
    status: string;
  }>(sessionIds, (part) =>
    supabase
      .from('sessions')
      .select('id, class_id, session_date, start_time, end_time, status')
      .eq('org_id', orgId)
      .in('id', part),
  );
  if (sessions.error) throw new Error(sessions.error.message);
  const upcoming = sessions.data.filter(
    (s) =>
      !isCancelledSession(s) &&
      !hasSessionEndedByNow({
        date: s.session_date,
        startTime: s.start_time.slice(0, 5),
        endTime: s.end_time.slice(0, 5),
      }),
  );
  if (upcoming.length === 0) return [];

  const dates = upcoming.map((s) => s.session_date).sort();
  const enrollments = await inChunks<Record<string, unknown>>(
    [...new Set(upcoming.map((s) => s.class_id))],
    async (part) => {
      const { rows, error } = await fetchAllPages((from, to) =>
        supabase
          .from('enrollments')
          .select(
            `class_id, ${ENROLLMENT_RANGE_COLUMNS},
             students!inner(name, leave_requests!inner(id, ${LEAVE_WINDOW_COLUMNS}))`,
          )
          .eq('org_id', orgId)
          .in('status', ENROLLED_STATUSES)
          .or(ENROLLED_STATUS_OR)
          .in('class_id', part)
          .lte('students.leave_requests.start_date', dates.at(-1)!)
          .gte('students.leave_requests.end_date', dates[0]!)
          .order('id')
          .range(from, to),
      );
      return { data: rows, error: error as { message: string } | null };
    },
  );
  if (enrollments.error) throw new Error(enrollments.error.message);

  // 同一人同一班可能有兩筆報名（退班當天重報），用 Set 去重
  const byLeave = new Map<string, { studentName: string; ids: Set<string> }>();
  for (const row of enrollments.data) {
    const range = toEnrollmentRange(row as unknown as EnrollmentRangeRow);
    const student = row['students'] as {
      name: string;
      leave_requests: Array<Record<string, unknown>>;
    };
    for (const leave of student.leave_requests) {
      const window = toLeaveWindow(leave);
      for (const s of upcoming) {
        if (s.class_id !== row['class_id'] || !isEnrolledOn(range, s.session_date, s.start_time))
          continue;
        const slot = {
          sessionId: s.id,
          date: s.session_date,
          startTime: s.start_time,
          endTime: s.end_time,
        };
        if (!leaveCoversSession(window, slot)) continue;
        const leaveId = leave['id'] as string;
        const hit = byLeave.get(leaveId) ?? { studentName: student.name, ids: new Set() };
        hit.ids.add(s.id);
        byLeave.set(leaveId, hit);
      }
    }
  }
  return [...byLeave].map(([leaveId, l]) => ({
    leaveId,
    studentName: l.studentName,
    sessionIds: [...l.ids],
  }));
}

/** 路由用：背景跑，沒有 ExecutionContext（測試）時才等它跑完。課堂寫入成功之後呼叫 */
export function queueLeavesOnSessions(
  c: Context<AppEnv>,
  sessionIds: readonly string[],
): Promise<void> {
  if (sessionIds.length === 0) return Promise.resolve();
  const job = notifyLeavesOnSessions(c.get('supabase'), {
    orgId: c.get('orgId'),
    actorUserId: c.get('userId'),
    sessionIds,
  });
  const wu = waitUntilFrom(c);
  if (!wu) return job;
  wu(job);
  return Promise.resolve();
}

interface LeaveNotePayload {
  readonly title: string;
  readonly body: string;
  readonly leaveSessionIds?: readonly string[];
  readonly releasedSessionIds?: readonly string[];
}

/**
 * 刪假或縮短假單 → 告訴釋出的那幾堂的老師「不請假了，會來上課」，原本的請假通知標「已取消」
 * （擁有者 12-25 R43，#3379）。
 *
 * - 一班一則，只列還沒上完的堂（`upcomingSessionIds`）；都上完了就不發
 * - 原本那則涵蓋的堂**全部**釋出才標「已取消」（不刪）；只釋出一部分不動內容，釋出過哪幾堂記在 payload
 * - 被釋出過的原通知換掉去重鍵：同一段之後又延長回來，`notifyLeaveForTeachers` 要能再發一則
 * - 取消通知的鍵帶原通知的建立時間：取消 → 延長 → 再取消是新的一則，同一次重送仍去重
 * - 不丟例外：假單已經改完，失敗只記 `[notify]` log
 */
export async function notifyLeaveReleased(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly actorUserId: string;
    readonly leaveId: string;
    readonly studentName: string;
    readonly releasedSessionIds: readonly string[];
    readonly upcomingSessionIds: readonly string[];
  },
): Promise<void> {
  try {
    if (input.releasedSessionIds.length === 0) return;
    const { data, error } = await supabase
      .from('notifications')
      .select('id, dedupe_key, payload, created_at')
      .eq('org_id', input.orgId)
      .eq('kind', 'leave_for_my_class')
      .like('dedupe_key', `leave:${input.leaveId}:%`);
    if (error) throw new Error(error.message);
    const notes = (data ?? []) as Array<{
      id: string;
      dedupe_key: string;
      payload: LeaveNotePayload;
      created_at: string;
    }>;

    if (input.upcomingSessionIds.length > 0) {
      const byClass = await groupByClass(
        supabase,
        input.orgId,
        input.upcomingSessionIds.map((id) => ({ session_id: id })),
      );
      const recipients = await teachersForSessionGroups(supabase, input.orgId, byClass, {
        excludeUserId: input.actorUserId,
      });
      await notify(
        supabase,
        [...byClass].flatMap(([classId, g]) => {
          const day = shortDate([...g.dates].sort()[0]!);
          const when = `${day}${g.dates.length > 1 ? ` 等 ${g.dates.length} 堂` : ''}`;
          const first = firstSessionId(g);
          const noticedAt = notes
            .filter((n) => n.payload.leaveSessionIds?.includes(first))
            .map((n) => n.created_at)
            .sort()
            .at(-1);
          return (recipients.get(classId) ?? []).map((userId) => ({
            orgId: input.orgId,
            userId,
            role: 'teacher' as const,
            kind: 'leave_for_my_class' as const,
            dedupeKey: `leave-cancel:${input.leaveId}:${classId}:${first}:${noticedAt ?? ''}`,
            title: `${input.studentName}（${g.name}）${when}不請假了，會來上課`,
            body: `${input.studentName} 不請假了，會來上課：${g.name} ${when}`,
            url: '/teacher/schedule',
          }));
        }),
      );
    }

    // ponytail: 一則一次 update（一張假的通知＝班數 × 老師數，個位數）；多到吃 subrequest 再改成一支 RPC
    const released = new Set(input.releasedSessionIds);
    const results = await Promise.all(
      notes.flatMap((n) => {
        const covers = n.payload.leaveSessionIds ?? [];
        const before = n.payload.releasedSessionIds ?? [];
        const now = covers.filter((id) => released.has(id) || before.includes(id));
        if (now.length === before.length) return [];
        const all = now.length === covers.length;
        return supabase
          .from('notifications')
          .update({
            dedupe_key: n.dedupe_key.includes(':released:')
              ? n.dedupe_key
              : `${n.dedupe_key}:released:${n.id}`,
            payload: {
              ...n.payload,
              releasedSessionIds: now,
              ...(all
                ? { title: `已取消：${n.payload.title}`, body: `已取消：${n.payload.body}` }
                : {}),
            },
          })
          .eq('org_id', input.orgId)
          .eq('id', n.id);
      }),
    );
    const failed = results.find((r) => r.error);
    if (failed?.error) throw new Error(failed.error.message);
  } catch (err) {
    console.error(
      '[notify] 取消請假通知失敗（假單已改完）:',
      err instanceof Error ? err.message : err,
    );
  }
}

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];

/**
 * 家長幫孩子請假 → 被請假的那幾堂所屬分校、有 `basic_operations`（或 `*`）的管理員（#1695 `leave_received`，
 * 設計稿 kb/wiki/specs/parent/leave.md §4）。
 *
 * - 一張假、一個管理員只收一則（`dedupe_key = leave:<leaveId>:<userId>`），不管蓋到幾堂幾班
 * - 分校由堂次的班推導（c1），不吃呼叫端；`sessionIds` 只是「真的改成請假的那幾堂」
 * - 標題「新的請假：王小明（10/20）」（日期是第一堂）；`retroactive`：蓋到的課有一堂已經開始 →
 *   「新的請假（補請）：…」（沒有人核對，方便行政事後看）
 * - 不丟例外：假單已經寫入，失敗只記 `[notify]` log
 */
export async function notifyLeaveForAdmins(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly leaveId: string;
    readonly studentName: string;
    readonly reason: string | null;
    readonly sessionIds: readonly string[];
    readonly retroactive: boolean;
  },
): Promise<void> {
  try {
    if (input.sessionIds.length === 0) return;
    const { data, error } = await supabase
      .from('sessions')
      .select('id, session_date, classes(name, campus_id)')
      .eq('org_id', input.orgId)
      .in('id', [...input.sessionIds]);
    if (error) throw new Error(error.message);
    const sessions = (
      (data ?? []) as Array<{
        id: string;
        session_date: string;
        classes:
          { name: string; campus_id: string } | Array<{ name: string; campus_id: string }> | null;
      }>
    )
      .map((s) => ({ ...s, cls: Array.isArray(s.classes) ? s.classes[0] : s.classes }))
      .sort((a, b) => a.session_date.localeCompare(b.session_date) || a.id.localeCompare(b.id));
    const campusIds = [...new Set(sessions.flatMap((s) => (s.cls ? [s.cls.campus_id] : [])))];
    if (campusIds.length === 0) return;
    const recipients = await adminsForCampuses(supabase, input.orgId, campusIds, {
      permission: 'basic_operations',
    });

    const first = sessions[0]!;
    const weekday = WEEKDAY[new Date(`${first.session_date}T00:00:00Z`).getUTCDay()];
    const count = sessions.length > 1 ? ` 等 ${sessions.length} 堂` : '';
    const reason = input.reason?.trim() ? `，原因：${input.reason.trim()}` : '';
    const body = `${input.studentName}的家長請假：${shortDate(first.session_date)}（${weekday}）${first.cls?.name ?? ''}${count}${reason}`;
    await notify(
      supabase,
      recipients.map((userId) => ({
        orgId: input.orgId,
        userId,
        role: 'admin' as const,
        kind: 'leave_received' as const,
        dedupeKey: `leave:${input.leaveId}:${userId}`,
        // #3309 G2-6：類別標籤已經是「家長請假」，標題要一眼看得出誰、哪天
        title: `新的請假${input.retroactive ? '（補請）' : ''}：${input.studentName}（${shortDate(first.session_date)}）`,
        body,
        url: '/admin/leave',
      })),
    );
  } catch (err) {
    console.error(
      '[notify] 家長請假通知管理員失敗（假單已寫入）:',
      err instanceof Error ? err.message : err,
    );
  }
}
