import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { DialogService, DynamicDialogModule } from 'primeng/dynamicdialog';
import { forkJoin, map } from 'rxjs';

import { AttendanceService, type EventSessionSummary } from '@core/attendance.service';
import { ClassLogsService, type ClassLog } from '@core/class-logs.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { SystemClockService } from '@core/system-clock.service';
import { RoutesCatalog, type RouteObj } from '@core/smart-enums/routes-catalog';
import { ChapterHeadComponent } from '@shared/components/chapter-head/chapter-head.component';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import {
  FilterBarComponent,
  type FilterBarChange,
  type FilterBarField,
} from '@shared/components/filter-bar/filter-bar.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { ClassLogSheetComponent } from '../schedule/class-log-sheet/class-log-sheet.component';
import {
  CHAPTERS,
  heroLines,
  logRows,
  periodRange,
  rangeText,
  type LogPeriod,
  type LogRow,
} from './class-logs.util';

interface Loaded {
  readonly sessions: readonly EventSessionSummary[];
  readonly logs: readonly ClassLog[];
}

/**
 * 老師端聯絡簿（#3122 第二張，kb/wiki/specs/teacher/class-logs.md）：這段期間我上過的課，
 * 哪幾堂還沒寫班級聯絡簿。分三章：還沒寫 → 寫了還沒發布 → 已發布；按鈕開的是課表那個面板。
 * 範圍：課表 API 對老師只回自己上的課（含代課、不含交給別人的）；用個人聯絡簿的國小班不列
 * （擁有者 12-19 裁），全是國小班的老師只給一句去課表。
 */
@Component({
  selector: 'app-teacher-class-logs',
  imports: [
    RouterLink,
    DynamicDialogModule,
    PageOpenComponent,
    ChapterHeadComponent,
    EmptyStateComponent,
    FilterBarComponent,
    LoadFailedComponent,
    SkeletonComponent,
  ],
  providers: [DialogService],
  templateUrl: './class-logs.page.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ClassLogsPage {
  readonly page = input.required<RouteObj>();

  private readonly attendance = inject(AttendanceService);
  private readonly classLogs = inject(ClassLogsService);
  private readonly clock = inject(SystemClockService);
  private readonly dialogService = inject(DialogService);
  private readonly overlay = inject(OverlayContainerService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly scheduleLink = RoutesCatalog.TEACHER_SCHEDULE.absolutePath;
  protected readonly chapterDefs = CHAPTERS;

  protected readonly period = signal<LogPeriod>('recent');
  protected readonly classFilter = signal<string | null>(null);
  /** undefined＝讀取中、null＝讀不到 */
  protected readonly data = signal<Loaded | undefined | null>(undefined);

  private readonly today = computed(() => this.clock.todayTaipei());
  protected readonly range = computed(() => periodRange(this.period(), this.today()));

  private readonly allRows = computed(() => {
    const d = this.data();
    return d ? logRows(d.sessions, d.logs, this.today()) : [];
  });
  protected readonly rows = computed(() => {
    const c = this.classFilter();
    return c ? this.allRows().filter((r) => r.classId === c) : this.allRows();
  });

  protected readonly chapters = computed(() =>
    CHAPTERS.map((c) => ({ ...c, rows: this.rows().filter((r) => r.status === c.key) })).filter(
      (c) => c.rows.length > 0,
    ),
  );
  protected readonly published = computed(
    () => this.rows().filter((r) => r.status === 'published').length,
  );
  protected readonly allClear = computed(
    () => this.rows().length > 0 && this.published() === this.rows().length,
  );

  /** 這段期間的課全在國小班（個人聯絡簿）：一句去課表 */
  protected readonly onlyContactBook = computed(() => {
    const s = this.data()?.sessions.filter((x) => x.status !== 'cancelled') ?? [];
    return s.length > 0 && s.every((x) => x.usesContactBook);
  });

  /** 色面主句；讀取中／讀不到／沒課時 null（寫頁名） */
  protected readonly heroLines = computed<readonly string[] | null>(() =>
    this.data() && this.rows().length > 0 ? heroLines(this.rows(), this.range().noun) : null,
  );
  protected readonly heroSub = computed(() => {
    if (!this.data()) return '';
    const n = this.rows().length;
    return `${rangeText(this.range())}${n > 0 ? ` · 你上的 ${n} 堂課` : ''}`;
  });

  protected readonly filterFields = computed<FilterBarField[]>(() => {
    const today = this.today();
    const classes = new Map(this.allRows().map((r) => [r.classId, r.className]));
    return [
      {
        key: 'period',
        label: '期間',
        // 一直有值：不算進「篩選 N」；離開近兩週 chip 才變黑框
        always: true,
        resetValue: 'recent',
        options: (['recent', 'month', 'last'] as const).map((p) => ({
          label: periodRange(p, today).label,
          value: p,
        })),
        value: this.period(),
      },
      {
        key: 'class',
        label: '班級',
        long: true,
        options: [
          { label: '全部', value: null },
          ...[...classes]
            .sort((a, b) => a[1].localeCompare(b[1], 'zh-Hant'))
            .map(([id, name]) => ({ label: name, value: id })),
        ],
        value: this.classFilter(),
      },
    ];
  });

  constructor() {
    this.load();
  }

  protected load(quiet = false): void {
    if (!quiet) this.data.set(undefined);
    const { from, to } = this.range();
    forkJoin({
      // ponytail: 一頁 100 堂（API 上限）；一個月破百堂才需要翻頁，超過就當讀不到
      sessions: this.attendance
        .sessions({
          dateFrom: from,
          dateTo: to,
          statuses: ['scheduled', 'completed'],
          pageSize: 100,
        })
        .pipe(
          map((res) => {
            if (res.meta.total > res.data.length) throw new Error('課超過一頁');
            return res.data;
          }),
        ),
      logs: this.classLogs.list({ from, to }).pipe(map((res) => res.data)),
    })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (d) => this.data.set(d),
        error: () => this.data.set(null),
      });
  }

  protected onFilterChange(change: FilterBarChange): void {
    if (change.key === 'period') {
      this.period.set(change.value as LogPeriod);
      this.classFilter.set(null);
      this.load();
    } else if (change.key === 'class') {
      this.classFilter.set((change.value as string | null) ?? null);
    }
  }

  protected open(row: LogRow): void {
    const opener = document.activeElement as HTMLElement | null;
    const ref = this.dialogService.open(ClassLogSheetComponent as never, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      closable: false,
      styleClass: 'roster-sheet',
      appendTo: this.overlay.getContainer() ?? 'body',
      data: { classId: row.classId, className: row.className, logDate: row.date },
    });
    ref?.onClose.subscribe((saved: boolean | undefined) => {
      if (saved) this.load(true);
      if (opener?.isConnected) opener.focus();
    });
  }
}
