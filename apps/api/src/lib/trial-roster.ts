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

export interface TrialSession {
  readonly sessionId: string;
  readonly classId: string;
  readonly eventId: string | null;
  readonly startTime: string | null;
  readonly endTime: string | null;
  readonly status: string;
  readonly className: string;
  readonly campusId: string | null;
}

interface TrialSessionRow {
  session_id: string;
  sessions: {
    class_id: string;
    event_id?: string | null;
    start_time?: string | null;
    end_time?: string | null;
    status?: string;
    classes?: { name?: string; campus_id?: string | null } | null;
  };
}

/**
 * 這位學生某一天試聽的堂（#3230）：刷卡、「他到了」替試聽堂寫出席、櫃台代刷列當天的課都讀這裡。
 * 條件跟 `trialStudentsOfSession` 同一份；讀失敗回 error，不能當成「沒有試聽」。
 * 給 `to` 就查整段區間（學生檔案的到班格，#3341）
 */
export async function trialSessionsOfStudentOn(
  supabase: Client,
  orgId: string,
  studentId: string,
  date: string,
  to = date,
): Promise<{ data: TrialSession[]; error: { message: string } | null }> {
  const { data, error } = await supabase
    .from('trial_sessions')
    .select(
      `session_id, trial_requests!inner(student_id, status, org_id),
       sessions!inner(class_id, session_date, event_id, start_time, end_time, status, classes(name, campus_id))`,
    )
    .eq('trial_requests.org_id', orgId)
    .eq('trial_requests.student_id', studentId)
    .in('trial_requests.status', TRIAL_ROSTER_STATUSES)
    .gte('sessions.session_date', date)
    .lte('sessions.session_date', to);
  if (error) return { data: [], error };
  return {
    data: ((data ?? []) as TrialSessionRow[]).map(({ session_id, sessions: s }) => ({
      sessionId: session_id,
      classId: s.class_id,
      eventId: s.event_id ?? null,
      startTime: s.start_time ?? null,
      endTime: s.end_time ?? null,
      status: s.status ?? 'scheduled',
      className: s.classes?.name ?? '',
      campusId: s.classes?.campus_id ?? null,
    })),
    error: null,
  };
}

interface ChildClient {
  from(table: string, studentIdColumn: string): { select(columns: string): any };
}

/**
 * 孩子試聽那幾堂的出勤事件 id：`GET /api/me/attendance`（出勤紀錄清單）不列試聽、不算本月缺席。
 * 家長出缺席頁讀的是 `/days`，那支列出試聽堂並標 `trial`（#3230）。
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
