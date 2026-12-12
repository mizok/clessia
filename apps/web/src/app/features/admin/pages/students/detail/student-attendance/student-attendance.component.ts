import { SettingSourceComponent } from '@shared/components/setting-source/setting-source.component';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DatePickerModule } from 'primeng/datepicker';

import type {
  AttendanceCampus,
  AttendanceDay,
  AttendanceSessionRow,
  AttendanceState,
  StudentAttendanceDays,
} from '@core/students.service';
import { SystemClockService, addDaysToDateString } from '@core/system-clock.service';
import {
  ActiveFiltersComponent,
  type ActiveFilter,
} from '@shared/components/active-filters/active-filters.component';
import { FilterChipComponent } from '@shared/components/filter-chip/filter-chip.component';
import { FilterPanelComponent } from '@shared/components/filter-panel/filter-panel.component';
import { FilterToggleComponent } from '@shared/components/filter-toggle/filter-toggle.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import {
  ATTENDANCE_CELL_LABELS,
  ATTENDANCE_STATE_LABELS,
  absentLine,
  absentTitle,
  attendanceMonths,
  dateWithWeekday,
  monthDay,
  monthDayWeekday,
  sessionAbsentLine,
  sessionTimeText,
  shortDate,
} from '../student-detail.util';

type Result = Exclude<AttendanceState, 'future'>;
interface Range {
  readonly from: string;
  readonly to: string;
}

const MODE_LABELS = { daily_checkin: '日到班', per_session: '隨堂' } as const;
const RESULTS: readonly Result[] = ['came', 'absent', 'on_leave', 'cancelled'];

/** 今天有他的課（非停課）的分校；沒有就第一校 */
function defaultCampus(list: readonly AttendanceCampus[], today: string): AttendanceCampus | null {
  const hasToday = (c: AttendanceCampus) =>
    c.mode === 'daily_checkin'
      ? c.days.some((d) => d.date === today && d.state !== 'cancelled')
      : c.sessions.some((s) => s.date === today && s.state !== 'cancelled');
  return list.find(hasToday) ?? list[0] ?? null;
}

/** `Date`（datepicker 的本地午夜）→ `YYYY-MM-DD` */
function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 學生頁的出勤章（擁有者 12-06）：先分分校，再依那校的點名方式呈現。
 *
 * - 兩校以上才有 pill（一校一顆，校名＋點名方式），預設今天有課的那校；只有一校不出 pill
 * - 日到班分校＝到班格（一天一格、按月、摺舊月）
 * - 隨堂分校＝一堂一列的清單（新的在上），工具列有篩選（結果、班級）與日期區間；不記住
 *
 * 色面「這學期到班 N 天」不歸這裡，仍讀頂層 `summary`（全學生、任一校有到就算）。
 */
@Component({
  selector: 'app-student-attendance',
  imports: [
    SettingSourceComponent,
    NgTemplateOutlet,
    FormsModule,
    DatePickerModule,
    LoadFailedComponent,
    FilterPanelComponent,
    FilterToggleComponent,
    FilterChipComponent,
    ActiveFiltersComponent,
  ],
  templateUrl: './student-attendance.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StudentAttendanceComponent {
  readonly attendance = input<StudentAttendanceDays | null>(null);
  readonly failed = input(false);
  /** 報名已讀完、確定沒有報名 → 寫「這學期還沒有他的課」 */
  readonly settled = input(false);
  /** 到班格查的區間（最早報名日～今天＋21）＝隨堂清單的預設區間 */
  readonly range = input<Range | null>(null);
  readonly retry = output<void>();

  protected readonly today = inject(SystemClockService).todayTaipei;
  protected readonly modeLabels = MODE_LABELS;
  protected readonly cellLabels = ATTENDANCE_CELL_LABELS;
  protected readonly results = RESULTS;
  protected readonly sessionTimeText = sessionTimeText;
  protected readonly monthDay = monthDay;
  protected readonly monthDayWeekday = monthDayWeekday;
  /** 到 黑格白字／沒到 紅框紅字／請假 細框／停課 虛線／未來 灰格（沒到、停課仍靠字不靠色） */
  protected readonly cellClass = {
    came: 'bg-zinc-900 text-white',
    absent: 'bg-white text-error-700 shadow-[inset_0_0_0_1.5px_var(--error-600)]',
    on_leave: 'bg-white text-zinc-700 shadow-[inset_0_0_0_1px_var(--zinc-400)]',
    cancelled: 'border-[1.5px] border-dashed border-zinc-300 text-zinc-600',
    future: 'bg-zinc-100 font-medium text-zinc-700',
  } as const;

  protected readonly campuses = computed(() => this.attendance()?.campuses ?? []);
  private readonly picked = signal<string | null>(null);
  protected readonly campus = computed(
    () =>
      this.campuses().find((c) => c.campusId === this.picked()) ??
      defaultCampus(this.campuses(), this.today()),
  );

  protected readonly headline = computed(() => {
    const c = this.campus();
    if (!c) return { text: '', title: null as string | null };
    if (c.mode === 'daily_checkin') {
      return { text: absentLine(c, this.today()), title: absentTitle(c, this.today()) };
    }
    return { text: sessionAbsentLine(c.sessions), title: null };
  });

  protected readonly dayMonths = computed(() => {
    const c = this.campus();
    return c?.mode === 'daily_checkin' ? attendanceMonths(c.days, this.today()) : [];
  });

  /** 使用者點開的舊月份；不記住（重整回預設，計畫席 12-03） */
  protected readonly openMonths = signal<ReadonlySet<string>>(new Set());

  // ── 隨堂分校：篩選與區間（不記住，換校／離開就回預設） ──
  protected readonly resultFilter = signal<ReadonlySet<Result>>(new Set());
  protected readonly classFilter = signal<ReadonlySet<string>>(new Set());
  private readonly pickedRange = signal<Range | null>(null);
  protected readonly filterOpen = signal(false);
  protected readonly rangeOpen = signal(false);

  private readonly sessions = computed<AttendanceSessionRow[]>(() => {
    const c = this.campus();
    if (c?.mode !== 'per_session') return [];
    const key = (s: AttendanceSessionRow) => `${s.date} ${s.startTime ?? ''}`;
    return [...c.sessions].sort((a, b) => key(b).localeCompare(key(a)));
  });
  protected readonly classOptions = computed(() => {
    const seen = new Map<string, string>();
    for (const s of this.sessions()) seen.set(s.classId, s.className);
    return [...seen].map(([id, name]) => ({ id, name }));
  });

  /** 預設區間＝到班格那段；資料比它寬（區間被 API 上限截過）時以資料為準 */
  private readonly fullRange = computed<Range | null>(() => {
    const r = this.range();
    const dates = this.sessions().map((s) => s.date);
    if (!r && dates.length === 0) return null;
    const from = [r?.from, dates.at(-1)].filter((d): d is string => !!d).sort()[0]!;
    const to = [r?.to, dates[0]]
      .filter((d): d is string => !!d)
      .sort()
      .at(-1)!;
    return { from, to };
  });
  protected readonly activeRange = computed(
    () => this.pickedRange() ?? this.range() ?? this.fullRange(),
  );
  protected readonly rangeText = computed(() => {
    const r = this.activeRange();
    return r ? `${shortDate(r.from, this.today())} – ${shortDate(r.to, this.today())}` : '日期區間';
  });
  protected readonly quickRanges = computed(() => {
    const today = this.today();
    // 計畫席 12-07：拿掉「這學期」（沒有學期概念，跟「全部」是同一段）
    return [
      { label: '全部', range: this.fullRange() },
      { label: '近 30 天', range: { from: addDaysToDateString(today, -29), to: today } },
    ].filter((q): q is { label: string; range: Range } => q.range !== null);
  });
  /** 區間跟哪個快選同一段就亮哪個（同時符合時只亮第一個） */
  protected readonly activeQuick = computed(() => {
    const a = this.activeRange();
    return this.quickRanges().find((q) => q.range.from === a?.from && q.range.to === a.to)?.label;
  });
  protected readonly pickerValue = computed(() => {
    const r = this.activeRange();
    return r ? [new Date(`${r.from}T00:00:00`), new Date(`${r.to}T00:00:00`)] : null;
  });

  private readonly inRange = computed(() => {
    const r = this.activeRange();
    return this.sessions().filter((s) => !r || (s.date >= r.from && s.date <= r.to));
  });
  private readonly matched = computed(() => {
    const results = this.resultFilter();
    const classes = this.classFilter();
    return this.inRange().filter(
      (s) =>
        (results.size === 0 || (s.state !== 'future' && results.has(s.state))) &&
        (classes.size === 0 || classes.has(s.classId)),
    );
  });
  protected readonly sessionMonths = computed(() => attendanceMonths(this.matched(), this.today()));
  protected readonly filterCount = computed(
    () => this.resultFilter().size + this.classFilter().size,
  );
  protected readonly countLine = computed(() => {
    const n = this.inRange().length;
    return this.filterCount() > 0
      ? `區間內 ${n} 堂，符合篩選 ${this.matched().length} 堂。`
      : `區間內 ${n} 堂。`;
  });
  protected readonly activeFilters = computed<ActiveFilter[]>(() => [
    ...[...this.resultFilter()].map((r) => ({ key: `r:${r}`, label: ATTENDANCE_CELL_LABELS[r] })),
    ...this.classOptions()
      .filter((c) => this.classFilter().has(c.id))
      .map((c) => ({ key: `c:${c.id}`, label: c.name })),
  ]);

  protected pick(campusId: string): void {
    if (this.campus()?.campusId === campusId) return;
    this.picked.set(campusId);
    this.clearFilters();
    this.pickedRange.set(null);
  }

  protected toggleMonth(key: string): void {
    const next = new Set(this.openMonths());
    if (!next.delete(key)) next.add(key);
    this.openMonths.set(next);
  }

  protected toggleResult(r: Result): void {
    this.resultFilter.set(toggled(this.resultFilter(), r));
  }
  protected toggleClass(id: string): void {
    this.classFilter.set(toggled(this.classFilter(), id));
  }
  protected removeFilter(key: string): void {
    const [kind, value] = [key.slice(0, 1), key.slice(2)];
    if (kind === 'r') this.toggleResult(value as Result);
    else this.toggleClass(value);
  }
  protected clearFilters(): void {
    this.resultFilter.set(new Set());
    this.classFilter.set(new Set());
  }

  protected setRange(r: Range): void {
    this.pickedRange.set(r);
  }
  protected onPicker(value: Date[] | null): void {
    // range 模式選第一個日期時 end 還是 null —— 等選完再套
    if (!value?.[0] || !value[1]) return;
    this.pickedRange.set({ from: ymd(value[0]), to: ymd(value[1]) });
  }

  /** 未來的堂結果欄空白 */
  protected resultLabel(s: AttendanceSessionRow): string {
    return s.state === 'future' ? '' : ATTENDANCE_CELL_LABELS[s.state];
  }

  protected shortDate(date: string): string {
    return shortDate(date, this.today());
  }
  protected cellTitle(d: AttendanceDay): string {
    return `${dateWithWeekday(d.date)} ${ATTENDANCE_STATE_LABELS[d.state]}`;
  }
}

function toggled<T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> {
  const next = new Set(set);
  if (!next.delete(value)) next.add(value);
  return next;
}
