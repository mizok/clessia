import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  OnInit,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { DialogService, DynamicDialogModule } from 'primeng/dynamicdialog';
import { map, type Observable } from 'rxjs';
import { RouterLink } from '@angular/router';
import { RoutesCatalog, type RouteObj } from '@core/smart-enums/routes-catalog';
import { AttendanceService, type EventSessionSummary } from '@core/attendance.service';
import { SessionsService, type TeacherSessionChange } from '@core/sessions.service';
import { ContactBookService } from '@core/contact-book.service';
import { ClassLogsService, type ClassLog } from '@core/class-logs.service';
import { AcademyExamsService } from '@core/academy-exams.service';
import { OrgSettingsService } from '@core/org-settings.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { LiveRefreshButtonComponent } from '@shared/components/live-refresh-button/live-refresh-button.component';
import { LiveRefreshControlsComponent } from '@shared/components/live-refresh-controls/live-refresh-controls.component';
import { PullToRefreshDirective } from '@shared/directives/pull-to-refresh.directive';
import type { TabLifecycle } from '@core/tab-reuse.strategy';
import { LIVE_REFRESH_STAFF_MS, liveRefresh } from '@core/live-refresh';
import { SystemClockService, addDaysToDateString } from '@core/system-clock.service';
import { SelectedIndicatorDirective } from '@shared/directives/selected-indicator.directive';
import {
  StepMotionDirective,
  stepMotion,
  type StepMotion,
} from '@shared/directives/step-motion.directive';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import {
  StatusDotComponent,
  type StatusTone,
} from '@shared/components/status/status-dot/status-dot.component';
import { DataChipComponent } from '@shared/components/status/data-chip/data-chip.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import {
  AttendanceRosterPanelComponent,
  type RosterPanelSession,
} from '@shared/components/attendance-roster-panel/attendance-roster-panel.component';

import { ClassLogSheetComponent } from './class-log-sheet/class-log-sheet.component';
import {
  ArrivalRosterSheetComponent,
  type ArrivalRosterInput,
} from './arrival-roster-sheet/arrival-roster-sheet.component';
import { ContactBookRosterComponent } from './contact-book-roster/contact-book-roster.component';
import {
  TONE_LABELS,
  asideRows,
  cardView,
  changeRows,
  rollLine,
  dayPreview,
  fmtDay,
  fmtMD,
  hero,
  isCancelled,
  isEnded,
  sortByStart,
  taipeiWallClock,
  mergedTodo,
  todoLinks,
  upcomingCardTitle,
  upcomingIn,
  weekCell,
  weekdayLabel,
  weekdayOf,
  type AsideRow,
  type CardAction,
  type CardInput,
  type CardView,
  type ScheduleCtx,
} from './schedule.util';

type Session = EventSessionSummary;
/** 一支來源的狀態：`undefined`＝讀取中、`null`＝讀不到（E2）、其他＝資料 */
type Loaded<T> = T | null | undefined;
/** 那班那天成績還沒登完的考試（課卡連到登分頁，#3122） */
type ExamTodo = CardInput['examTodos'][number];

/** 週條圖例（B12）：點的形狀與色同 app-status-dot 的 mark */
const LEGEND_MARKS: ReadonlyArray<readonly [StatusTone, string]> = [
  ['done', 'bg-success-600'],
  ['overdue', 'bg-warning-600'],
  ['pending', 'border-[1.5px] border-solid border-zinc-500'],
];

const mondayOf = (date: string) => addDaysToDateString(date, -((weekdayOf(date) + 6) % 7));
const RELOAD_AFTER_HIDDEN_MS = 5 * 60_000;
const HIGHLIGHT_MS = 2000;

export type DayItem =
  | {
      readonly kind: 'card';
      readonly session: Session;
      readonly view: CardView;
      readonly next: boolean;
    }
  | { readonly kind: 'aside'; readonly row: AsideRow };

/**
 * 老師課表（`kb/wiki/specs/teacher/schedule.md`）。手機是主要形態：上課前後五分鐘、站在教室裡。
 *
 * **每支來源各自失敗**（④）：資料是 `Loaded<T>`，讀不到的那支只讓它負責的字消失、E2 列出來，
 * 重試只重打失敗那幾支。狀態與字全在 `schedule.util.ts` 的純函式；這裡只接線。
 *
 * **兩份課表**：近兩週那份（上週一～本週日）給色面與待辦；顯示週那份給週條與清單 ——
 * 顯示週落在近兩週內就從那份取，不另打。
 */
@Component({
  selector: 'app-schedule',
  standalone: true,
  imports: [
    LiveRefreshButtonComponent,
    LiveRefreshControlsComponent,
    PullToRefreshDirective,
    DynamicDialogModule,
    PageOpenComponent,
    StatusDotComponent,
    DataChipComponent,
    LoadFailedComponent,
    StepMotionDirective,
    SelectedIndicatorDirective,
    RouterLink,
  ],
  providers: [DialogService],
  templateUrl: './schedule.page.html',
})
export class SchedulePage implements OnInit, TabLifecycle {
  readonly page = input.required<RouteObj>();
  /** 課卡「成績未登錄」連過去的登分頁（#3122） */
  protected readonly gradesLink = RoutesCatalog.TEACHER_GRADES.absolutePath;
  /** 網址的 `?date=yyyy-MM-dd`：直接落在那天（#2500）；格式不對當沒帶（E1） */
  readonly date = input<string>();

  /** 動作鈕（A6 `.btn`）：白底框；手機卡底橫排全寬、桌機右欄直排，皆 ≥44px */
  protected readonly BTN =
    'inline-flex min-h-11 flex-1 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-md font-semibold text-zinc-900 hover:border-zinc-400 hover:bg-zinc-50 wide:flex-none';
  /** 主鈕：亮橘底＋深字（白字壓亮橘只有 2.4–2.8:1）；一張卡至多一顆 */
  protected readonly BTN_PRIMARY =
    'inline-flex min-h-11 flex-1 cursor-pointer items-center justify-center rounded-md border border-solid border-transparent bg-accent-vivid px-4 text-md font-semibold text-zinc-900 hover:bg-accent-vivid-2 wide:flex-none';

  private readonly attendanceService = inject(AttendanceService);
  private readonly orgSettings = inject(OrgSettingsService);
  private readonly dialogService = inject(DialogService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly contactBookService = inject(ContactBookService);
  private readonly classLogsService = inject(ClassLogsService);
  private readonly academyExamsService = inject(AcademyExamsService);
  private readonly sessionsService = inject(SessionsService);
  private readonly clock = inject(SystemClockService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  // ── 時鐘（③）：分鐘一變才重算；今天是台北日期 ──
  private readonly minute = computed(() => Math.floor(this.clock.nowEpochMs() / 60_000));
  protected readonly now = computed(() => taipeiWallClock(this.minute() * 60_000));
  protected readonly today = computed(() => this.clock.todayTaipei());
  private readonly thisMonday = computed(() => mondayOf(this.today()));
  private readonly recentFrom = computed(() => addDaysToDateString(this.thisMonday(), -7));
  private readonly recentTo = computed(() => addDaysToDateString(this.thisMonday(), 6));

  protected readonly weekStart = signal('');
  protected readonly selectedDate = signal('');
  protected readonly weekEnd = computed(() => addDaysToDateString(this.weekStart(), 6));
  private readonly shownInRecent = computed(
    () => this.weekStart() >= this.recentFrom() && this.weekStart() <= this.thisMonday(),
  );

  // ── 來源 ──
  protected readonly recent = signal<Loaded<Session[]>>(undefined);
  private readonly shownExtra = signal<Loaded<Session[]>>(undefined);
  private readonly summaryRecent = signal<Loaded<ReadonlyMap<string, number>>>(undefined);
  private readonly summaryShown = signal<Loaded<ReadonlyMap<string, number>>>(undefined);
  /** 選中那天：每班還沒寫的人數（C8a） */
  private readonly missingDay = signal<Loaded<ReadonlyMap<string, number>>>(undefined);
  private readonly logs = signal<Loaded<ClassLog[]>>(undefined);
  private readonly exams = signal<Loaded<ReadonlyMap<string, ExamTodo[]>>>(undefined);
  private readonly changesRecent = signal<Loaded<TeacherSessionChange[]>>(undefined);
  private readonly changesShown = signal<Loaded<TeacherSessionChange[]>>(undefined);
  /** 本週之後第一堂（近兩週沒有才查下一週一次）；`null`＝下一週也沒有 */
  private readonly nextWeekFirst = signal<Loaded<Session>>(undefined);
  private lastLoadedAt = 0;
  /** 自動刷新＋手動重整（下拉、標題列鈕、「資料舊了」重試）；也數還沒回的來源 */
  protected readonly live = liveRefresh(
    LIVE_REFRESH_STAFF_MS,
    () => this.refreshQuiet(),
    () => !this.tabActive,
  );

  protected readonly ctx = computed<ScheduleCtx>(() => {
    const ready = this.orgSettings.status() === 'ready';
    const s = this.orgSettings.settings();
    return {
      today: this.today(),
      now: this.now(),
      teacherLed: ready ? s?.attendanceResponsible === 'teacher' : null,
      retroDays: s?.attendanceRetroactiveDays ?? 0,
    };
  });

  protected readonly shown = computed<Loaded<Session[]>>(() => {
    if (!this.shownInRecent()) return this.shownExtra();
    const recent = this.recent();
    if (!recent) return recent;
    return recent.filter((s) => s.eventDate >= this.weekStart() && s.eventDate <= this.weekEnd());
  });

  /** 色面下「每堂由行政人員點名。」（#2991；擁有者 12-11：老師端不寫「依設定」） */
  protected readonly rollLine = computed(() => rollLine(this.ctx(), this.shown()));

  private readonly shownChanges = computed<Loaded<TeacherSessionChange[]>>(() =>
    this.shownInRecent() ? this.changesRecent() : this.changesShown(),
  );

  private summaryOn(date: string): number | null {
    const inRecent = date >= this.recentFrom() && date <= this.recentTo();
    const map = inRecent ? this.summaryRecent() : this.summaryShown();
    return map ? (map.get(date) ?? 0) : null;
  }

  // ── A 色面 ──
  protected readonly upcoming = computed(() => {
    const recent = this.recent();
    if (!recent) return undefined;
    return upcomingIn(recent, this.today()) ?? this.nextWeekFirst();
  });

  protected readonly hero = computed(() =>
    hero({
      recent: this.recent(),
      changes: this.changesRecent() ?? null,
      upcoming: this.upcoming(),
      ctx: this.ctx(),
    }),
  );

  protected readonly todos = computed(() =>
    todoLinks(this.recent(), this.summaryRecent(), this.ctx()),
  );
  /** 手機首屏降級 ③：兩條併一行（桌機照分開印） */
  protected readonly mergedTodo = computed(() => mergedTodo(this.todos()));

  // ── B 週條 ──
  protected readonly weekRange = computed(
    () => `${fmtMD(this.weekStart())}–${fmtMD(this.weekEnd())}`,
  );
  protected readonly isThisWeek = computed(() => this.weekStart() === this.thisMonday());

  protected readonly weekBar = computed(() => {
    const shown = this.shown();
    const changes = this.shownChanges() ?? null;
    const dates = Array.from({ length: 7 }, (_, i) => addDaysToDateString(this.weekStart(), i));
    // 跟管理端課表同一條（stripDateShort）：1 號寫 M/d；這週沒有 1 號才由第一格寫 M/d，其餘只寫日
    const weekHasFirst = dates.some((x) => x.endsWith('-01'));
    return dates.map((dateStr, i) => {
      const mine = (shown ?? []).filter((s) => s.eventDate === dateStr);
      const handed = asideRows(changes, dateStr).filter((r) => r.kind === 'handed').length;
      const [, m, d] = dateStr.split('-').map(Number);
      const isToday = dateStr === this.today();
      const cell = weekCell(mine, handed, this.ctx());
      const missing = this.summaryOn(dateStr) ?? 0;
      return {
        dateStr,
        label: weekdayLabel(dateStr),
        /** 桌機每格 M/D；手機見 `weekHasFirst`（B6） */
        md: `${m}/${d}`,
        shortDate: d === 1 || (i === 0 && !weekHasFirst) ? `${m}/${d}` : `${d}`,
        isToday,
        isSelected: dateStr === this.selectedDate(),
        cell,
        missing,
        preview: dayPreview(mine),
        /** 讀屏（T8）：「週五 12/4（今天） 2 堂 2 則聯絡簿沒寫」 */
        ariaLabel: [
          `${weekdayLabel(dateStr)} ${m}/${d}${isToday ? '（今天）' : ''}`,
          cell.srLabel,
          missing > 0 ? `${missing} 則聯絡簿沒寫` : '',
        ]
          .filter(Boolean)
          .join(' '),
      };
    });
  });

  protected readonly legend = computed(() => {
    const bar = this.weekBar();
    const tones = new Set(bar.map((d) => d.cell.tone));
    const dots = LEGEND_MARKS.filter(([t]) => tones.has(t)).map(([tone, mark]) => ({
      tone,
      mark,
      label: TONE_LABELS[tone] ?? '',
    }));
    const pencil = bar.some((d) => d.missing > 0);
    return dots.length > 0 || pencil ? { dots, pencil } : null;
  });

  // ── C 日清單 ──
  protected readonly dayTitle = computed(() => {
    const date = this.selectedDate();
    const mine = (this.shown() ?? []).filter((s) => s.eventDate === date && !isCancelled(s));
    return {
      text: `${fmtDay(date)}${date === this.today() ? ' 今天' : ''}`,
      count: mine.length,
      missing: this.summaryOn(date) ?? 0,
    };
  });

  protected readonly dayItems = computed<DayItem[]>(() => {
    const date = this.selectedDate();
    const ctx = this.ctx();
    const changes = this.shownChanges() ?? null;
    const mine = sortByStart((this.shown() ?? []).filter((s) => s.eventDate === date));
    const next =
      date === ctx.today ? mine.find((s) => !isCancelled(s) && !isEnded(s, ctx.now)) : undefined;
    const missing = this.missingDay();
    const logs = this.logs();
    const exams = this.exams();
    const cards: DayItem[] = mine.map((session) => ({
      kind: 'card',
      session,
      next: session === next,
      view: cardView({
        session,
        ctx,
        isNext: session === next,
        changes,
        missing: missing === null ? null : missing?.get(session.classId),
        log:
          logs === null || logs === undefined
            ? undefined
            : (() => {
                const log = logs.find((l) => l.classId === session.classId && l.logDate === date);
                return log
                  ? { published: !!log.publishedAt, notifiedCount: log.notifiedCount }
                  : null;
              })(),
        examTodos: exams?.get(`${session.classId}|${date}`) ?? [],
      }),
    }));
    const aside: DayItem[] = asideRows(changes, date).map((row) => ({ kind: 'aside', row }));
    const start = (i: DayItem) =>
      (i.kind === 'card' ? i.session.startTime : i.row.startTime) ?? '99:99';
    const rest = [...cards.filter((c) => c.kind !== 'card' || !c.next), ...aside].sort((a, b) =>
      start(a).localeCompare(start(b)),
    );
    const head = cards.find((c) => c.kind === 'card' && c.next);
    return head ? [head, ...rest] : rest;
  });

  /** C12：選中今天、今天沒有我的課、知道下一堂 */
  protected readonly upcomingCard = computed(() => {
    const next = this.upcoming();
    const today = this.today();
    if (!next || this.selectedDate() !== today) return null;
    if ((this.shown() ?? []).some((s) => s.eventDate === today)) return null;
    const meta = [
      next.campusName,
      `${next.enrolledCount} 位學生`,
      next.trialCount ? `試聽 ${next.trialCount}` : null,
      next.examCount > 0 ? '小考' : null,
    ].filter(Boolean);
    return {
      date: next.eventDate,
      title: upcomingCardTitle(next.eventDate),
      line: `${next.startTime ?? ''}–${next.endTime ?? ''} ${next.className}`,
      meta: meta.join(' · '),
    };
  });

  // ── D 異動 ──
  protected readonly changes = computed(() => {
    const list = this.shownChanges();
    return list ? changeRows(list, this.weekStart(), this.weekEnd()) : [];
  });

  // ── E2 讀不到 ──
  protected readonly failed = computed(() => {
    const out: string[] = [];
    const summaryFailed =
      this.summaryRecent() === null ||
      (!this.shownInRecent() && this.summaryShown() === null) ||
      this.missingDay() === null;
    if (summaryFailed) out.push('聯絡簿沒寫幾則');
    if (this.logs() === null) out.push('聯絡簿');
    if (this.exams() === null) out.push('成績登了沒');
    if (this.changesRecent() === null || (!this.shownInRecent() && this.changesShown() === null)) {
      out.push('課務異動');
    }
    if (this.orgSettings.status() === 'failed') out.push('誰負責點名');
    return out;
  });

  protected readonly contentMotion = signal<StepMotion | null>(null);
  /** 色面待辦跳過去之後，標示 2 秒的那張卡（A8／A9「點了之後」） */
  protected readonly highlighted = signal<string | null>(null);
  private pendingJump: { date: string; kind: 'roll' | 'book' | null } | null = null;
  /** 週條鍵盤換到別週：那週的七格畫出來之後才把焦點放上去（B9） */
  private pendingFocusDay: string | null = null;

  protected get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  constructor() {
    // 跨午夜（E5）：整頁重讀；原本選中舊的今天就移到新的今天
    let lastToday: string | null = null;
    effect(() => {
      const today = this.today();
      untracked(() => {
        if (lastToday !== null && lastToday !== today) {
          const wasToday = this.selectedDate() === lastToday;
          if (this.weekStart() === mondayOf(lastToday)) this.weekStart.set(mondayOf(today));
          if (wasToday) this.selectedDate.set(today);
          this.loadAll();
        }
        lastToday = today;
      });
    });

    // 回到分頁、離上次讀超過 5 分：重讀（E5）
    const onVisible = () => {
      if (!this.tabActive || document.visibilityState !== 'visible') return;
      if (this.clock.nowEpochMs() - this.lastLoadedAt > RELOAD_AFTER_HIDDEN_MS) this.loadAll();
    };
    document.addEventListener('visibilitychange', onVisible);
    this.destroyRef.onDestroy(() => document.removeEventListener('visibilitychange', onVisible));

    // 跳轉落點（A8／A9、D、C11b、C12）：那週的課到了才捲、移焦點、標示
    effect(() => {
      this.dayItems();
      if (this.shown() === undefined) return;
      const jump = this.pendingJump;
      if (!jump || jump.date !== this.selectedDate()) return;
      this.pendingJump = null;
      untracked(() => this.land(jump.kind));
    });

    effect(() => {
      this.weekBar();
      const day = this.pendingFocusDay;
      if (!day || this.shown() === undefined) return;
      this.pendingFocusDay = null;
      afterNextRender(
        () => this.host.nativeElement.querySelector<HTMLElement>(`[data-day="${day}"]`)?.focus(),
        { injector: this.injector },
      );
    });
  }

  ngOnInit(): void {
    this.orgSettings.load();
    const date = this.date();
    const start = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : this.today();
    this.weekStart.set(mondayOf(start));
    this.selectedDate.set(start);
    this.loadAll();
  }

  // ── 讀取 ──

  /** 課表：帶 pageSize=100；`meta.total > data.length` 當讀不到（④，伺服器預設 20 筆） */
  private fetchSessions(dateFrom: string, dateTo: string): Observable<Session[]> {
    return this.attendanceService
      .sessions({
        dateFrom,
        dateTo,
        statuses: ['scheduled', 'completed', 'cancelled'],
        pageSize: 100,
      })
      .pipe(
        map((res) => {
          if (res.meta.total > res.data.length) throw new Error('課表超過一頁');
          return res.data;
        }),
      );
  }

  /** 一支來源：`quiet`＝背景重讀（E4），不先清成讀取中 */
  private load<T>(
    target: { set(v: Loaded<T>): void },
    source: () => Observable<T>,
    quiet = false,
    after?: (v: T) => void,
  ): void {
    if (!quiet) target.set(undefined);
    source()
      .pipe(this.live.track)
      .subscribe({
        next: (v) => {
          target.set(v);
          after?.(v);
        },
        error: () => target.set(null),
      });
  }

  private loadRecent(quiet = false): void {
    this.load(
      this.recent,
      () => this.fetchSessions(this.recentFrom(), this.recentTo()),
      quiet,
      (list) => this.lookAhead(list),
    );
  }

  /** 近兩週沒有下一堂才查下一週一次（查一段就替那段補建出勤事件，所以只往後一週） */
  private lookAhead(recent: Session[]): void {
    if (upcomingIn(recent, this.today()) || this.nextWeekFirst() !== undefined) return;
    const from = addDaysToDateString(this.thisMonday(), 7);
    this.fetchSessions(from, addDaysToDateString(from, 6)).subscribe({
      next: (list) => this.nextWeekFirst.set(upcomingIn(list, this.today()) ?? null),
      // 下一週查失敗：副行不寫下一堂、h1 不說「兩週內也沒有」（維持 undefined）
      error: () => undefined,
    });
  }

  private loadShown(quiet = false): void {
    if (this.shownInRecent()) return;
    this.load(this.shownExtra, () => this.fetchSessions(this.weekStart(), this.weekEnd()), quiet);
  }

  private summary(from: string, to: string): Observable<ReadonlyMap<string, number>> {
    return this.contactBookService
      .missingSummary(from, to)
      .pipe(map((res) => new Map(res.data.map((d) => [d.date, d.missingCount]))));
  }

  private loadSummary(quiet = false): void {
    this.load(this.summaryRecent, () => this.summary(this.recentFrom(), this.recentTo()), quiet);
    if (!this.shownInRecent()) {
      this.load(this.summaryShown, () => this.summary(this.weekStart(), this.weekEnd()), quiet);
    }
  }

  private loadChanges(quiet = false): void {
    const list = (from: string, to: string) =>
      this.sessionsService.listMyChanges(from, to).pipe(map((res) => res.data));
    this.load(this.changesRecent, () => list(this.recentFrom(), this.recentTo()), quiet);
    if (!this.shownInRecent()) {
      this.load(this.changesShown, () => list(this.weekStart(), this.weekEnd()), quiet);
    }
  }

  private loadLogs(quiet = false): void {
    this.load(
      this.logs,
      () =>
        this.classLogsService
          .list({ from: this.weekStart(), to: this.weekEnd() })
          .pipe(map((res) => res.data)),
      quiet,
    );
  }

  /** 成績未登錄（C8c）：只查到今天，還沒考的不算 */
  private loadExams(): void {
    const from = this.weekStart();
    const to = this.weekEnd() < this.today() ? this.weekEnd() : this.today();
    if (from > to) {
      this.exams.set(new Map());
      return;
    }
    this.load(this.exams, () =>
      this.academyExamsService.list({ todo: true, dateFrom: from, dateTo: to, pageSize: 200 }).pipe(
        map((res) => {
          const out = new Map<string, ExamTodo[]>();
          for (const exam of res.data) {
            for (const cls of exam.classes) {
              // 這班的成績他只能看：點過去也登不了，不提醒（#3545）
              if (cls.myAccess !== 'edit') continue;
              const key = `${cls.id}|${exam.examDate}`;
              out.set(key, [...(out.get(key) ?? []), { id: exam.id, name: exam.name }]);
            }
          }
          return out as ReadonlyMap<string, ExamTodo[]>;
        }),
      ),
    );
  }

  /** 選中那天每班還沒寫的人數（C8a）：聯絡簿每生每天一則、不分班 → 依 `classes[].classId` 數人 */
  private loadMissingDay(quiet = false): void {
    const date = this.selectedDate();
    if (date > this.today()) {
      this.missingDay.set(new Map());
      return;
    }
    this.load(
      this.missingDay,
      () =>
        this.contactBookService.missing(date).pipe(
          map((res) => {
            const out = new Map<string, number>();
            for (const student of res.data) {
              for (const c of student.classes) out.set(c.classId, (out.get(c.classId) ?? 0) + 1);
            }
            return out as ReadonlyMap<string, number>;
          }),
        ),
      quiet,
    );
  }

  private loadWeek(): void {
    this.loadShown();
    if (!this.shownInRecent()) {
      this.load(this.summaryShown, () => this.summary(this.weekStart(), this.weekEnd()));
      this.load(this.changesShown, () =>
        this.sessionsService
          .listMyChanges(this.weekStart(), this.weekEnd())
          .pipe(map((res) => res.data)),
      );
    }
    this.loadLogs();
    this.loadExams();
    this.loadMissingDay();
  }

  protected loadAll(): void {
    this.lastLoadedAt = this.clock.nowEpochMs();
    this.nextWeekFirst.set(undefined);
    this.loadRecent();
    this.loadShown();
    this.loadSummary();
    this.loadChanges();
    this.loadLogs();
    this.loadExams();
    this.loadMissingDay();
  }

  /** C16 重試：只重打課表 */
  protected retrySessions(): void {
    if (this.recent() === null) this.loadRecent();
    if (this.shownExtra() === null) this.loadShown();
  }

  /** E2 重試：只重打失敗的那幾支 */
  protected retryFailed(): void {
    if (this.summaryRecent() === null) {
      this.load(this.summaryRecent, () => this.summary(this.recentFrom(), this.recentTo()));
    }
    if (!this.shownInRecent() && this.summaryShown() === null) {
      this.load(this.summaryShown, () => this.summary(this.weekStart(), this.weekEnd()));
    }
    if (this.missingDay() === null) this.loadMissingDay();
    if (this.logs() === null) this.loadLogs();
    if (this.exams() === null) this.loadExams();
    if (this.changesRecent() === null) {
      this.load(this.changesRecent, () =>
        this.sessionsService
          .listMyChanges(this.recentFrom(), this.recentTo())
          .pipe(map((res) => res.data)),
      );
    }
    if (!this.shownInRecent() && this.changesShown() === null) {
      this.load(this.changesShown, () =>
        this.sessionsService
          .listMyChanges(this.weekStart(), this.weekEnd())
          .pipe(map((res) => res.data)),
      );
    }
    if (this.orgSettings.status() === 'failed') this.orgSettings.load();
  }

  /** E4：到班、日誌、聯絡簿寫過 → 重讀顯示週課表＋缺漏＋日誌（不重讀異動與成績） */
  private reloadAfterWrite(): void {
    this.loadRecent(true);
    this.loadShown(true);
    this.loadSummary(true);
    this.loadLogs(true);
    this.loadMissingDay(true);
  }

  /** 底部列分頁常駐（#3195）：被收進快取時 false——自動刷新、回前景重讀都不接 */
  private tabActive = true;

  onTabPause(): void {
    this.tabActive = false;
  }

  /** 回來：安靜重讀（自動刷新那一支），畫面不出骨架 */
  onTabResume(): void {
    this.tabActive = true;
    this.refreshQuiet();
  }

  /** 自動刷新：寫過之後那幾支＋課務異動，全部安靜重讀（成績未登錄不在「看現況」裡，不重讀） */
  private refreshQuiet(): void {
    this.reloadAfterWrite();
    this.loadChanges(true);
  }

  // ── 換日、換週、跳轉 ──

  protected selectDay(date: string): void {
    const current = this.selectedDate();
    if (date === current) return;
    this.contentMotion.set(stepMotion(date > current ? 'forward' : 'back'));
    this.selectedDate.set(date);
    this.loadMissingDay();
  }

  private setWeek(monday: string, select: string): void {
    this.contentMotion.set(stepMotion(monday > this.weekStart() ? 'forward' : 'back'));
    this.weekStart.set(monday);
    this.selectedDate.set(select);
    this.loadWeek();
  }

  protected shiftWeek(delta: 1 | -1): void {
    const monday = addDaysToDateString(this.weekStart(), delta * 7);
    const today = this.today();
    const inWeek = today >= monday && today <= addDaysToDateString(monday, 6);
    this.setWeek(monday, inWeek ? today : monday);
  }

  protected backToThisWeek(): void {
    this.setWeek(this.thisMonday(), this.today());
  }

  /** 換到某天（同週換日、別週換週）；`kind` 給色面待辦：落地後標示那張卡 */
  protected goToDay(date: string, kind: 'roll' | 'book' | null = null): void {
    this.pendingJump = { date, kind };
    const monday = mondayOf(date);
    if (monday === this.weekStart()) this.selectDay(date);
    else this.setWeek(monday, date);
    // 同一天：effect 不會再跑，直接落地
    if (this.selectedDate() === date && this.shown() !== undefined && this.pendingJump) {
      this.pendingJump = null;
      this.land(kind);
    }
  }

  private land(kind: 'roll' | 'book' | null): void {
    afterNextRender(
      () => {
        const h2 = this.host.nativeElement.querySelector<HTMLElement>('[data-day-title]');
        const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        h2?.scrollIntoView?.({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
        h2?.focus({ preventScroll: true });
        if (!kind) return;
        const target = this.dayItems().find(
          (i) => i.kind === 'card' && i.view.actions.some((a) => a.kind === kind),
        );
        if (target?.kind !== 'card') return;
        this.highlighted.set(target.session.sessionId);
        setTimeout(() => this.highlighted.set(null), HIGHLIGHT_MS);
      },
      { injector: this.injector },
    );
  }

  /** 週條鍵盤（B9）：←→ 換日（週頭週尾換週）、Home／End */
  protected onWeekKey(event: KeyboardEvent, date: string): void {
    const offset: Record<string, number> = {
      ArrowRight: 1,
      ArrowLeft: -1,
      Home: -((weekdayOf(date) + 6) % 7),
      End: 6 - ((weekdayOf(date) + 6) % 7),
    };
    if (!(event.key in offset)) return;
    event.preventDefault();
    const target = addDaysToDateString(date, offset[event.key]);
    this.pendingFocusDay = target;
    if (mondayOf(target) === this.weekStart()) this.selectDay(target);
    else this.setWeek(mondayOf(target), target);
  }

  // ── 動作 ──

  protected act(session: Session, action: CardAction): void {
    switch (action.kind) {
      case 'roll':
        return this.openPanel(session, false);
      case 'roll-view':
        return this.openPanel(session, true);
      case 'arrivals':
        return this.openArrivals(session);
      case 'log':
        return this.openClassLog(session);
      case 'book':
        return this.openContactBook(session);
    }
  }

  private dialog<T>(component: unknown, data: unknown, onClose: (result: T) => void): void {
    // 關閉後焦點回到開它的那顆鈕（T8；PrimeNG 動態彈窗不還焦點）
    const opener = document.activeElement as HTMLElement | null;
    const ref = this.dialogService.open(component as never, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      closable: false,
      // 手機從下方升起（老師站著單手用）；桌機置中
      styleClass: 'roster-sheet',
      appendTo: this.overlayContainer ?? 'body',
      data,
    });
    ref?.onClose.subscribe((result: T) => {
      onClose(result);
      if (opener?.isConnected) opener.focus();
    });
  }

  private openPanel(session: Session, readOnly: boolean): void {
    if (session.eventId === null) return;
    const data: RosterPanelSession = {
      eventId: session.eventId,
      className: session.className,
      eventDate: session.eventDate,
      readOnly,
    };
    this.dialog<
      | {
          eventId: string;
          takenAt: string;
          presentCount: number;
          absentCount: number;
          onLeaveCount: number;
        }
      | undefined
    >(AttendanceRosterPanelComponent, data, (result) => {
      if (!result) return;
      // 點名存好：就地更新那張卡（E4），不重讀
      const patch = (list: Loaded<Session[]>) =>
        list?.map((s) =>
          s.eventId === result.eventId
            ? {
                ...s,
                takenAt: result.takenAt,
                presentCount: result.presentCount,
                absentCount: result.absentCount,
                onLeaveCount: result.onLeaveCount,
              }
            : s,
        ) ?? list;
      this.recent.update(patch);
      this.shownExtra.update(patch);
    });
  }

  private openArrivals(session: Session): void {
    if (session.eventId === null) return;
    const data: ArrivalRosterInput = {
      eventId: session.eventId,
      className: session.className,
      campusName: session.campusName,
      eventDate: session.eventDate,
      startTime: session.startTime,
      isToday: session.eventDate === this.today(),
      readOnly: this.ctx().teacherLed !== true,
    };
    this.dialog<boolean | undefined>(ArrivalRosterSheetComponent, data, (marked) => {
      if (marked) this.reloadAfterWrite();
    });
  }

  private openClassLog(session: Session): void {
    this.dialog<boolean | undefined>(
      ClassLogSheetComponent,
      { classId: session.classId, className: session.className, logDate: session.eventDate },
      (saved) => {
        if (saved) this.reloadAfterWrite();
      },
    );
  }

  private openContactBook(session: Session): void {
    this.dialog<boolean | undefined>(
      ContactBookRosterComponent,
      { classId: session.classId, className: session.className, entryDate: session.eventDate },
      (wrote) => {
        if (wrote) this.reloadAfterWrite();
      },
    );
  }
}
