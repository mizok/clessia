import { catchError, map, of, startWith, type Observable } from 'rxjs';

import type { ClassesService, ClassSchoolCalendarEvent } from '@core/classes.service';
import { SCHOOL_CALENDAR_KIND_LABELS } from '@core/schools.service';

/** 疊圖狀態：讀取失敗只影響摘要那一行，不擋排課（#1160） */
export type CalendarState =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ok'; events: ClassSchoolCalendarEvent[]; studentCount: number };

/** 這班學生的學校行事曆；呼叫端用 `switchMap` 接，新一輪才會取消上一輪（#2474 二讀） */
export function calendarStateOf(
  service: ClassesService,
  classId: string,
  from: string,
  to: string,
): Observable<CalendarState> {
  return service.schoolCalendar(classId, from, to).pipe(
    map((res): CalendarState => ({
      status: 'ok',
      events: res.data,
      studentCount: res.meta.studentCount,
    })),
    catchError(() => of<CalendarState>({ status: 'failed' })),
    startWith<CalendarState>({ status: 'loading' }),
  );
}

/** 某天的副標：同一天同種事件併成一行，學生數依學校去重加總 */
export function marksOn(date: string, cal: CalendarState | null): string[] {
  if (cal?.status !== 'ok') return [];
  const byKind = new Map<string, Map<string, ClassSchoolCalendarEvent>>();
  for (const e of cal.events) {
    if (e.startDate > date || e.endDate < date) continue;
    const schools = byKind.get(e.kind) ?? new Map();
    schools.set(e.schoolId, e);
    byKind.set(e.kind, schools);
  }
  return [...byKind.entries()].map(([kind, schools]) => {
    const list = [...schools.values()];
    const students = list.reduce((n, e) => n + e.studentCount, 0);
    return `${SCHOOL_CALENDAR_KIND_LABELS[kind as ClassSchoolCalendarEvent['kind']]}：${list.map((e) => e.schoolName).join('、')}（共 ${students} 位學生）`;
  });
}

/** 清單上方一行摘要（Q3 (a)：沒學生不疊、寫原因） */
export function calendarSummary(
  cal: CalendarState | null,
  days: ReadonlyArray<{ readonly marks: readonly string[] }>,
): string | null {
  if (!cal || cal.status === 'loading') return null;
  if (cal.status === 'failed') return '學校行事曆讀取失敗';
  if (cal.studentCount === 0) return '這班還沒有學生，看不到學校行事曆';
  const marked = days.filter((d) => d.marks.length > 0);
  if (marked.length === 0) return '這段期間這班學生的學校沒有行事曆標記';
  const schools = new Set(cal.events.map((e) => e.schoolId)).size;
  return `這段期間有 ${schools} 所學校的行事曆標記，共 ${marked.length} 天（只顯示這班學生的學校）`;
}
