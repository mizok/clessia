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
import { ENROLLED_STATUS_OR, ENROLLED_STATUSES, isEnrolledOn } from './session-roster';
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

/** 一張假、一班一組。查詢句數固定，不隨假單張數成長（Workers 一次請求的 subrequest 有上限） */
async function groupByLeaveAndClass<L extends LeaveNotice>(
  supabase: SupabaseClient,
  orgId: string,
  leaves: readonly L[],
) {
  const allIds = [...new Set(leaves.flatMap((l) => l.sessionIds))];
  const byClass = await groupByClass(
    supabase,
    orgId,
    allIds.map((id) => ({ session_id: id })),
  );
  return new Map(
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
}

async function sendLeaveNotices(
  supabase: SupabaseClient,
  orgId: string,
  actorUserId: string,
  leaves: readonly LeaveNotice[],
): Promise<void> {
  const groups = await groupByLeaveAndClass(supabase, orgId, leaves);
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
 * 課堂換了時段之後，讓那幾堂的老師手上的請假通知跟上（#3307、#3409）。加開、整批產生、調課、改時間、復課都走這裡。
 *
 * - **落進假期**（建假當下沒有這堂，`notifyLeaveForTeachers` 發不到）→ 補發請假通知
 * - **搬出假期** → 「不請假了，會來上課」，原通知標「已取消」，跟刪假、縮短同一支（`releaseLeaveNotices`）。
 *   「原本被蓋到」看的是發過、還沒釋出的請假通知：沒被通知過請假的老師，也不必告訴他取消
 * - 哪張假蓋到哪一堂用跟點名名單同一份判準（`leaveCoversSession`、`isEnrolledOn`）；停課的、已上完的不發
 * - 在假期內搬來搬去、同一次重送都是 0 則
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
  const { orgId, actorUserId } = input;
  try {
    const sessions = await loadLiveSessions(supabase, orgId, [...new Set(input.sessionIds)]);
    if (sessions.length === 0) return;
    const upcoming = sessions.filter((s) => !s.ended);
    const covered = await leavesOnSessions(supabase, orgId, upcoming);
    const notes = await notesOnSessions(
      supabase,
      orgId,
      sessions.map((s) => s.id),
    );
    const told = new Set(
      notes.flatMap((n) => unreleasedIds(n).map((id) => `${leaveIdOf(n)}:${id}`)),
    );
    const movedOut = await leavesMovedOff(supabase, orgId, sessions, told, covered);
    // 先釋出、再發新的：搬出這張假、落進同一人的另一張假時，兩則的順序才對
    await releaseLeaveNotices(supabase, orgId, actorUserId, notes, movedOut);
    await sendLeaveNotices(
      supabase,
      orgId,
      actorUserId,
      covered.map((l) => ({
        ...l,
        sessionIds: l.sessionIds.filter((id) => !told.has(`${l.leaveId}:${id}`)),
      })),
    );
  } catch (err) {
    console.error(
      '[notify] 課堂換時段的請假通知失敗（課堂已寫入）:',
      err instanceof Error ? err.message : err,
    );
  }
}

interface LiveSession {
  readonly id: string;
  readonly class_id: string;
  readonly session_date: string;
  readonly start_time: string;
  readonly end_time: string;
  readonly status: string;
  readonly ended: boolean;
}

/** 沒停課的那幾堂，帶上「已上完沒」 */
async function loadLiveSessions(
  supabase: SupabaseClient,
  orgId: string,
  sessionIds: readonly string[],
): Promise<LiveSession[]> {
  const { data, error } = await inChunks<Omit<LiveSession, 'ended'>>(sessionIds, (part) =>
    supabase
      .from('sessions')
      .select('id, class_id, session_date, start_time, end_time, status')
      .eq('org_id', orgId)
      .in('id', part),
  );
  if (error) throw new Error(error.message);
  return data
    .filter((s) => !isCancelledSession(s))
    .map((s) => ({
      ...s,
      ended: hasSessionEndedByNow({
        date: s.session_date,
        startTime: s.start_time.slice(0, 5),
        endTime: s.end_time.slice(0, 5),
      }),
    }));
}

const slotOf = (s: LiveSession) => ({
  sessionId: s.id,
  date: s.session_date,
  startTime: s.start_time,
  endTime: s.end_time,
});

/**
 * 涵蓋這幾堂的請假通知。
 * ponytail: payload 沒有索引，靠 org＋kind 篩完再比；通知多到變慢時加 GIN（要 migration）
 */
async function notesOnSessions(
  supabase: SupabaseClient,
  orgId: string,
  sessionIds: readonly string[],
): Promise<LeaveNote[]> {
  const { data, error } = await inChunks<LeaveNote>(
    sessionIds,
    (part) =>
      supabase
        .from('notifications')
        .select(LEAVE_NOTE_COLUMNS)
        .eq('org_id', orgId)
        .eq('kind', 'leave_for_my_class')
        .or(part.map((id) => `payload->leaveSessionIds.cs."[\\"${id}\\"]"`).join(',')),
    // 一個條件編碼後約 130 bytes，40 個一段，不會撞網址長度上限
    Array.from({ length: Math.ceil(sessionIds.length / 40) }, (_, i) =>
      sessionIds.slice(i * 40, (i + 1) * 40),
    ),
  );
  if (error) throw new Error(error.message);
  // 一則涵蓋好幾堂時會從不同段各撈到一次
  return [...new Map(data.map((n) => [n.id, n])).values()];
}

/** 通知過請假、現在那張假已經蓋不到的堂，依假單分組 */
async function leavesMovedOff(
  supabase: SupabaseClient,
  orgId: string,
  sessions: readonly LiveSession[],
  told: ReadonlySet<string>,
  covered: readonly CoveringLeave[],
): Promise<ReleasedLeave[]> {
  const leaveIds = [...new Set([...told].map((key) => key.split(':')[0]!))];
  const { data, error } = await inChunks<Record<string, unknown>>(leaveIds, (part) =>
    supabase
      .from('leave_requests')
      .select(
        `id, student_id, ${LEAVE_WINDOW_COLUMNS},
         students!inner(name, enrollments(class_id, effective_from, effective_to, last_day_until))`,
      )
      .eq('org_id', orgId)
      .in('id', part)
      .in('students.enrollments.status', ENROLLED_STATUSES)
      .or(ENROLLED_STATUS_OR, { referencedTable: 'students.enrollments' }),
  );
  if (error) throw new Error(error.message);
  return data.flatMap((leave) => {
    const leaveId = leave['id'] as string;
    const window = toLeaveWindow(leave);
    const off = sessions.filter(
      (s) => told.has(`${leaveId}:${s.id}`) && !leaveCoversSession(window, slotOf(s)),
    );
    if (off.length === 0) return [];
    const student = leave['students'] as {
      name: string;
      enrollments: Array<{
        class_id: string;
        effective_from: string;
        effective_to: string | null;
        last_day_until: string | null;
      }>;
    };
    // 說「會來上課」之前要確定他真的會來：還沒上完、那天在籍、沒有落進他的另一張假
    const coming = off.filter(
      (s) =>
        !s.ended &&
        student.enrollments.some(
          (e) =>
            e.class_id === s.class_id &&
            isEnrolledOn(
              {
                effectiveFrom: e.effective_from,
                effectiveTo: e.effective_to,
                lastDayUntil: e.last_day_until,
              },
              s.session_date,
              s.start_time,
            ),
        ) &&
        !covered.some((l) => l.studentId === leave['student_id'] && l.sessionIds.includes(s.id)),
    );
    return [
      {
        leaveId,
        studentName: student.name,
        releasedSessionIds: off.map((s) => s.id),
        sessionIds: coming.map((s) => s.id),
      },
    ];
  });
}

interface CoveringLeave extends LeaveNotice {
  readonly studentId: string;
}

/** 這幾堂各被哪些假蓋到，依假單分組 */
async function leavesOnSessions(
  supabase: SupabaseClient,
  orgId: string,
  upcoming: readonly LiveSession[],
): Promise<CoveringLeave[]> {
  if (upcoming.length === 0) return [];

  const dates = upcoming.map((s) => s.session_date).sort();
  const enrollments = await inChunks<Record<string, unknown>>(
    [...new Set(upcoming.map((s) => s.class_id))],
    async (part) => {
      const { rows, error } = await fetchAllPages((from, to) =>
        supabase
          .from('enrollments')
          .select(
            `class_id, student_id, effective_from, effective_to, last_day_until,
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
  const byLeave = new Map<string, { studentId: string; studentName: string; ids: Set<string> }>();
  for (const row of enrollments.data) {
    const range = {
      effectiveFrom: row['effective_from'] as string,
      effectiveTo: row['effective_to'] as string | null,
      lastDayUntil: row['last_day_until'] as string | null,
    };
    const student = row['students'] as {
      name: string;
      leave_requests: Array<Record<string, unknown>>;
    };
    for (const leave of student.leave_requests) {
      const window = toLeaveWindow(leave);
      for (const s of upcoming) {
        if (s.class_id !== row['class_id'] || !isEnrolledOn(range, s.session_date, s.start_time))
          continue;
        if (!leaveCoversSession(window, slotOf(s))) continue;
        const leaveId = leave['id'] as string;
        const hit = byLeave.get(leaveId) ?? {
          studentId: row['student_id'] as string,
          studentName: student.name,
          ids: new Set(),
        };
        hit.ids.add(s.id);
        byLeave.set(leaveId, hit);
      }
    }
  }
  return [...byLeave].map(([leaveId, l]) => ({
    leaveId,
    studentId: l.studentId,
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

const LEAVE_NOTE_COLUMNS = 'id, user_id, role, dedupe_key, payload, created_at';

interface LeaveNote {
  readonly id: string;
  readonly user_id: string;
  readonly role: string;
  readonly dedupe_key: string;
  readonly payload: LeaveNotePayload;
  readonly created_at: string;
}

/** 請假通知的鍵是 `leave:<假單>:…`，釋出後只在尾巴加字，第二段不變 */
const leaveIdOf = (n: LeaveNote): string => n.dedupe_key.split(':')[1]!;

const unreleasedIds = (n: LeaveNote): string[] =>
  (n.payload.leaveSessionIds ?? []).filter((id) => !n.payload.releasedSessionIds?.includes(id));

interface ReleasedLeave extends LeaveNotice {
  /** 這張假不再蓋到的堂；`sessionIds` 是其中要告訴老師「會來上課」的 */
  readonly releasedSessionIds: readonly string[];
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
      .select(LEAVE_NOTE_COLUMNS)
      .eq('org_id', input.orgId)
      .eq('kind', 'leave_for_my_class')
      .like('dedupe_key', `leave:${input.leaveId}:%`);
    if (error) throw new Error(error.message);
    await releaseLeaveNotices(
      supabase,
      input.orgId,
      input.actorUserId,
      (data ?? []) as unknown as LeaveNote[],
      [{ ...input, sessionIds: input.upcomingSessionIds }],
    );
  } catch (err) {
    console.error(
      '[notify] 取消請假通知失敗（假單已改完）:',
      err instanceof Error ? err.message : err,
    );
  }
}

/** `notifyLeaveReleased` 的核心，一次處理多張假；`notes` 是這些假發過的請假通知。查詢句數固定 */
async function releaseLeaveNotices(
  supabase: SupabaseClient,
  orgId: string,
  actorUserId: string,
  notes: readonly LeaveNote[],
  leaves: readonly ReleasedLeave[],
): Promise<void> {
  const groups = await groupByLeaveAndClass(supabase, orgId, leaves);
  if (groups.size > 0) {
    const recipients = await teachersForSessionGroups(supabase, orgId, groups, {
      excludeUserId: actorUserId,
    });
    await notify(
      supabase,
      [...groups].flatMap(([key, g]) => {
        const { leaveId, studentName } = g.leave;
        const day = shortDate([...g.dates].sort()[0]!);
        const when = `${day}${g.dates.length > 1 ? ` 等 ${g.dates.length} 堂` : ''}`;
        const first = firstSessionId(g);
        const noticedAt = notes
          .filter((n) => leaveIdOf(n) === leaveId && n.payload.leaveSessionIds?.includes(first))
          .map((n) => n.created_at)
          .sort()
          .at(-1);
        return (recipients.get(key) ?? []).map((userId) => ({
          orgId,
          userId,
          role: 'teacher' as const,
          kind: 'leave_for_my_class' as const,
          dedupeKey: `leave-cancel:${leaveId}:${g.classId}:${first}:${noticedAt ?? ''}`,
          title: `${studentName}（${g.name}）${when}不請假了，會來上課`,
          body: `${studentName} 不請假了，會來上課：${g.name} ${when}`,
          url: '/teacher/schedule',
        }));
      }),
    );
  }

  const releasedBy = new Map(leaves.map((l) => [l.leaveId, new Set(l.releasedSessionIds)]));
  const changed = notes.flatMap((n) => {
    const covers = n.payload.leaveSessionIds ?? [];
    const before = n.payload.releasedSessionIds ?? [];
    const now = covers.filter((id) => releasedBy.get(leaveIdOf(n))?.has(id) || before.includes(id));
    if (now.length === before.length) return [];
    const all = now.length === covers.length;
    return [
      {
        id: n.id,
        org_id: orgId,
        user_id: n.user_id,
        role: n.role,
        kind: 'leave_for_my_class',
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
      },
    ];
  });
  if (changed.length === 0) return;
  // 一句改完全部：每列都已存在，走 id 衝突那邊，只動這裡列出的欄位（已讀、推播狀態不碰）
  const { error } = await supabase.from('notifications').upsert(changed, { onConflict: 'id' });
  if (error) throw new Error(error.message);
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
