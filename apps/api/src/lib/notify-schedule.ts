import type { SupabaseClient } from '@supabase/supabase-js';
import type { Context } from 'hono';

import type { AppEnv } from '../index';
import type { ChangeType } from '../routes/sessions/change-log';
import {
  adminsForCampuses,
  notify,
  teachersForSessionGroups,
  type StaffNotification,
} from './notify';
import { fetchAllPages } from './fetch-all-pages';
import { inChunks } from './in-chunks';
import { queueLeavesOnSessions } from './notify-leave';
import {
  ENDED_WITH_CLASS_OR,
  ENROLLMENT_RANGE_COLUMNS,
  isOnDayRoster,
  toEnrollmentRange,
  type EnrollmentRangeRow,
} from './session-roster';
import { getCurrentTaipeiDateString } from './taipei-date';
import { waitUntilFrom } from './wait-until';
import { ID_CHUNK } from './org-scope';
import { type PushSlot, startsBeforeNextMorning } from './push-policy';
import { hasSessionEndedByNow } from './session-end-time';

/**
 * 課務異動 → 任課老師的站內通知（#1693 `schedule_change`）。
 *
 * - 輸入就是寫進 `schedule_changes` 的那幾列（不寫流水的換老師、班級批次復課自己湊同樣的形狀，Q3）
 * - **一批一班一則**：同一批（`batch_id`，單堂沒有就每次請求一顆）依班分組，每班的老師只收自己班的那則
 * - 收件人：該班那幾堂的老師（任課班 ∪ 實際上課 ∪ 代課／換老師的原老師與新老師），**做異動的人自己不收**
 * - **也發給管理員**（#1023，使用者 10-23）：範圍涵蓋該班分校、有 `basic_operations` 的管理員
 *   （同請假通知 leave_received，計畫席裁），種類跟老師同一組。設計見 kb/wiki/architecture/admin-schedule-change-notice.md
 * - **也發給該班家長**（#1100 #49，使用者 10-23）：見 `notifyParents`
 * - 不丟例外：業務寫入已經成功了。家長那段的結果寫回 `schedule_changes.notified_count`／`notify_error`
 *   （#2759，畫面寫「已通知 N 位家長」或「通知沒發出去」＋〔重發〕）；老師、管理員失敗只記 log
 */

/** `makeup_removed`＝補課不用他來（#3471）：課照上，不能寫停課 */
export type ScheduleNoticeKind = ChangeType | 'assign_teacher' | 'makeup_removed';

export interface ScheduleChangeNoticeRow {
  readonly session_id: string;
  readonly change_type: ScheduleNoticeKind;
  readonly batch_id?: string | null;
  /** 代課／換老師：原本上這堂的人 */
  readonly original_teacher_id?: string | null;
  /** 代課／換老師：接手的人 */
  readonly substitute_teacher_id?: string | null;
}

const LABEL: Record<ScheduleNoticeKind, string> = {
  reschedule: '調課',
  substitute: '代課',
  cancellation: '停課',
  uncancel: '復課',
  time_change: '改時間',
  makeup: '補課',
  creation: '加開課堂',
  assign_teacher: '換老師',
  makeup_removed: '不用來',
};

/** `2026-10-20` → `10/20` */
export const shortDate = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

export interface ScheduleChangeClassGroup {
  readonly name: string;
  /** 班的分校；管理員依它挑（#1023）。班沒有分校時 null */
  readonly campusId: string | null;
  readonly dates: string[];
  readonly sessionIds: string[];
  /** 每一堂現在的時段，順序同 `sessionIds` */
  readonly slots: SessionSlot[];
  /** 每一堂的補課名單（#3471），順序同 `sessionIds`；一般課堂是 null */
  readonly attendeeLists: Array<readonly string[] | null>;
  readonly extraStaffIds: string[];
}

interface SessionSlot extends PushSlot {
  readonly endTime: string | null;
}

const hhmm = (time: string | null | undefined) => time?.slice(0, 5) ?? null;

/** 這幾列課堂依班分組（只算本 org 的課堂），帶班名、日期、代課／換老師的兩端 */
export async function groupByClass(
  supabase: SupabaseClient,
  orgId: string,
  rows: readonly Omit<ScheduleChangeNoticeRow, 'change_type' | 'batch_id'>[],
): Promise<Map<string, ScheduleChangeClassGroup>> {
  // 課堂 id 切 ID_CHUNK 一批（#2230 ①）：整門課停用一次上千堂，一條 URL 會 414、這裡只記 log、
  // 通知整批沒發。**不能改走 pg 池**：這支在 waitUntil 背景跑，請求結束時池已經 end()
  // （`lib/get-auth.ts`）。ponytail: 每 100 堂一支 subrequest，上千堂的停用吃十幾支
  const ids = [...new Set(rows.map((r) => r.session_id))];
  const batches = await Promise.all(
    Array.from({ length: Math.ceil(ids.length / ID_CHUNK) }, (_, i) =>
      supabase
        .from('sessions')
        .select(
          'id, class_id, session_date, start_time, end_time, attendee_ids, classes(name, campus_id)',
        )
        .eq('org_id', orgId)
        .in('id', ids.slice(i * ID_CHUNK, (i + 1) * ID_CHUNK)),
    ),
  );
  const failed = batches.find((batch) => batch.error);
  if (failed?.error) throw new Error(failed.error.message);
  const data = batches.flatMap((batch) => batch.data ?? []);

  const byClass = new Map<string, ScheduleChangeClassGroup>();
  const rowBySession = new Map(rows.map((r) => [r.session_id, r]));
  for (const s of (data ?? []) as Array<{
    id: string;
    class_id: string;
    session_date: string;
    start_time: string | null;
    end_time: string | null;
    attendee_ids: string[] | null;
    classes:
      | { name: string; campus_id: string | null }
      | Array<{ name: string; campus_id: string | null }>
      | null;
  }>) {
    const cls = Array.isArray(s.classes) ? s.classes[0] : s.classes;
    const g = byClass.get(s.class_id) ?? {
      name: cls?.name ?? '',
      campusId: cls?.campus_id ?? null,
      dates: [],
      sessionIds: [],
      slots: [],
      attendeeLists: [],
      extraStaffIds: [],
    };
    g.dates.push(s.session_date);
    g.sessionIds.push(s.id);
    g.attendeeLists.push(s.attendee_ids);
    g.slots.push({
      date: s.session_date,
      startTime: hhmm(s.start_time),
      endTime: hhmm(s.end_time),
    });
    const r = rowBySession.get(s.id);
    for (const t of [r?.original_teacher_id, r?.substitute_teacher_id]) {
      if (t) g.extraStaffIds.push(t);
    }
    byClass.set(s.class_id, g);
  }
  return byClass;
}

export async function notifyScheduleChange(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly actorUserId: string;
    readonly rows: readonly ScheduleChangeNoticeRow[];
    /**
     * 收件人直接給報名 id，不看各堂當天在不在籍（#3365）：班級提前結束時報名同一個交易收到結束日，
     * 之後的課當天已經沒人在籍。整班結束連停權、待繳費的也通知（計畫席 12-26）
     */
    readonly recipients?: ReadonlySet<string>;
    /** 同一批取消的餐（班級提前結束）：班 id → 學生 id → 日期，只併進那一班的那則（#3459；一批好幾班 #3454） */
    readonly cancelledMeals?: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
  },
): Promise<void> {
  const { rows } = input;
  if (rows.length === 0) return;
  let changeIds: readonly string[] = [];
  try {
    // 對不到異動列（查詢失敗）不擋通知：通知照發，只是沒有列可寫回
    const link = await linkChangeRows(supabase, input.orgId, rows).catch((err: unknown) => {
      console.error(
        '[notify] 找不到課務異動列，通知數不寫回:',
        err instanceof Error ? err.message : err,
      );
      const first = rows[0]!;
      return { eventKey: first.batch_id ?? crypto.randomUUID(), ids: [] as string[] };
    });
    changeIds = link.ids;
    const eventKey = link.eventKey;
    const label = LABEL[rows[0]!.change_type];

    const byClass = await groupByClass(supabase, input.orgId, rows);
    if (byClass.size === 0) return;

    // 老師、管理員失敗不擋家長（#2759）：家長那段要寫回 schedule_changes，畫面靠它講「通知了幾位」
    try {
      await notifyStaff(supabase, input, eventKey, label, byClass);
    } catch (err) {
      console.error(
        '[notify] 課務異動通知老師／管理員失敗（異動已寫入）:',
        err instanceof Error ? err.message : err,
      );
    }

    const { counts } = await notifyParents(
      supabase,
      input.orgId,
      input.actorUserId,
      eventKey,
      rows[0]!.change_type,
      byClass,
      changeIds,
      input.recipients,
      input.cancelledMeals,
    );
    await recordParentNotice(supabase, input.orgId, byClass, changeIds, counts);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[notify] 課務異動通知失敗（異動已寫入）:', message);
    // 不吞（#2759）：失敗寫進那幾列，畫面寫「通知沒發出去」＋〔重發〕
    await recordParentNoticeError(supabase, input.orgId, changeIds, message);
  }
}

/**
 * 課務異動通知的標題（#2924 P2：收合時只看得到標題，原本「課務異動：停課」看不出哪班哪天；四種收件人同一句）：「國三英文 A 班 12/20 停課」、
 * 多堂「國三英文 A 班 12/20 等 3 堂 停課」。孩子名留在家長那則的內文。
 */
export function scheduleChangeTitle(
  g: Pick<ScheduleChangeClassGroup, 'name' | 'dates'>,
  label: string,
): string {
  const first = shortDate([...g.dates].sort()[0]!);
  const count = g.dates.length > 1 ? ` 等 ${g.dates.length} 堂` : '';
  return `${g.name} ${first}${count} ${label}`;
}

async function notifyStaff(
  supabase: SupabaseClient,
  input: { readonly orgId: string; readonly actorUserId: string },
  eventKey: string,
  label: string,
  byClass: ReadonlyMap<string, ScheduleChangeClassGroup>,
): Promise<void> {
  const bodyOf = (g: ScheduleChangeClassGroup) => {
    const first = shortDate([...g.dates].sort()[0]!);
    const count = g.dates.length > 1 ? ` 等 ${g.dates.length} 堂` : '';
    return `${g.name} ${first}${count || ' '}${label}`;
  };

  const recipients = await teachersForSessionGroups(supabase, input.orgId, byClass, {
    excludeUserId: input.actorUserId,
  });
  await notify(
    supabase,
    [...byClass].flatMap(([classId, g]) =>
      (recipients.get(classId) ?? []).map((userId) => ({
        orgId: input.orgId,
        userId,
        role: 'teacher' as const,
        kind: 'schedule_change' as const,
        dedupeKey: `schedule_change:${eventKey}:${classId}`,
        title: scheduleChangeTitle(g, label),
        body: bodyOf(g),
        url: '/teacher/schedule',
      })),
    ),
  );

  // 管理員那批排在老師之後：這裡失敗由呼叫端記 log，老師那批已經寫進去了
  // 一間分校查一次（整門課停課會跨很多班，每班查一次是 N 倍的查詢）
  const adminsByCampus = new Map<string, string[]>();
  for (const campusId of new Set([...byClass.values()].flatMap((g) => g.campusId ?? []))) {
    adminsByCampus.set(
      campusId,
      await adminsForCampuses(supabase, input.orgId, [campusId], {
        permission: 'basic_operations',
        excludeUserId: input.actorUserId,
      }),
    );
  }
  const rowsForAdmins: StaffNotification[] = [];
  for (const [classId, g] of byClass) {
    for (const userId of g.campusId ? (adminsByCampus.get(g.campusId) ?? []) : []) {
      rowsForAdmins.push({
        orgId: input.orgId,
        userId,
        role: 'admin' as const,
        kind: 'schedule_change' as const,
        // ⚠️ 要跟老師那則不同：UNIQUE(user_id, dedupe_key)，同時是老師和管理員的人會被吃掉一則
        dedupeKey: `schedule_change:admin:${eventKey}:${classId}`,
        title: scheduleChangeTitle(g, label),
        body: bodyOf(g),
        url: '/admin/changes',
      });
    }
  }
  await notify(supabase, rowsForAdmins);
}

/**
 * 這次通知對應的 `schedule_changes` 列與事件鍵（#2759）。
 *
 * - 批次：`batch_id` 就是事件鍵，那一批的每一列都算
 * - 單堂：剛寫進去的那一列（同堂同類型、沒有 batch_id、最新一筆），**事件鍵用它的 id** ——
 *   重發要算得出同一把去重鍵才擋得住重複；以前單堂用隨機 uuid，重發會讓家長收兩則
 * - 換老師（`assign_teacher`）不寫流水：沒有列可寫回，事件鍵照舊隨機
 */
async function linkChangeRows(
  supabase: SupabaseClient,
  orgId: string,
  rows: readonly ScheduleChangeNoticeRow[],
): Promise<{ eventKey: string; ids: string[] }> {
  const first = rows[0]!;
  if (first.batch_id) {
    if (first.change_type === 'assign_teacher') return { eventKey: first.batch_id, ids: [] };
    // 翻到底：一批超過 max_rows 1000 堂時，後面的列會漏掉、通知人數寫不回去（#3454）
    const batchId = first.batch_id;
    const { rows: data, error } = await fetchAllPages((from, to) =>
      supabase
        .from('schedule_changes')
        .select('id')
        .eq('org_id', orgId)
        .eq('batch_id', batchId)
        .order('id')
        .range(from, to),
    );
    if (error) throw new Error((error as { message?: string }).message ?? String(error));
    return { eventKey: batchId, ids: data.map((r) => r['id'] as string) };
  }
  if (first.change_type === 'assign_teacher') return { eventKey: crypto.randomUUID(), ids: [] };
  const { data, error } = await supabase
    .from('schedule_changes')
    .select('id')
    .eq('org_id', orgId)
    .eq('session_id', first.session_id)
    .eq('change_type', first.change_type)
    .is('batch_id', null)
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) throw new Error(error.message);
  const id = data?.[0]?.id as string | undefined;
  return id ? { eventKey: id, ids: [id] } : { eventKey: crypto.randomUUID(), ids: [] };
}

/** 寫回每列的家長數（以該列課堂所屬班為準），清掉上次的錯誤 */
async function recordParentNotice(
  supabase: SupabaseClient,
  orgId: string,
  byClass: ReadonlyMap<string, ScheduleChangeClassGroup>,
  changeIds: readonly string[],
  counts: ReadonlyMap<string, number>,
): Promise<void> {
  if (changeIds.length === 0) return;
  // 分段（#3454）：一批幾百堂時一條 URL 放不下，整段失敗、畫面寫成「通知沒發出去」
  const { data, error } = await inChunks<{ id: string; session_id: string }>(changeIds, (part) =>
    supabase.from('schedule_changes').select('id, session_id').eq('org_id', orgId).in('id', part),
  );
  if (error) throw new Error(error.message);
  const classOfSession = new Map<string, string>();
  for (const [classId, g] of byClass) for (const s of g.sessionIds) classOfSession.set(s, classId);
  // 同一個數字的列一起寫：一批通常一兩個班，就是一兩次更新
  const idsByCount = new Map<number, string[]>();
  for (const r of data) {
    const classId = classOfSession.get(r.session_id);
    // 不在這次發送範圍的班（受限管理員重發一批跨分校的異動）：不動它的數
    if (!classId) continue;
    const n = counts.get(classId) ?? 0;
    idsByCount.set(n, [...(idsByCount.get(n) ?? []), r.id]);
  }
  for (const [n, ids] of idsByCount) {
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      const { error: updateError } = await supabase
        .from('schedule_changes')
        .update({ notified_count: n, notify_error: null })
        .eq('org_id', orgId)
        .in('id', ids.slice(i, i + ID_CHUNK));
      if (updateError) throw new Error(updateError.message);
    }
  }
}

/** 失敗寫進那幾列；這裡再失敗就只剩 log 了 */
async function recordParentNoticeError(
  supabase: SupabaseClient,
  orgId: string,
  changeIds: readonly string[],
  message: string,
): Promise<void> {
  for (let i = 0; i < changeIds.length; i += ID_CHUNK) {
    const { error } = await supabase
      .from('schedule_changes')
      .update({ notify_error: message.slice(0, 500) })
      .eq('org_id', orgId)
      .in('id', changeIds.slice(i, i + ID_CHUNK));
    if (error) console.error('[notify] 寫回通知失敗狀態也失敗:', error.message);
  }
}

/**
 * 重發家長通知（#2759，`POST /api/sessions/changes/:id/notify-retry`）：重跑同一個事件的家長那段。
 * 去重鍵跟第一次一樣（`schedule_change:parent:<事件>:<班>`），`ignoreDuplicates` 讓已經收到的人
 * 不會再收一則，只補沒收到的。老師、管理員不重發。結果寫回同幾列；失敗丟例外（路由回 500），
 * 也寫進 notify_error。
 */
export async function retryParentNotice(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly actorUserId: string;
    readonly changeId: string;
    /** 呼叫者的分校範圍（null＝不限）：一批跨分校時，受限管理員只重發自己分校那幾班 */
    readonly campusScope: readonly string[] | null;
  },
): Promise<{ readonly sent: number } | 'not-found' | 'out-of-scope'> {
  const { data: change, error } = await supabase
    .from('schedule_changes')
    .select('id, session_id, change_type, batch_id')
    .eq('org_id', input.orgId)
    .eq('id', input.changeId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!change) return 'not-found';
  const batchId = change.batch_id as string | null;
  let rows: (ScheduleChangeNoticeRow & { id: string })[] = [
    {
      id: change.id as string,
      session_id: change.session_id as string,
      change_type: change.change_type as ChangeType,
    },
  ];
  if (batchId) {
    const { data: batch, error: batchError } = await supabase
      .from('schedule_changes')
      .select('id, session_id, change_type')
      .eq('org_id', input.orgId)
      .eq('batch_id', batchId);
    if (batchError) throw new Error(batchError.message);
    rows = (batch ?? []).map((r) => ({
      id: r.id as string,
      session_id: r.session_id as string,
      change_type: r.change_type as ChangeType,
    }));
  }
  const byClass = await groupByClass(supabase, input.orgId, rows);
  const scope = input.campusScope;
  const ownClass = [...byClass].find(([, g]) => g.sessionIds.includes(change.session_id as string));
  if (!ownClass) return 'not-found';
  if (scope && !(ownClass[1].campusId && scope.includes(ownClass[1].campusId))) {
    return 'out-of-scope';
  }
  if (scope) {
    for (const [classId, g] of byClass) {
      if (!g.campusId || !scope.includes(g.campusId)) byClass.delete(classId);
    }
  }
  const inScope = new Set([...byClass.values()].flatMap((g) => g.sessionIds));
  const changeIds = rows.filter((r) => inScope.has(r.session_id)).map((r) => r.id);
  try {
    const { counts, sent } = await notifyParents(
      supabase,
      input.orgId,
      input.actorUserId,
      batchId ?? (change.id as string),
      change.change_type as ChangeType,
      byClass,
      changeIds,
    );
    await recordParentNotice(supabase, input.orgId, byClass, changeIds, counts);
    return { sent };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await recordParentNoticeError(supabase, input.orgId, changeIds, message);
    throw err;
  }
}

/** 換老師、代課只留在系統裡看；其餘的孩子會白跑或漏掉，一定跳（R46） */
const NOT_PUSHED: ReadonlySet<ScheduleNoticeKind> = new Set(['substitute', 'assign_teacher']);

/** 這一則跳不跳手機、晚上照不照跳。`slots` 是那幾堂現在與原本的時段 */
function pushFor(changeType: ScheduleNoticeKind, slots: readonly SessionSlot[], now: Date) {
  const skipped = (error: string) => ({ status: 'skipped', error, night: false });
  if (NOT_PUSHED.has(changeType)) return skipped('KIND_PUSH_DISABLED');
  // 已經上完的課事後才改紀錄：不跳。調課看原本與新的，有一邊還沒上完就跳
  const ahead = slots.filter((s) => !hasSessionEndedByNow(s, now));
  if (ahead.length === 0) return skipped('SESSION_ENDED');
  return {
    status: 'pending',
    error: null,
    night: ahead.some((s) => startsBeforeNextMorning(s, now)),
  };
}

/** 調課、改時間之前的時段（課堂 id → 原時段）；其他異動沒有 */
async function originalSlots(
  supabase: SupabaseClient,
  orgId: string,
  changeType: ScheduleNoticeKind,
  changeIds: readonly string[],
): Promise<Map<string, SessionSlot>> {
  const out = new Map<string, SessionSlot>();
  if (changeType !== 'reschedule' && changeType !== 'time_change') return out;
  for (let i = 0; i < changeIds.length; i += ID_CHUNK) {
    const { data, error } = await supabase
      .from('schedule_changes')
      .select('session_id, original_session_date, original_start_time, original_end_time')
      .eq('org_id', orgId)
      .in('id', changeIds.slice(i, i + ID_CHUNK));
    if (error) throw new Error(error.message);
    for (const r of (data ?? []) as Array<Record<string, string | null>>) {
      if (!r['original_session_date']) continue;
      out.set(r['session_id']!, {
        date: r['original_session_date'],
        startTime: hhmm(r['original_start_time']),
        endTime: hhmm(r['original_end_time']),
      });
    }
  }
  return out;
}

/**
 * 課務異動 → 該班家長（#1100 #49，使用者 10-23 選「存檔時自動發」，計畫席批准的設計見 #1100）。
 *
 * - 收件人＝那幾堂**當天在籍**的學生（`isEnrolledOn`，作廢的報名不算）的家長：本 org、`status = 'active'`
 * - **一批一班一位家長一則**；同一位家長兩個孩子在同班 → 一則、兩個名字都列（計畫席 10-23）
 * - 去重鍵跟老師、管理員分開（`schedule_change:parent:…`），同一人兼兩種身分不會被吃掉
 * - **學生帳號（v1，擁有者 12-07）**：有帳號、在籍且帳號啟用的學生本人也收一則（role `student`、
 *   去重鍵 `schedule_change:student:…`），內文不寫名字（他就是本人）。帳單類不發給學生
 * - **會推播、不能關**（R46，#3399）：見 `pushFor`。停權日起的那幾堂不發給停權的學生與他的家長
 * - `payload.sessionIds`：展開「原本／改為」時用（即時從 `schedule_changes` 算，那支另做）
 * - 用**班級 id** 查在籍（URL 只有幾個班），不帶學生 id —— 整門課停課的學生可能上百位（`.in()` 414 坑）。
 *   這裡在 `waitUntil` 背景跑，請求的 pg pool 已經關了，不能改走 pool；用 `fetchAllPages` 翻到底
 */
async function notifyParents(
  supabase: SupabaseClient,
  orgId: string,
  actorUserId: string,
  eventKey: string,
  changeType: ScheduleNoticeKind,
  byClass: ReadonlyMap<string, ScheduleChangeClassGroup>,
  changeIds: readonly string[],
  // ponytail: 重發（retryParentNotice）不帶這個，提前結束那批重發會照各堂日期算、收不到人；要重發時再存進 schedule_changes
  recipients?: ReadonlySet<string>,
  cancelledMeals?: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>,
): Promise<{ counts: Map<string, number>; sent: number }> {
  /**
   * 班 id → 這次通知到的**人數＝家長＋學生本人**（#2759 寫回 schedule_changes.notified_count）。
   * #2924 A1（計畫席 12-09 裁 b）：學生本人也收一則，只數家長會讓「已通知 7 位家長」少算學生。
   * migration 上那欄的 COMMENT 寫「家長數」改不了（c3），以這裡為準；第一次發與重發都走這支
   */
  const counts = new Map<string, number>();
  const sessionDates = [...byClass.values()].flatMap((g) => g.dates).sort();
  if (sessionDates.length === 0) return { counts, sent: 0 };
  // 翻到底：一批（整門課停課）超過 PostgREST max_rows 1000 筆在籍時，一次撈會靜默截掉後面的家長（計畫席 10-23）
  const { rows: data, error } = await fetchAllPages((from, to) => {
    const q = supabase
      .from('enrollments')
      .select(
        `id, class_id, ${ENROLLMENT_RANGE_COLUMNS}, students(id, name, user_id, is_active, account_active, parent_student_relations(parents(user_id, org_id, status)))`,
      )
      .eq('org_id', orgId)
      .in('class_id', [...byClass.keys()])
      .neq('status', 'void');
    // 給了收件人：報名已經收到結束日，不能用各堂日期篩
    return (
      recipients
        ? q
        : q
            .lte('effective_from', sessionDates.at(-1)!)
            .or(`effective_to.is.null,effective_to.gte.${sessionDates[0]},${ENDED_WITH_CLASS_OR}`)
    )
      .order('id')
      .range(from, to);
  });
  if (error) throw new Error((error as { message?: string }).message ?? String(error));

  type Parent = { user_id: string | null; org_id: string; status: string };
  type Row = EnrollmentRangeRow & {
    id: string;
    class_id: string;
    students: {
      id: string;
      name: string;
      user_id: string | null;
      is_active: boolean;
      account_active: boolean;
      parent_student_relations: { parents: Parent | null }[];
    } | null;
  };
  const label = LABEL[changeType];
  const original = await originalSlots(supabase, orgId, changeType, changeIds);
  const now = new Date();
  const rows: Record<string, unknown>[] = [];
  for (const [classId, g] of byClass) {
    const push = pushFor(
      changeType,
      [...g.slots, ...g.sessionIds.flatMap((id) => original.get(id) ?? [])],
      now,
    );
    // 家長 user_id → 這一班裡他的孩子 id → 名字（同一位孩子多筆報名只算一次）
    const children = new Map<string, Map<string, string>>();
    /** 學生本人的帳號（同一位學生多筆報名只算一次） */
    const studentUsers = new Set<string>();
    for (const e of data as unknown as Row[]) {
      if (e.class_id !== classId || !e.students) continue;
      const st = e.students;
      if (recipients) {
        if (!recipients.has(e.id)) continue;
      } else {
        const range = toEnrollmentRange(e);
        // 停權日（含）起的課不通知（#3399）、補課只通知名單上的（#3471）：`isOnDayRoster` 一起判
        if (!g.dates.some((d, i) => isOnDayRoster(range, st.id, d, [g.attendeeLists[i] ?? null])))
          continue;
      }
      if (st.user_id && st.is_active && st.account_active && st.user_id !== actorUserId) {
        studentUsers.add(st.user_id);
      }
      for (const { parents: p } of e.students.parent_student_relations ?? []) {
        if (!p?.user_id || p.org_id !== orgId || p.status !== 'active') continue;
        if (p.user_id === actorUserId) continue;
        children.set(
          p.user_id,
          (children.get(p.user_id) ?? new Map()).set(e.students.id, e.students.name),
        );
      }
    }
    counts.set(classId, children.size + studentUsers.size);
    // 補課還沒上完的，請家長不能來要說（擁有者 12-26）；家長與學生本人才有這句
    const ask =
      changeType === 'makeup' && g.slots.some((s) => !hasSessionEndedByNow(s, now))
        ? '，不能來請告訴我們'
        : '';
    const first = shortDate([...g.dates].sort()[0]!);
    const count = g.dates.length > 1 ? ` 等 ${g.dates.length} 堂` : '';
    const off = changeType === 'makeup_removed';
    const what = off ? `${first} 這堂補課不用來` : `${g.name} ${first}${count} ${label}${ask}`;
    for (const [userId, kids] of children) {
      const names = [...kids.values()];
      rows.push({
        org_id: orgId,
        user_id: userId,
        role: 'parent',
        kind: 'schedule_change',
        dedupe_key: `schedule_change:parent:${eventKey}:${classId}`,
        payload: {
          title: scheduleChangeTitle(g, label),
          body: `${names.sort().join('、')} ${what}${mealLine(kids, cancelledMeals?.get(classId), !off)}`,
          // 只有一個孩子就帶他：點進去先切到這個孩子（#2497）；兩個以上不知道該切誰，維持目前選的
          url:
            kids.size === 1 ? `/parent/schedule?child=${[...kids.keys()][0]}` : '/parent/schedule',
          sessionIds: g.sessionIds,
          ...(push.night ? { nightPush: true } : {}),
        },
        push_status: push.status,
        push_error: push.error,
      });
    }
    for (const userId of studentUsers) {
      rows.push({
        org_id: orgId,
        user_id: userId,
        role: 'student',
        kind: 'schedule_change',
        dedupe_key: `schedule_change:student:${eventKey}:${classId}`,
        payload: {
          title: scheduleChangeTitle(g, label),
          body: what,
          url: '/parent/schedule',
          sessionIds: g.sessionIds,
          ...(push.night ? { nightPush: true } : {}),
        },
        push_status: push.status,
        push_error: push.error,
      });
    }
  }
  if (rows.length === 0) return { counts, sent: 0 };
  // 回寫進去的列＝這次新發的（去重鍵撞到的 ignoreDuplicates 不回）—— 重發時告訴行政補了幾則（#3309 G1-2）
  const { data: inserted, error: writeError } = await supabase
    .from('notifications')
    .upsert(rows, { onConflict: 'user_id,dedupe_key', ignoreDuplicates: true })
    .select('id');
  if (writeError) throw new Error(writeError.message);
  return { counts, sent: (inserted ?? []).length };
}

/**
 * 補課名單變了（#3471）：新加的收「補課」、拿掉的收「不用來」；老師與管理員不發（課沒變）。
 * 已經上完的不發「不用來」。
 * 沒有對應的課務異動，所以每次存檔自己一把鍵、不能重發；發不出去就丟例外，由路由告訴行政。
 */
export async function notifyRosterChange(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly actorUserId: string;
    readonly sessionId: string;
    /** 報名 id */
    readonly added: ReadonlySet<string>;
    readonly removed: ReadonlySet<string>;
    /** 拿掉的人一起取消的餐：學生 id → 日期 */
    readonly cancelledMeals: ReadonlyMap<string, readonly string[]>;
  },
): Promise<void> {
  const byClass = await groupByClass(supabase, input.orgId, [{ session_id: input.sessionId }]);
  const [classId] = byClass.keys();
  if (!classId) return;
  const send = (kind: 'makeup' | 'makeup_removed', recipients: ReadonlySet<string>) =>
    notifyParents(
      supabase,
      input.orgId,
      input.actorUserId,
      crypto.randomUUID(),
      kind,
      byClass,
      [],
      recipients,
      kind === 'makeup_removed' ? new Map([[classId, input.cancelledMeals]]) : undefined,
    );
  if (input.added.size > 0) await send('makeup', input.added);
  const ahead = byClass.get(classId)!.slots.some((s) => !hasSessionEndedByNow(s, new Date()));
  if (input.removed.size > 0 && ahead) await send('makeup_removed', input.removed);
}

/**
 * 取消的餐那句（#3459）：「之後訂的 2 份便當（2/2、2/3）已取消，不會收費」；兩個孩子以上前面帶名字。
 * 停用時連今天的一起取消，就不寫「之後」；補課不用來只有那一天，也不寫（`mayBeLater`）。
 * 只取消餐、沒有課被取消時，班級頁另外發一則（`notifyClassEndOnly`），用同一句
 */
export function mealSentence(
  kids: ReadonlyMap<string, string>,
  meals: ReadonlyMap<string, readonly string[]>,
  mayBeLater = true,
): string {
  const lines = [...kids]
    .filter(([id]) => (meals.get(id)?.length ?? 0) > 0)
    .sort(([, a], [, b]) => a.localeCompare(b))
    .map(([id, name]) => {
      const dates = meals.get(id)!;
      const who = kids.size > 1 ? name : '';
      const later = mayBeLater && !dates.includes(getCurrentTaipeiDateString()) ? '之後' : '';
      return `${who}${later}訂的 ${dates.length} 份便當（${dates.map(shortDate).join('、')}）已取消，不會收費`;
    });
  return lines.join('；');
}

const mealLine = (
  kids: ReadonlyMap<string, string>,
  meals: ReadonlyMap<string, readonly string[]> | undefined,
  mayBeLater: boolean,
) => {
  const line = meals ? mealSentence(kids, meals, mayBeLater) : '';
  return line ? `。${line}` : '';
};

/**
 * 班級提前結束、沒有課被取消（#3459）：家長收一則「國三衝刺班 1/30 結束」。只取消了餐的寫餐那句、只發給有餐的；
 * 課還沒排完就收班的（`ended`，#3404）全班都發，寫上到哪天為止。
 * 有課被取消時餐併進停課那則（`cancelledMeals`），不走這支。
 * ponytail: 收班、餐只發家長（學生本人的帳號不收餐費的事），班恢復也發學生本人；不擋業務、失敗只記 log
 */
export async function notifyClassEndOnly(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly actorUserId: string;
    readonly batchId: string;
    /** 一批好幾班時一班一則（#3454），不能只用 batchId 去重 */
    readonly classId: string;
    /** 班恢復時：一個家長的孩子標題不一樣才用這句 */
    readonly title: string;
    readonly ended?: {
      readonly studentIds: readonly string[];
      readonly sentence: string;
    };
    /**
     * 班恢復（#3469），學生 id → 他的標題與句子：每個人上到哪天不同。前面帶孩子名字（同班兩個孩子、只有一個
     * 勾回來時要分得出是誰），同一位家長併成一則。也發給學生本人 —— 收班的停課通知他收得到，不發他不知道班又要上
     */
    readonly reopened?: ReadonlyMap<string, { readonly title: string; readonly sentence: string }>;
    readonly cancelledMeals: ReadonlyMap<string, readonly string[]>;
  },
): Promise<number> {
  const { reopened } = input;
  const ids = [
    ...new Set([
      ...(input.ended?.studentIds ?? []),
      ...(reopened?.keys() ?? []),
      ...input.cancelledMeals.keys(),
    ]),
  ];
  if (ids.length === 0) return 0;
  const { data, error } = await supabase
    .from('students')
    .select(
      'id, name, user_id, is_active, account_active, parent_student_relations(parents(user_id, org_id, status))',
    )
    .eq('org_id', input.orgId)
    .in('id', ids);
  if (error) throw new Error(error.message);
  const children = new Map<string, Map<string, string>>();
  const studentUsers = new Map<string, { title: string; sentence: string }>();
  for (const st of (data ?? []) as unknown as Array<{
    id: string;
    name: string;
    user_id: string | null;
    is_active: boolean;
    account_active: boolean;
    parent_student_relations: {
      parents: { user_id: string | null; org_id: string; status: string } | null;
    }[];
  }>) {
    // 條件同 `notifyParents`
    const own = reopened?.get(st.id);
    if (
      own &&
      st.user_id &&
      st.is_active &&
      st.account_active &&
      st.user_id !== input.actorUserId
    ) {
      studentUsers.set(st.user_id, own);
    }
    for (const { parents: p } of st.parent_student_relations ?? []) {
      if (!p?.user_id || p.org_id !== input.orgId || p.status !== 'active') continue;
      if (p.user_id === input.actorUserId) continue;
      children.set(p.user_id, (children.get(p.user_id) ?? new Map()).set(st.id, st.name));
    }
  }
  /** 日期一樣的孩子併一句：「小華、小美 …繼續上到 2/28；小明 …繼續上到 2/10」 */
  const reopenedLine = (kids: ReadonlyMap<string, string>) => {
    const names = new Map<string, string[]>();
    for (const [id, name] of [...kids].sort(([, a], [, b]) => a.localeCompare(b))) {
      const sentence = reopened?.get(id)?.sentence;
      if (sentence) names.set(sentence, [...(names.get(sentence) ?? []), name]);
    }
    return [...names].map(([sentence, who]) => `${who.join('、')} ${sentence}`).join('；');
  };
  const titleOf = (kids: ReadonlyMap<string, string>) => {
    const titles = new Set([...kids.keys()].map((id) => reopened?.get(id)?.title ?? input.title));
    return titles.size === 1 ? [...titles][0]! : input.title;
  };
  const rows = [...children].map(([userId, kids]) => ({
    org_id: input.orgId,
    user_id: userId,
    role: 'parent',
    kind: 'schedule_change',
    dedupe_key: `schedule_change:parent:meals:${input.batchId}:${input.classId}`,
    payload: {
      title: titleOf(kids),
      body: [
        reopened ? reopenedLine(kids) : input.ended?.sentence,
        mealSentence(kids, input.cancelledMeals),
      ]
        .filter(Boolean)
        .join('。'),
      url: input.ended || reopened ? '/parent/schedule' : '/parent/meals',
    },
    push_status: 'pending',
    push_error: null,
  }));
  // 內文不寫名字：他就是本人
  for (const [userId, { title, sentence }] of studentUsers) {
    rows.push({
      org_id: input.orgId,
      user_id: userId,
      role: 'student',
      kind: 'schedule_change',
      dedupe_key: `schedule_change:student:reopen:${input.batchId}:${input.classId}`,
      payload: { title, body: sentence, url: '/parent/schedule' },
      push_status: 'pending',
      push_error: null,
    });
  }
  if (rows.length === 0) return 0;
  const { data: inserted, error: writeError } = await supabase
    .from('notifications')
    .upsert(rows, { onConflict: 'user_id,dedupe_key', ignoreDuplicates: true })
    .select('id');
  if (writeError) throw new Error(writeError.message);
  return (inserted ?? []).length;
}

/** 這幾種異動會讓課堂換到別的時段 —— 可能落進或搬出某張假，請假通知要跟上（#3307、#3409） */
const CHANGES_SLOT: ReadonlySet<ScheduleNoticeKind> = new Set([
  'creation',
  'reschedule',
  'time_change',
  'uncancel',
]);

/**
 * 路由用：背景跑（`waitUntil`），沒有 ExecutionContext（測試）時才等它跑完。
 * 一律在業務寫入（含 `schedule_changes`）成功之後呼叫。課堂換了時段的，順帶更新請假通知。
 */
export async function queueScheduleChangeNotice(
  c: Context<AppEnv>,
  rows: readonly ScheduleChangeNoticeRow[],
  options: {
    readonly recipients?: ReadonlySet<string>;
    readonly cancelledMeals?: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
  } = {},
): Promise<void> {
  const job = notifyScheduleChange(c.get('supabase'), {
    orgId: c.get('orgId'),
    actorUserId: c.get('userId'),
    rows,
    ...options,
  });
  const wu = waitUntilFrom(c);
  if (wu) wu(job);
  else await job;
  await queueLeavesOnSessions(
    c,
    rows.filter((r) => CHANGES_SLOT.has(r.change_type)).map((r) => r.session_id),
  );
}
