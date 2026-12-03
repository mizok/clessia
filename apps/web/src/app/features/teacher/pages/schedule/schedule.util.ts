import type { EventSessionSummary } from '@core/attendance.service';
import type { ChangeLogEntry, ScheduleChangeType } from '@core/sessions.service';
import type { StatusTone } from '@shared/components/status/status-dot/status-dot.component';
import { format } from 'date-fns';
import { hasSessionEnded, hasSessionStarted } from '@shared/utils/session-time.util';

/**
 * 課表上一堂課的點名狀態。
 *
 * **「上完了沒」一律問 `hasSessionEnded`**，不要自己比日期。這一頁原本用
 * `!isPast(parseISO(eventDate))`，只看日期 —— 今晚七點的課從凌晨 00:00 起就被判成
 * 「已經開始」。儀表板、課堂管理、day-timeline 都已經在用 `hasSessionEnded`，
 * 第四個使用者不該再寫第五份定義：兩份定義會對同一堂課說不一樣的話。
 *
 * 回傳 `StatusTone` 而不是自己的 enum，是為了讓它直接餵給 `app-status-dot` ——
 * 中間不需要再有一層對照表可以寫錯。
 */
export function attendanceTone(session: EventSessionSummary, now: Date): StatusTone {
  // 停課的課堂永遠不會被點名。**這一條必須排在 hasSessionEnded 之前** ——
  // 不然一堂已過去的停課會被算成「上完了卻沒點」，那是誣賴老師漏了一堂根本沒發生的課。
  if (session.status === 'cancelled') return 'inactive';

  const ended = hasSessionEnded(
    { date: session.eventDate, startTime: session.startTime, endTime: session.endTime },
    now,
  );

  // 日到班（#1314 TS3）：出席是掃碼推算的，沒有「該點沒點」這回事 —— 上完了就是完成，
  // 不能進「漏點名」（橘帶的待點名與週條的點都靠這一格，算進去等於問責一件沒有入口的事）
  if (isDailyCheckin(session)) return ended ? 'done' : 'pending';

  // 全班缺席的課 presentCount 也是 0，所以判定看 takenAt 不看人數
  if (session.takenAt) return 'done';

  // 還沒上完 → 還在等（中空）；上完了卻沒點 → 積欠（實心 + warning）
  return ended ? 'overdue' : 'pending';
}

/** 這堂課的分校是日到班 —— 入口是到班名單，不是點名（#1314 TS3） */
export function isDailyCheckin(session: Pick<EventSessionSummary, 'attendanceMode'>): boolean {
  return session.attendanceMode === 'daily_checkin';
}

/**
 * 日到班的課卡狀態句（A6 `t-schedule.html` 的 `.card__att`）。
 *
 * 不印「日到班 · 掃碼」這個模式名（系統用語，#2621 C-33），直接說發生了什麼：
 * - 未來的課：「掃碼就算到」—— 還沒有任何人該到
 * - 今天沒人到：「還沒有人掃碼到班（0／8）」
 * - 今天有人到：「已掃碼到班 3／8 · 還沒到 5 · 請假 1」
 * - 過去：「到班 5／8」（過去的「還沒到」就是沒來，那不是這一行要講的）
 *
 * 到的人數讀 `checkedInCount`（打卡紀錄），不讀 `presentCount`，理由見它的型別註解。
 */
export function arrivalLine(
  session: Pick<
    EventSessionSummary,
    'eventDate' | 'enrolledCount' | 'onLeaveCount' | 'checkedInCount'
  >,
  todayStr: string,
): string {
  if (session.eventDate > todayStr) return '掃碼就算到';
  const arrived = session.checkedInCount ?? 0;
  const ratio = `${arrived}／${session.enrolledCount}`;
  if (session.eventDate < todayStr) return `到班 ${ratio}`;
  const leave = session.onLeaveCount > 0 ? ` · 請假 ${session.onLeaveCount}` : '';
  if (arrived === 0) return `還沒有人掃碼到班（${ratio}）${leave}`;
  const notYet = Math.max(0, session.enrolledCount - arrived - session.onLeaveCount);
  return `已掃碼到班 ${ratio} · 還沒到 ${notYet}${leave}`;
}

/**
 * 狀態點旁邊的字。
 *
 * **刻意是 `Record` 不是 `switch`** —— 原本寫成帶 `default` 的 switch，
 * 結果 `inactive`（停課）掉進 default 顯示成「還沒上」，一堂停掉的課在畫面上
 * 看起來像老師還沒去上。`Record<StatusTone, string>` 會強制窮舉，
 * 少一個 case 是編譯錯誤而不是一句錯的話。
 */
export const ATTENDANCE_TONE_LABELS: Record<StatusTone, string> = {
  done: '已點名',
  pending: '還沒上',
  // 考勤沒有「快到期」這一格（那是帳單的 tone）；窮舉用，不會顯示
  soon: '還沒上',
  overdue: '漏點名',
  inactive: '已停課',
};

/** 行政負責點名時，上完了還沒點的那一格（`attendanceDisplay` 把 overdue 降成 pending 時的字） */
export const UNTAKEN_LABEL = '未點名';

export interface AttendanceDisplay {
  readonly tone: StatusTone;
  readonly label: string;
}

/**
 * 狀態點要顯示什麼 —— **把責任歸屬算進去之後**的版本。
 *
 * `attendanceTone` 只回答「這堂課點了沒」。但 `attendance_responsible = 'admin'` 的機構，
 * 老師的課表沒有任何點名入口，這時把一堂沒點的課標成「漏點名」，
 * 是在對老師問責一件他做不到的事。
 *
 * 所以行政負責時，`overdue` 降成中性的「未點名」—— 陳述事實，不歸咎。
 * 其餘狀態（已點名／停課／還沒上）與責任無關，兩種模式一致。
 */
export function attendanceDisplay(
  session: EventSessionSummary,
  now: Date,
  teacherLed: boolean,
): AttendanceDisplay {
  const tone = attendanceTone(session, now);

  if (tone === 'overdue' && !teacherLed) {
    return { tone: 'pending', label: UNTAKEN_LABEL };
  }

  return { tone, label: ATTENDANCE_TONE_LABELS[tone] };
}

/**
 * 這堂課現在點得了名嗎 —— 只回答「有沒有可寫入的出勤事件」，不管時間。
 *
 * 停課的課堂後端**刻意不補建出勤事件**（**一次讀取不該觸發寫入** —— #123 的原始理由），
 * 所以 `eventId` 是 null。誠實關掉入口，比送一個 null 進去讓它在 API 層炸掉好。
 *
 * 兩個條件都查是刻意的：`status` 才是語意上的來源，`eventId` 是它的後果。
 * 只查 eventId 的話，後端哪天改成「停課也補建事件」就會靜靜地放行。
 */
export function canTakeAttendance(session: EventSessionSummary): boolean {
  return session.status !== 'cancelled' && session.eventId !== null;
}

export interface DaySummary {
  readonly count: number;
  /** `null` = 不畫點：這天沒有課，或只有還沒上完、日到班的堂（#2681） */
  readonly tone: StatusTone | null;
}

/**
 * 週條上一天的彙總：幾堂課，以及一顆代表整天的狀態點。
 *
 * **取最需要老師動作的那一個，不是取多數。** 一天三堂、其中一堂漏點名，
 * 老師要看到的是那一堂 —— 週條的用途是「今天以外還有哪天需要我」，
 * 用多數決會把唯一的待辦藏在兩堂已完成後面。
 *
 * 責任歸屬一路傳進來（`teacherLed`），不然行政負責點名時週條又在問責老師 ——
 * 那是 `attendanceDisplay` 已經處理過的問題，這裡不該再破一次。
 */
const DAY_TONE_PRIORITY: readonly StatusTone[] = ['overdue', 'pending', 'done', 'inactive'];

export function daySummary(
  sessions: readonly EventSessionSummary[],
  now: Date,
  teacherLed: boolean,
): DaySummary {
  if (sessions.length === 0) return { count: 0, tone: null };

  // **點只講出勤，而且只講已經有答案的堂**（#2681）：還沒上完的（中空圈原本兼「未來課」）
  // 與日到班分校的堂（不點名）不參與 —— 否則一顆空心圈同時是「還沒上」「不用點」「沒點」三件事
  const tones = new Set(
    sessions
      .filter((s) => !isDailyCheckin(s) && attendanceTone(s, now) !== 'pending')
      .map((s) => attendanceDisplay(s, now, teacherLed).tone),
  );
  const tone = DAY_TONE_PRIORITY.find((t) => tones.has(t)) ?? null;

  return { count: sessions.length, tone };
}

export interface DayPreview {
  /** 最多兩堂：時間＋班名，依開始時間排；停課不列（它不用備課） */
  readonly lines: readonly { readonly time: string; readonly name: string }[];
  /** 超過兩堂的部分 */
  readonly more: number;
}

/** 桌機週條每格的預覽（#2621 C-17）：備課要看的是哪個班幾點，不用點七次才拼出一週 */
export function dayPreview(sessions: readonly EventSessionSummary[]): DayPreview {
  const live = sortByStart(sessions.filter((s) => s.status !== 'cancelled'));
  return {
    lines: live
      .slice(0, 2)
      .map((s) => ({ time: s.startTime?.slice(0, 5) ?? '', name: s.className })),
    more: Math.max(0, live.length - 2),
  };
}

export interface WeekAnchor {
  readonly total: number;
  /** 上完了卻還沒點名的堂數 */
  readonly overdue: number;
}

/**
 * 橘帶錨點的兩個數字。
 *
 * **刻意是整週而不是當日。** 當日數字要知道使用者現在停在哪一天，那要監聽捲動位置，
 * 而這一頁的設計就是不追捲動位置（日期標題放在每一屏裡面）。取捨寫在
 * `kb/wiki/architecture/teacher-schedule-mobile-day.md`。
 */
export function weekAnchor(sessions: readonly EventSessionSummary[], now: Date): WeekAnchor {
  return {
    total: sessions.length,
    overdue: sessions.filter((s) => attendanceTone(s, now) === 'overdue').length,
  };
}

/**
 * 課堂卡要不要顯示「寫日誌」入口。
 *
 * **跟 `canTakeAttendance` 只有「停課」那一半重疊** —— 日誌掛班×日期、
 * 不掛出勤事件，所以**不需要 `eventId`**：沒有出勤事件的課堂照樣可以寫。
 *
 * `usesContactBook` 決定這個班寫的是聯絡簿還是日誌（班級設定的事實，不問老師）。
 * v1a 只做日誌那一半，聯絡簿模式**刻意不顯示入口**——不是遺漏，
 * 見 `kb/wiki/architecture/teacher-class-log.md` 的 v1c。
 */
export function canWriteClassLog(
  session: Pick<EventSessionSummary, 'status' | 'usesContactBook'>,
): boolean {
  return session.status !== 'cancelled' && !session.usesContactBook;
}

/**
 * 課堂卡要不要顯示「寫聯絡簿」入口。
 *
 * 跟 `canWriteClassLog` **互斥** —— 同一個位置依班級設定二選一，
 * 老師不需要知道自己在用哪一型（那是班級設定的事實，不是每次操作的選擇）。
 */
export function canWriteContactBook(
  session: Pick<EventSessionSummary, 'status' | 'usesContactBook'>,
): boolean {
  return session.status !== 'cancelled' && session.usesContactBook;
}

/** 依開始時間排（沒有開始時間的排最後）。穩定排序，不改傳入的陣列 */
export function sortByStart<T extends Pick<EventSessionSummary, 'startTime'>>(
  sessions: readonly T[],
): T[] {
  return [...sessions].sort((a, b) =>
    (a.startTime ?? '99:99').localeCompare(b.startTime ?? '99:99'),
  );
}

/**
 * 「接下來那堂」：今天第一堂**還沒上完**的課（#1314 TS1）。
 *
 * 上課中的課還沒上完，而它的開始時間比後面的課早，所以排序後取第一個未結束的，
 * 就同時涵蓋「現在上課中」與「下一堂」，不用分兩種情況。停課不算 ——
 * 它不會發生，放在首屏當「接下來」是在騙人。
 *
 * 「上完了沒」一律問 `hasSessionEnded`（同這個檔案開頭那條規則）。
 * 呼叫端只傳**今天**的課；全上完了回 `null`。
 */
export function nextSession<
  T extends Pick<EventSessionSummary, 'status' | 'eventDate' | 'startTime' | 'endTime'>,
>(sessions: readonly T[], now: Date): T | null {
  return (
    sortByStart(sessions).find(
      (s) =>
        s.status !== 'cancelled' &&
        !hasSessionEnded({ date: s.eventDate, startTime: s.startTime, endTime: s.endTime }, now),
    ) ?? null
  );
}

function minutesUntil(date: string, hhmm: string, now: Date): number {
  const t = new Date(`${date}T${hhmm}:00`);
  return Math.ceil((t.getTime() - now.getTime()) / 60000);
}

/** 60 分以上改寫小時：「99 分」→「1 小時 39 分」，整點不拖「0 分」（#2621 C-33） */
export function formatMinutes(n: number): string {
  if (n < 60) return `${n} 分`;
  const m = n % 60;
  return `${Math.floor(n / 60)} 小時${m ? ` ${m} 分` : ''}`;
}

/** 搬到 core（家長出缺席也要用，feature 之間不得互相 import —— c5）；這裡轉出，既有呼叫端不用改 */
export { taipeiWallClock } from '@core/system-clock.service';

/**
 * 課堂列上的狀態字（A6 `.card__state`）：「上課中 · 還有 50 分下課」「1 小時 20 分後開始」「已上完」。
 *
 * 邊界（每一個都有 fixture）：剛好開始那一分算上課中；剛好結束算已上完；分鐘數進位
 * （最後半分鐘寫「還有 1 分」不寫 0）。別天的課沒有倒數，只說「還沒開始」／「已上完」。
 * 停課說「已停課」。沒有起訖時間的課只能說「已上完」（日期已過）或不說（回 `null`）。
 */
export function sessionStateText(
  session: EventSessionSummary,
  now: Date,
  /** 色面已經在倒數的那一堂：卡上不再重複一次（#2621 C-33） */
  hideCountdown = false,
): string | null {
  if (session.status === 'cancelled') return '已停課';
  const time = {
    date: session.eventDate,
    startTime: session.startTime,
    endTime: session.endTime,
  };
  const ended = hasSessionEnded(time, now);
  if (ended) return '已上完';
  if (!session.startTime || !session.endTime) return null;
  if (hasSessionStarted(time, now)) {
    return hideCountdown
      ? '上課中'
      : `上課中 · 還有 ${formatMinutes(minutesUntil(session.eventDate, session.endTime, now))}下課`;
  }
  return session.eventDate === format(now, 'yyyy-MM-dd') && !hideCountdown
    ? `${formatMinutes(minutesUntil(session.eventDate, session.startTime, now))}後開始`
    : '還沒開始';
}

/**
 * 橘面標題的開場句（#1314 TS2）：回答「下一堂是什麼、還有多久」。
 * 呼叫端只傳**今天**的課。上課中的課 `nextSession` 也算「接下來」，所以拆成兩種句子；
 * 分鐘數進位，避免最後半分鐘寫「還有 0 分」。
 */
const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];

/** 今天之後的第一堂（色面用）：`undefined`＝還不知道（下一週還在查），`null`＝兩週內都沒有 */
export type UpcomingSession = Pick<EventSessionSummary, 'eventDate' | 'startTime' | 'className'>;

/** 「下一堂 · 12/5（六）」卡的標題（#2735 R4-9：今天沒課時取代「這天沒有你的課。」） */
export function upcomingCardTitle(eventDate: string): string {
  const [, m, d] = eventDate.split('-');
  const wd = WEEKDAY[new Date(`${eventDate}T00:00:00Z`).getUTCDay()];
  return `下一堂 · ${Number(m)}/${Number(d)}（${wd}）`;
}

export function openerLine(
  todaySessions: readonly EventSessionSummary[],
  now: Date,
  upcoming?: UpcomingSession | null,
): string {
  if (todaySessions.length === 0) {
    if (upcoming === null) return '今天沒有課，兩週內也沒有你的課。';
    if (!upcoming) return '今天沒有你的課。';
    // #2735 R4-9：下一堂由下面的「下一堂」卡講（#2501 原本寫在這句裡，同一件事一屏講兩次）
    return '今天沒有課。';
  }
  const next = nextSession(todaySessions, now);
  if (!next) return '今天的課都上完了。';
  if (!next.startTime || !next.endTime) return `下一堂 ${next.className}。`;
  if (
    hasSessionStarted(
      { date: next.eventDate, startTime: next.startTime, endTime: next.endTime },
      now,
    )
  ) {
    return `${next.className} 上課中，還有 ${formatMinutes(minutesUntil(next.eventDate, next.endTime, now))}下課。`;
  }
  return `下一堂 ${next.startTime} ${next.className}，還有 ${formatMinutes(minutesUntil(next.eventDate, next.startTime, now))}。`;
}

const CHANGE_LABELS: Record<ScheduleChangeType, string> = {
  cancellation: '停課',
  uncancel: '恢復',
  substitute: '代課',
  reschedule: '調課',
  time_change: '改時間',
  makeup: '補課',
  creation: '加開',
};

export interface ChangeItem {
  readonly id: string;
  readonly label: string;
  /** 跳轉目標（`yyyy-MM-dd`） */
  readonly date: string;
  /** 「M/d 班名 · 摘要」；摘要只是類型本身（「停課」）時不重複 */
  readonly text: string;
}

/**
 * 「這週你的課務異動」的列。沒有課堂日期的列沒地方可跳，丟掉；
 * 依課堂日期排（API 是 created_at 倒序，那是 log 的順序，這裡要的是「哪天有事」）。
 */
export function changeItems(entries: readonly ChangeLogEntry[]): ChangeItem[] {
  return entries
    .filter((e): e is ChangeLogEntry & { sessionDate: string } => e.sessionDate !== null)
    .map((e) => {
      const label = CHANGE_LABELS[e.changeType] ?? '異動';
      const [, m, d] = e.sessionDate.split('-').map(Number);
      const detail = e.summary === label ? '' : ` · ${e.summary}`;
      return {
        id: e.id,
        label,
        date: e.sessionDate,
        text: `${m}/${d} ${e.className ?? ''}${detail}`.replace('  ', ' '),
      };
    })
    .sort((a, b) => a.date.localeCompare(b.date));
}
