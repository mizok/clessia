import type { SupabaseClient } from '@supabase/supabase-js';
import type { PoolClient } from 'pg';

import type { AttendanceMode } from './attendance-mode';
import { fillUncancelledAttendance } from './uncancel-attendance';

interface Queryable {
  query(text: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/** 分校點名方式的現況。日期都是台北的 `YYYY-MM-DD` */
export interface AttendanceModeState {
  readonly name: string;
  readonly mode: AttendanceMode;
  /** 已預約、還沒到的切換（最多一個） */
  readonly scheduled: { readonly mode: AttendanceMode; readonly from: string } | null;
  /** 這個月已經點過名或刷過卡：不能當天切，只能選下個月 1 號（R9 B，#3246） */
  readonly locked: boolean;
  readonly today: string;
  /** 下個月 1 號：預約只能選這天 */
  readonly nextMonth: string;
  /** 判斷用的那一刻；寫入用同一刻 */
  readonly at: string;
}

const other = (mode: AttendanceMode): AttendanceMode =>
  mode === 'daily_checkin' ? 'per_session' : 'daily_checkin';

/**
 * `$1` org、`$2` 分校、`$3` 時刻（只有測試給；平常 null＝資料庫現在幾點，不用伺服器的鐘）。
 *
 * - 鎖住（`locked`）：這個月到今天為止有出席／缺席，或有卡（不限分校的卡蓋到每一間）。`on_leave` 不算：
 *   請假會先替之後的堂寫好紀錄，算進來的話 1 號一到又被鎖住，跟畫面說的對不上。
 */
const STATE_SQL = `
select ca.name, t.at::text as at, ca.card_periods @> t.at as daily, d.today::text as today,
       (d.month + interval '1 month')::date::text as next_month,
       (select min(b.edge at time zone 'Asia/Taipei')::date::text
          from unnest(ca.card_periods) p
          cross join lateral (values (lower(p)), (upper(p))) b(edge)
         where b.edge > t.at) as scheduled_from,
       exists (select 1 from public.attendance_records ar
                 join public.events e on e.id = ar.event_id
                where ar.org_id = $1::uuid and ar.status in ('present', 'absent')
                  and e.campus_id = ca.id and e.event_date between d.month and d.today)
       or exists (select 1 from public.daily_checkins dc
                   where dc.org_id = $1::uuid and (dc.campus_id = ca.id or dc.campus_id is null)
                     and dc.checkin_date between d.month and d.today) as locked
  from public.campuses ca
  cross join lateral (select coalesce($3::timestamptz, clock_timestamp()) as at) t
  cross join lateral (select (t.at at time zone 'Asia/Taipei')::date as today,
                             date_trunc('month', t.at at time zone 'Asia/Taipei')::date as month) d
 where ca.org_id = $1::uuid and ca.id = $2::uuid`;

export async function loadAttendanceModeState(
  db: Queryable,
  orgId: string,
  campusId: string,
  at: string | null = null,
): Promise<AttendanceModeState | null> {
  const { rows } = await db.query(STATE_SQL, [orgId, campusId, at]);
  const row = rows[0];
  if (!row) return null;
  const mode: AttendanceMode = row['daily'] ? 'daily_checkin' : 'per_session';
  const from = row['scheduled_from'] as string | null;
  return {
    name: row['name'] as string,
    mode,
    scheduled: from ? { mode: other(mode), from } : null,
    locked: row['locked'] as boolean,
    today: row['today'] as string,
    nextMonth: row['next_month'] as string,
    at: row['at'] as string,
  };
}

export type SwitchError = 'NOT_FOUND' | 'LOCKED' | 'STALE' | 'ALREADY_STARTED';
export type SwitchResult =
  | { readonly error: SwitchError }
  | {
      readonly error: null;
      /** false＝本來就是這個結果（重複按），沒寫入 */
      readonly changed: boolean;
      readonly before: AttendanceModeState;
      readonly after: AttendanceModeState;
    };

/** 鎖住分校**之後**才讀時間與現況：等鎖的時候別人可能剛切換完 */
async function lockedState(
  db: PoolClient,
  orgId: string,
  campusId: string,
  at: string | null,
): Promise<AttendanceModeState | null> {
  await db.query(
    'select 1 from public.campuses where org_id = $1::uuid and id = $2::uuid for update',
    [orgId, campusId],
  );
  return loadAttendanceModeState(db, orgId, campusId, at);
}

/**
 * 從 `from` 起改成 `mode`。以前的時段原樣留著，還沒到的切換會被取代。每段左開右閉：剛好那刻下課的課照切換前。
 * 取消預約也是這支：從現在起照現在這種。
 */
async function write(
  db: PoolClient,
  orgId: string,
  campusId: string,
  mode: AttendanceMode,
  at: string,
  from: string,
): Promise<void> {
  // 改刷卡：現在以前的照舊，加一段從 `from` 起。改隨堂：全部收在 `from`（還沒到的起點也一起拿掉）
  const daily = mode === 'daily_checkin';
  await db.query(
    `update public.campuses
        set card_periods = card_periods * tstzmultirange(tstzrange(null, $3::timestamptz, '(]'))
                           ${daily ? "+ tstzmultirange(tstzrange($4::timestamptz, null, '()'))" : ''}
      where org_id = $1::uuid and id = $2::uuid`,
    daily ? [orgId, campusId, at, from] : [orgId, campusId, from],
  );
}

/**
 * 切換（`from: 'now'`）或預約（`from`＝下個月 1 號）。要在交易裡跑。
 *
 * 前端送的是畫面上寫的那個日期：跟這裡算的「下個月 1 號」不同＝畫面過期了（跨了月），擋下重讀，
 * 不然寫著 1/1 會約成 2/1。
 */
export async function switchAttendanceModeInTx(
  db: PoolClient,
  input: {
    readonly orgId: string;
    readonly campusId: string;
    readonly mode: AttendanceMode;
    readonly from: string;
    readonly at?: string;
  },
): Promise<SwitchResult> {
  const { orgId, campusId, mode, from } = input;
  const before = await lockedState(db, orgId, campusId, input.at ?? null);
  if (!before) return { error: 'NOT_FOUND' };

  const unchanged: SwitchResult = { error: null, changed: false, before, after: before };
  if (from === 'now') {
    // 還有預約時，「現在就是這種」不是他要的結果（之後會被換掉），請他重看
    if (before.mode === mode) return before.scheduled ? { error: 'STALE' } : unchanged;
    if (before.locked) return { error: 'LOCKED' };
  } else {
    if (before.scheduled?.mode === mode && before.scheduled.from === from) return unchanged;
    if (before.mode === mode || from !== before.nextMonth) return { error: 'STALE' };
  }

  await write(
    db,
    orgId,
    campusId,
    mode,
    before.at,
    from === 'now' ? before.at : `${from} 00:00+08`,
  );
  const after: AttendanceModeState =
    from === 'now'
      ? { ...before, mode, scheduled: null }
      : { ...before, scheduled: { mode, from } };
  return { error: null, changed: true, before, after };
}

/** 取消「之後改成 `mode`」的預約。已經到了就不動：不然 23:59 打開、00:01 才按會變成真的切換 */
export async function cancelScheduledModeInTx(
  db: PoolClient,
  input: {
    readonly orgId: string;
    readonly campusId: string;
    readonly mode: AttendanceMode;
    readonly at?: string;
  },
): Promise<SwitchResult> {
  const { orgId, campusId } = input;
  const before = await lockedState(db, orgId, campusId, input.at ?? null);
  if (!before) return { error: 'NOT_FOUND' };
  if (before.mode === input.mode) return { error: 'ALREADY_STARTED' };
  if (!before.scheduled) return { error: null, changed: false, before, after: before };

  await write(db, orgId, campusId, before.mode, before.at, before.at);
  return { error: null, changed: true, before, after: { ...before, scheduled: null } };
}

/** 今天還沒下課的堂數（停課不算；沒寫下課時間當 24:00） */
export async function countRemainingToday(
  db: Queryable,
  orgId: string,
  campusId: string,
): Promise<number> {
  const { rows } = await db.query(
    `select count(*)::int as n
       from public.sessions s
       join public.classes c on c.id = s.class_id
      where s.org_id = $1::uuid and c.campus_id = $2::uuid and s.status <> 'cancelled'
        and s.session_date = (now() at time zone 'Asia/Taipei')::date
        and (s.session_date + coalesce(s.end_time, time '24:00')) at time zone 'Asia/Taipei' > now()`,
    [orgId, campusId],
  );
  return rows[0]!['n'] as number;
}

/**
 * 切成刷卡那一刻剛好有人刷卡：那張卡可能只記到班、沒寫出席。補今天還沒下課的課（只補沒有的）。
 * 回 false＝沒補成，切換已經成立，要請行政看今天的名單。
 */
export async function fillAfterSwitch(
  db: Queryable,
  supabase: SupabaseClient,
  orgId: string,
  campusId: string,
): Promise<boolean> {
  try {
    const { rows } = await db.query(
      `select s.id, s.class_id, s.session_date::text as session_date
         from public.sessions s
         join public.classes c on c.id = s.class_id
        where s.org_id = $1::uuid and c.campus_id = $2::uuid and s.status <> 'cancelled'
          and s.session_date = (now() at time zone 'Asia/Taipei')::date`,
      [orgId, campusId],
    );
    const failed = await fillUncancelledAttendance(
      supabase,
      orgId,
      rows as Array<{ id: string; class_id: string; session_date: string }>,
    );
    return failed === undefined;
  } catch (err) {
    console.error('[attendance-mode] 切換後補今天的出席失敗:', err);
    return false;
  }
}
