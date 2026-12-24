/**
 * 這堂課的試聽生（12-07 提案第二段 ④；計畫席 12-08 裁定）。
 *
 * 試聽掛在班的課堂上（`trial_sessions`）。點名名單把他們併進來、標「試聽」；點名與人工標到班的
 * 「在不在名單」判斷也認他們 —— 名單 GET 與寫入用同一支，不各寫一份。
 *
 * - 算的是**申請已排定或已完成**的（取消、退回待處理的 `trial_sessions` 已經刪掉，這裡再擋一次狀態）。
 * - 試聽生**不算在籍**（不進在籍人數、出勤率）；**不能請假**（只有出席／缺席，裁定 2）。
 * - `trial_sessions` 沒有 `org_id`，經 `trial_requests.org_id` 收（c1）。
 */

export const TRIAL_ROSTER_STATUSES = ['scheduled', 'completed'] as const;

export interface TrialRosterStudent {
  readonly studentId: string;
  readonly name: string;
  readonly grade: string | null;
  readonly school: string | null;
}

interface Row {
  trial_requests: {
    student_id: string;
    students?: {
      name?: string | null;
      grade?: string | null;
      schools?: { name?: string | null; short_name?: string | null } | null;
    } | null;
  } | null;
}

interface Client {
  from(table: string): any;
}

/** 讀失敗回 error（呼叫端回 500）—— 不能當成「沒有試聽生」 */
export async function trialStudentsOfSession(
  supabase: Client,
  orgId: string,
  sessionId: string | null | undefined,
): Promise<{ data: TrialRosterStudent[]; error: { message: string } | null }> {
  if (!sessionId) return { data: [], error: null };
  const { data, error } = await supabase
    .from('trial_sessions')
    .select(
      'trial_requests!inner(student_id, status, org_id, students(name, grade, schools(name, short_name)))',
    )
    .eq('session_id', sessionId)
    .eq('trial_requests.org_id', orgId)
    .in('trial_requests.status', TRIAL_ROSTER_STATUSES);
  if (error) return { data: [], error };
  const seen = new Map<string, TrialRosterStudent>();
  for (const row of (data ?? []) as Row[]) {
    const tr = row.trial_requests;
    if (!tr || seen.has(tr.student_id)) continue;
    seen.set(tr.student_id, {
      studentId: tr.student_id,
      name: tr.students?.name ?? '',
      grade: tr.students?.grade ?? null,
      school: tr.students?.schools?.short_name ?? tr.students?.schools?.name ?? null,
    });
  }
  return { data: [...seen.values()], error: null };
}

/** 這個學生那天有沒有試聽（退班生來試聽別班，機台照收，#3277）。`campusIds` 是 null＝不限分校 */
export async function hasTrialOn(
  supabase: Client,
  orgId: string,
  studentId: string,
  date: string,
  campusIds: readonly string[] | null,
): Promise<{ data: boolean; error: { message: string } | null }> {
  let query = supabase
    .from('trial_sessions')
    .select(
      'session_id, trial_requests!inner(student_id, status, org_id), sessions!inner(session_date, status, classes!inner(campus_id))',
    )
    .eq('trial_requests.org_id', orgId)
    .eq('trial_requests.student_id', studentId)
    .in('trial_requests.status', TRIAL_ROSTER_STATUSES)
    .eq('sessions.session_date', date)
    .neq('sessions.status', 'cancelled');
  if (campusIds) query = query.in('sessions.classes.campus_id', [...campusIds]);
  const { data, error } = await query.limit(1);
  return { data: (data ?? []).length > 0, error };
}

interface ChildClient {
  from(table: string, studentIdColumn: string): { select(columns: string): any };
}

/**
 * 孩子試聽那幾堂的出勤事件 id（④，計畫席 12-08 裁定 4）：試聽的點名不進家長出勤頁、不算本月缺席。
 * 走 childDb（家長範圍），再疊 `.eq('student_id', childId)` 縮到這個孩子。
 */
export async function trialEventIdsOfChild(
  childDb: ChildClient,
  childId: string,
): Promise<{ data: string[]; error: { message: string } | null }> {
  const { data, error } = await childDb
    .from('trial_requests', 'student_id')
    .select('trial_sessions(sessions(event_id))')
    .eq('student_id', childId);
  if (error) return { data: [], error };
  const ids = new Set<string>();
  for (const tr of (data ?? []) as Array<{
    trial_sessions?: Array<{ sessions?: { event_id?: string | null } | null }> | null;
  }>) {
    for (const ts of tr.trial_sessions ?? []) {
      if (ts.sessions?.event_id) ids.add(ts.sessions.event_id);
    }
  }
  return { data: [...ids], error: null };
}

/** PostgREST `not.in` 的值：`(a,b)`；沒有就不下條件 */
export function notInList(ids: readonly string[]): string {
  return `(${ids.join(',')})`;
}
