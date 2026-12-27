import type { StatusTone } from '@shared/components/status/status-dot/status-dot.component';
import type { ParentSession } from '@core/parent-sessions.service';
import type {
  ManualRole,
  ParentAttendanceDayRow,
  ParentAttendanceStatus,
  ParentCheckinCard,
  ParentCheckinsResponse,
} from '@core/parent-attendance.service';
import { hasSessionEnded, hasSessionStarted } from '@shared/utils/session-time.util';

/**
 * 三態的嚴重度排序跟 `schedule.util.ts` 的 `DAY_TONE_PRIORITY` 同一個判準：
 * `overdue`(缺席) > `pending`(請假) > `done`(出席)。**沒有「遲到」**——
 * 全系統的 `attendance_records.status` 從來沒有這個值，畫面不該有它的位置。
 */
export const ATTENDANCE_STATUS_TONE: Record<ParentAttendanceStatus, StatusTone> = {
  present: 'done',
  on_leave: 'pending',
  absent: 'overdue',
};

export const ATTENDANCE_STATUS_LABELS: Record<ParentAttendanceStatus, string> = {
  present: '出席',
  on_leave: '請假',
  absent: '缺席',
};

/**
 * 課堂狀態 → 要不要在列上加一顆 chip。
 *
 * **用 `Record` 不用 `switch` + `default`** —— enum 多一個值時這裡是編譯錯，
 * 而 `default` 會把它靜靜歸進「正常」（charter 的第一族）。
 */
const SESSION_STATUS_CHIP: Record<'scheduled' | 'completed' | 'cancelled', string | null> = {
  scheduled: null,
  completed: null,
  cancelled: '停課',
};

/**
 * `null` 有自己的分支，**不能落進 `scheduled`** ——
 * 那會讓「這不是課堂」跟「這是一堂正常的課」在畫面上長得一樣，
 * 而那正是後端拒絕猜預設值的理由（#514）。
 */
export function sessionChipLabel(
  sessionStatus: 'scheduled' | 'completed' | 'cancelled' | null,
): string | null {
  if (sessionStatus === null) return '非課堂';
  return SESSION_STATUS_CHIP[sessionStatus];
}

/** 一堂在列上的狀態字與樣式（#1810 設計稿 §4）。`tone` 對應模板裡的字色 */
export interface RowStatus {
  readonly label: string;
  /** A6 `.rec__s`：`alert`＝紅字粗（缺席）、`strong`＝深字粗（出席、停課）、`muted`＝淡色半粗 */
  readonly tone: 'alert' | 'strong' | 'muted';
}

/**
 * 一堂顯示什麼：停課 ＞ 有紀錄 ＞ 推導（假單）＞ 還沒上／上課中 ＞ 未點名。
 *
 * **沒有紀錄永遠不寫成缺席**（rules/attendance-rules §6）—— 那是訊號，不是待填的空格。
 * `now` 是台北牆上時鐘（`taipeiWallClock`），不是瀏覽器的 `new Date()`。
 */
export function rowStatus(row: ParentAttendanceDayRow, now: Date): RowStatus {
  if (row.sessionStatus === 'cancelled') return { label: '停課', tone: 'strong' };
  if (row.status === 'absent') return { label: ATTENDANCE_STATUS_LABELS.absent, tone: 'alert' };
  if (row.status === 'present') return { label: ATTENDANCE_STATUS_LABELS.present, tone: 'strong' };
  if (row.status === 'on_leave') return { label: ATTENDANCE_STATUS_LABELS.on_leave, tone: 'muted' };
  if (row.derived === 'leave') return { label: '請假', tone: 'muted' };
  // 停權期間、繳費前（擁有者 R47，#3402）：不算缺席、不扣堂
  if (row.derived === 'suspended') return { label: '停權', tone: 'muted' };
  if (row.derived === 'unpaid') return { label: '繳費前', tone: 'muted' };
  const window = { date: row.eventDate, startTime: row.startTime, endTime: row.endTime };
  if (!hasSessionStarted(window, now)) return { label: '還沒上', tone: 'muted' };
  if (!hasSessionEnded(window, now)) return { label: '上課中', tone: 'muted' };
  // 日到班分校上完了、沒有紀錄：刷卡會替他寫紀錄，沒寫到就是沒到（#2863 甲、#3227，同管理端）。
  // 隨堂分校沒點名寫「未點名」（同管理端學生頁，#3240）—— 老師沒點名不能讓家長以為孩子缺席（§6）
  // 試聽沒人按「他到了」：不知道有沒有來，不說沒到（擁有者 12-24，#3230）
  if (row.derived === 'unconfirmed') return { label: '未確認', tone: 'muted' };
  if (row.derived === 'no_checkin') return { label: '沒到', tone: 'alert' };
  // 整間分校那天沒有人刷卡（機台壞了）：不知道他有沒有來，不寫沒到（#3281）
  if (row.derived === 'no_data') return { label: '沒有刷卡資料', tone: 'muted' };
  return { label: '未點名', tone: 'muted' };
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

/** `YYYY-MM-DD` 位移 N 天——用 `T00:00:00` 不用裸日期字串，避免 `toISOString` 那類 UTC 陷阱 */
export function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() + days);
  const y = d.getFullYear();
  const m = `${d.getMonth() + 1}`.padStart(2, '0');
  const day = `${d.getDate()}`.padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** `YYYY-MM-DD` → `M/D`（A6 `md()`） */
export function monthDay(date: string): string {
  return `${+date.slice(5, 7)}/${+date.slice(8, 10)}`;
}

/** 到班的時刻，或人工標記是誰按的（沒有時刻） */
export interface Arrival {
  readonly time: string | null;
  readonly recordedByRole?: ManualRole;
}

/** 「16:12 到班」；人工標記不寫時刻：老師按的「老師確認到班」、行政的「補登到班」（#3213） */
export function arrivalText({ time, recordedByRole }: Arrival, campus = ''): string {
  if (time !== null) return `${time} ${campus}到班`;
  return `${campus}${recordedByRole === 'teacher' ? '老師確認' : '補登'}到班`;
}

/** 到班行（設計稿 §1）。`missing` = 沒刷卡的那三種（淡字） */
export interface ArrivalLine {
  readonly text: string;
  readonly missing: boolean;
}

/**
 * 一天的到班行。`null` = 這天不畫：沒課，或當天的課**全在隨堂點名的分校**（那裡沒有到班卡）。
 * 有任何一堂在日到班分校就畫 —— 刷卡一次當天所有的課都算到。
 */
export function arrivalLine(
  records: readonly ParentAttendanceDayRow[],
  cards: readonly ParentCheckinCard[],
  dailyCampusIds: ReadonlySet<string>,
  isToday: boolean,
  showCampus = false,
): ArrivalLine | null {
  const daily = records.filter((r) => r.campusId !== null && dailyCampusIds.has(r.campusId));
  if (daily.length === 0) return null;
  // 只算蓋得到這天日到班那校課的卡（#2863，同 API 的 checkinCoversSession）；跨校的孩子寫是哪一校
  const covering = cards.filter((k) =>
    daily.some((r) => k.campusId === null || k.campusId === r.campusId),
  );
  if (covering.length > 0) {
    const text = covering
      .map((k) => arrivalText(k, showCampus && k.campusName ? k.campusName : ''))
      .join('、');
    return { text, missing: false };
  }
  // 沒有卡、紀錄寫出席（點名記的，或取消卡後留下的人工紀錄）：跟同一天的列講同一件事（#3227）
  if (daily.some((r) => r.status === 'present' && r.sessionStatus !== 'cancelled'))
    return { text: '有到', missing: false };
  const allOff = records.every(
    (r) =>
      r.status === 'on_leave' ||
      r.derived === 'leave' ||
      r.derived === 'suspended' ||
      r.sessionStatus === 'cancelled',
  );
  if (allOff) return { text: '這天不用到', missing: true };
  return { text: isToday ? '還沒到班' : '沒有到班紀錄', missing: true };
}

/** A6 的「一天一章」：期間內每一天都有一章，沒課的那天是一行「今日無課」 */
export interface AttendanceDay {
  readonly date: string;
  readonly md: string;
  readonly weekday: string;
  readonly isToday: boolean;
  /** 當天的堂（#1810 起含沒點名的），照上課時間排 */
  readonly records: ParentAttendanceDayRow[];
  readonly arrival: ArrivalLine | null;
}

/**
 * `from`～`to` 每一天，新到舊（A6 `render()`）。
 *
 * ⚠️ **用日期窗重建列表**（AGENTS.md test:timetravel 段的陷阱）：窗外的列不會排到後面，是整筆消失。
 * 呼叫端要用**同一個窗**查資料與畫天數（`dateRange()` 只算一次），spec 釘「列數＝各天加總」。
 */
export function buildDays(
  records: readonly ParentAttendanceDayRow[],
  cards: readonly ParentCheckinCard[],
  dailyCampusIds: ReadonlySet<string>,
  from: string,
  to: string,
  today: string,
  showCampus = false,
): AttendanceDay[] {
  const checkins = earliestCheckins(cards);
  const byDate = new Map<string, ParentAttendanceDayRow[]>();
  for (const r of records) byDate.set(r.eventDate, [...(byDate.get(r.eventDate) ?? []), r]);
  const days: AttendanceDay[] = [];
  for (let d = to; d >= from; d = addDays(d, -1)) {
    const list = (byDate.get(d) ?? []).sort((a, b) =>
      (a.startTime ?? '').localeCompare(b.startTime ?? ''),
    );
    days.push({
      date: d,
      md: monthDay(d),
      weekday: WEEKDAYS[new Date(`${d}T00:00:00`).getDay()]!,
      isToday: d === today,
      records: list,
      arrival: list.length
        ? arrivalLine(
            list,
            cards.filter((k) => k.date === d),
            dailyCampusIds,
            d === today,
            showCampus,
          )
        : // 沒課的日子有打卡（補課、自習）：照寫「今日無課 · HH:MM 到班」，不藏（#2710）
          checkins.has(d)
          ? { text: arrivalText(checkins.get(d)!), missing: false }
          : null,
    });
  }
  return days;
}

/**
 * 色面標題的第二行：孩子今天到了沒（設計稿 §3）。`null` = 不寫到班句，標題退回「到班紀錄」
 * —— 今天的課都在隨堂點名的分校。`sessions` 是今天、沒停課的堂。
 */
export function heroLine(
  sessions: readonly ParentSession[],
  arrival: Arrival | undefined,
  dailyCampusIds: ReadonlySet<string>,
  now: string,
): string | null {
  const arrived = arrival ? arrivalText(arrival) : null;
  if (sessions.length === 0) return arrived ? `今天沒有課 · ${arrived}。` : '今天沒有課。';
  if (!sessions.some((s) => s.campusId !== null && dailyCampusIds.has(s.campusId))) return null;
  // 今天的課全被記缺席：以紀錄為準，幾點到班在下面那一天的到班行（#3227）
  const due = sessions.filter((s) => s.attendance?.status !== 'on_leave');
  if (due.length > 0 && due.every((s) => s.attendance?.status === 'absent'))
    return '今天的課點名：沒到。';
  if (arrived) return `今天 ${arrived}。`;
  if (sessions.some((s) => s.attendance?.status === 'present')) return '今天有到。'; // 沒有卡、紀錄寫出席（#3227）
  if (sessions.every((s) => s.attendance?.status === 'on_leave')) return '今天請假。';
  const first = [...sessions].map((s) => s.startTime ?? '').sort()[0]!;
  return first && first > now ? `今天還沒到，${first} 上課。` : '今天還沒到班。';
}

/** 日期 → 那天最早的掃碼卡；只有人工標記時老師確認優先（色面句、沒課那天的到班行用） */
export function earliestCheckins(
  cards: readonly ParentCheckinCard[],
): ReadonlyMap<string, ParentCheckinCard> {
  const map = new Map<string, ParentCheckinCard>();
  for (const k of cards) {
    const had = map.get(k.date);
    const better =
      !had ||
      (k.time !== null
        ? had.time === null || k.time < had.time
        : had.time === null && k.recordedByRole === 'teacher');
    if (better) map.set(k.date, k);
  }
  return map;
}

/**
 * 色面下方的說明句（#2863）：孩子有課的分校只有一間就照舊一句；跨校就每一校各寫它的點名方式。
 * 沒有任何日到班分校＝不寫（隨堂點名沒什麼要特別說明）。隨堂那句的「誰點名」照機構的誰負責點名
 */
export function modeLine(
  campuses: ParentCheckinsResponse['campuses'],
  responsible: ParentCheckinsResponse['attendanceResponsible'],
): string {
  if (!campuses.some((c) => c.mode === 'daily_checkin')) return '';
  if (campuses.length === 1) return '日到班：刷卡一次，當天沒請假的課都算到了。';
  // 誰點名照機構的「誰負責點名」（#920）——以前寫死老師，跟老師端「由行政人員點名」對不上（#2924 第五輪 T6）
  const who = responsible === 'teacher' ? '老師' : '行政人員';
  return campuses
    .map((c) =>
      c.mode === 'daily_checkin'
        ? `${c.name}日到班：刷卡一次，當天在這校沒請假的課都算到了。`
        : `${c.name}隨堂點名：每堂由${who}點名。`,
    )
    .join('');
}
