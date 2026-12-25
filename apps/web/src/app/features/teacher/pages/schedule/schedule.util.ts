import type { EventSessionSummary } from '@core/attendance.service';
import type { ScheduleChangeType, TeacherSessionChange } from '@core/sessions.service';
import type { StatusTone } from '@shared/components/status/status-dot/status-dot.component';
import { hasSessionEnded, hasSessionStarted } from '@shared/utils/session-time.util';

/**
 * 老師課表的狀態判斷（`kb/wiki/specs/teacher/schedule.md` ③）。**全是純函式**：
 * 吃課表、異動、缺漏、日誌、設定、今天、現在，吐字串與動作；不碰 `new Date()`、不碰服務。
 * 規格每一列在 `schedule.util.spec.ts` 有一條表格測，名稱用狀態編號（A2、C1b…）。
 *
 * 「上完了沒」「開始了沒」一律問 `hasSessionEnded`／`hasSessionStarted`（全站一份定義）。
 * `now` 是台北牆上時鐘（`taipeiWallClock`），`today` 是台北日期字串。
 */

type Session = EventSessionSummary;

/** 開始前幾分鐘出現「開始點名」（Q3：只是前端入口，伺服器只限不是未來日期） */
export const ROLL_CALL_LEAD_MIN = 15;

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];

/** `yyyy-MM-dd` 的星期幾（0＝週日）；用 UTC 解析，跟瀏覽器時區無關 */
export function weekdayOf(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

/** 「12/3」 */
export function fmtMD(date: string): string {
  const [, m, d] = date.split('-');
  return `${Number(m)}/${Number(d)}`;
}

/** 「12/3（四）」 */
export function fmtDay(date: string): string {
  return `${fmtMD(date)}（${WEEKDAY[weekdayOf(date)]}）`;
}

/** 「週四」 */
export function weekdayLabel(date: string): string {
  return `週${WEEKDAY[weekdayOf(date)]}`;
}

const hhmm = (t: string | null | undefined) => (t ? t.slice(0, 5) : '');
const span = (from: string | null | undefined, to: string | null | undefined) =>
  `${hhmm(from)}–${hhmm(to)}`;

/** 60 分以上改寫小時：「99 分」→「1 小時 39 分」，整點不拖「0 分」（#2621 C-33） */
export function formatMinutes(n: number): string {
  if (n < 60) return `${n} 分`;
  const m = n % 60;
  return `${Math.floor(n / 60)} 小時${m ? ` ${m} 分` : ''}`;
}

function minutesUntil(date: string, time: string, now: Date): number {
  return Math.ceil((new Date(`${date}T${hhmm(time)}:00`).getTime() - now.getTime()) / 60000);
}

const win = (s: Session) => ({ date: s.eventDate, startTime: s.startTime, endTime: s.endTime });
export const isEnded = (s: Session, now: Date) => hasSessionEnded(win(s), now);
export const isStarted = (s: Session, now: Date) => hasSessionStarted(win(s), now);
export const isLive = (s: Session, now: Date) => isStarted(s, now) && !isEnded(s, now);
export const isCancelled = (s: Pick<Session, 'status'>) => s.status === 'cancelled';
/** 日到班（#1314 TS3）：入口是到班名單，沒有點名 */
export const isDailyCheckin = (s: Pick<Session, 'attendanceMode'>) =>
  s.attendanceMode === 'daily_checkin';

/** 依開始時間排（沒有開始時間的排最後）；不改傳入的陣列 */
export function sortByStart<T extends { startTime: string | null }>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => (a.startTime ?? '99:99').localeCompare(b.startTime ?? '99:99'));
}

/** 頁上共用的判斷條件 */
export interface ScheduleCtx {
  readonly today: string;
  readonly now: Date;
  /** 誰負責點名；`null`＝設定讀不到 → 照「行政負責」（不給入口、不寫漏點名，E3） */
  readonly teacherLed: boolean | null;
  /** 補登窗（天）；0＝不限 */
  readonly retroDays: number;
}

const led = (ctx: ScheduleCtx) => ctx.teacherLed === true;

/**
 * 色面下講誰點名的那句（易用性第 5 線，#2991）：誰負責點名是機構設定，老師端看不到設定頁，
 * 不寫出來就只會覺得「為什麼我不能點名」。只寫白話那句、不寫「依設定」——那是管理端的說法
 * （擁有者 12-11 裁）。這週都是日到班的課（不逐堂點名）或設定還沒讀到時不寫。
 */
export function rollLine(ctx: ScheduleCtx, sessions: readonly Session[] | null | undefined) {
  if (ctx.teacherLed === null || !sessions?.some((s) => !isDailyCheckin(s))) return null;
  if (!ctx.teacherLed) return '每堂由行政人員點名。';
  return ctx.retroDays > 0
    ? `每堂由你點名，上課日後 ${ctx.retroDays} 天內可補。`
    : '每堂由你點名。';
}

/** 補登窗外（只對老師負責有意義） */
export function retroLocked(s: Session, ctx: ScheduleCtx): boolean {
  if (ctx.retroDays === 0) return false;
  const days =
    (Date.parse(`${ctx.today}T00:00:00Z`) - Date.parse(`${s.eventDate}T00:00:00Z`)) / 86_400_000;
  return days > ctx.retroDays;
}

/** 隨堂、老師負責、已上完、沒點、補登窗內 ＝「漏點名」（詞彙表） */
export function isOverdue(s: Session, ctx: ScheduleCtx): boolean {
  return (
    led(ctx) &&
    !isCancelled(s) &&
    !isDailyCheckin(s) &&
    !s.takenAt &&
    isEnded(s, ctx.now) &&
    !retroLocked(s, ctx)
  );
}

/** 今天、還沒上完、離開始 ≤ 15 分或已開始（C1b／C2 的「開始點名」） */
export function rollCallOpen(s: Session, ctx: ScheduleCtx): boolean {
  if (s.eventDate !== ctx.today || isCancelled(s) || isEnded(s, ctx.now) || !s.startTime) {
    return false;
  }
  return (
    isStarted(s, ctx.now) || minutesUntil(s.eventDate, s.startTime, ctx.now) <= ROLL_CALL_LEAD_MIN
  );
}

// ────────────────────────────── 異動 ──────────────────────────────

/** 同一堂同一類型取最新一列（API 是 createdAt 倒序） */
function latest(
  changes: readonly TeacherSessionChange[],
  sessionId: string,
  type: ScheduleChangeType,
): TeacherSessionChange | undefined {
  return [...changes]
    .filter((c) => c.sessionId === sessionId && c.changeType === type)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

/** 停課原因：同一堂多筆以最後一筆為準（#2749）；異動讀不到就沒有原因 */
export function cancelReason(
  changes: readonly TeacherSessionChange[] | null,
  sessionId: string,
): string | null {
  return (changes && latest(changes, sessionId, 'cancellation')?.reason) || null;
}

/** C11：這天我原本的課交給別人（out、最新那列帶 handedTo） */
export interface HandedRow {
  readonly kind: 'handed';
  readonly sessionId: string;
  readonly startTime: string | null;
  readonly time: string;
  readonly className: string;
  readonly line: string;
  readonly to: string;
}

/** C11b：這天我原本的課調到別天 */
export interface MovedRow {
  readonly kind: 'moved';
  readonly sessionId: string;
  readonly startTime: string | null;
  readonly time: string;
  readonly className: string;
  readonly line: string;
  /** 調去的那天（點了換過去） */
  readonly target: string;
  readonly targetTime: string;
}

export type AsideRow = HandedRow | MovedRow;

/** 這天的 C11、C11b 列 */
export function asideRows(
  changes: readonly TeacherSessionChange[] | null,
  date: string,
): AsideRow[] {
  if (!changes) return [];
  const rows: AsideRow[] = [];
  const seen = new Set<string>();
  for (const c of changes) {
    if (seen.has(`${c.changeType}|${c.sessionId}`)) continue;
    if (
      c.changeType === 'substitute' &&
      c.substituteDirection === 'out' &&
      c.handedTo &&
      c.sessionDate === date
    ) {
      seen.add(`${c.changeType}|${c.sessionId}`);
      rows.push({
        kind: 'handed',
        sessionId: c.sessionId,
        startTime: c.sessionStartTime ?? null,
        time: span(c.sessionStartTime, c.sessionEndTime),
        className: c.className ?? '',
        to: c.handedTo,
        line: `交給${c.handedTo}代課${c.reason ? ` · ${c.reason}` : ''}`,
      });
    }
    // ponytail: 「我原本的課」沒有直接欄位 —— 交出去的不算，其餘調走的都當我的（同班別位老師的課極少）
    if (
      c.changeType === 'reschedule' &&
      c.fromDate === date &&
      c.sessionDate &&
      c.sessionDate !== date &&
      latest(changes, c.sessionId, 'reschedule')?.id === c.id &&
      !changes.some((o) => o.sessionId === c.sessionId && o.substituteDirection === 'out')
    ) {
      seen.add(`${c.changeType}|${c.sessionId}`);
      rows.push({
        kind: 'moved',
        sessionId: c.sessionId,
        startTime: c.fromStartTime,
        time: span(c.fromStartTime, c.fromEndTime),
        className: c.className ?? '',
        target: c.sessionDate,
        targetTime: hhmm(c.sessionStartTime),
        line: `調到 ${fmtDay(c.sessionDate)} ${hhmm(c.sessionStartTime)}`.trimEnd(),
      });
    }
  }
  return sortByStart(rows);
}

// ────────────────────────────── A 色面 ──────────────────────────────

/** 今天之後第一堂：`undefined`＝還不知道、`null`＝兩週內都沒有 */
export type Upcoming = Pick<
  Session,
  'eventDate' | 'startTime' | 'endTime' | 'className' | 'campusName' | 'enrolledCount' | 'examCount'
>;

export interface HeroInput {
  /** 近兩週那份；`undefined`＝讀取中、`null`＝讀不到 */
  readonly recent: readonly Session[] | null | undefined;
  readonly changes: readonly TeacherSessionChange[] | null;
  readonly upcoming: Upcoming | null | undefined;
  readonly ctx: ScheduleCtx;
}

export interface Hero {
  /** `null`＝寫頁名（A0、A1） */
  readonly h1: string | null;
  readonly sub: string;
  /** 狀態編號，給測試與截圖對照 */
  readonly state: string;
}

function upcomingLine(u: Upcoming | null | undefined): string {
  return u ? `下一堂 ${fmtDay(u.eventDate)} ${hhmm(u.startTime)} ${u.className}。` : '';
}

/** 句子接句子：中文句號後不留空白 */
const join = (...parts: string[]) => parts.filter(Boolean).join('');

export function hero({ recent, changes, upcoming, ctx }: HeroInput): Hero {
  if (recent === undefined) return { h1: null, sub: '', state: 'A0' };
  if (recent === null) return { h1: null, sub: '今天的課沒有讀到。', state: 'A1' };

  const today = sortByStart(recent.filter((s) => s.eventDate === ctx.today));
  const live = today.filter((s) => !isCancelled(s));
  const { now } = ctx;

  if (live.length > 0) {
    const next = live.find((s) => !isEnded(s, now));
    if (!next) return { h1: '今天的課都上完了。', sub: upcomingLine(upcoming), state: 'A4' };
    const campus = next.campusName ?? '';
    if (isStarted(next, now)) {
      const left = live.filter((s) => s !== next && !isEnded(s, now)).length;
      return {
        h1: `${next.className} 上課中，還有 ${formatMinutes(minutesUntil(next.eventDate, next.endTime ?? '', now))}下課。`,
        sub: [campus, left > 0 ? `今天還有 ${left} 堂` : ''].filter(Boolean).join(' · '),
        state: 'A2',
      };
    }
    const left = live.filter((s) => !isEnded(s, now)).length;
    return {
      h1: `下一堂 ${hhmm(next.startTime)} ${next.className}，還有 ${formatMinutes(minutesUntil(next.eventDate, next.startTime ?? '', now))}。`,
      sub: [campus, left >= 2 ? `今天還有 ${left} 堂` : ''].filter(Boolean).join(' · '),
      state: 'A3',
    };
  }

  const aside = asideRows(changes, ctx.today);
  const handed = aside.filter((r): r is HandedRow => r.kind === 'handed');
  const moved = aside.filter((r): r is MovedRow => r.kind === 'moved');
  const cancelled = today.filter(isCancelled);

  if (handed.length > 0) {
    const names = [...new Set(handed.map((r) => r.to))];
    const parts = [
      ...handed.map((r) => `${hhmm(r.startTime)} ${r.className}交給${r.to}代課`),
      ...cancelled.map((s) => `${hhmm(s.startTime)} ${s.className}停課`),
    ];
    return {
      h1: names.length === 1 ? `今天的課交給${names[0]}代。` : '今天的課交給別的老師代。',
      sub: join(`${parts.join('；')}。`, upcomingLine(upcoming)),
      state: 'A6',
    };
  }

  if (cancelled.length > 0) {
    const reasons = cancelled.map((s) => cancelReason(changes, s.sessionId));
    const label = (s: Session) => `${hhmm(s.startTime)} ${s.className}停課`;
    const same = reasons.every((r) => r === reasons[0]);
    let line: string;
    if (same && reasons[0]) line = `今天的課停課：${reasons[0]}。`;
    else if (same) line = `${cancelled.map(label).join('；')}。`;
    else
      line = `${cancelled.map((s, i) => (reasons[i] ? `${label(s)}：${reasons[i]}` : label(s))).join('；')}。`;
    return { h1: '今天的課停了。', sub: join(line, upcomingLine(upcoming)), state: 'A7' };
  }

  if (moved.length > 0) {
    return {
      h1: '今天沒有課。',
      sub: `${moved.map((r) => `${hhmm(r.startTime)} ${r.className}調到 ${fmtDay(r.target)} ${r.targetTime}`.trimEnd()).join('；')}。`,
      state: "A7'",
    };
  }

  if (upcoming === null) return { h1: '今天沒有課，兩週內也沒有你的課。', sub: '', state: "A5'" };
  return { h1: '今天沒有課。', sub: '', state: 'A5' };
}

/** 今天之後第一堂沒停課的我的課（近兩週那份裡找；沒有回 undefined，呼叫端再查下一週） */
export function upcomingIn(recent: readonly Session[], today: string): Session | undefined {
  return [...recent]
    .filter((s) => s.eventDate > today && !isCancelled(s))
    .sort(
      (a, b) =>
        a.eventDate.localeCompare(b.eventDate) ||
        (a.startTime ?? '99:99').localeCompare(b.startTime ?? '99:99'),
    )[0];
}

export interface TodoLink {
  readonly kind: 'roll' | 'book';
  readonly text: string;
  /** 「N 堂漏點名」（併一行時用） */
  readonly head: string;
  /** 不只一天 */
  readonly many: boolean;
  /** 最早那天 */
  readonly date: string;
  readonly state: 'A8' | 'A9';
}

function todoText(n: number, unit: string, dates: readonly string[]) {
  const sorted = [...new Set(dates)].sort();
  const head = `${n} ${unit}`;
  const many = sorted.length > 1;
  return { head, many, text: `${head} · ${many ? '最早 ' : ''}${fmtDay(sorted[0])}` };
}

/**
 * 色面下的待辦（A8、A9）：範圍上週＋本週（呼叫端傳的就是那段）。0 的不印；
 * 讀不到的不印（A10，說明在 E2）。
 */
export function todoLinks(
  recent: readonly Session[] | null | undefined,
  summary: ReadonlyMap<string, number> | null | undefined,
  ctx: ScheduleCtx,
): TodoLink[] {
  // 課表還沒到或讀不到：兩條都不印 —— 落點那天有沒有帶鈕的卡保證不了（A10）
  if (!recent) return [];
  const out: TodoLink[] = [];
  const overdue = recent.filter((s) => isOverdue(s, ctx));
  if (overdue.length > 0) {
    const dates = overdue.map((s) => s.eventDate);
    out.push({
      kind: 'roll',
      ...todoText(overdue.length, '堂漏點名', dates),
      date: [...dates].sort()[0],
      state: 'A8',
    });
  }
  const missing = [...(summary ?? new Map<string, number>())].filter(([, n]) => n > 0);
  if (missing.length > 0) {
    const total = missing.reduce((a, [, n]) => a + n, 0);
    const dates = missing.map(([d]) => d);
    out.push({
      kind: 'book',
      ...todoText(total, '則聯絡簿沒寫', dates),
      date: [...dates].sort()[0],
      state: 'A9',
    });
  }
  return out;
}

/**
 * 首屏降級 ③（② 首屏預算）：手機上兩條待辦併成一行，點了去兩者最早那天。
 * 只有一條時回 null（照原樣印）。
 */
export function mergedTodo(todos: readonly TodoLink[]): TodoLink | null {
  if (todos.length < 2) return null;
  const date = todos.map((t) => t.date).sort()[0];
  const many = todos.some((t) => t.many) || todos.some((t) => t.date !== date);
  const head = todos.map((t) => t.head).join('、');
  const kind = todos.find((t) => t.date === date)!.kind;
  return {
    kind,
    head,
    many,
    date,
    state: kind === 'roll' ? 'A8' : 'A9',
    text: `${head} · ${many ? '最早 ' : ''}${fmtDay(date)}`,
  };
}

// ────────────────────────────── B 週條 ──────────────────────────────

export interface WeekCell {
  /** 格上那一行：「2 堂」「沒課」「請人代」「停課」 */
  readonly label: string;
  /** 讀屏版：「2 堂」「沒有課」「1 堂請人代課」「停課」 */
  readonly srLabel: string;
  /** 狀態點；`null` 不畫（B1：只有已上完、隨堂、窗內才畫） */
  readonly tone: StatusTone | null;
  readonly state: 'B1' | 'B2' | 'B5' | 'B13';
}

const DAY_TONE_PRIORITY: readonly StatusTone[] = ['overdue', 'pending', 'done'];

/** 一堂課在週條／卡上的點名點（隨堂、已上完才有） */
export function attendanceToneOf(s: Session, ctx: ScheduleCtx): StatusTone | null {
  if (isCancelled(s) || isDailyCheckin(s) || !isEnded(s, ctx.now)) return null;
  if (s.takenAt) return 'done';
  // 行政點名：老師沒事可做，不畫待點名的空心圓（#2924 T5：有圓沒字，像半個催；E3 本意是不催老師）
  if (!led(ctx)) return null;
  return retroLocked(s, ctx) ? null : 'overdue';
}

export function weekCell(mine: readonly Session[], handed: number, ctx: ScheduleCtx): WeekCell {
  const live = mine.filter((s) => !isCancelled(s));
  // 交出去優先於停課（同色面 A6 先於 A7）
  if (live.length === 0 && handed > 0) {
    return { label: '請人代', srLabel: `${handed} 堂請人代課`, tone: null, state: 'B5' };
  }
  if (live.length === 0 && mine.length > 0) {
    return { label: '停課', srLabel: '停課', tone: null, state: 'B13' };
  }
  if (live.length === 0) return { label: '沒課', srLabel: '沒有課', tone: null, state: 'B2' };
  const tones = new Set(live.map((s) => attendanceToneOf(s, ctx)));
  return {
    label: `${live.length} 堂`,
    srLabel: `${live.length} 堂`,
    tone: DAY_TONE_PRIORITY.find((t) => tones.has(t)) ?? null,
    state: 'B1',
  };
}

/** 桌機週條每格的預覽（B7）：至多兩行，停課不列 */
export function dayPreview(mine: readonly Session[]): {
  lines: { time: string; name: string }[];
  more: number;
} {
  const live = sortByStart(mine.filter((s) => !isCancelled(s)));
  return {
    lines: live.slice(0, 2).map((s) => ({ time: hhmm(s.startTime), name: s.className })),
    more: Math.max(0, live.length - 2),
  };
}

/** 圖例的字（B12），跟卡上同一份 */
export const TONE_LABELS: Partial<Record<StatusTone, string>> = {
  done: '已點名',
  overdue: '漏點名',
  pending: '未點名',
};

// ────────────────────────────── C 卡片 ──────────────────────────────

export type ActionKind = 'roll' | 'roll-view' | 'arrivals' | 'log' | 'book';

export interface CardAction {
  readonly kind: ActionKind;
  readonly label: string;
  readonly primary: boolean;
}

export interface CardView {
  /** 狀態編號（C1、C1b…），給測試與截圖對照 */
  readonly state: string;
  readonly stateText: string;
  /** 出勤句；`null` 不印 */
  readonly att: {
    readonly tone: StatusTone | null;
    readonly text: string;
    readonly counts: { present: number; leave: number; absent: number } | null;
  } | null;
  readonly tags: readonly string[];
  readonly todos: readonly string[];
  /** 成績還沒登完的考試（「第四次小考成績未登錄」），點了去老師的登分頁（#3122） */
  readonly examLinks: readonly { readonly id: string; readonly label: string }[];
  /** 日誌已發布那句（「已發布 · 通知了 N 位」，#2924 第五輪 T1）；沒發布 `null` */
  readonly logNote: string | null;
  readonly actions: readonly CardAction[];
}

export interface CardInput {
  readonly session: Session;
  readonly ctx: ScheduleCtx;
  /** 接下來那堂（色面在倒數，卡上不重複，R5 C-33） */
  readonly isNext: boolean;
  /** 異動（讀不到 null：標籤退到沒有細節的字） */
  readonly changes: readonly TeacherSessionChange[] | null;
  /** 那班那天還沒寫聯絡簿的人數；`null`＝讀不到、`undefined`＝不是選中那天 */
  readonly missing: number | null | undefined;
  /** 那班那天的日誌；`null`＝沒有、`undefined`＝讀不到 */
  readonly log:
    { readonly published: boolean; readonly notifiedCount?: number | null } | null | undefined;
  /** 成績還沒登完的考試 */
  readonly examTodos: readonly { readonly id: string; readonly name: string }[];
}

/**
 * 日到班的出勤句（`.card__att`）。未來的課不印（C4／D24：每張都重複、沒有動作）。
 * 到的人數讀 `checkedInCount`（在籍、紀錄寫出席，#3227），不讀 `presentCount`（含試聽生）。
 */
export function arrivalLine(s: Session, today: string): string | null {
  if (s.eventDate > today) return null;
  const arrived = s.checkedInCount ?? 0;
  const ratio = `${arrived}／${s.enrolledCount}`;
  if (s.eventDate < today) return `到班 ${ratio}`;
  // 請假數跟點名名單「N 人請假」同一條規則（excusedCount：on_leave 或假單蓋到、沒記有來，#2962 第 15 列）
  const leave = s.excusedCount > 0 ? ` · 請假 ${s.excusedCount}` : '';
  if (arrived === 0) return `還沒有人掃碼到班（${ratio}）${leave}`;
  const notYet = Math.max(0, s.enrolledCount - arrived - s.excusedCount);
  return `已掃碼到班 ${ratio} · 還沒到 ${notYet}${leave}`;
}

function stateTextOf(s: Session, ctx: ScheduleCtx, isNext: boolean): string {
  const { now } = ctx;
  if (isCancelled(s)) return '已停課';
  if (isEnded(s, now)) return '已上完';
  if (isStarted(s, now)) {
    return isNext
      ? '上課中'
      : `上課中 · 還有 ${formatMinutes(minutesUntil(s.eventDate, s.endTime ?? '', now))}下課`;
  }
  if (s.eventDate === ctx.today && !isNext && s.startTime) {
    return `${formatMinutes(minutesUntil(s.eventDate, s.startTime, now))}後開始`;
  }
  return '還沒開始';
}

function tagsOf(s: Session, changes: readonly TeacherSessionChange[] | null): string[] {
  const tags: string[] = [];
  const list = changes ?? [];
  if (isCancelled(s)) {
    const reason = cancelReason(changes, s.sessionId);
    tags.push(reason ? `停課 · ${reason}` : '停課');
  }
  if (s.isSubstitute) {
    const row = [...list]
      .filter((c) => c.sessionId === s.sessionId && c.substituteDirection === 'in')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    tags.push(row?.originalTeacherName ? `代課 · 代${row.originalTeacherName}` : '代課');
  }
  const moved = latest(list, s.sessionId, 'reschedule');
  if (moved?.fromDate && moved.fromDate !== s.eventDate) {
    tags.push(`調課 · 從 ${fmtMD(moved.fromDate)} 移來`);
  }
  const timed = latest(list, s.sessionId, 'time_change');
  if (timed?.fromStartTime && hhmm(timed.fromStartTime) !== hhmm(s.startTime)) {
    tags.push(`改時間 · 原 ${span(timed.fromStartTime, timed.fromEndTime)}`);
  }
  const makeup = latest(list, s.sessionId, 'makeup');
  if (makeup) tags.push(makeup.makeupForDate ? `補課 · 補 ${fmtMD(makeup.makeupForDate)}` : '補課');
  if (s.examCount > 0) tags.push(s.examCount > 1 ? `小考 ×${s.examCount}` : '小考');
  return tags;
}

export function cardView(input: CardInput): CardView {
  const { session: s, ctx, isNext } = input;
  const { now, today } = ctx;
  const ended = isEnded(s, now);
  const future = s.eventDate > today;
  const stateText = stateTextOf(s, ctx, isNext);
  const tags = tagsOf(s, input.changes);

  if (isCancelled(s)) {
    return {
      state: 'C6',
      stateText,
      att: null,
      tags,
      todos: [],
      examLinks: [],
      logNote: null,
      actions: [],
    };
  }

  const actions: CardAction[] = [];
  let att: CardView['att'] = null;
  let state: string;
  const counts = s.takenAt
    ? { present: s.presentCount, leave: s.onLeaveCount, absent: s.absentCount }
    : null;

  if (isDailyCheckin(s)) {
    const line = arrivalLine(s, today);
    att = line ? { tone: null, text: line, counts: null } : null;
    if (!future) {
      actions.push({ kind: 'arrivals', label: '到班名單', primary: isLive(s, now) });
    }
    state = future ? 'C4' : ended ? 'C3' : isStarted(s, now) ? 'C2' : 'C1';
  } else if (!led(ctx)) {
    // C5：行政負責 —— 陳述事實不問責；今天已開始與過去可「看名單」
    if (s.takenAt) att = { tone: 'done', text: '已點名', counts };
    else if (ended) att = { tone: 'pending', text: '未點名', counts: null };
    if (!future && (isStarted(s, now) || s.eventDate < today)) {
      actions.push({ kind: 'roll-view', label: '看名單', primary: false });
    }
    state = 'C5';
  } else if (future) {
    state = 'C4';
  } else if (s.takenAt) {
    att = { tone: 'done', text: '已點名', counts };
    if (!retroLocked(s, ctx)) actions.push({ kind: 'roll', label: '修改點名', primary: false });
    state = ended ? 'C3' : isStarted(s, now) ? 'C2' : 'C1b';
  } else if (ended) {
    if (retroLocked(s, ctx)) {
      att = {
        tone: 'inactive',
        text: `點名已截止（超過 ${ctx.retroDays} 天，要改請找行政）`,
        counts: null,
      };
    } else {
      att = { tone: 'overdue', text: '漏點名，還來得及補', counts: null };
      actions.push({ kind: 'roll', label: '補點名', primary: true });
    }
    state = 'C3';
  } else if (rollCallOpen(s, ctx)) {
    att = { tone: 'pending', text: '還沒點名', counts: null };
    actions.push({ kind: 'roll', label: '開始點名', primary: true });
    state = isStarted(s, now) ? 'C2' : 'C1b';
  } else {
    state = 'C1';
  }

  const todos: string[] = [];
  if (s.usesContactBook) {
    const n = ended && typeof input.missing === 'number' ? input.missing : 0;
    if (n > 0) todos.push(`聯絡簿還有 ${n} 位還沒寫`);
    if (!future) {
      actions.push({
        kind: 'book',
        label: n > 0 ? `寫聯絡簿（還差 ${n}）` : '寫聯絡簿',
        primary: false,
      });
    }
  } else {
    // #2924 T2：老師端也叫「聯絡簿」（家長收到的是「聯絡簿已發布」，同一件事一個說法）
    // 「還沒寫聯絡簿」不寫成「聯絡簿沒寫」：橘帶的「N 則聯絡簿沒寫」是個人聯絡簿（學生），兩句要分得開
    if (ended && input.log === null) todos.push('還沒寫聯絡簿');
    if (input.log && !input.log.published) todos.push('聯絡簿寫了，還沒發布');
    actions.push({ kind: 'log', label: input.log ? '改聯絡簿' : '寫聯絡簿', primary: false });
  }
  const examLinks = input.examTodos.map((e) => ({ id: e.id, label: `${e.name}成績未登錄` }));

  // 沒有出勤事件就開不了名單（後端讀取時補建；停課刻意不建）：誠實關掉入口，不送 null 進去
  const usable =
    s.eventId === null ? actions.filter((a) => a.kind === 'log' || a.kind === 'book') : actions;
  // 通知人數讀不到（通知失敗）就只寫已發布，不寫成「通知了 0 位」
  const logNote =
    !s.usesContactBook && input.log?.published
      ? typeof input.log.notifiedCount === 'number'
        ? `已發布 · 通知了 ${input.log.notifiedCount} 位`
        : '已發布'
      : null;
  return { state, stateText, att, tags, todos, examLinks, logNote, actions: usable };
}

// ────────────────────────────── D 異動 ──────────────────────────────

export interface ChangeRow {
  readonly id: string;
  readonly label: string;
  readonly text: string;
  /** 點了換到那天（課堂現在的日期） */
  readonly date: string;
}

const CHANGE_LABEL: Record<ScheduleChangeType, string> = {
  cancellation: '停課',
  uncancel: '恢復上課',
  substitute: '代課',
  reschedule: '調課',
  time_change: '改時間',
  makeup: '補課',
  creation: '加開',
};

/**
 * 「這週你的課務異動」（D1–D8）：原日期或新日期落在這週都算；
 * 同班別位老師之間的代課不列；交出去的代課只列最新那列（帶交給誰）。依課堂日期排。
 */
export function changeRows(
  changes: readonly TeacherSessionChange[],
  weekFrom: string,
  weekTo: string,
): ChangeRow[] {
  const inWeek = (d: string | null) => !!d && d >= weekFrom && d <= weekTo;
  const seenIn = new Set<string>();
  const rows: ChangeRow[] = [];
  for (const c of changes) {
    if (!c.sessionDate) continue;
    if (!inWeek(c.sessionDate) && !inWeek(c.fromDate)) continue;
    const md = fmtMD(c.sessionDate);
    const time = hhmm(c.sessionStartTime);
    const cls = c.className ?? '';
    let label = CHANGE_LABEL[c.changeType] ?? '異動';
    let text: string;
    switch (c.changeType) {
      case 'cancellation':
        text = `${md} ${time} ${cls}${c.reason ? ` · ${c.reason}` : ''}`;
        break;
      case 'substitute':
        if (c.substituteDirection === 'out') {
          if (!c.handedTo) continue;
          label = '請人代課';
          text = `${md} ${time} ${cls} · ${c.handedTo}`;
        } else if (c.substituteDirection === 'in') {
          if (seenIn.has(c.sessionId)) continue;
          seenIn.add(c.sessionId);
          text = `${md} ${time} ${cls}${c.originalTeacherName ? ` · 代${c.originalTeacherName}` : ''}`;
        } else continue;
        break;
      case 'reschedule':
        text = `${cls} 從 ${c.fromDate ? fmtMD(c.fromDate) : '原日期'} 移到 ${md} ${time}`;
        break;
      case 'time_change':
        text = `${md} ${cls} · ${span(c.fromStartTime, c.fromEndTime)} → ${span(c.sessionStartTime, c.sessionEndTime)}`;
        break;
      case 'makeup':
        text = `${md} ${time} ${cls}${c.makeupForDate ? ` · 補 ${fmtMD(c.makeupForDate)}` : ''}`;
        break;
      default:
        text = `${md} ${time} ${cls}`;
    }
    rows.push({ id: c.id, label, text: text.replace(/ {2,}/g, ' ').trim(), date: c.sessionDate });
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

/** 「下一堂 · 12/5（六）」卡的標題（C12） */
export function upcomingCardTitle(eventDate: string): string {
  return `下一堂 · ${fmtDay(eventDate)}`;
}

/** 搬到 core（家長出缺席也要用，c5）；這裡轉出 */
export { taipeiWallClock } from '@core/system-clock.service';
