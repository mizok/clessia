import type { SupabaseClient } from '@supabase/supabase-js';

export type AttendanceMode = 'per_session' | 'daily_checkin';

/**
 * **點名方式只有分校一層**（擁有者 2026-12-05 裁定：拿掉機構層）。`campuses.attendance_mode`
 * NOT NULL，分校值直接生效，沒有 fallback。
 *
 * 讀不到分校（沒帶分校、別 org 的分校 id、課堂沒有分校）＝**沒有日到班的依據**，當隨堂點名：
 * 不會替任何課堂自動寫出席，出席交給點名。`classes.campus_id` NOT NULL、課堂事件的分校跟著班級，
 * 所以正常資料走不到這裡。
 */
export function pickAttendanceMode(campusMode: string | null | undefined): AttendanceMode {
  return (campusMode ?? 'per_session') as AttendanceMode;
}

/**
 * 讀某個分校的點名方式。**所有讀點名方式的地方都走這支（或批次版）**。
 * 分校查詢帶 `org_id`（c1）。讀失敗回 `error`，**呼叫端不要猜**（daily-checkins 在任何寫入前就停）。
 */
export async function resolveAttendanceMode(
  supabase: SupabaseClient,
  orgId: string,
  campusId: string | null | undefined,
): Promise<{ mode: AttendanceMode; error: null } | { mode: null; error: { message: string } }> {
  if (!campusId) return { mode: pickAttendanceMode(null), error: null };
  const campus = await supabase
    .from('campuses')
    .select('attendance_mode')
    .eq('id', campusId)
    .eq('org_id', orgId)
    .maybeSingle();
  if (campus.error) return { mode: null, error: { message: campus.error.message } };
  return {
    mode: pickAttendanceMode(
      (campus.data as { attendance_mode?: string | null } | null)?.attendance_mode,
    ),
    error: null,
  };
}

/**
 * `resolveAttendanceMode` 的批次版：一頁課堂跨好幾個分校時一支查詢讀完。
 * `campusIds` 沒給＝讀本 org 全部分校（打卡沒帶分校時，逐堂看課堂所在分校）。
 */
export async function resolveAttendanceModes(
  supabase: SupabaseClient,
  orgId: string,
  campusIds?: readonly string[],
): Promise<
  | { modeOf: (campusId: string | null | undefined) => AttendanceMode; error: null }
  | { modeOf: null; error: { message: string } }
> {
  if (campusIds && campusIds.length === 0) {
    return { modeOf: () => pickAttendanceMode(null), error: null };
  }
  let query = supabase.from('campuses').select('id, attendance_mode').eq('org_id', orgId);
  if (campusIds) query = query.in('id', [...campusIds]);
  const { data, error } = await query;
  if (error) return { modeOf: null, error: { message: error.message } };

  const byCampus = new Map(
    ((data ?? []) as Array<{ id: string; attendance_mode?: string | null }>).map((row) => [
      row.id,
      row.attendance_mode,
    ]),
  );
  return {
    modeOf: (campusId) => pickAttendanceMode(campusId ? byCampus.get(campusId) : null),
    error: null,
  };
}

/**
 * 多校範圍的模式（#2735 B；作業台、學生名冊「今日到班」共用）：一次只回一個 mode 的端點，
 * 看單一分校就用那間；**多校就逐間看**——有日到班的分校＝日到班，`dailyCampusIds` 限縮到那幾間
 * （全是日到班時 null＝範圍不動）；一間都沒有＝隨堂點名。
 * ponytail: 多校混用時隨堂那幾間的點名看板不出現在多校總覽，要兩種並陳再改回應形狀
 */
export function resolveScopeMode(r: {
  campusMode: string | null | undefined;
  singleCampus: string | null;
  campuses: readonly { id: string; mode: string | null }[];
}): { mode: AttendanceMode; dailyCampusIds: readonly string[] | null } {
  if (r.singleCampus) return { mode: pickAttendanceMode(r.campusMode), dailyCampusIds: null };
  const daily = r.campuses
    .filter((ca) => pickAttendanceMode(ca.mode) === 'daily_checkin')
    .map((ca) => ca.id);
  if (daily.length === 0) return { mode: 'per_session', dailyCampusIds: null };
  return {
    mode: 'daily_checkin',
    dailyCampusIds: daily.length === r.campuses.length ? null : daily,
  };
}
