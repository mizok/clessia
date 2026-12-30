import { addDaysToDateString } from '@core/system-clock.service';
import type { AttendanceSessionStatus } from '../../../../core/attendance.service';
import type { ChangeLogEntry } from '@core/sessions.service';
import { CHANGE_TYPE_LABELS } from '@shared/components/change-log-list/change-log.util';
import { hasSessionEnded, hasSessionStarted } from '@shared/utils/session-time.util';

/**
 * 儀表板的狀態判斷——**規格 `kb/wiki/specs/admin/dashboard.md` ③ 的每一張表在這裡各是一支純函式**，
 * 元件只接資料、時鐘、互動。輸入的「現在」一律是 `taipeiWallClock(nowEpochMs())`（本地欄位＝台北），
 * 「今天」是 `todayTaipei`，不碰 `new Date()`。
 */

/**
 * 未點名課堂（待處理 C1）的篩選語意，**唯一的定義來源**——數字與落地頁的 `queryParams` 都從這裡產生（P1-6、#456）。
 * 窗＝今天和前 `lookbackDays` 天；`endedOnly` 排除今天還沒上完的課（#368）。`today` 是台北日期字串。
 */
export function pendingAttendanceQuery(
  today: string,
  lookbackDays: number,
): {
  dateFrom: string;
  dateTo: string;
  attendanceTaken: false;
  endedOnly: true;
  statuses: AttendanceSessionStatus[];
} {
  return {
    dateFrom: addDaysToDateString(today, -lookbackDays),
    dateTo: today,
    attendanceTaken: false,
    endedOnly: true,
    statuses: ['scheduled', 'completed'],
  };
}

/** 「現在」線插在哪一項前面：第一個開始時間晚於現在的那一項；都開始了回 -1（#2735 R4-2） */
export function nowLineIndex(
  times: readonly (string | null | undefined)[],
  nowMin: number,
): number {
  return times.findIndex((time) => {
    const start = toMinutes(time);
    return start !== null && start > nowMin;
  });
}

/** `HH:mm`（或 `HH:mm:ss`）→ 當日第幾分鐘；讀不出來回 null */
export function toMinutes(time: string | null | undefined): number | null {
  const m = /^(\d{1,2}):(\d{2})/.exec(time ?? '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** 該到沒到的原因：還在上（開始幾分鐘了）／已經下課 */
export type MissingReason = { kind: 'started'; minutes: number } | { kind: 'ended' };

/**
 * 「該到沒到」的唯一判定（#1314 D3）：他今天第一堂已經開始、而且那堂沒停課。
 * 第一堂對不到課表時只能用開始時間判斷，當作「還在上」。
 */
export function missingReason(
  first: { startTime: string | null; className: string } | null,
  sessions: readonly {
    startTime: string | null;
    endTime: string | null;
    className: string | null;
    status: string;
  }[],
  nowMinutes: number,
): MissingReason | null {
  const start = toMinutes(first?.startTime);
  if (first === null || start === null || nowMinutes < start) return null;

  const session = sessions.find(
    (s) => s.startTime === first.startTime && s.className === first.className,
  );
  if (session?.status === 'cancelled') return null;

  const end = toMinutes(session?.endTime);
  return end !== null && nowMinutes >= end
    ? { kind: 'ended' }
    : { kind: 'started', minutes: nowMinutes - start };
}

/** 紅字原因短句（A6：桌機手機同一句） */
export function missingText(reason: MissingReason): string {
  if (reason.kind === 'ended') return '已下課，今天沒掃碼';
  const { minutes } = reason;
  const span =
    minutes >= 60
      ? `${Math.floor(minutes / 60)} 小時${minutes % 60 ? ` ${minutes % 60} 分` : ''}`
      : `${minutes} 分鐘`;
  return `上課 ${span}了，還沒掃碼`;
}

// ── 一堂課的狀態（③D 課表列、③A 色面共用）────────────────────────────────

export interface SessionLike {
  status: string;
  takenAt: string | null | undefined;
  eventDate: string;
  startTime: string | null;
  endTime: string | null;
  className: string;
}

export type RowState = 'not_yet' | 'live' | 'overdue' | 'done' | 'cancelled';

export const ROW_LABEL: Record<RowState, string> = {
  not_yet: '還沒上',
  live: '正在上',
  overdue: '未點名',
  done: '已點名',
  cancelled: '已停課',
};

/** 停課 → 點了 → 上完了（未點名）→ 開始了（正在上）→ 還沒上。「未點名」的判準同 #2736 */
export function rowState(s: SessionLike, now: Date): RowState {
  if (s.status === 'cancelled') return 'cancelled';
  if (s.takenAt) return 'done';
  const time = { date: s.eventDate, startTime: s.startTime, endTime: s.endTime };
  if (hasSessionEnded(time, now)) return 'overdue';
  return hasSessionStarted(time, now) ? 'live' : 'not_yet';
}

const byStart = <T extends { startTime: string | null }>(a: T, b: T) =>
  (a.startTime ?? '99:99').localeCompare(b.startTime ?? '99:99');

/** 「今天 S 堂課（C 堂停課）」——總數含停課，跟課表列數對得上（#2736） */
function head(sessions: readonly SessionLike[]): string {
  const c = sessions.filter((s) => s.status === 'cancelled').length;
  return `今天 ${sessions.length} 堂課${c > 0 ? `（${c} 堂停課）` : ''}`;
}

/** AD2／AD3（兩種模式共用）；不是這兩種回 null */
function emptyDaySentence(sessions: readonly SessionLike[]): string | null {
  if (sessions.length === 0) return '今天沒有排課。';
  if (sessions.every((s) => s.status === 'cancelled')) {
    return sessions.length === 1 ? '今天的課停了。' : `今天的 ${sessions.length} 堂課都停了。`;
  }
  return null;
}

/** 「`{時} {班}`」＋同時有幾堂（≥2 才寫「等 n 堂」） */
function firstOf(list: readonly SessionLike[]): string {
  const [first] = [...list].sort(byStart);
  const at = `${first!.startTime?.slice(0, 5) ?? ''} ${first!.className}`.trim();
  return list.length >= 2 ? `${at}等 ${list.length} 堂` : at;
}

/** ③A 逐堂點名（M2）的色面句。判斷順序照規格表，由上往下第一個成立的就用 */
export function perSessionSentence(sessions: readonly SessionLike[], now: Date): string {
  const empty = emptyDaySentence(sessions);
  if (empty) return empty;

  const states = sessions.map((s) => ({ s, state: rowState(s, now) }));
  const held = states.filter((x) => x.state !== 'cancelled');
  const k = held.filter((x) => x.state === 'overdue').length;
  if (k > 0) return `${head(sessions)}，其中 ${k} 堂上完了還沒點名。`;
  if (held.every((x) => x.state === 'done')) return `${head(sessions)}，全部點完了。`;

  const live = held.filter((x) => x.state === 'live').map((x) => x.s);
  const time = (s: SessionLike) => ({
    date: s.eventDate,
    startTime: s.startTime,
    endTime: s.endTime,
  });
  const anyEnded = held.some((x) => hasSessionEnded(time(x.s), now));
  if (live.length > 0) {
    return anyEnded
      ? `${head(sessions)}，上完的都點了；${firstOf(live)}正在上。`
      : `${head(sessions)}，${firstOf(live)}正在上。`;
  }
  const started = held.some((x) => hasSessionStarted(time(x.s), now));
  const upcoming = held.filter((x) => !hasSessionStarted(time(x.s), now)).map((x) => x.s);
  if (!started)
    return `${head(sessions)}，第一堂 ${firstOf([...upcoming].sort(byStart).slice(0, 1))}。`;
  return `${head(sessions)}，上完的都點了；下一堂 ${firstOf([...upcoming].sort(byStart).slice(0, 1))}。`;
}

/** ③A 日到班（M1）的色面句。`roster`＝名冊人數、`expected`＝該到（不含請假）、`arrived`＝名冊上已到 */
export function dailySentence(
  sessions: readonly SessionLike[],
  counts: { roster: number; expected: number; arrived: number; onLeave: number },
): string {
  const empty = emptyDaySentence(sessions);
  if (empty) return empty;
  if (counts.roster === 0) return `${head(sessions)}，沒有該到的學生。`;
  if (counts.expected === 0) return `${head(sessions)}，名單上的 ${counts.onLeave} 位都請假了。`;
  if (counts.arrived === 0) return `${head(sessions)}，${counts.expected} 位該到，還沒有人到。`;
  return `${head(sessions)}，${counts.expected} 位該到，到了 ${counts.arrived} 位。`;
}

// ── 主段（③D）─────────────────────────────────────────────────────────────

/** 日到班、沒有該到沒到時的那一塊（D-D3／D-D4；#3073 圖＋標題＋副行）；名冊空、全請假時主段不畫（D-D7），回 null */
export function rosterLine(
  states: readonly ('missing' | 'unconfirmed' | 'arrived' | 'not_yet' | 'on_leave')[],
): { title: string; sub?: string } | null {
  if (states.some((s) => s === 'missing')) return null;
  if (states.some((s) => s === 'not_yet')) {
    return { title: '現在沒有該到沒到的人', sub: '課開始後還沒掃碼的學生會出現在這裡' };
  }
  // 試聽生還沒人確認：不能說「都到了」（#3230）
  if (states.some((s) => s === 'unconfirmed')) {
    return { title: '現在沒有該到沒到的人', sub: '試聽的學生有沒有來，還沒有人確認' };
  }
  if (!states.some((s) => s === 'arrived')) return null;
  return {
    title: states.some((s) => s === 'on_leave') ? '今天該到的都到了，其他請假' : '今天該到的都到了',
  };
}

/** 課表列與停課列的小字：課程 · 老師 · 代課，缺的跳過 */
export function sessionSubline(s: {
  courseName: string | null;
  teacherName: string | null;
  isSubstitute: boolean;
}): string {
  return [s.courseName, s.teacherName, s.isSubstitute ? '代課' : null].filter(Boolean).join(' · ');
}

// ── 待處理（③C）───────────────────────────────────────────────────────────

export type TodoKey = 'noCards' | 'untaken' | 'unbilled' | 'monthRun' | 'overdue';
/** `null` 還不知道、`'error'` 讀不到 */
export type TodoValue = number | 'error' | null;

const ZERO_TEXT: Record<TodoKey, string | null> = {
  overdue: '沒有逾期帳單',
  untaken: '今天和前 7 天上完的課都點了名',
  // 平常每天都有人刷卡，不入句
  noCards: null,
  // 待開單是季節性的，0 不入句
  unbilled: null,
  // 這個月的開帳跑過了是常態，不入句
  monthRun: null,
};

/**
 * 待處理的尾句：看得到、讀到、是 0 的項目收成一行。還有項目沒回來時回 null（等全部有結果才畫）；
 * 讀不到的不入句（不能說「沒有」）；全部是 0 時也回 null —— 那時畫「沒有待處理的事」那一塊（`todoCleared`）。
 */
export function todoTail(items: readonly { key: TodoKey; value: TodoValue }[]): string | null {
  if (todoCleared(items) || items.some((i) => i.value === null)) return null;
  const zeros = items
    .filter((i) => i.value === 0)
    .map((i) => ZERO_TEXT[i.key])
    .filter((t): t is string => t !== null);
  return zeros.length === 0 ? null : `${zeros.join('、')}。`;
}

/** 待處理清空（#3073，擁有者 12-17）：看得到的項目全部讀到 0 —— 不整區消失，畫小圖＋「沒有待處理的事」 */
export function todoCleared(items: readonly { value: TodoValue }[]): boolean {
  return items.length > 0 && items.every((i) => i.value === 0);
}

// ── 摺疊列（③E）───────────────────────────────────────────────────────────

/** E2 摘要：「王小明 · 1 筆」「王小明 等 2 位 · 3 筆」；`total` 用 `meta.total` */
export function leaveSummary(names: readonly string[], total: number): string {
  if (total === 0 || names.length === 0) return '沒有人請假';
  const people = [...new Set(names)];
  return `${people[0]}${people.length > 1 ? ` 等 ${people.length} 位` : ''} · ${total} 筆`;
}

/**
 * E3 摘要：依種類的堂數，「停課 1 堂、代課 1 堂」；種類順序照 `CHANGE_TYPE_LABELS`。
 * 數字是 API 的 `meta.typeRows`（整天、跟清單同一次回應），不是當頁 —— 清單只拿前 20 則（#2962 第 7 列）
 */
export function changeSummary(typeRows: Readonly<Record<string, number>>): string {
  return Object.entries(CHANGE_TYPE_LABELS)
    .filter(([type]) => (typeRows[type] ?? 0) > 0)
    .map(([type, label]) => `${label} ${typeRows[type]} 堂`)
    .join('、');
}

/** D-D5 停課原因：同一堂依時間最新的一筆停課（#2749）；`entries` 是 API 給的 `created_at desc` */
export function cancelReason(entries: readonly ChangeLogEntry[], sessionId: string): string | null {
  return (
    entries.find((e) => e.sessionId === sessionId && e.changeType === 'cancellation')?.reason ??
    null
  );
}

/** 「下一堂」查詢窗：明天起 14 天（D-D6） */
export function nextSessionWindow(today: string): { dateFrom: string; dateTo: string } {
  return { dateFrom: addDaysToDateString(today, 1), dateTo: addDaysToDateString(today, 14) };
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'] as const;

/** `2026-12-05` → `12/5（六）` */
export function monthDayWeek(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const wd = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
  return `${m}/${d}（${WEEKDAYS[wd]}）`;
}

/**
 * 核心請求閘：換分校（或初次）時把核心請求的結果先扣住，等齊（或超過 `waitMs`）才一次交出，
 * 讓色面句與待處理同一輪畫出來，不是各自回來各自重畫。開了之後（晚到的、安靜重讀）直接交。
 * 換分校會重新關起來；舊分校還在飛的請求已被 switchMap 取消。
 */
export class CoreGate {
  private campus: string | null | undefined;
  private open = false;
  private readonly held = new Map<string, () => void>();
  /** 到齊前才知道要不要等的（例如「未點名」要看 workbench 說是哪個模式）；換分校清掉 */
  private readonly extra = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly keys: ReadonlySet<string>,
    private readonly waitMs: number,
    /** 一批一起套：呼叫端包 viewTransition */
    private readonly batch: (fn: () => void) => void,
  ) {}

  /** 每個核心 bind 在換分校時都會呼叫；同一個分校只有第一次算數 */
  begin(campus: string | null): void {
    if (this.campus === campus) return;
    this.campus = campus;
    this.open = false;
    this.held.clear();
    this.extra.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.waitMs);
  }

  /** 閘還關著時追加一個要等的；開了之後無意義 */
  require(key: string): void {
    if (!this.open) this.extra.add(key);
  }

  deliver(key: string, apply: () => void): void {
    if (this.open) return apply();
    this.held.set(key, apply);
    if ([...this.keys, ...this.extra].every((k) => this.held.has(k))) this.flush();
  }

  destroy(): void {
    if (this.timer) clearTimeout(this.timer);
  }

  private flush(): void {
    if (this.open) return;
    this.open = true;
    if (this.timer) clearTimeout(this.timer);
    const fns = [...this.held.values()];
    this.held.clear();
    this.batch(() => fns.forEach((f) => f()));
  }
}

export interface SessionTab {
  key: string;
  /** 「HH:mm 班名」；人數由 template 接（#3046） */
  label: string;
  count: number;
}

/**
 * 分堂 tab（#3046）：清單裡的堂次 ≥2 才出，依開始時間排；一堂回空陣列（不出 tab）。
 * 一人缺兩堂（逐堂點名）時兩個 tab 都算他。
 */
export function sessionTabs(
  rows: readonly {
    sessions: readonly { key: string; startTime: string | null; className: string }[];
  }[],
): SessionTab[] {
  const tabs = new Map<string, SessionTab & { startTime: string }>();
  for (const row of rows) {
    for (const s of row.sessions) {
      const tab = tabs.get(s.key) ?? {
        key: s.key,
        label: `${s.startTime ?? ''} ${s.className}`.trim(),
        startTime: s.startTime ?? '',
        count: 0,
      };
      tab.count++;
      tabs.set(s.key, tab);
    }
  }
  if (tabs.size < 2) return [];
  return [...tabs.values()]
    .sort((a, b) => a.startTime.localeCompare(b.startTime))
    .map(({ key, label, count }) => ({ key, label, count }));
}

export interface SessionGroup<R> {
  key: string;
  /** 「HH:mm 班名」 */
  label: string;
  /** `also`：這個人同一天還有別堂（「16:00 國一數學 B 班」），沒有是空字串 */
  items: { row: R; also: string }[];
}

/**
 * 手機照課堂分組全列（#3599），依開始時間排。一人好幾堂**只列一次**，放最早那堂、其餘寫在 `also` ——
 * 列出來的人數才對得上分頁的數字。
 */
export function sessionGroups<
  R extends {
    sessions: readonly { key: string; startTime: string | null; className: string }[];
  },
>(rows: readonly R[]): SessionGroup<R>[] {
  const label = (s: { startTime: string | null; className: string }) =>
    `${s.startTime ?? ''} ${s.className}`.trim();
  const groups = new Map<string, SessionGroup<R> & { startTime: string }>();
  for (const row of rows) {
    const [first, ...rest] = [...row.sessions].sort((a, b) =>
      (a.startTime ?? '').localeCompare(b.startTime ?? ''),
    );
    const key = first?.key ?? '';
    const group = groups.get(key) ?? {
      key,
      label: first ? label(first) : '未排定',
      startTime: first?.startTime ?? '99',
      items: [],
    };
    group.items.push({ row, also: rest.map(label).join('、') });
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => a.startTime.localeCompare(b.startTime));
}
