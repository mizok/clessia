import type { EventSessionSummary } from '@core/attendance.service';
import type { ClassLog } from '@core/class-logs.service';
import { addDaysToDateString } from '@core/system-clock.service';
import { fmtDay } from '../schedule/schedule.util';

/** 期間：近兩週（預設，到今天）、這個月、上個月 */
export type LogPeriod = 'recent' | 'month' | 'last';

export interface PeriodRange {
  readonly from: string;
  readonly to: string;
  /** 色面全清句的主詞：「這兩週」「這個月」「2026 年 11 月」 */
  readonly noun: string;
  /** 篩選鈕上的字 */
  readonly label: string;
}

export function periodRange(period: LogPeriod, today: string): PeriodRange {
  const [y, m] = today.split('-').map(Number);
  if (period === 'month') {
    return { from: `${today.slice(0, 7)}-01`, to: today, noun: '這個月', label: '這個月' };
  }
  if (period === 'last') {
    const py = m === 1 ? y - 1 : y;
    const pm = m === 1 ? 12 : m - 1;
    const first = `${py}-${String(pm).padStart(2, '0')}-01`;
    const last = addDaysToDateString(`${today.slice(0, 7)}-01`, -1);
    const name = `${py} 年 ${pm} 月`;
    return { from: first, to: last, noun: name, label: name };
  }
  return { from: addDaysToDateString(today, -13), to: today, noun: '這兩週', label: '近兩週' };
}

/** 色面副行的期間：「2026/12/6–12/19」（跨年時後半也帶年） */
export function rangeText(r: PeriodRange): string {
  const [fy, fm, fd] = r.from.split('-').map(Number);
  const [ty, tm, td] = r.to.split('-').map(Number);
  return `${fy}/${fm}/${fd}–${ty !== fy ? `${ty}/` : ''}${tm}/${td}`;
}

export type LogStatus = 'missing' | 'draft' | 'published';

/** 一列＝我上過的一個「班 × 日」（同班同天兩堂＝同一篇日誌，只列一次） */
export interface LogRow {
  readonly key: string;
  readonly classId: string;
  readonly className: string;
  readonly date: string;
  /** 「12/18（五）」 */
  readonly day: string;
  /** 「19:00–21:00」；那天兩堂寫第一堂 */
  readonly time: string;
  /** 這堂是我代課 */
  readonly substitute: boolean;
  readonly status: LogStatus;
  /** 已發布那章的副行：「已發布 · 通知了 N 位」；沒通知到人（0／讀不到）就不寫——光寫「已發布」跟章名重複（計畫席 12-19） */
  readonly note: string | null;
  /** 寫了的那篇的作業安排第一行（家長看得到的那欄） */
  readonly homework: string | null;
}

const hhmm = (t: string | null) => (t ? t.slice(0, 5) : '');

/**
 * 我上過、要寫班級聯絡簿的課 → 列。只算：用教務日誌的班（`usesContactBook` 關）、沒停課、到今天為止
 * （課表 API 對老師只回 `sessions.teacher_id` 是自己的——含代課、不含交給別人的）。
 * 狀態：沒有那篇＝還沒寫；有但沒 `publishedAt`＝寫了還沒發布；有＝已發布。日期新的在前。
 */
export function logRows(
  sessions: readonly EventSessionSummary[],
  logs: readonly ClassLog[],
  today: string,
): LogRow[] {
  const byKey = new Map(logs.map((l) => [`${l.classId}|${l.logDate}`, l]));
  const seen = new Map<string, EventSessionSummary>();
  for (const s of sessions) {
    if (s.usesContactBook || s.status === 'cancelled' || s.eventDate > today) continue;
    const key = `${s.classId}|${s.eventDate}`;
    const prev = seen.get(key);
    if (!prev || hhmm(s.startTime) < hhmm(prev.startTime)) seen.set(key, s);
  }
  return [...seen.entries()]
    .map(([key, s]) => {
      const log = byKey.get(key);
      const status: LogStatus = !log ? 'missing' : log.publishedAt ? 'published' : 'draft';
      return {
        key,
        classId: s.classId,
        className: s.className,
        date: s.eventDate,
        day: fmtDay(s.eventDate),
        time: s.startTime ? `${hhmm(s.startTime)}–${hhmm(s.endTime)}` : '',
        substitute: s.isSubstitute,
        status,
        note:
          status === 'published' && (log?.notifiedCount ?? 0) > 0
            ? `已發布 · 通知了 ${log?.notifiedCount} 位`
            : null,
        homework: log?.homework?.trim().split('\n')[0] || null,
      };
    })
    .sort((a, b) => (a.date === b.date ? a.time.localeCompare(b.time) : a.date < b.date ? 1 : -1));
}

export const CHAPTERS: readonly { key: LogStatus; name: string; unit: string }[] = [
  { key: 'missing', name: '還沒寫', unit: '堂' },
  { key: 'draft', name: '寫了，還沒發布', unit: '篇' },
  { key: 'published', name: '已發布', unit: '篇' },
];

/** 色面主句：還沒寫幾堂、還沒發布幾篇；兩者都 0 時說全清（主詞跟期間走） */
export function heroLines(rows: readonly LogRow[], noun: string): string[] {
  const missing = rows.filter((r) => r.status === 'missing').length;
  const draft = rows.filter((r) => r.status === 'draft').length;
  if (missing === 0 && draft === 0) return [`${noun}的聯絡簿都寫了，也都發布了。`];
  const parts = [
    missing > 0 ? `${missing} 堂還沒寫聯絡簿` : '',
    draft > 0 ? `${draft} 篇寫了還沒發布` : '',
  ].filter(Boolean);
  return parts.map((p, i) => (i === parts.length - 1 ? `${p}。` : `${p}，`));
}
