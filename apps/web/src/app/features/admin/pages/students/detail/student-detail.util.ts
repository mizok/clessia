import type {
  AttendanceSessionRow,
  AttendanceState,
  AttendanceSummary,
  StudentAttendanceDays,
} from '@core/students.service';
import type { StudentSummary, SubjectAverage } from '@core/scores.service';
import { addDaysToDateString, taipeiDateString } from '@core/system-clock.service';

/** A6 到班格往後看幾天：未來的課寫日期 */
const LOOKAHEAD_DAYS = 21;
/** API 區間上限 366 天（含頭尾） */
const MAX_SPAN_DAYS = 365;

/**
 * 到班格要查的區間：起＝最早的報名開始日，**但不早於「迄」往前 365 天**（API 上限）；
 * 迄＝今天＋21。沒有報名就查滿 365 天：還沒報名的人可能有試聽（#3341）。
 * 範圍說明待裁 1（計畫席 10-10 10:59 過）：我們沒有「學期」概念，用報名日代替。
 */
export function attendanceRange(
  effectiveFroms: readonly string[],
  today: string,
): { from: string; to: string } {
  const to = addDaysToDateString(today, LOOKAHEAD_DAYS);
  const earliest = [...effectiveFroms].sort()[0];
  const floor = addDaysToDateString(to, -MAX_SPAN_DAYS);
  return { from: earliest && earliest > floor ? earliest : floor, to };
}

/** `2026-10-04` → `10/4`（今年）或 `2025/10/04`（其他年） */
export function shortDate(date: string, today: string): string {
  if (date.slice(0, 4) !== today.slice(0, 4)) return date.replaceAll('-', '/');
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

/** `2026-10-10` → `10/10（六）`；用 UTC 取星期，純日曆運算不吃本地時區 */
export function dateWithWeekday(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const wd = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${m}/${d}（${wd}）`;
}

/**
 * 月份分組底下的日期（#3032）：群標題已經帶年月（別年寫「2027 年 1 月」），列上只寫 `1/10`，
 * 不跟 `shortDate` 一樣在別年印成 `2027/01/10`（窄欄塞不下、壓到班名，又跟標題重複）
 */
export function monthDay(date: string): string {
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
}

/** 月份分組清單一列的左欄：`1/10 週五`（#3032） */
export function monthDayWeekday(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return `${m}/${d} 週${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}`;
}

/** 到班格最近幾天的月份預設展開（擁有者 12-03：一年後是整面「到」牆，更早的摺成摘要） */
const OPEN_DAYS_BACK = 56;

export interface AttendanceMonth<T extends Dated = Dated> {
  /** `2026-10` */
  readonly key: string;
  /** `10 月`；不是今年寫 `2025 年 12 月` */
  readonly label: string;
  /** 「到 12 · 沒到 1 · 停課 1」的各項，0 的不列；未來的格不算 */
  readonly summary: ReadonlyArray<{ readonly text: string; readonly absent: boolean }>;
  /** 整個月都在「今天往前 56 天」之前 → 預設摺起 */
  readonly collapsed: boolean;
  readonly days: readonly T[];
}

interface Dated {
  readonly date: string;
  readonly trial?: boolean;
  readonly state: AttendanceState;
}

/**
 * 到班格按月分組（擁有者 12-03）：月份標頭常駐、摘要看得到沒到／停課，更早的月份預設摺起。
 * 隨堂清單（12-06）一堂一列也走這支：月份順序跟著輸入（格子舊→新、清單新→舊）
 */
export function attendanceMonths<T extends Dated>(
  days: readonly T[],
  today: string,
): AttendanceMonth<T>[] {
  const openFrom = addDaysToDateString(today, -OPEN_DAYS_BACK).slice(0, 7);
  const byMonth = new Map<string, T[]>();
  for (const d of days) {
    const key = d.date.slice(0, 7);
    byMonth.set(key, [...(byMonth.get(key) ?? []), d]);
  }
  return [...byMonth].map(([key, ds]) => {
    const m = Number(key.slice(5, 7));
    const summary = (
      [
        'came',
        'absent',
        'untaken',
        'no_data',
        'on_leave',
        'suspended',
        'unpaid',
        'cancelled',
      ] as const
    )
      .map((s) => ({ s, n: ds.filter((d) => d.state === s && !d.trial).length }))
      .filter((x) => x.n > 0)
      .map((x) => ({ text: `${ATTENDANCE_CELL_LABELS[x.s]} ${x.n}`, absent: x.s === 'absent' }));
    // 試聽不進「到／沒到」的數字，另外寫一項（#3341）；未來的不算
    const trials = ds.filter((d) => d.trial && d.state !== 'future').length;
    if (trials > 0) summary.push({ text: `試聽 ${trials}`, absent: false });
    return {
      key,
      label: key.slice(0, 4) === today.slice(0, 4) ? `${m} 月` : `${key.slice(0, 4)} 年 ${m} 月`,
      summary,
      collapsed: key < openFrom,
      days: ds,
    };
  });
}

/** `15:00:00` → `15:00` */
export function hhmm(time: string | null): string {
  return time ? time.slice(0, 5) : '';
}

/** 工具列左邊那句：今天有沒有課、下一堂 */
export function situationLine(att: StudentAttendanceDays | null): {
  today: string;
  next: string;
} {
  if (!att) return { today: '', next: '' };
  const start = att.today?.startTime ? hhmm(att.today.startTime) : '';
  const today = att.today ? `今天${start ? ' ' + start : ''} 有課` : '今天沒有他的課';
  const next = att.nextSession
    ? `${dateWithWeekday(att.nextSession.date)}${
        att.nextSession.startTime ? ' ' + hhmm(att.nextSession.startTime) : ''
      }`
    : '';
  return { today, next };
}

export const ATTENDANCE_CELL_LABELS = {
  came: '到',
  absent: '沒到',
  untaken: '未點名',
  no_data: '無資料',
  unconfirmed: '未確認',
  on_leave: '請假',
  suspended: '停權',
  unpaid: '繳費前',
  cancelled: '停課',
} as const;

export const ATTENDANCE_STATE_LABELS = {
  came: '到班',
  absent: '沒到',
  untaken: '未點名',
  no_data: '沒有刷卡資料',
  unconfirmed: '未確認',
  on_leave: '請假',
  suspended: '停權',
  unpaid: '繳費前',
  cancelled: '停課',
  future: '還沒到那天',
} as const;

/**
 * 「沒到 1 天：8/22」那句；沒有就寫「都有到」。
 * 超過 3 天只列最近 3 天、後面寫「等 N 天」（稿只畫過 1 天；完整日期給 `absentTitle` 放 title）。
 */
export function absentLine(att: { summary: AttendanceSummary }, today: string): string {
  const dates = [...att.summary.absentDates].sort();
  if (dates.length === 0) return att.summary.due > 0 ? '這段期間該到的都有到' : '';
  const short = (ds: string[]) => ds.map((d) => shortDate(d, today)).join('、');
  if (dates.length <= 3) return `沒到 ${dates.length} 天：${short(dates)}`;
  return `沒到 ${short(dates.slice(-3))} 等 ${dates.length} 天`;
}

/** `absentLine` 縮短時，完整日期放 title；沒縮短就不需要 */
export function absentTitle(att: { summary: AttendanceSummary }, today: string): string | null {
  const dates = [...att.summary.absentDates].sort();
  if (dates.length <= 3) return null;
  return `沒到 ${dates.length} 天：${dates.map((d) => shortDate(d, today)).join('、')}`;
}

/** 隨堂分校的章右句（12-06）：數堂不數天；未點名分開寫、不算沒到（#3240）；都沒有就寫「都有到」，還沒有該到的堂就空 */
export function sessionAbsentLine(all: readonly AttendanceSessionRow[]): string {
  const rows = all.filter((r) => !r.trial);
  const parts = (['absent', 'untaken'] as const).flatMap((state) => {
    const n = rows.filter((r) => r.state === state).length;
    return n > 0 ? [`${ATTENDANCE_CELL_LABELS[state]} ${n} 堂`] : [];
  });
  if (parts.length > 0) return parts.join(' · ');
  return rows.some((r) => r.state === 'came' || r.state === 'on_leave')
    ? '這段期間該到的都有到'
    : '';
}

/** 隨堂清單一列的小字：`14:00–15:30`（星期在左欄，#3032） */
export function sessionTimeText(row: AttendanceSessionRow): string {
  return row.startTime ? `${hhmm(row.startTime)}${row.endTime ? '–' + hhmm(row.endTime) : ''}` : '';
}

/** 副行的班級段：一個班寫班名；多個寫「班A 等 N 班」 */
export function classesLabel(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names[0]} 等 ${names.length} 班`;
}

/** 分數後面的單位：滿分不是 100 寫「／50 分」，不讓 40 被讀成百分制的 40 分 */
export function examUnitText(e: { totalScore: number | null }): string {
  return e.totalScore !== null && e.totalScore !== 100 ? `／${e.totalScore} 分` : '分';
}

/** 「82 分」；滿分不是 100 的考試寫「40／50 分」 */
export function examScoreText(e: { score: number; totalScore: number | null }): string {
  const unit = examUnitText(e);
  return unit === '分' ? `${e.score} 分` : `${e.score}${unit}`;
}

/** 成績摘要列右邊那句（A6：「3 次 · 最近 79 分（班平均 86）」）；次數＝各科紀錄數加總 */
export function scoreSummaryText(
  subjects: readonly SubjectAverage[],
  latest: StudentSummary['latestAcademy'],
): string {
  const n = subjects.reduce((sum, s) => sum + s.totalRecords, 0);
  if (n === 0) return '還沒有成績';
  if (!latest) return `${n} 次`;
  const avg = latest.classAvg !== null ? `（班平均 ${latest.classAvg}）` : '';
  return `${n} 次 · 最近 ${examScoreText(latest)}${avg}`;
}

/** 成績摘要列右邊那句，與展開後每科一行 */
export function subjectScoreText(s: SubjectAverage): string {
  const parts: string[] = [];
  if (s.academySum !== null && s.academyTotalSum) {
    parts.push(`補習班考 ${Math.round((s.academySum / s.academyTotalSum) * 100)}%`);
  }
  if (s.schoolAvg !== null) parts.push(`學校考平均 ${Math.round(s.schoolAvg)}`);
  return parts.join(' · ');
}

export interface LogEntry {
  readonly date: string;
  readonly text: string;
}

export interface LogSources {
  readonly today: string;
  readonly createdAt: string;
  readonly enrollments: readonly { createdAt: string; className: string; statusLabel: string }[];
  readonly attendance: StudentAttendanceDays | null;
  readonly invoices: readonly { issuedAt: string; total: number }[];
  readonly leaves: readonly {
    createdAt: string;
    startDate: string;
    endDate: string;
    reason: string | null;
    submittedByRole: 'parent' | 'admin';
  }[];
}

/** 台北日期；API 的時間戳是 UTC，直接 slice 前 10 碼會在晚上 8 點後差一天 */
function dayOf(timestamp: string): string {
  return taipeiDateString(Date.parse(timestamp));
}

/**
 * 紀錄時間軸：五類事件前端組（範圍說明待裁 4，沒有單一端點）。
 * 依日期新→舊；同日維持來源順序（sort 穩定）。
 */
export function buildLog(src: LogSources): LogEntry[] {
  const out: LogEntry[] = [{ date: dayOf(src.createdAt), text: '加入補習班' }];
  for (const e of src.enrollments) {
    out.push({ date: dayOf(e.createdAt), text: `報名 ${e.className}（${e.statusLabel}）` });
  }
  for (const d of src.attendance?.days ?? []) {
    if (d.state !== 'absent' && d.state !== 'on_leave') continue;
    const classes = [...new Set(d.sessions.map((s) => s.className))].join('、');
    out.push({
      date: d.date,
      text: `${ATTENDANCE_STATE_LABELS[d.state]}${classes ? `（${classes}）` : ''}`,
    });
  }
  for (const i of src.invoices) {
    out.push({ date: dayOf(i.issuedAt), text: `開立帳單 NT$ ${i.total.toLocaleString('en-US')}` });
  }
  for (const l of src.leaves) {
    const range =
      l.startDate === l.endDate
        ? shortDate(l.startDate, src.today)
        : `${shortDate(l.startDate, src.today)}–${shortDate(l.endDate, src.today)}`;
    out.push({
      date: dayOf(l.createdAt),
      text: `${l.submittedByRole === 'parent' ? '家長請假' : '登記請假'} ${range}${l.reason ? '：' + l.reason : ''}`,
    });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}
