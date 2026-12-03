import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import {
  Component,
  ElementRef,
  Injector,
  OnInit,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import { DatePipe } from '@angular/common';
import {
  startOfWeek,
  endOfWeek,
  addDays,
  addWeeks,
  subWeeks,
  format,
  parseISO,
  differenceInDays,
} from 'date-fns';
import { DialogService, DynamicDialogModule } from 'primeng/dynamicdialog';
import type { RouteObj } from '@core/smart-enums/routes-catalog';
import { AttendanceService, type EventSessionSummary } from '@core/attendance.service';
import { SessionsService } from '@core/sessions.service';
import { ContactBookService } from '@core/contact-book.service';
import { AcademyExamsService } from '@core/academy-exams.service';
import { OrgSettingsService } from '@core/org-settings.service';
import { SelectedIndicatorDirective } from '@shared/directives/selected-indicator.directive';
import {
  StepMotionDirective,
  stepMotion,
  type StepDir,
  type StepMotion,
} from '@shared/directives/step-motion.directive';
import { OverlayContainerService } from '@core/overlay-container.service';
import { SystemClockService } from '@core/system-clock.service';
import { hasSessionEnded, hasSessionStarted } from '@shared/utils/session-time.util';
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
  ATTENDANCE_TONE_LABELS,
  UNTAKEN_LABEL,
  arrivalLine,
  attendanceDisplay,
  canTakeAttendance,
  canWriteClassLog,
  canWriteContactBook,
  changeItems,
  daySummary,
  dayPreview,
  isDailyCheckin,
  nextSession,
  openerLine,
  upcomingCardTitle,
  sessionStateText,
  sortByStart,
  taipeiWallClock,
  weekAnchor,
} from './schedule.util';

const WEEKDAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'];

/** 週條圖例（#2681）：週條畫得出來的四種點，依序；點的形狀與色同 app-status-dot 的 mark */
const LEGEND_MARKS: ReadonlyArray<readonly [StatusTone, string]> = [
  ['done', 'bg-success-600'],
  ['overdue', 'bg-warning-600'],
  ['pending', 'border-[1.5px] border-solid border-zinc-500'],
  ['inactive', 'bg-zinc-500'],
];

/** 這週有今天就選今天，沒有就週一 */
function defaultDay(weekStart: Date, todayStr: string): string {
  const days = Array.from({ length: 7 }, (_, i) => format(addDays(weekStart, i), 'yyyy-MM-dd'));
  return days.includes(todayStr) ? todayStr : days[0];
}

/**
 * 老師的課表。**手機是主要形態**，桌機是撐寬的次要情境。
 *
 * #1314 TS1（A6）：週條（所有寬度、可橫捲）＋單日清單；換日用週條，不靠滑動。
 * 選中日是今天時，「接下來那堂」放第一張。取代了原本的七天水平軌道
 * （設計取捨見 `kb/wiki/architecture/teacher-schedule-mobile-day.md` 的舊版）。
 */
@Component({
  selector: 'app-schedule',
  standalone: true,
  imports: [
    TextSwapDirective,
    DatePipe,
    DynamicDialogModule,
    PageOpenComponent,
    StatusDotComponent,
    DataChipComponent,
    LoadFailedComponent,
    StepMotionDirective,
    SelectedIndicatorDirective,
  ],
  providers: [DialogService],
  templateUrl: './schedule.page.html',
})
export class SchedulePage implements OnInit {
  readonly page = input.required<RouteObj>();
  /** 網址的 `?date=yyyy-MM-dd`：直接落在那天（#2500 學生卡「下一堂」連過來）；格式不對就當沒帶 */
  readonly date = input<string>();

  /** 「N 位學生」連結的目標（A6：連到學生頁） */

  /** 動作鈕（A6 `.btn`）：白底框；手機各佔一格全寬橫排、桌機直排。字級／高度 A27 要求手機 ≥44px */
  protected readonly BTN =
    'inline-flex min-h-11 flex-1 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-md font-semibold text-zinc-900 hover:border-zinc-400 hover:bg-zinc-50 wide:flex-none';
  /** 主要動作（開始點名）：亮橘底＋深字（白字壓亮橘只有 2.4–2.8:1，styles.css 的 btn--cta 註解） */
  protected readonly BTN_PRIMARY =
    'inline-flex min-h-11 flex-1 cursor-pointer items-center justify-center rounded-md border border-solid border-transparent bg-accent-vivid px-4 text-md font-semibold text-zinc-900 hover:bg-accent-vivid-2 wide:flex-none';

  private readonly attendanceService = inject(AttendanceService);
  private readonly orgSettingsService = inject(OrgSettingsService);
  private readonly dialogService = inject(DialogService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly contactBookService = inject(ContactBookService);
  private readonly academyExamsService = inject(AcademyExamsService);
  private readonly sessionsService = inject(SessionsService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  protected readonly sessions = signal<EventSessionSummary[]>([]);
  protected readonly loading = signal(false);

  /**
   * 「現在」只在建構時取一次。頁面開著跨過某堂課的結束時間，標記不會自己翻成漏點名 ——
   * 跟 day-timeline 一樣的知情取捨：為了一個標記掛計時器，代價高於它的價值。
   * 換週會重新取數，那時標記就會更新。
   */
  private readonly clock = inject(SystemClockService);
  private readonly now = taipeiWallClock(this.clock.nowEpochMs());
  private readonly todayStr = format(this.now, 'yyyy-MM-dd');

  protected readonly currentWeekStart = signal<Date>(startOfWeek(this.now, { weekStartsOn: 1 }));

  /** 選中的那一天（`yyyy-MM-dd`）。預設今天；這週沒有今天就週一 */
  protected readonly selectedDate = signal(
    defaultDay(startOfWeek(this.now, { weekStartsOn: 1 }), this.todayStr),
  );

  protected readonly weekLabel = computed(() => {
    const start = this.currentWeekStart();
    const end = endOfWeek(start, { weekStartsOn: 1 });
    return `${format(start, 'yyyy年M月d日')} – ${format(end, 'M月d日')}`;
  });

  /** 手機週條上方那一列的週區間（#2735 R4-9）：「11/30–12/6」 */
  protected readonly weekRange = computed(() => {
    const start = this.currentWeekStart();
    return `${format(start, 'M/d')}–${format(endOfWeek(start, { weekStartsOn: 1 }), 'M/d')}`;
  });

  protected readonly weekDays = computed(() => {
    const start = this.currentWeekStart();
    return Array.from({ length: 7 }, (_, i) => {
      const date = new Date(start);
      date.setDate(start.getDate() + i);
      return {
        date,
        label: `週${WEEKDAY_LABELS[date.getDay()]}`,
        dateStr: format(date, 'yyyy-MM-dd'),
      };
    });
  });

  protected readonly sessionsByDay = computed(() => {
    const map = new Map<string, EventSessionSummary[]>();
    for (const day of this.weekDays()) map.set(day.dateStr, []);
    for (const s of this.sessions()) {
      const list = map.get(s.eventDate);
      if (list) list.push(s);
    }
    return map;
  });

  /**
   * 每天有幾個學生的聯絡簿還沒寫。
   *
   * **空 Map 在畫面上跟「大家都寫完了」長得一模一樣** —— 兩者都不出徽章。
   * 這支 signal 自己分不出「查不到」與「沒有待辦」，所以失敗另外用
   * `missingFailed` 記，並在畫面上講一句話。**沒有那句話的話，
   * 一次查詢失敗會被讀成一則好消息。**
   */
  protected readonly missingByDate = signal<ReadonlyMap<string, number>>(new Map());

  /** 聯絡簿待辦彙總查失敗了 —— 課表照常顯示，但要講出來（見上方註解） */
  protected readonly missingFailed = signal(false);

  /**
   * 成績還沒登完的考試，`班 id|考試日` → 考試名（#1314 TS6，稿的「第四次小考成績未登錄」）。
   * 範圍由後端套老師任課（`GET /academy-exams` 的 todo）；只查到今天 —— 還沒考的不算「未登錄」。
   * ponytail: 查失敗就當沒有（只是少一行提示，課堂列與點名照常）；要講出來再比照 `missingFailed`
   */
  private readonly examTodos = signal<ReadonlyMap<string, readonly string[]>>(new Map());

  /**
   * 課表本身查失敗了。
   *
   * **失敗時要把 `sessions` 清空**：換週查失敗如果留著上一週的資料，
   * 日期標題已經換過去了而課還是舊的 —— 老師看到的每一堂都是真實資料、
   * 可點、可點名，**比空畫面危險**。
   */
  protected readonly loadError = signal(false);

  /**
   * 點名設定讀不到 —— **不改 `isTeacherLed()` 的預設值**（那個方向是對的），
   * 只是把「我不知道」講出來。不講的話畫面會用中性的「未點名」蓋掉所有逾期警示，
   * 而那跟「這週都點完了」一模一樣。
   */
  protected readonly settingsFailed = computed(() => this.orgSettingsService.status() === 'failed');

  /** 橘帶的錨點：整週的數字，不是當日的（面板不追捲動位置，理由見設計文件） */
  protected readonly anchor = computed(() => weekAnchor(this.sessions(), this.now));

  /**
   * 桌機週條的七格。手機不顯示它 —— 手機換日靠滑，多一條導航是重複的。
   *
   * 它讀的是**已經載入的那一週**，沒有額外請求：課表本來就一次抓七天。
   */
  protected readonly weekBar = computed(() => {
    const byDay = this.sessionsByDay();
    const teacherLed = this.isTeacherLed();
    return this.weekDays().map((day, index) => ({
      ...day,
      index,
      isToday: day.dateStr === this.todayStr,
      isSelected: day.dateStr === this.selectedDate(),
      ...daySummary(byDay.get(day.dateStr) ?? [], this.now, teacherLed),
      preview: dayPreview(byDay.get(day.dateStr) ?? []),
    }));
  });

  /**
   * 開場句與副行（#1314 TS2）。只在「已載入的這週含今天」時成立 ——
   * 看別週、載入中、錯誤態都不拿課表說今天的事（回 null，模板退回頁名＋週區間）。
   */
  /**
   * 今天之後的第一堂（#2501：今天沒課時色面寫它）。先在已載入的這週找；這週沒有才多查**下一週**一次
   * （`nextWeekFirst`）。只往後一週：老師打得到的課堂列表（`/attendance/sessions`）查一段就替那段補建
   * 出勤事件，往後查越遠寫越多。兩週內都沒有＝null
   */
  private readonly nextWeekFirst = signal<EventSessionSummary | null | undefined>(undefined);
  protected readonly upcoming = computed(() => {
    const later = this.sessions()
      .filter((s) => s.eventDate > this.todayStr && s.status !== 'cancelled')
      .sort(
        (a, b) =>
          a.eventDate.localeCompare(b.eventDate) ||
          (a.startTime ?? '99:99').localeCompare(b.startTime ?? '99:99'),
      )[0];
    return later ?? this.nextWeekFirst();
  });

  /**
   * 「下一堂」卡（#2735 R4-9）：選中今天、今天沒課、知道下一堂時，取代「這天沒有你的課。」——
   * 色面只說「今天沒有課。」，下一堂的細節在這裡講一次（原本色面句、日標題、空態講三次「沒課」）。
   */
  protected readonly upcomingCard = computed(() => {
    const next = this.upcoming();
    if (!next || !this.selectedDay().isToday || this.hasToday()) return null;
    const time =
      next.startTime && next.endTime
        ? `${next.startTime}–${next.endTime} `
        : (next.startTime ?? '');
    const meta = [
      next.campusName,
      `${next.enrolledCount} 位學生`,
      next.examCount > 0 ? '校內考' : null,
    ].filter(Boolean);
    return {
      date: next.eventDate,
      title: upcomingCardTitle(next.eventDate),
      line: `${time}${next.className}`,
      meta: meta.join(' · '),
    };
  });

  /** 今天有課（含停課）—— 色面的「看那天的課」只在今天完全沒課時給 */
  protected readonly hasToday = computed(
    () => (this.sessionsByDay().get(this.todayStr)?.length ?? 0) > 0,
  );

  protected readonly opener = computed(() => {
    const today = this.sessionsByDay().get(this.todayStr);
    if (this.loading() || this.loadError() || !today) return null;
    const active = nextSession(sortByStart(today), this.now);
    const live =
      active &&
      hasSessionStarted(
        { date: active.eventDate, startTime: active.startTime, endTime: active.endTime },
        this.now,
      )
        ? active
        : null;
    // 今天還沒上完、沒停課的堂數（「本週 N 堂」是統計，不是接下來的事，#2621 C-35）
    const left = today.filter(
      (s) =>
        s.status !== 'cancelled' &&
        !hasSessionEnded(
          { date: s.eventDate, startTime: s.startTime, endTime: s.endTime },
          this.now,
        ),
    ).length;
    const liveText = live
      ? `現在：${live.className}${live.campusName ? `（${live.campusName}）` : ''}上課中 · `
      : '';
    return {
      title: openerLine(today, this.now, today.length === 0 ? this.upcoming() : undefined),
      sub: `${liveText}${left > 0 ? `今天還有 ${left} 堂` : ''}`,
    };
  });

  /** 最早有聯絡簿沒寫的那天：橘帶的數字點了去那天（#2621 C-16） */
  protected readonly firstMissingDate = computed(() => {
    const days = [...this.missingByDate()].filter(([, n]) => n > 0).map(([d]) => d);
    return days.sort()[0] ?? null;
  });

  /** 橘帶連結上的那天：「11/30（一）」；不只一天有沒寫的就寫「最早 …」（#2651 N-12） */
  protected readonly missingDayLabel = computed(() => {
    const first = this.firstMissingDate();
    if (!first) return '';
    const d = new Date(`${first}T00:00:00`);
    const label = `${d.getMonth() + 1}/${d.getDate()}（${WEEKDAY_LABELS[d.getDay()]}）`;
    const days = [...this.missingByDate().values()].filter((n) => n > 0).length;
    return days > 1 ? `最早 ${label}` : label;
  });

  /** 橘帶統計只放可行動的數字：0 的不印；沒有就整條不渲染（#2621 C-35）。聯絡簿改成連結（#2651 N-12） */
  protected readonly showStats = computed(() => this.isTeacherLed() && this.anchor().overdue > 0);

  /**
   * 週條圖例（#2681）：只解釋這週週條上真的畫出來的點，字跟卡片同一份
   * （`ATTENDANCE_TONE_LABELS`；週條的中空圈只會是行政負責的「未點名」）。
   * 聯絡簿只由 ✎ 表達，不再把綠點降成中空圈（原本 #2651 N-12 的降級讓一顆圈有三種意思）
   */
  protected readonly legend = computed(() => {
    const shown = new Set(this.weekBar().map((d) => d.tone));
    const dots = LEGEND_MARKS.filter(([t]) => shown.has(t)).map(([tone, mark]) => ({
      tone,
      mark,
      label: tone === 'pending' ? UNTAKEN_LABEL : ATTENDANCE_TONE_LABELS[tone],
    }));
    const pencil = this.weekBar().some((d) => this.missingOn(d.dateStr) > 0);
    return dots.length > 0 || pencil ? { dots, pencil } : null;
  });

  /** 聯絡簿還沒寫的則數（整週）。查失敗不印 0 —— 見 `missingFailed` */
  protected readonly missingTotal = computed(() => {
    let sum = 0;
    for (const n of this.missingByDate().values()) sum += n;
    return sum;
  });

  /** 這週你的課務異動（#1314 TS7）。獨立一支請求，失敗只影響這一段 */
  private readonly changeEntries = signal<Parameters<typeof changeItems>[0]>([]);
  protected readonly changes = computed(() => changeItems(this.changeEntries()));
  /** 查失敗不能讓「沒有異動」的空態出現 —— 兩者長得一樣但意思相反 */
  protected readonly changesFailed = signal(false);

  protected get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  constructor() {
    // 手機週條可橫捲，選中日可能在畫面外 —— 進頁、換日、換週、載入完成後把它捲進來。
    // 只捲週條那一條（inline），不動頁面的垂直位置（block: 'nearest'）。
    effect(() => {
      this.selectedDate();
      this.loading();
      afterNextRender(
        () =>
          this.host.nativeElement
            .querySelector('.schedule-page__weekbar-day[aria-pressed="true"]')
            ?.scrollIntoView?.({ inline: 'center', block: 'nearest' }),
        { injector: this.injector },
      );
    });
  }

  ngOnInit(): void {
    // `load()` 而不是自己 subscribe —— 原本這裡只有 next 分支，失敗時沒有人接，
    // 而 `isTeacherLed()` 的 `?? 'admin'` 會把它讀成一個真的答案
    this.orgSettingsService.load();
    const date = this.date();
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      this.currentWeekStart.set(startOfWeek(parseISO(date), { weekStartsOn: 1 }));
      this.selectedDate.set(date);
    }
    this.loadSessions();
  }

  /**
   * 換週／換日的方向淡入（#1641 項 3）。`contentMotion` 給當天清單（換日、換週都動），
   * `weekMotion` 給週列（只有換週動）。換週要等資料回來才給 —— 見 `pendingWeekStep`。
   */
  protected readonly contentMotion = signal<StepMotion | null>(null);
  protected readonly weekMotion = signal<StepMotion | null>(null);
  /** 換週的方向先記著，`loadSessions` 成功套上資料時才變成 motion；失敗就丟掉 */
  private pendingWeekStep: StepDir | null = null;

  protected prevWeek(): void {
    this.pendingWeekStep = 'back';
    this.currentWeekStart.update((d) => subWeeks(d, 1));
    this.resetSelectedDate();
    this.loadSessions();
  }

  protected nextWeek(): void {
    this.pendingWeekStep = 'forward';
    this.currentWeekStart.update((d) => addWeeks(d, 1));
    this.resetSelectedDate();
    this.loadSessions();
  }

  /** 換週後選中日回到「今天（若在這週）或週一」，不然會停在不存在的日期 */
  private resetSelectedDate(): void {
    this.selectedDate.set(defaultDay(this.currentWeekStart(), this.todayStr));
  }

  protected selectDay(dateStr: string): void {
    const current = this.selectedDate();
    if (dateStr !== current) {
      // yyyy-MM-dd 字串比大小就是日期先後
      this.contentMotion.set(stepMotion(dateStr > current ? 'forward' : 'back'));
    }
    this.selectedDate.set(dateStr);
  }

  /** 選中那天的課，依開始時間排 */
  private readonly selectedSessions = computed(() =>
    sortByStart(this.sessionsByDay().get(this.selectedDate()) ?? []),
  );

  /**
   * 「接下來那堂」：只有選中日＝今天才有。
   * `now` 只在建構時取一次（上面那條知情取捨）——頁面開著跨過上課時間，它不會自己翻；
   * 換週會重新取數，但 `now` 不變，要重開頁面才會更新。
   */
  protected readonly next = computed(() =>
    this.selectedDate() === this.todayStr ? nextSession(this.selectedSessions(), this.now) : null,
  );

  /** 清單的順序：接下來那堂在最前面（抽出來，不複製），其餘照時間排 */
  protected readonly daySessions = computed(() => {
    const next = this.next();
    const all = this.selectedSessions();
    return next ? [next, ...all.filter((s) => s !== next)] : all;
  });

  /** 清單上方那一行：日期、星期、堂數（不含停課） */
  protected readonly selectedDay = computed(() => {
    const dateStr = this.selectedDate();
    const date = parseISO(dateStr);
    return {
      dateStr,
      date,
      label: WEEKDAY_LABELS[date.getDay()],
      isToday: dateStr === this.todayStr,
      count: this.selectedSessions().filter((s) => s.status !== 'cancelled').length,
    };
  });

  protected loadSessions(): void {
    this.loading.set(true);
    // 每次重查都先清掉上一輪的失敗旗標 —— 留著的話重試成功了畫面還在喊失敗
    this.loadError.set(false);
    this.missingFailed.set(false);
    const start = this.currentWeekStart();
    const end = endOfWeek(start, { weekStartsOn: 1 });
    // 不必傳 teacherId：後端看角色強制套用老師自己的 id（attendance/teacher-scope.ts）。
    // 由前端傳的話，直接打 API 的人就能指定別人 —— 前端隱藏不構成授權（c1）。
    const dateFrom = format(start, 'yyyy-MM-dd');
    const dateTo = format(end, 'yyyy-MM-dd');

    // 聯絡簿待辦是獨立的一支，失敗不該讓課表整個空掉 —— 所以各自訂閱，不 forkJoin
    this.contactBookService.missingSummary(dateFrom, dateTo).subscribe({
      next: (res) => this.missingByDate.set(new Map(res.data.map((d) => [d.date, d.missingCount]))),
      error: () => {
        this.missingByDate.set(new Map());
        this.missingFailed.set(true);
      },
    });

    this.examTodos.set(new Map());
    const examTo = dateTo < this.todayStr ? dateTo : this.todayStr;
    if (dateFrom <= examTo) {
      this.academyExamsService
        .list({ todo: true, dateFrom, dateTo: examTo, pageSize: 200 })
        .subscribe({
          next: (res) => {
            const map = new Map<string, string[]>();
            for (const exam of res.data) {
              for (const cls of exam.classes) {
                const key = `${cls.id}|${exam.examDate}`;
                map.set(key, [...(map.get(key) ?? []), exam.name]);
              }
            }
            this.examTodos.set(map);
          },
          error: () => undefined,
        });
    }

    this.changesFailed.set(false);
    this.sessionsService.listMyChanges(dateFrom, dateTo).subscribe({
      next: (res) => this.changeEntries.set(res.data),
      error: () => {
        this.changeEntries.set([]);
        this.changesFailed.set(true);
      },
    });

    this.attendanceService
      .sessions({
        dateFrom,
        dateTo,
        // 預設不含 cancelled —— 要畫停課就得明式要它
        statuses: ['scheduled', 'completed', 'cancelled'],
      })
      .subscribe({
        next: (response) => {
          this.sessions.set(response.data);
          this.loading.set(false);
          this.lookAheadIfNeeded(dateFrom, dateTo);
          if (this.pendingWeekStep) {
            const m = stepMotion(this.pendingWeekStep);
            this.contentMotion.set(m);
            this.weekMotion.set(m);
            this.pendingWeekStep = null;
          }
        },
        error: () => {
          this.pendingWeekStep = null;
          this.sessions.set([]);
          this.loadError.set(true);
          this.loading.set(false);
        },
      });
  }

  /** 今天在這週、今天沒課、這週後面也沒有 → 查一次下一週（只查一次） */
  private lookAheadIfNeeded(dateFrom: string, dateTo: string): void {
    const todayInWeek = dateFrom <= this.todayStr && this.todayStr <= dateTo;
    if (!todayInWeek || this.nextWeekFirst() !== undefined) return;
    const todayHas = this.sessions().some(
      (s) => s.eventDate === this.todayStr && s.status !== 'cancelled',
    );
    if (todayHas || this.upcoming()) return;
    const start = addWeeks(this.currentWeekStart(), 1);
    this.attendanceService
      .sessions({
        dateFrom: format(start, 'yyyy-MM-dd'),
        dateTo: format(endOfWeek(start, { weekStartsOn: 1 }), 'yyyy-MM-dd'),
      })
      .subscribe({
        next: (res) =>
          this.nextWeekFirst.set(
            res.data.find((s) => s.status !== 'cancelled' && s.eventDate > this.todayStr) ?? null,
          ),
        // 查不到就維持「今天沒有你的課」，不猜
        error: () => undefined,
      });
  }

  /** 色面「看那天的課」：同一週就換日，別週就換到那週再選那天 */
  protected goToDay(date: string): void {
    const start = startOfWeek(parseISO(date), { weekStartsOn: 1 });
    if (start.getTime() === this.currentWeekStart().getTime()) {
      this.selectDay(date);
      return;
    }
    this.pendingWeekStep = date > this.selectedDate() ? 'forward' : 'back';
    this.currentWeekStart.set(start);
    this.selectedDate.set(date);
    this.loadSessions();
  }

  protected isTeacherLed(): boolean {
    return (this.orgSettingsService.settings()?.attendanceResponsible ?? 'admin') === 'teacher';
  }

  protected isRetroactiveLocked(session: EventSessionSummary): boolean {
    if (!this.isTeacherLed()) return false;
    const days = this.orgSettingsService.settings()?.attendanceRetroactiveDays ?? 0;
    if (days === 0) return false;
    return differenceInDays(this.now, parseISO(session.eventDate)) > days;
  }

  /**
   * 課還沒到那一天 —— 這才是「能不能點名」該問的問題。
   *
   * **刻意不是 `hasSessionEnded`。** 老師是在課堂開始時點名，不是等下課才點；
   * 用「上完了沒」當按鈕的門檻，晚上七點的課要到九點才點得了。
   * `hasSessionEnded` 回答的是另一個問題（該點而沒點嗎），它在 `attendanceTone` 裡。
   */
  protected isUpcoming(session: EventSessionSummary): boolean {
    return session.eventDate > this.todayStr;
  }

  /** 狀態點的 tone 與文案。行政負責點名時「漏點名」會降成中性的「未點名」 */
  protected display(session: EventSessionSummary) {
    return attendanceDisplay(session, this.now, this.isTeacherLed());
  }

  /** 狀態字（上課中／還有 N 分開始／已上完／已停課），見 `sessionStateText` */
  protected stateText(session: EventSessionSummary): string | null {
    // 「接下來那堂」的倒數色面已經在講，卡上只留狀態（#2621 C-33）
    return sessionStateText(
      session,
      this.now,
      session === this.next() && session.eventDate === this.todayStr,
    );
  }

  protected canTakeAttendance(session: EventSessionSummary): boolean {
    return canTakeAttendance(session);
  }

  /** 日到班的課（#1314 TS3）：入口是到班名單，沒有點名／修改點名 */
  protected readonly isDaily = isDailyCheckin;

  /** 日到班的課卡狀態句，見 `arrivalLine` */
  protected arrivalLine(session: EventSessionSummary): string {
    return arrivalLine(session, this.todayStr);
  }

  /** 上課中 —— 日到班的「到班名單」這時是主要動作（A6：live 才亮橘） */
  protected isLive(session: EventSessionSummary): boolean {
    const w = { date: session.eventDate, startTime: session.startTime, endTime: session.endTime };
    return hasSessionStarted(w, this.now) && !hasSessionEnded(w, this.now);
  }

  /** 這週有日到班的課 —— 橘帶的「待點名」要說清楚只算隨堂 */
  protected readonly hasDaily = computed(() => this.sessions().some(isDailyCheckin));

  protected openArrivals(session: EventSessionSummary): void {
    if (session.eventId === null || !canTakeAttendance(session)) return;

    const data: ArrivalRosterInput = {
      eventId: session.eventId,
      className: session.className,
      campusName: session.campusName,
      eventDate: session.eventDate,
      startTime: session.startTime,
      isToday: session.eventDate === this.todayStr,
      readOnly: !this.isTeacherLed(),
    };

    const ref = this.dialogService.open(ArrivalRosterSheetComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      closable: false,
      // 跟點名面板同一個形狀：手機從下方升起，老師站著單手用
      styleClass: 'roster-sheet',
      appendTo: this.overlayContainer ?? 'body',
      data,
    });

    // 記了到班 → 重抓這週，卡片上的「到 a／n」才會跟名單一致
    ref?.onClose.subscribe((marked?: boolean) => {
      if (marked) this.loadSessions();
    });
  }

  /** 這堂課那天考的、成績還沒登完的考試名（停課的不提） */
  protected examTodosOf(session: EventSessionSummary): readonly string[] {
    if (session.status === 'cancelled') return [];
    return this.examTodos().get(`${session.classId}|${session.eventDate}`) ?? [];
  }

  /** 這一天有幾個學生的聯絡簿還沒寫；0 或未知都不顯示徽章 */
  protected missingOn(dateStr: string): number {
    return this.missingByDate().get(dateStr) ?? 0;
  }

  protected openPanel(session: EventSessionSummary, readOnly = false): void {
    // 停課沒有出勤事件 —— 模板已經藏掉入口，這裡是型別上的第二道
    if (session.eventId === null || !canTakeAttendance(session)) return;

    const data: RosterPanelSession = {
      eventId: session.eventId,
      className: session.className,
      eventDate: session.eventDate,
      readOnly,
    };

    const ref = this.dialogService.open(AttendanceRosterPanelComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      closable: false,
      // 手機從下方升起（bottom sheet）而不是置中彈窗 —— 老師是站著單手用，
      // 置中的面板把主要動作推到螢幕中間、拇指構不到。桌機維持置中。
      // 只有老師端這樣開；admin 出勤頁用同一支元件但保持原本的置中對話框。
      styleClass: 'roster-sheet',
      appendTo: this.overlayContainer ?? 'body',
      data,
    });

    ref?.onClose.subscribe(
      (result?: {
        eventId: string;
        takenAt: string;
        presentCount: number;
        absentCount: number;
        onLeaveCount: number;
      }) => {
        if (result) {
          this.sessions.update((list) =>
            list.map((s) =>
              s.eventId === result.eventId
                ? {
                    ...s,
                    takenAt: result.takenAt,
                    presentCount: result.presentCount,
                    absentCount: result.absentCount,
                    onLeaveCount: result.onLeaveCount,
                  }
                : s,
            ),
          );
        }
      },
    );
  }

  /** 判準在 util（跟 `canTakeAttendance` 同一個家），這裡只是模板的入口 */
  protected readonly canWriteClassLog = canWriteClassLog;
  protected readonly canWriteContactBook = canWriteContactBook;

  /**
   * 開日誌面板。**判準不含 `eventId`** —— 日誌掛班×日期，不掛出勤事件，
   * 所以沒有出勤事件的課堂照樣可以寫（未來的課也可以：規則明說老師會先寫作業）。
   */
  protected openClassLog(session: EventSessionSummary): void {
    const ref = this.dialogService.open(ClassLogSheetComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      closable: false,
      // 跟點名面板同一個形狀：手機從下方升起，老師站著單手用
      styleClass: 'roster-sheet',
      appendTo: this.overlayContainer ?? 'body',
      data: {
        classId: session.classId,
        className: session.className,
        logDate: session.eventDate,
      },
    });

    ref?.onClose.subscribe((saved?: boolean) => {
      if (saved) this.loadSessions();
    });
  }

  /**
   * 開聯絡簿名單（「今天這堂課還有誰沒寫」）。
   *
   * 跟 `openClassLog` 是同一個位置的兩型 —— 兩型是兩條資料模型
   * （`studentId+entryDate` vs `classId+logDate`），**刻意不做成一支元件的 if/else**。
   */
  protected openContactBook(session: EventSessionSummary): void {
    const ref = this.dialogService.open(ContactBookRosterComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      closable: false,
      styleClass: 'roster-sheet',
      appendTo: this.overlayContainer ?? 'body',
      data: {
        classId: session.classId,
        className: session.className,
        entryDate: session.eventDate,
      },
    });

    ref?.onClose.subscribe((wrote?: boolean) => {
      if (wrote) this.loadSessions();
    });
  }
}
