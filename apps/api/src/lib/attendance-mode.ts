import type { SupabaseClient } from '@supabase/supabase-js';

export type AttendanceMode = 'per_session' | 'daily_checkin';

/**
 * 分校的點名方式記成「哪幾段時間是刷卡」（`campuses.card_periods`，#3492、#3493）：課的下課時刻在段內＝刷卡，
 * 不在＝隨堂。切換只收尾或開一段，以前的課不會跟著改。每段左開右閉，沒寫下課時間的課當作當天 24:00。
 *
 * 點名方式只有分校一層（擁有者 2026-12-05 裁定），沒有機構層的 fallback。讀不到分校＝當隨堂：
 * 沒有刷卡的依據，就不替任何課自動寫出席。
 *
 * SQL 片段的別名：`s`＝課堂、`ca`＝分校。欄位 NOT NULL，前面可以直接加 `not`。跟下面 TS 那份是同一條規則。
 */
export const DAILY_SESSION_SQL = `ca.card_periods @> ((s.session_date + coalesce(s.end_time, time '24:00')) at time zone 'Asia/Taipei')`;
export const DAILY_NOW_SQL = `ca.card_periods @> now()`;
/**
 * 一整天只能講一種時（作業台、學生名冊）：看那天結束時。`date` 是 SQL 片段。
 * 約 1/1 切換：12/31 的 24:00 剛好是切換那刻，左開右閉算舊的；1/1 整天算新的。
 */
export const dayModeSql = (date: string): string =>
  `case when ca.card_periods @> ((${date} + time '24:00') at time zone 'Asia/Taipei')
        then 'daily_checkin' else 'per_session' end`;
/** 正在刷卡，或已經約好之後改刷卡：要發卡 */
export const USES_CARDS_SQL = `ca.card_periods && tstzrange(now(), null)`;

/** 一直是這種點名方式的分校，`card_periods` 要寫什麼（新增分校、整間切換） */
export const wholeCardPeriods = (mode: AttendanceMode): string =>
  mode === 'daily_checkin' ? '{("2000-01-01 00:00+08",)}' : '{}';

/** 一段刷卡的時間：`from` 不含、`to` 含；null＝沒有終點 */
export interface CardPeriod {
  readonly from: number;
  readonly to: number | null;
}

/** REST 讀回來的 `{("2026-03-01 00:00:00+08","2026-06-01 00:00:00+08"],(…,)}`；只有這一支解析 */
export function parseCardPeriods(text: string): CardPeriod[] {
  const at = (raw: string) => {
    const ms = Date.parse(raw.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'));
    if (Number.isNaN(ms)) throw new Error(`看不懂的刷卡時間段：${text}`);
    return ms;
  };
  const periods = [...text.matchAll(/\("([^"]+)",(?:"([^"]+)")?[\])]/g)].map((m) => ({
    from: at(m[1]!),
    to: m[2] ? at(m[2]) : null,
  }));
  // 有一段認不得就整個不收：悄悄少一段，那段時間的課會全部變成隨堂
  if (periods.length !== (text.match(/[[(]/g)?.length ?? 0) || !/^\{.*\}$/.test(text)) {
    throw new Error(`看不懂的刷卡時間段：${text}`);
  }
  return periods;
}

/** 正在刷卡，或已經約好之後改刷卡（同 `USES_CARDS_SQL`） */
export const periodsUseCards = (periods: readonly CardPeriod[]): boolean =>
  periods.some((p) => p.to === null || p.to >= Date.now());

/** 分校現在是哪一種（同 `DAILY_NOW_SQL`） */
export const modeNow = (periods: readonly CardPeriod[]): AttendanceMode =>
  inPeriods(periods, Date.now()) ? 'daily_checkin' : 'per_session';

const inPeriods = (periods: readonly CardPeriod[], at: number): boolean =>
  periods.some((p) => at > p.from && (p.to === null || at <= p.to));

export interface AttendanceModes {
  /** 這堂課照哪一種 */
  readonly ofSession: (
    campusId: string | null | undefined,
    session: { readonly date: string; readonly endTime: string | null },
  ) => AttendanceMode;
  /** 分校現在是哪一種 */
  readonly now: (campusId: string | null | undefined) => AttendanceMode;
  /** 正在刷卡，或已經約好之後改刷卡 */
  readonly usesCards: (campusId: string | null | undefined) => boolean;
}

/** 讀不到的分校（別的機構、沒帶）沒有任何一段＝隨堂 */
export function attendanceModes(
  byCampus: ReadonlyMap<string, readonly CardPeriod[]>,
): AttendanceModes {
  const of = (id: string | null | undefined) => (id ? byCampus.get(id) : undefined) ?? [];
  const mode = (daily: boolean): AttendanceMode => (daily ? 'daily_checkin' : 'per_session');
  return {
    ofSession: (id, { date, endTime }) =>
      mode(inPeriods(of(id), Date.parse(`${date}T${endTime ?? '24:00:00'}+08:00`))),
    now: (id) => modeNow(of(id)),
    usesCards: (id) => periodsUseCards(of(id)),
  };
}

/**
 * 讀分校的刷卡時間段。`campusIds` 沒給＝本機構全部分校。查詢帶 `org_id`（c1）。
 * 讀失敗回 `error`，**呼叫端不要猜**（刷卡在任何寫入前就停）。
 */
export async function loadAttendanceModes(
  supabase: SupabaseClient,
  orgId: string,
  campusIds?: readonly string[],
): Promise<{ modes: AttendanceModes; error: null } | { modes: null; error: { message: string } }> {
  if (campusIds && campusIds.length === 0)
    return { modes: attendanceModes(new Map()), error: null };
  let query = supabase.from('campuses').select('id, card_periods').eq('org_id', orgId);
  if (campusIds) query = query.in('id', [...campusIds]);
  const { data, error } = await query;
  if (error) return { modes: null, error: { message: error.message } };
  const rows = (data ?? []) as Array<{ id: string; card_periods: string }>;
  return {
    modes: attendanceModes(new Map(rows.map((r) => [r.id, parseCardPeriods(r.card_periods)]))),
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
  if (r.singleCampus)
    return { mode: (r.campusMode ?? 'per_session') as AttendanceMode, dailyCampusIds: null };
  const daily = r.campuses.filter((ca) => ca.mode === 'daily_checkin').map((ca) => ca.id);
  if (daily.length === 0) return { mode: 'per_session', dailyCampusIds: null };
  return {
    mode: 'daily_checkin',
    dailyCampusIds: daily.length === r.campuses.length ? null : daily,
  };
}
