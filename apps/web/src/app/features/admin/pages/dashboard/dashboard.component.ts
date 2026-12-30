import { waivedHint } from '@shared/utils/waived-hint.util';
import { SettingSourceComponent } from '@shared/components/setting-source/setting-source.component';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  EnvironmentInjector,
  computed,
  effect,
  createEnvironmentInjector,
  inject,
  input,
  signal,
  untracked,
  viewChild,
  type Signal,
  type WritableSignal,
  linkedSignal,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { Location, NgTemplateOutlet } from '@angular/common';
import { MessageService } from 'primeng/api';
import { Router, RouterLink } from '@angular/router';
import { format } from 'date-fns';
import { EMPTY, catchError, filter, of, switchMap, tap, type Observable } from 'rxjs';

import {
  AttendanceService,
  type EventSessionSummary,
  type StudentDaySession,
} from '@core/attendance.service';
import { AuthService } from '@core/auth.service';
import { CampusContextService, type CampusUse } from '@core/campus-context.service';
import type { TabLifecycle } from '@core/tab-reuse.strategy';
import {
  BillingPeriodsService,
  periodRunSub,
  type UpcomingUnbilledPeriod,
} from '@core/billing-periods.service';
import { BillingRunsService } from '@core/billing-runs.service';
import { ContactLogsService } from '@core/contact-logs.service';
import { DailyCheckinsService } from '@core/daily-checkins.service';
import { InvoicesService } from '@core/invoices.service';
import { LeaveService, type LeaveRequest } from '@core/leave.service';
import { LiveRefreshButtonComponent } from '@shared/components/live-refresh-button/live-refresh-button.component';
import { LiveRefreshControlsComponent } from '@shared/components/live-refresh-controls/live-refresh-controls.component';
import { PullToRefreshDirective } from '@shared/directives/pull-to-refresh.directive';
import { LIVE_REFRESH_STAFF_MS, liveRefresh, type LiveRefresh } from '@core/live-refresh';
import { OrgSettingsService } from '@core/org-settings.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { SessionsService, type ChangeLogEntry } from '@core/sessions.service';
import { RoutesCatalog, type RouteObj } from '@core/smart-enums/routes-catalog';
import { SystemClockService, taipeiWallClock } from '@core/system-clock.service';
import {
  WorkbenchService,
  type WorkbenchArrival,
  type WorkbenchExpectedStudent,
  type WorkbenchToday,
} from '@core/workbench.service';

import { taipeiClock } from '@shared/components/checkin-station/checkin-view';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import {
  StatusDotComponent,
  type StatusTone,
} from '@shared/components/status/status-dot/status-dot.component';
import { HeightFollowDirective } from '@shared/directives/height-follow.directive';
import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import { ValueArriveDirective } from '@shared/directives/value-arrive.directive';
import { hasSessionEnded } from '@shared/utils/session-time.util';
import { injectViewTransition } from '@shared/utils/view-transition.util';
import { TabsModule } from 'primeng/tabs';
import type { MenuItem } from 'primeng/api';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';

import {
  PhoneLeaveComponent,
  type PhoneLeaveRosterRequest,
} from './phone-leave/phone-leave.component';
import {
  ROW_LABEL,
  cancelReason,
  changeSummary,
  dailySentence,
  leaveSummary,
  missingReason,
  missingText,
  sessionGroups,
  sessionTabs,
  monthDayWeek,
  CoreGate,
  nextSessionWindow,
  nowLineIndex,
  pendingAttendanceQuery,
  perSessionSentence,
  rosterLine,
  rowState,
  sessionSubline,
  todoCleared,
  todoTail,
  type MissingReason,
  type RowState,
  type TodoKey,
  type TodoValue,
} from './dashboard.util';
import { noticeText } from '@shared/components/change-log-list/change-log.util';
import { cancelLeave, enterOverlay, leaveOverlay } from '@shared/utils/overlay-enter.util';

const FAILED = 'error' as const;
/** 讀取狀態：`null` 還不知道、`'error'` 讀不到（型別不讓讀不到被當成空陣列） */
type Load<T> = T | typeof FAILED | null;

/** 回溯窗：今天和前 7 天（8 個日曆天） */
/** 跟 Tailwind `wide:` 同一條線（tailwind.css 的 `--breakpoint-wide`） */
const WIDE_QUERY = '(min-width: 861px)';
const UNTAKEN_LOOKBACK_DAYS = 7;
/** 核心請求最多等這麼久，超過就先畫已到的 */
const CORE_WAIT_MS = 400;
const WEEKDAYS = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'] as const;

/** `unconfirmed`：試聽生，課開始了還沒人確認他到了 —— 不算該到沒到（#3230） */
type RosterState = 'missing' | 'unconfirmed' | 'arrived' | 'not_yet' | 'on_leave';
const ROSTER_RANK: Record<RosterState, number> = {
  missing: 0,
  unconfirmed: 1,
  arrived: 2,
  not_yet: 3,
  on_leave: 4,
};

interface RosterPerson {
  readonly student: WorkbenchExpectedStudent;
  readonly state: RosterState;
  readonly reason: MissingReason | null;
  readonly arrival: WorkbenchArrival | undefined;
  /** 請了假卻有到班卡：幾點。仍算請假，旁邊註明（#3256） */
  readonly leaveCardAt: string | null;
}

interface TodoRow {
  readonly key: TodoKey;
  /** 同一個 key 畫好幾列時分辨用（待開單一期一列）；沒有就用 key */
  readonly id?: string;
  readonly label: string;
  readonly unit: string;
  readonly value: TodoValue;
  readonly sub?: string;
  readonly action: string;
  readonly routerLink: string;
  readonly queryParams?: Readonly<Record<string, string>>;
  /**
   * 不標數字的列（「12 月／已進入繳費期間，還有帳單沒開」）：讀取中畫同高骨架佔位（晚到原地換字、不插列，
   * kb/wiki/lessons/render-once-principle.md）；讀不到不畫、讀到確定沒有才收掉
   */
  readonly bare?: boolean;
}

/** 手機待處理收成一行時的一項：「逾期 NT$ 4,800」「未點名 3 堂」「寒假班 還沒開帳單」 */
function todoShort(r: TodoRow): string {
  if (r.key === 'overdue') return r.sub ?? r.label;
  if (r.key === 'untaken') return `未點名 ${r.value} ${r.unit}`;
  if (r.key === 'unbilled') return `${r.label} 還沒開帳單`;
  return r.key === 'monthRun' ? `${r.label} 還有帳單沒開` : r.label;
}
/** 只有一項時整句：「逾期帳單 3 張 · NT$ 19,200」 */
function todoFull(r: TodoRow): string {
  const what = r.bare ? r.label : `${r.label} ${r.value} ${r.unit}`;
  return r.sub ? `${what} · ${r.sub.replace(/^逾期 /, '')}` : what;
}

type PhonePanelKey = 'roster' | 'leaves' | 'changes';
interface PhoneEntry {
  readonly key: PhonePanelKey;
  readonly label: string;
  readonly unit: string;
  readonly count: TodoValue;
}

/** 從儀表板點開面板那筆瀏覽紀錄帶的記號：有它，關面板＝退一步；沒有（直接用網址開的）＝原地拿掉參數 */
const PANEL_PUSHED = 'dashboardPanel';
/** 待處理今天展開過（存日期）：當天記得，隔天回到收著 */
const TODO_OPEN_KEY = 'clessia.dashboard.todoOpen';

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStored(key: string, value: string | null): void {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // 便利而已：存不了就只在這次瀏覽有效
  }
}

const STATUS_TONE: Record<RowState, StatusTone> = {
  not_yet: 'pending',
  live: 'soon',
  overdue: 'overdue',
  done: 'done',
  cancelled: 'inactive',
};

/**
 * 管理端儀表板（#2735 重做第二頁）。規格：`kb/wiki/specs/admin/dashboard.md`——狀態編號（AD1、C1、D-D4…）
 * 都是那份的。判斷是 `dashboard.util.ts` 的純函式；這裡接資料、時鐘、互動。
 */
@Component({
  selector: 'app-dashboard',
  imports: [
    SettingSourceComponent,
    LiveRefreshButtonComponent,
    LiveRefreshControlsComponent,
    PullToRefreshDirective,
    TextSwapDirective,
    HeightFollowDirective,
    SkeletonComponent,
    ValueArriveDirective,
    StatusDotComponent,
    RouterLink,
    NgTemplateOutlet,
    PhoneLeaveComponent,
    PageOpenComponent,
    LoadFailedComponent,
    DialogFrameComponent,
    TabsModule,
    PopupMenuComponent,
  ],
  templateUrl: './dashboard.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DashboardComponent implements TabLifecycle {
  readonly page = input.required<RouteObj>();

  private readonly attendanceService = inject(AttendanceService);
  private readonly leaveService = inject(LeaveService);
  private readonly billingPeriodsService = inject(BillingPeriodsService);
  private readonly billingRunsService = inject(BillingRunsService);
  private readonly invoicesService = inject(InvoicesService);
  private readonly sessionsService = inject(SessionsService);
  private readonly workbenchService = inject(WorkbenchService);
  private readonly messageService = inject(MessageService);
  private readonly dailyCheckinsService = inject(DailyCheckinsService);
  private readonly contactLogsService = inject(ContactLogsService);
  private readonly orgSettings = inject(OrgSettingsService);
  private readonly auth = inject(AuthService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly envInjector = inject(EnvironmentInjector);
  private readonly injector = inject(Injector);
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly campusCtx = inject(CampusContextService);
  private readonly refData = inject(ReferenceDataService);
  private readonly systemClock = inject(SystemClockService);
  private readonly viewTransition = injectViewTransition();
  private destroyed = false;

  // ── 時鐘（G）：跟伺服器對過的台北時間，每分鐘一拍 ─────────────────────────
  /** 以分鐘去重：下游一分鐘只被叫醒一次 */
  private readonly minute = computed(() => Math.floor(this.systemClock.nowEpochMs() / 60_000));
  /** 台北牆上時鐘（本地欄位＝台北），只餵本地欄位比較 */
  protected readonly now = computed(() => taipeiWallClock(this.minute() * 60_000));
  private readonly nowMinutes = computed(
    () => this.now().getHours() * 60 + this.now().getMinutes(),
  );
  protected readonly today = this.systemClock.todayTaipei;
  protected readonly nowText = computed(() => format(this.now(), 'HH:mm'));
  protected readonly todayLabel = computed(
    () => `${format(this.now(), 'M 月 d 日')} ${WEEKDAYS[this.now().getDay()]} ${this.nowText()}`,
  );

  // ── 權限 ────────────────────────────────────────────────────────────────
  protected readonly canOperate = computed(() => this.auth.hasPermission('basic_operations'));
  protected readonly canRecordContact = computed(
    () => this.canOperate() || this.auth.hasPermission('manage_students'),
  );
  private readonly canSeeFinance = computed(() => this.auth.hasPermission('manage_finance'));

  // ── 資料（每支各自 `Load<T>`）──────────────────────────────────────────────
  private readonly workbench = signal<Load<WorkbenchToday>>(null);
  /** 回來就設（不等閘）：只用來決定「未點名」要不要查、要不要進閘，不畫任何東西 */
  private readonly arrivedMode = signal<string | null>(null);
  private readonly arrivedSessions = signal<readonly EventSessionSummary[]>([]);
  private readonly untakenCount = signal<TodoValue>(null);
  private readonly unbilled = signal<Load<readonly UpcomingUnbilledPeriod[]>>(null);
  private readonly overdue = signal<Load<{ count: number; amount: number }>>(null);
  /** 這個月的開帳還沒跑、有要開的 → 那個月（`yyyy-MM`）；跑過或不用開是 `''` */
  private readonly monthRun = signal<Load<string>>(null);
  private readonly leaves = signal<Load<{ data: LeaveRequest[]; total: number }>>(null);
  private readonly changes = signal<Load<ChangeLogEntry[]>>(null);
  /** E3 摘要的堂數：同一次回應的 `meta.typeRows`（不數當頁的 20 則） */
  private readonly changeTypeRows = signal<Record<string, number> | null>(null);
  private readonly nextSession = signal<Load<EventSessionSummary | 'none'>>(null);

  private readonly board = computed(() => {
    const wb = this.workbench();
    return wb === null || wb === FAILED ? null : wb;
  });
  protected readonly workbenchFailed = computed(() => this.workbench() === FAILED);
  protected readonly mode = computed(() => this.board()?.mode ?? null);
  protected readonly isDaily = computed(() => this.mode() === 'daily_checkin');

  /** 今天的課，依開始時間 */
  protected readonly sessions = computed<EventSessionSummary[] | null>(() => {
    const b = this.board();
    return b
      ? [...b.sessions].sort((a, z) => (a.startTime ?? '').localeCompare(z.startTime ?? ''))
      : null;
  });
  protected readonly allCancelled = computed(() => {
    const s = this.sessions();
    return !!s && s.length > 0 && s.every((x) => x.status === 'cancelled');
  });
  protected readonly noSessions = computed(() => this.sessions()?.length === 0);

  // ── A 標題與色面句 ───────────────────────────────────────────────────────
  protected readonly orgName = computed(() =>
    this.orgSettings.status() === 'failed'
      ? this.page().label
      : (this.orgSettings.settings()?.name ?? null),
  );
  protected readonly campusName = this.campusCtx.name;

  protected readonly headline = computed(() => {
    if (this.workbenchFailed()) return '今天的課沒有讀到。';
    const sessions = this.sessions();
    if (sessions === null) return null;
    if (!this.isDaily()) return perSessionSentence(sessions, this.now());
    const people = this.rosterPeople();
    return dailySentence(sessions, {
      roster: people.length,
      ...this.rosterCounts(),
      onLeave: people.filter((p) => p.state === 'on_leave').length,
    });
  });

  // ── 名冊（M1）────────────────────────────────────────────────────────────
  private readonly rosterPeople = computed<RosterPerson[]>(() => {
    const b = this.board();
    if (!b) return [];
    const arrived = new Map(b.arrived.map((a) => [a.studentId, a]));
    const onLeave = new Map(b.onLeave.map((l) => [l.studentId, l.checkedInAt]));
    return b.expected.map((student) => {
      const arrival = arrived.get(student.studentId);
      const reason = missingReason(student.firstSession, b.sessions, this.nowMinutes());
      const state: RosterState = arrival
        ? 'arrived'
        : onLeave.has(student.studentId)
          ? 'on_leave'
          : reason
            ? student.trial
              ? 'unconfirmed'
              : 'missing'
            : 'not_yet';
      const leaveCardAt = onLeave.get(student.studentId) ?? null;
      return { student, state, reason, arrival, leaveCardAt };
    });
  });

  /** 該到＝名冊上沒請假的人；到了＝名冊上已打卡的人（#2707／#2724）。色面與 E1 都吃這一份 */
  private readonly rosterCounts = computed(() => {
    const people = this.rosterPeople();
    return {
      expected: people.filter((p) => p.state !== 'on_leave').length,
      arrived: people.filter((p) => p.state === 'arrived').length,
    };
  });
  protected readonly rosterSummary = computed(() => {
    const { expected, arrived } = this.rosterCounts();
    return `該到 ${expected} 位，到了 ${arrived} 位`;
  });

  protected readonly rosterChapters = computed(() => {
    const groups = new Map<string, { people: RosterPerson[]; classNames: Set<string> }>();
    for (const p of this.rosterPeople()) {
      const key = p.student.firstSession?.startTime ?? '';
      const g = groups.get(key) ?? { people: [], classNames: new Set<string>() };
      g.people.push(p);
      if (p.student.firstSession) g.classNames.add(p.student.firstSession.className);
      groups.set(key, g);
    }
    const sorted = [...groups.entries()].sort(([a], [b]) =>
      a === '' ? 1 : b === '' ? -1 : a.localeCompare(b),
    );
    const nowAt = nowLineIndex(
      sorted.map(([t]) => t),
      this.nowMinutes(),
    );
    return sorted.map(([time, g], i) => ({
      time,
      nowBefore: i === nowAt,
      classNames: [...g.classNames],
      arrivedCount: g.people.filter((p) => p.state === 'arrived').length,
      expectedCount: g.people.filter((p) => p.state !== 'on_leave').length,
      people: [...g.people].sort(
        (a, b) =>
          ROSTER_RANK[a.state] - ROSTER_RANK[b.state] ||
          (a.arrival?.checkedInAt ?? '').localeCompare(b.arrival?.checkedInAt ?? ''),
      ),
    }));
  });

  // ── D 主段：該到沒到（M1）────────────────────────────────────────────────
  /** 這一輪在列上處理過的人：留在原處退灰（#2314）。值是結果字 */
  private readonly settled = signal<ReadonlyMap<string, string>>(new Map());
  /** 撥號寫 contact log 寫到一半的人：連點兩下不寫兩筆（#3046） */
  private readonly logging = new Set<string>();

  /** 這一輪從對話框登記請假的人：列立刻收掉（#3047），不等 workbench 重抓 */
  private readonly leftForLeave = signal<ReadonlySet<string>>(new Set());

  protected readonly missingRows = computed(() => {
    const settled = this.settled();
    const left = this.leftForLeave();
    return this.rosterPeople()
      .filter(
        (p) =>
          p.reason !== null &&
          !left.has(p.student.studentId) &&
          (p.state === 'missing' || settled.has(p.student.studentId)),
      )
      .sort((a, b) =>
        (a.student.firstSession?.startTime ?? '').localeCompare(
          b.student.firstSession?.startTime ?? '',
        ),
      )
      .map((p) => ({
        student: p.student,
        text: missingText(p.reason!),
        parent: p.student.primaryParent,
        contactedAt: p.student.lastContact ? taipeiClock(p.student.lastContact.at) : null,
        done: settled.get(p.student.studentId) ?? null,
        // ponytail: firstSession 沒帶 sessionId，用「時間＋班名」當堂次 key
        sessions: p.student.firstSession
          ? [
              {
                ...p.student.firstSession,
                key: `${p.student.firstSession.startTime ?? ''}|${p.student.firstSession.className}`,
              },
            ]
          : [],
      }));
  });
  protected readonly missingTabs = computed(() => sessionTabs(this.missingRows()));
  protected readonly missingTab = signal<string | null>(null);
  protected readonly visibleMissingRows = computed(() =>
    this.onTab(this.missingRows(), this.missingTabs(), this.missingTab()),
  );
  protected readonly unsettledCount = computed(
    () => this.missingRows().filter((r) => r.done === null).length,
  );

  // ── D 主段：點名缺席（逐堂點名，#2758）──────────────────────────────────
  /**
   * 判準是「點名標缺席」，跟日到班的「該到沒到」（還沒刷卡）不同，用字分開。
   * 動作同日到班那一列的撥號、記下已聯絡；沒有代刷、請假（點名已經記下他缺了）
   */
  protected readonly absentRows = computed(() =>
    (this.mode() === 'per_session' ? (this.board()?.absent ?? []) : []).map((a) => ({
      student: a,
      when: a.sessions.map((s) => `${s.startTime ?? ''} ${s.className}`.trim()).join('、'),
      parent: a.primaryParent,
      contactedAt: a.lastContact ? taipeiClock(a.lastContact.at) : null,
      sessions: a.sessions.map((s) => ({ ...s, key: s.sessionId })),
    })),
  );
  protected readonly absentTabs = computed(() => sessionTabs(this.absentRows()));
  protected readonly absentTab = signal<string | null>(null);
  protected readonly visibleAbsentRows = computed(() =>
    this.onTab(this.absentRows(), this.absentTabs(), this.absentTab()),
  );
  protected readonly absentUncontacted = computed(
    () => this.absentRows().filter((r) => r.contactedAt === null).length,
  );
  /** D-D3／D-D4 那一行；D-D7 回 null */
  protected readonly rosterLine = computed(() =>
    rosterLine(this.rosterPeople().map((p) => p.state)),
  );

  /** 一個 `role="status"`：寫入結果念一次（每分鐘重算的字不放這裡） */
  protected readonly announcement = signal('');
  protected readonly boardBusy = signal<string | null>(null);

  /** 「該到沒到」列的 ⋯（#3183）：全區共用一份選單，開的時候記下是哪一位 */
  private readonly missingMenu = viewChild<PopupMenuComponent>('missingMenu');
  private readonly menuStudent = signal<WorkbenchExpectedStudent | null>(null);
  protected readonly missingMenuItems = computed<MenuItem[]>(() => {
    const student = this.menuStudent();
    if (!student) return [];
    const busy = this.boardBusy() === student.studentId;
    return [
      {
        label: '登記請假',
        icon: 'pi pi-file-edit',
        command: () => this.openPhoneLeave(student.studentId),
      },
      {
        label: busy ? '登記中…' : '櫃台代刷到班',
        icon: 'pi pi-check-square',
        disabled: this.boardBusy() !== null,
        command: () => this.startCheckIn(student),
      },
    ];
  });
  protected openMissingMenu(event: Event, student: WorkbenchExpectedStudent): void {
    this.menuStudent.set(student);
    this.missingMenu()?.toggle(event);
  }
  protected readonly boardError = signal<string | null>(null);

  protected readonly studentRoute = RoutesCatalog.ADMIN_STUDENT_DETAIL.absolutePath;
  protected readonly sessionsRoute = RoutesCatalog.ADMIN_SESSIONS.absolutePath;
  protected readonly changesRoute = RoutesCatalog.ADMIN_CHANGES.absolutePath;
  protected readonly coursesRoute = RoutesCatalog.ADMIN_COURSES.absolutePath;
  protected readonly leaveRoute = RoutesCatalog.ADMIN_LEAVE.absolutePath;

  protected studentLink(id: string): string[] {
    return [this.studentRoute.replace(':id', id)];
  }

  protected parentLabel(parent: { name: string; relation: string | null } | null): string {
    return parent ? `${parent.name}${parent.relation ? `（${parent.relation}）` : ''}` : '';
  }

  protected clock(iso: string): string {
    return taipeiClock(iso);
  }

  /** 選中的 tab 不見了（那堂的人都處理掉）就回第一個 */
  protected activeTab(tabs: readonly { key: string }[], picked: string | null): string | undefined {
    return tabs.find((t) => t.key === picked)?.key ?? tabs[0]?.key;
  }
  protected pickTab(picked: WritableSignal<string | null>, value: unknown): void {
    picked.set(typeof value === 'string' ? value : null);
  }
  private onTab<R extends { sessions: readonly { key: string }[] }>(
    rows: readonly R[],
    tabs: readonly { key: string }[],
    picked: string | null,
  ): readonly R[] {
    const key = this.activeTab(tabs, picked);
    return key === undefined ? rows : rows.filter((r) => r.sessions.some((s) => s.key === key));
  }

  /**
   * 打電話＝記一筆聯絡（#3046）：tel: 連結照走，同時寫 contact log，列尾換成「已聯絡 HH:mm」（回應時間）。
   * 今天已聯絡過（lastContact）再撥不重寫；沒有寫入權限只撥號。
   */
  protected dial(
    student: { studentId: string; studentName: string },
    contactedAt: string | null,
  ): void {
    if (contactedAt !== null || !this.canRecordContact() || this.logging.has(student.studentId)) {
      return;
    }
    this.logging.add(student.studentId);
    this.boardError.set(null);
    this.contactLogsService
      .create({ studentId: student.studentId, channel: 'phone' })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          const lastContact = { at: data.createdAt, channel: data.channel };
          this.patchBoard((b) => ({
            ...b,
            expected: b.expected.map((s) =>
              s.studentId === student.studentId ? { ...s, lastContact } : s,
            ),
            absent: b.absent.map((s) =>
              s.studentId === student.studentId ? { ...s, lastContact } : s,
            ),
          }));
          this.logging.delete(student.studentId);
          this.announcement.set(`已記下對 ${student.studentName} 家長的聯絡`);
        },
        error: () => {
          this.logging.delete(student.studentId);
          const msg = `沒能記下對 ${student.studentName} 家長的聯絡，請再撥一次。`;
          this.boardError.set(msg);
          this.announcement.set(msg);
        },
      });
  }

  /** 代刷時他今天已有下課的課：列出來勾（預設全勾）。一次只開一位（#3227） */
  protected readonly picking = signal<{
    student: WorkbenchExpectedStudent;
    sessions: StudentDaySession[];
    picked: ReadonlySet<string>;
  } | null>(null);

  /**
   * 櫃台代刷到班（待處理列 ⋯ 裡）。刷卡只算還沒下課的課，所以他今天有課已經下課時，
   * 要行政說他上了哪幾堂（擁有者 12-24，#3227）；都還沒下課就直接記。
   */
  protected startCheckIn(student: WorkbenchExpectedStudent): void {
    if (this.boardBusy() !== null) return;
    this.boardBusy.set(student.studentId);
    this.boardError.set(null);
    this.picking.set(null);
    this.attendanceService
      .studentDay(student.studentId, this.today(), true)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          this.boardBusy.set(null);
          // 只列這次會寫的：同一間分校、沒停課、沒請假、還沒有紀錄
          const sessions = data.sessions.filter(
            (s) =>
              s.campusId === student.campusId &&
              !s.cancelled &&
              !s.existingLeave &&
              s.attendance === null,
          );
          const now = this.nowText();
          if (!sessions.some((s) => s.endTime !== null && s.endTime <= now)) {
            this.checkIn(student);
            return;
          }
          this.picking.set({
            student,
            sessions,
            picked: new Set(sessions.map((s) => s.sessionId)),
          });
          this.announcement.set(`${student.studentName} 今天有課已經下課，請勾他上了哪幾堂`);
        },
        error: () => {
          this.boardBusy.set(null);
          this.boardError.set(`沒能登記 ${student.studentName} 到班，請再試一次。`);
        },
      });
  }

  protected togglePick(sessionId: string, on: boolean): void {
    this.picking.update((p) => {
      if (!p) return p;
      const picked = new Set(p.picked);
      if (on) picked.add(sessionId);
      else picked.delete(sessionId);
      return { ...p, picked };
    });
  }

  /** 結果字用伺服器的 `checkedInAt` */
  protected checkIn(student: WorkbenchExpectedStudent, sessionIds?: string[]): void {
    if (this.boardBusy() !== null) return;
    this.boardBusy.set(student.studentId);
    this.boardError.set(null);
    this.dailyCheckinsService
      .checkIn({
        studentId: student.studentId,
        checkinDate: this.today(),
        campusId: student.campusId ?? undefined,
        ...(sessionIds && { sessionIds }),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (checkin) => {
          this.picking.set(null);
          // 今天的課已經被人改成缺席：卡蓋不掉人工紀錄，不能說他到了（#3227）
          const marks = (checkin.todaySessions ?? []).map((s) => s.attendance);
          if (marks.includes('absent') && !marks.includes('present')) {
            this.boardBusy.set(null);
            this.boardError.set(
              `${student.studentName} 今天的課已經記成缺席，刷卡不會改。要更正請到點名改。`,
            );
            return;
          }
          const at = taipeiClock(checkin.checkedInAt);
          // settled 跟 arrived 同一拍寫，VT 才不會先拍到他消失
          this.viewTransition(
            () => {
              this.settled.update((m) => new Map(m).set(checkin.studentId, `${at} 櫃台代刷到班`));
              this.patchBoard((b) => ({
                ...b,
                arrived: [
                  ...b.arrived,
                  {
                    studentId: checkin.studentId,
                    checkedInAt: checkin.checkedInAt,
                    checkinId: checkin.id,
                  },
                ],
              }));
            },
            { rows: true },
          );
          this.boardBusy.set(null);
          this.announcement.set(`${student.studentName} ${at} 櫃台代刷到班`);
          const waived = (checkin.todaySessions ?? []).filter((s) =>
            checkin.waivedSessionIds?.includes(s.sessionId),
          );
          if (waived.length > 0) {
            this.messageService.add({
              severity: 'warn',
              summary: '這堂已經不收',
              detail: waivedHint(waived.map((s) => `${student.studentName} ${s.className}`)),
            });
          }
        },
        error: () => {
          this.boardBusy.set(null);
          this.boardError.set(`沒能登記 ${student.studentName} 到班，請再試一次。`);
        },
      });
  }

  /** E1「取消到班」先在列上問一句（#2621 C-24）；F1 的「取消」不問（錯的這一下才剛發生） */
  protected readonly confirmingArrival = signal<string | null>(null);

  protected cancelArrival(checkinId: string): void {
    this.confirmingArrival.set(null);
    if (this.boardBusy() !== null) return;
    this.boardBusy.set(checkinId);
    this.dailyCheckinsService
      .cancel(checkinId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          const arrival = this.board()?.arrived.find((a) => a.checkinId === checkinId);
          this.viewTransition(
            () => {
              if (arrival) {
                this.settled.update((m) => {
                  const next = new Map(m);
                  next.delete(arrival.studentId);
                  return next;
                });
              }
              this.patchBoard((b) => ({
                ...b,
                // 取消是當天的卡全部拿掉（#3212），同一人的其他列一起走
                arrived: b.arrived.filter(
                  (a) => a.checkinId !== checkinId && a.studentId !== arrival?.studentId,
                ),
              }));
            },
            { rows: true },
          );
          this.boardBusy.set(null);
          // 人工記的出席不會跟著卡收回：重讀一次，照伺服器的紀錄顯示（#3227）
          this.workbenchRefresh.update((n) => n + 1);
        },
        error: () => this.boardBusy.set(null),
      });
  }

  private patchBoard(fn: (b: WorkbenchToday) => WorkbenchToday): void {
    this.workbench.update((wb) => (wb === null || wb === FAILED ? wb : fn(wb)));
  }

  // ── F 登記請假對話框（待處理列上開；儀表板頁頂不放動作，擁有者 12-21 #3172）──────
  protected readonly phoneLeaveOpen = signal(false);
  protected readonly phoneLeaveStudentId = signal<string | null>(null);
  private readonly phoneLeaveDialog = viewChild<ElementRef<HTMLDialogElement>>('phoneLeaveDialog');

  protected openPhoneLeave(studentId: string): void {
    if (!this.canOperate()) return;
    this.phoneLeaveStudentId.set(studentId);
    this.phoneLeaveOpen.set(true);
    const d = this.phoneLeaveDialog()?.nativeElement;
    if (d && !d.open && typeof d.showModal === 'function') d.showModal();
  }

  /** ✕／取消／Esc 先退場，退完 dialog 的 close 事件再叫一次這支才清內容（#3175：先清的話內容在退場第一格就空了） */
  protected closePhoneLeave(): void {
    const d = this.phoneLeaveDialog()?.nativeElement;
    if (d?.open) return leaveOverlay(d);
    this.phoneLeaveOpen.set(false);
    this.phoneLeaveStudentId.set(null);
  }

  /** 送出成功：該到沒到那一列退灰「已登記請假 · HH:mm」（G1），重讀請假與 workbench（不清畫面） */
  protected leaveCompleted(e: { studentId: string; createdAt: string }): void {
    const name = this.board()?.expected.find((s) => s.studentId === e.studentId)?.studentName;
    this.leftForLeave.update((ids) => new Set(ids).add(e.studentId));
    if (name) this.announcement.set(`已登記 ${name} 今天請假`);
    this.workbenchRefresh.update((n) => n + 1);
    this.leavesRefresh.update((n) => n + 1);
  }

  protected openRosterFromPhoneLeave(target: PhoneLeaveRosterRequest): void {
    this.closePhoneLeave();
    void this.openRosterDialog(target);
  }

  // ── D 主段：今日課表（M2）───────────────────────────────────────────────
  protected rowState(s: EventSessionSummary): RowState {
    return rowState(s, this.now());
  }
  protected rowLabel(s: EventSessionSummary): string {
    const state = this.rowState(s);
    return state === 'done'
      ? `已點名 · 到 ${s.presentCount}／${s.enrolledCount}${s.absentCount > 0 ? ` · 缺 ${s.absentCount}` : ''}`
      : ROW_LABEL[state];
  }
  protected rowTone(s: EventSessionSummary): StatusTone {
    return STATUS_TONE[this.rowState(s)];
  }
  protected subline = sessionSubline;
  protected readonly scheduleNowIndex = computed(() =>
    nowLineIndex(
      (this.sessions() ?? []).map((s) => s.startTime),
      this.nowMinutes(),
    ),
  );

  /** 正在補建事件的那一列（「開啟中…」）與失敗的列 */
  protected readonly openingSession = signal<string | null>(null);
  protected readonly openFailed = signal<string | null>(null);

  protected canOpenRow(s: EventSessionSummary): boolean {
    return this.canOperate() && s.status !== 'cancelled';
  }

  protected openAttendance(session: EventSessionSummary): void {
    if (!this.canOpenRow(session) || this.openingSession() !== null) return;
    this.openFailed.set(null);
    if (session.eventId) {
      void this.openSessionDialog(session, session.eventId);
      return;
    }
    // workbench 不補建出勤事件：先打一次會補建的讀取，拿到 eventId 再開（T10）
    this.openingSession.set(session.sessionId);
    this.attendanceService
      .sessions({
        dateFrom: this.today(),
        dateTo: this.today(),
        classIds: [session.classId],
        pageSize: 10,
        campusId: this.campusCtx.id() ?? undefined,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.openingSession.set(null);
          const eventId = res.data.find((s) => s.sessionId === session.sessionId)?.eventId;
          if (!eventId) {
            this.openFailed.set(session.sessionId);
            return;
          }
          this.patchSession(session.sessionId, { eventId });
          void this.openSessionDialog(session, eventId);
        },
        error: () => {
          this.openingSession.set(null);
          this.openFailed.set(session.sessionId);
        },
      });
  }

  private openSessionDialog(session: EventSessionSummary, eventId: string): Promise<void> {
    return this.openRosterDialog(
      {
        eventId,
        className: session.className,
        eventDate: session.eventDate,
        startTime: session.startTime,
        endTime: session.endTime,
      },
      (takenAt) => {
        this.patchSession(session.sessionId, { takenAt });
        this.untakenRefresh.update((n) => n + 1);
      },
    );
  }

  private patchSession(sessionId: string, patch: Partial<EventSessionSummary>): void {
    this.patchBoard((b) => ({
      ...b,
      sessions: b.sessions.map((s) => (s.sessionId === sessionId ? { ...s, ...patch } : s)),
    }));
  }

  /** 點名對話框（共用 `attendance-roster-panel`）。`DialogService` 動態 import，不拉進首頁 chunk */
  protected async openRosterDialog(
    target: PhoneLeaveRosterRequest,
    onTaken?: (takenAt: string) => void,
  ): Promise<void> {
    const [{ DialogService }, { AttendanceRosterPanelComponent }] = await Promise.all([
      import('primeng/dynamicdialog'),
      import('@shared/components/attendance-roster-panel/attendance-roster-panel.component'),
    ]);
    if (this.destroyed) return;
    const injector = createEnvironmentInjector([DialogService], this.envInjector);
    this.destroyRef.onDestroy(() => injector.destroy());
    const ref = injector.get(DialogService).open(AttendanceRosterPanelComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      closable: false,
      breakpoints: { '640px': '92%' },
      data: {
        eventId: target.eventId,
        className: target.className,
        eventDate: target.eventDate,
        timeRange:
          target.startTime && target.endTime ? `${target.startTime}–${target.endTime}` : undefined,
        canMakeUp: true,
      },
      styleClass: 'session-dialog',
    });
    ref?.onClose.subscribe((result?: { takenAt: string }) => {
      if (result) onTaken?.(result.takenAt);
    });
    this.destroyRef.onDestroy(() => ref?.destroy());
  }

  // ── D-D5 停課、D-D6 沒排課 ───────────────────────────────────────────────
  protected readonly cancelledRows = computed(() => {
    if (!this.allCancelled()) return [];
    const changes = this.changes();
    return (this.sessions() ?? []).map((s) => {
      // #2759：這堂的停課那一列帶家長通知數；還沒寫回就不寫（不得寫「已通知家長」）
      const change = Array.isArray(changes)
        ? changes.find((e) => e.sessionId === s.sessionId && e.changeType === 'cancellation')
        : undefined;
      return {
        session: s,
        reason: Array.isArray(changes) ? cancelReason(changes, s.sessionId) : null,
        changeId: change?.id ?? null,
        notice: change ? noticeText([change]) : null,
      };
    });
  });

  /** 重發家長通知要做異動的權限（同 API mount，#2759） */
  protected readonly canRetryNotice = computed(() => this.auth.hasPermission('manage_courses'));
  protected readonly retryingNoticeId = signal<string | null>(null);

  /** #2759：重發後就地換掉那一列的數字與錯誤（不重抓整塊，停課原因不閃） */
  protected retryNotice(changeId: string): void {
    this.retryingNoticeId.set(changeId);
    this.sessionsService
      .retryChangeNotice(changeId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          this.retryingNoticeId.set(null);
          this.changes.update((list) =>
            Array.isArray(list)
              ? list.map((e) => (e.id === changeId ? { ...e, ...data } : e))
              : list,
          );
        },
        error: () => this.retryingNoticeId.set(null),
      });
  }

  protected readonly nextSessionText = computed(() => {
    const next = this.nextSession();
    if (next === null || next === FAILED) return null;
    if (next === 'none') return 'none';
    return `下一堂 ${monthDayWeek(next.eventDate)} ${next.startTime?.slice(0, 5) ?? ''} ${next.className}。`;
  });

  // ── C 待處理 ──────────────────────────────────────────────────────────────
  /**
   * 清單只收隨堂點名的課。分校現在是刷卡時，有沒點的（切換前留下的）或讀不到才畫，
   * 沒有就不提（#3493）
   */
  private readonly untakenVisible = computed(() => {
    if (this.mode() === 'per_session') return true;
    const count = this.untakenCount();
    return this.mode() === 'daily_checkin' && (count === FAILED || (count ?? 0) > 0);
  });

  protected readonly todoRows = computed<TodoRow[]>(() => {
    const rows: TodoRow[] = [];
    const wb = this.workbench();
    // 整間分校那天沒有人刷卡（#3281）：一校一天一列，去課表把那天的出勤補上
    for (const d of wb && wb !== FAILED ? wb.noCardDays : []) {
      rows.push({
        key: 'noCards',
        id: `noCards-${d.date}-${d.campusId}`,
        bare: true,
        label: `${monthDayWeek(d.date)} 沒有刷卡資料`,
        sub: d.campusName,
        unit: '',
        value: 1,
        action: '去補登',
        routerLink: RoutesCatalog.ADMIN_ATTENDANCE.absolutePath,
        queryParams: { dateFrom: d.date, dateTo: d.date },
      });
    }
    if (this.untakenVisible()) {
      const q = pendingAttendanceQuery(this.today(), UNTAKEN_LOOKBACK_DAYS);
      rows.push({
        key: 'untaken',
        label: '未點名的課',
        unit: '堂',
        value: this.untakenCount(),
        sub: '今天和前 7 天',
        action: '去點名',
        routerLink: RoutesCatalog.ADMIN_ATTENDANCE.absolutePath,
        queryParams: {
          dateFrom: q.dateFrom,
          dateTo: q.dateTo,
          attendanceTaken: String(q.attendanceTaken),
          endedOnly: String(q.endedOnly),
          statuses: q.statuses.join(','),
        },
      });
    }
    if (this.canSeeFinance()) {
      // 開帳入口搬家④：待開單一期一列（#3073：期名當標題、狀態當副行，動作「去開帳單」）；開帳單在帳務頁。
      // 讀不到照舊畫「沒有讀到「待開單」」那列（不能當成沒有）；讀取中佔位、沒有就不畫
      const unbilled = this.unbilled();
      const toPayments = RoutesCatalog.ADMIN_PAYMENTS.absolutePath;
      if (Array.isArray(unbilled) && unbilled.length > 0) {
        for (const p of unbilled) {
          rows.push({
            key: 'unbilled',
            id: `unbilled-${p.periodId}`,
            bare: true,
            label: p.name,
            sub: periodRunSub(p),
            unit: '',
            value: 1,
            action: '去開帳單',
            routerLink: toPayments,
            queryParams: { billingRun: 'period', periodId: p.periodId },
          });
        }
      } else {
        rows.push({
          key: 'unbilled',
          bare: unbilled !== FAILED,
          label: '待開單',
          unit: '',
          value: unbilled === null || unbilled === FAILED ? unbilled : 0,
          action: '去開帳單',
          routerLink: toPayments,
        });
      }
      // 開帳入口搬家③：同帳務頁待辦一行（同一支預覽、同一個判斷）
      const monthRun = this.monthRun();
      rows.push({
        key: 'monthRun',
        bare: true,
        label: monthRun ? `${Number(monthRun.slice(5, 7))} 月` : '',
        sub: monthRun ? '已進入繳費期間，還有帳單沒開' : undefined,
        unit: '',
        value: monthRun === null || monthRun === FAILED ? monthRun : monthRun ? 1 : 0,
        action: '去開帳單',
        routerLink: RoutesCatalog.ADMIN_PAYMENTS.absolutePath,
        queryParams: monthRun ? { billingRun: 'month', month: monthRun } : undefined,
      });
      const overdue = this.overdue();
      rows.push({
        key: 'overdue',
        label: '逾期帳單',
        unit: '張',
        value: overdue === null || overdue === FAILED ? overdue : overdue.count,
        sub:
          overdue && overdue !== FAILED
            ? `逾期 NT$ ${overdue.amount.toLocaleString('en-US')}`
            : undefined,
        action: '去看帳單',
        routerLink: RoutesCatalog.ADMIN_PAYMENTS.absolutePath,
        queryParams: { due: 'overdue' },
      });
    }
    return rows;
  });
  /** 畫成一列的：不是 0 的（讀取中也畫；讀不到也畫，bare 列除外） */
  protected readonly todoListed = computed(() =>
    this.todoRows().filter((r) => r.value !== 0 && !(r.bare && r.value === FAILED)),
  );
  /**
   * 手機收成一塊（#3670）：讀不到的列在上面、不收；其餘 0 項一行灰字、1 項直接連過去、2 項以上收成一行。
   * 逾期、未點名排前面（收著時後面的字可能放不下）。還有沒回來的就先留一行的高度
   */
  protected readonly phoneTodo = computed(() => {
    const rows = this.todoListed();
    const rank = (r: TodoRow) => (r.key === 'overdue' ? 0 : r.key === 'untaken' ? 1 : 2);
    const ready = rows
      .filter((r) => r.value !== null && r.value !== FAILED)
      .sort((a, b) => rank(a) - rank(b));
    return {
      failed: rows.filter((r) => r.value === FAILED),
      pending: rows.some((r) => r.value === null),
      ready,
      line: ready.map(todoShort).join('、'),
    };
  });
  protected readonly todoFull = todoFull;
  private readonly todoOpenedOn = signal(readStored(TODO_OPEN_KEY));
  protected readonly todoOpen = computed(() => this.todoOpenedOn() === this.today());
  protected toggleTodo(): void {
    this.todoOpenedOn.set(this.todoOpen() ? null : this.today());
    writeStored(TODO_OPEN_KEY, this.todoOpenedOn());
  }
  /** 桌機版面（跟 Tailwind `wide:` 同一條線）；沒有 matchMedia 的環境（測試）當桌機 */
  protected readonly isWide = signal(globalThis.matchMedia?.(WIDE_QUERY).matches ?? true);
  /** 灰帶「依設定：…」手機上點開才看得到（#3154）；點開＝「依設定 ⌄」原地換成完整那句 */
  protected readonly settingOpen = signal(false);
  private readonly settingSource = viewChild('settingSource', { read: ElementRef });
  protected openSetting(): void {
    this.settingOpen.set(true);
    afterNextRender(
      () => (this.settingSource()?.nativeElement as HTMLElement | undefined)?.focus(),
      {
        injector: this.injector,
      },
    );
  }
  protected readonly todoTail = computed(() => todoTail(this.todoRows()));
  protected readonly todoCleared = computed(() => todoCleared(this.todoRows()));

  protected retryTodo(key: TodoKey): void {
    ({
      noCards: this.workbenchRefresh,
      untaken: this.untakenRefresh,
      unbilled: this.unbilledRefresh,
      monthRun: this.monthRunRefresh,
      overdue: this.overdueRefresh,
    })[key].update((n) => n + 1);
  }

  // ── E 摺疊列 ─────────────────────────────────────────────────────────────
  protected readonly leavesFailed = computed(() => this.leaves() === FAILED);
  protected readonly leaveList = computed(() => {
    const l = this.leaves();
    return l === null || l === FAILED ? null : l.data;
  });
  protected readonly leaveSummaryText = computed(() => {
    const l = this.leaves();
    if (l === FAILED) return '沒有讀到';
    if (l === null) return null;
    return leaveSummary(
      l.data.map((x) => x.studentName),
      l.total,
    );
  });
  /**
   * E2 標「今天沒有課」：今天 0 堂＝不分模式都標（R5-9）；有課時只有 M1 判得出誰不在名冊上（D10）
   */
  protected noClassToday(studentId: string): boolean {
    if (this.noSessions()) return true;
    return this.isDaily() && !this.board()?.expected.some((s) => s.studentId === studentId);
  }
  protected leaveSource(leave: LeaveRequest): string {
    return leave.submittedByRole === 'parent' ? '家長 app' : '櫃台';
  }

  protected readonly changesFailed = computed(() => this.changes() === FAILED);
  protected readonly changeList = computed(() => {
    const c = this.changes();
    return Array.isArray(c) ? c : null;
  });
  protected readonly changesSummaryText = computed(() => {
    if (this.changes() === FAILED) return '沒有讀到';
    const rows = this.changeTypeRows();
    return rows ? changeSummary(rows) : null;
  });
  /** E3：讀到 ≥1 則、或讀不到才畫；讀取中不畫 */
  protected readonly showChanges = computed(
    () => this.changesFailed() || (this.changeList()?.length ?? 0) > 0,
  );

  // ── 手機（#3670）：沒到的名單直接列，名冊、請假、異動是入口，點開成面板；桌機不走這裡 ──────
  /** 讀不到今天的課時，照上一次讀到的模式畫（數字「－」）；換分校清掉 */
  private readonly knownMode = signal<string | null>(null);
  protected readonly notYetCount = computed(
    () => this.rosterPeople().filter((p) => p.state === 'not_yet').length,
  );
  protected readonly missingGroups = computed(() => sessionGroups(this.missingRows()));
  protected readonly absentGroups = computed(() => sessionGroups(this.absentRows()));
  protected readonly rosterLead = computed(() => {
    const { expected } = this.rosterCounts();
    return `該到 ${expected} 位，請假 ${this.rosterPeople().length - expected} 位`;
  });
  protected readonly phoneRosterLine = computed(() => {
    const line = this.rosterLine();
    if (!line) return null;
    const n = this.notYetCount();
    return {
      // 跟上面那行「沒到的 N 位」用同一個詞
      title: line.title.replace('現在沒有該到沒到的人', '現在沒有人沒到'),
      sub: n > 0 ? `另外 ${n} 位的課還沒開始，開始後還沒掃碼的會出現在這裡` : line.sub,
    };
  });
  protected readonly emptyRosterText = computed(() =>
    this.rosterPeople().length === 0 ? '今天沒有該到的學生' : '名單上的學生今天都請假了',
  );

  /** 要打給家長的人：日到班＝還沒處理的該到沒到，隨堂點名＝還沒聯絡的點名缺席 */
  private readonly toCallIds = computed(() =>
    this.isDaily()
      ? this.missingRows()
          .filter((r) => r.done === null)
          .map((r) => r.student.studentId)
      : this.absentRows()
          .filter((r) => r.contactedAt === null)
          .map((r) => r.student.studentId),
  );
  /** 看過的人：名單沒被面板蓋住時跟著更新；`null`＝這間分校還沒讀到第一次（第一次不算「剛多」） */
  private readonly seenIds = signal<ReadonlySet<string> | null>(null);

  /** 看面板時多出來、要打電話的人數 */
  protected readonly newCount = computed(() => {
    const seen = this.seenIds();
    return seen ? this.toCallIds().filter((id) => !seen.has(id)).length : 0;
  });
  /** 手機直接列在頁面上的那一塊；`null`＝今天沒課、整天停課、第一次就讀不到或還在讀（照桌機那套畫） */
  protected readonly phoneMain = computed<'missing' | 'schedule' | null>(() => {
    if (this.isWide() || this.allCancelled() || this.noSessions()) return null;
    const mode = this.workbenchFailed() ? this.knownMode() : this.mode();
    return mode === null ? null : mode === 'daily_checkin' ? 'missing' : 'schedule';
  });
  protected readonly untakenLine = computed(() => {
    const n = (this.sessions() ?? []).filter((s) => this.rowState(s) === 'overdue').length;
    return n > 0 ? `今天 ${n} 堂沒點名` : null;
  });
  protected readonly phoneEntries = computed<PhoneEntry[]>(() => {
    const main = this.phoneMain();
    if (main === null) return [];
    const leaves = this.leaves();
    const changes = this.changes();
    const roster: PhoneEntry = {
      key: 'roster',
      label: '名冊',
      unit: '位',
      count: this.workbenchFailed() ? FAILED : this.rosterPeople().length,
    };
    return [
      ...(main === 'missing' ? [roster] : []),
      {
        key: 'leaves',
        label: '請假',
        unit: '筆',
        count: leaves === null || leaves === FAILED ? leaves : leaves.total,
      },
      {
        key: 'changes',
        label: '異動',
        unit: '堂',
        count:
          changes === null || changes === FAILED
            ? changes
            : Object.values(this.changeTypeRows() ?? {}).reduce((sum, n) => sum + n, 0),
      },
    ];
  });

  /**
   * 開著的面板在網址上（`?panel=roster`，#3670）：手機返回鍵＝拿掉它＝關面板；從名冊點學生離開再返回，
   * 網址還在、面板就還開著。✕、Esc、返回鍵走同一條路（{@link closePanel}）
   */
  readonly panel = input<string>();
  protected readonly panelKey = computed(
    () => this.phoneEntries().find((e) => e.key === this.panel())?.key ?? null,
  );
  /** 面板裡畫哪一份：退場滑完才清，不然滑到一半就空了 */
  protected readonly shownPanel = signal<PhonePanelKey | null>(null);
  protected readonly panelTitle = computed(() => {
    const e = this.phoneEntries().find((x) => x.key === this.shownPanel());
    if (!e) return '';
    return typeof e.count === 'number' ? `${e.label} ${e.count} ${e.unit}` : e.label;
  });
  private readonly panelDialog = viewChild.required<ElementRef<HTMLDialogElement>>('panelDialog');
  private readonly phoneList = viewChild<ElementRef<HTMLElement>>('phoneList');
  /** 接回常駐頁時加一：原生 dialog 離開文件就不在最上層了，要重開一次 */
  private readonly reattached = signal(0);
  private panelTop = 0;
  private pageTop = 0;
  private panelClosing = false;
  /** 接回常駐頁、正在重開：這時的 close 事件是自己關的，不算使用者關掉 */
  private reopening = false;
  private backToList = false;

  /** 名冊正在確認「取消到班」時停在按下去那一刻：自動更新不能把那一列拿走、換成別人（#3670） */
  protected readonly rosterShown = linkedSignal<
    { chapters: ReturnType<DashboardComponent['rosterChapters']>; hold: boolean },
    ReturnType<DashboardComponent['rosterChapters']>
  >({
    source: () => ({ chapters: this.rosterChapters(), hold: this.confirmingArrival() !== null }),
    computation: ({ chapters, hold }, prev) => (hold && prev ? prev.value : chapters),
  });
  protected readonly rosterFailed = computed(
    () => this.workbenchFailed() && this.confirmingArrival() === null,
  );

  protected openPanel(key: PhonePanelKey): void {
    this.panelTop = 0;
    this.pageTop = this.scroller()?.scrollTop ?? 0;
    void this.router.navigate([], {
      queryParams: { panel: key },
      queryParamsHandling: 'merge',
      state: { [PANEL_PUSHED]: true },
    });
  }

  /** 連按不會多退：網址還沒變之前再叫都不算 */
  protected closePanel({ toList = false } = {}): void {
    if (this.panel() === undefined || this.panelClosing || !this.tabActive) return;
    this.panelClosing = true;
    this.backToList = toList;
    const state = this.location.getState() as Record<string, unknown> | null;
    if (state?.[PANEL_PUSHED]) this.location.back();
    else {
      void this.router.navigate([], {
        queryParams: { panel: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    }
  }

  protected onPanelScroll(event: Event): void {
    this.panelTop = (event.target as HTMLElement).scrollTop;
  }

  private scroller(): HTMLElement | null {
    return this.panelDialog().nativeElement.closest('main');
  }

  private showPanel(key: PhonePanelKey): void {
    const d = this.panelDialog().nativeElement;
    this.shownPanel.set(key);
    if (cancelLeave(d) || d.open) return;
    d.showModal?.();
    enterOverlay(d);
    const top = this.panelTop;
    afterNextRender(() => (d.scrollTop = top), { injector: this.injector });
  }

  private dropPanel(): void {
    this.shownPanel.set(null);
    this.confirmingArrival.set(null);
    this.panelTop = 0;
  }

  /** dialog 真的關了（退場滑完）：清內容，儀表板停回原本捲到的地方，焦點回剛才點的入口 */
  protected panelClosed(): void {
    // 接回常駐頁時自己關掉再重開：事件早到（還沒重開）或晚到（已經重開）都不算關
    if (this.reopening || this.panelDialog().nativeElement.open) return;
    const key = this.shownPanel();
    if (key === null) return;
    // 瀏覽器自己關的（連按兩次 Esc 攔不住）：網址還帶著，補拿掉
    if (this.panelKey() !== null) this.closePanel();
    this.dropPanel();
    const main = this.scroller();
    if (main) main.scrollTop = this.pageTop;
    if (this.backToList) this.phoneList()?.nativeElement.scrollIntoView?.({ block: 'start' });
    this.backToList = false;
    main?.querySelector<HTMLElement>(`[data-panel="${key}"]`)?.focus({ preventScroll: true });
  }

  // ── 取數 ─────────────────────────────────────────────────────────────────
  private readonly workbenchRefresh = signal(0);
  private readonly untakenRefresh = signal(0);
  private readonly unbilledRefresh = signal(0);
  private readonly overdueRefresh = signal(0);
  private readonly monthRunRefresh = signal(0);
  private readonly leavesRefresh = signal(0);
  private readonly changesRefresh = signal(0);
  /** 分頁回到前景超過 5 分鐘：整頁重讀、不清畫面 */
  private readonly pageRefresh = signal(0);
  /** 底部列分頁常駐（#3192）：被收進快取時 false——自動重讀、回前景重讀都不跑 */
  private tabActive = true;
  private readonly campus: CampusUse;
  private lastLoadedAt = Date.now();
  /** 自動刷新＋手動重整（下拉、標題列鈕、「資料舊了」重試） */
  protected readonly live: LiveRefresh;

  /** 今天已經上完的堂數：跨過結束時間就重打 C1（跟著分鐘拍，每分鐘最多一次） */
  private readonly endedCount = computed(
    () =>
      this.arrivedSessions().filter((s) =>
        hasSessionEnded(
          { date: s.eventDate, startTime: s.startTime, endTime: s.endTime },
          this.now(),
        ),
      ).length,
  );

  protected retryWorkbench(): void {
    this.workbenchRefresh.update((n) => n + 1);
  }
  protected retryChanges(): void {
    this.changesRefresh.update((n) => n + 1);
  }
  protected retryLeaves(): void {
    this.leavesRefresh.update((n) => n + 1);
  }

  /**
   * 核心＝色面那句（workbench）＋待處理的帳務兩列；等齊再一次畫，超過 400ms 先畫已到的。
   * 「未點名」那列要等 workbench 說是哪個模式才查：workbench 回來的當下（`arrivedMode`，不等閘）才追加進閘，
   * 這樣待處理清單不會晚插一列。
   * 請假、下一堂是非核心：晚到，但落在固定高度的占位裡（異動區塊在最底、有資料才出現，不擠開誰）。
   */
  private readonly gate = new CoreGate(
    new Set(['workbench', ...(this.canSeeFinance() ? ['unbilled', 'monthRun', 'overdue'] : [])]),
    CORE_WAIT_MS,
    (fn) => this.viewTransition(fn),
  );

  constructor() {
    // 名單看得到（桌機、或手機沒開面板）就算看過；第一次讀到的那批也算
    effect(() => {
      const ids = this.toCallIds();
      if (this.board() === null) return;
      const watching = this.isWide() || this.panelKey() === null;
      if (watching || untracked(this.seenIds) === null) this.seenIds.set(new Set(ids));
    });
    // 換分校、隔天、換了點名方式：面板裡已經是另一份東西，關掉
    let scope: readonly (string | null)[] = [];
    effect(() => {
      const next = [this.campus.id(), this.today(), this.knownMode()];
      const changed = next.some((v, i) => v !== null && (scope[i] ?? v) !== v);
      scope = next.map((v, i) => v ?? scope[i] ?? null);
      if (changed) untracked(() => this.closePanel());
    });
    // 網址上的面板這裡沒有（打錯、桌機、隨堂點名沒有名冊、今天沒課）：當作沒有，拿掉參數。還在讀就等
    effect(() => {
      const wanted = this.panel();
      if (wanted === undefined) this.panelClosing = false;
      else if ((this.isWide() || this.workbench() !== null) && this.panelKey() === null)
        untracked(() => this.closePanel());
    });
    effect(() => {
      const key = this.panelKey();
      this.reattached();
      untracked(() => {
        const reopening = this.reopening;
        this.reopening = false;
        if (key) this.showPanel(key);
        // 回來時網址已經沒有面板（按底部列回來）：直接收掉，不用滑出去給人看
        else if (reopening) this.dropPanel();
        else leaveOverlay(this.panelDialog().nativeElement);
      });
    });
    const mq = globalThis.matchMedia?.(WIDE_QUERY);
    if (mq) {
      const onChange = () => this.isWide.set(mq.matches);
      mq.addEventListener('change', onChange);
      this.destroyRef.onDestroy(() => mq.removeEventListener('change', onChange));
    }
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      this.gate.destroy();
    });
    if (this.orgSettings.status() === 'unloaded') this.orgSettings.load();
    this.campus = this.campusCtx.use();

    const onVisible = () => {
      if (!this.tabActive || document.visibilityState !== 'visible') return;
      if (Date.now() - this.lastLoadedAt < 5 * 60_000) return;
      this.pageRefresh.update((n) => n + 1);
    };
    document.addEventListener('visibilitychange', onVisible);
    this.destroyRef.onDestroy(() => document.removeEventListener('visibilitychange', onVisible));
    // 開著每 30 秒安靜重讀（bind 不清回骨架；沒變的回應由 etag.interceptor 回同一份 body）
    this.live = liveRefresh(
      LIVE_REFRESH_STAFF_MS,
      () => this.pageRefresh.update((n) => n + 1),
      () => !this.tabActive,
    );

    this.bind(
      () => {
        this.workbench.set(null);
        this.arrivedMode.set(null);
        this.arrivedSessions.set([]);
        this.knownMode.set(null);
        this.seenIds.set(null);
      },
      (campusId, date) => this.workbenchService.today({ date, campusId }),
      (res) => {
        this.workbench.set(res);
        if (res !== FAILED) this.knownMode.set(res.mode);
      },
      this.workbenchRefresh,
      undefined,
      'workbench',
      (res) => {
        const mode = res === FAILED ? null : res.mode;
        // 先 require 再交進閘：未點名那列串在 workbench 之後，也要等它一起畫
        if (mode !== null) this.gate.require('untaken');
        this.arrivedMode.set(mode);
        this.arrivedSessions.set(res === FAILED ? [] : res.sessions);
      },
    );

    this.bind(
      () => this.untakenCount.set(null),
      (campusId, date) =>
        this.attendanceService.sessions({
          ...pendingAttendanceQuery(date, UNTAKEN_LOOKBACK_DAYS),
          pageSize: 1,
          campusId,
        }),
      (res) => this.untakenCount.set(res === FAILED ? FAILED : res.meta.total),
      computed(() => this.untakenRefresh() + this.endedCount() * 1e6),
      computed(() => this.arrivedMode() !== null),
      'untaken',
    );

    if (this.canSeeFinance()) {
      this.bind(
        () => this.unbilled.set(null),
        (campusId) => this.billingPeriodsService.upcomingUnbilled({ campusId }),
        (res) => this.unbilled.set(res === FAILED ? FAILED : res.data),
        this.unbilledRefresh,
        undefined,
        'unbilled',
      );
      // 跟頂欄分校走（儀表板其他數字都是；計畫席 12-07 裁定）
      this.bind(
        () => this.monthRun.set(null),
        (campusId, date) =>
          this.billingRunsService.preview({ periodMonth: date.slice(0, 7) }, campusId),
        (res) =>
          this.monthRun.set(
            res === FAILED
              ? FAILED
              : res.invoicesAlreadyOpened === 0 && res.students > 0
                ? this.today().slice(0, 7)
                : '',
          ),
        this.monthRunRefresh,
        undefined,
        'monthRun',
      );
      this.bind(
        () => this.overdue.set(null),
        (campusId) => this.invoicesService.summary({ campusId }),
        (res) =>
          this.overdue.set(
            res === FAILED ? FAILED : { count: res.overdue.count, amount: res.overdue.outstanding },
          ),
        this.overdueRefresh,
        undefined,
        'overdue',
      );
    }

    this.bind(
      () => this.leaves.set(null),
      (campusId, date) => this.leaveService.list({ coverDate: date, pageSize: 100, campusId }),
      (res) => this.leaves.set(res === FAILED ? FAILED : { data: res.data, total: res.meta.total }),
      this.leavesRefresh,
    );

    this.bind(
      () => {
        this.changes.set(null);
        this.changeTypeRows.set(null);
      },
      (campusId, date) =>
        this.sessionsService.listChanges({ from: date, to: date, campusId, pageSize: 20 }),
      (res) => {
        this.changes.set(res === FAILED ? FAILED : res.data);
        this.changeTypeRows.set(res === FAILED ? null : res.meta.typeRows);
      },
      this.changesRefresh,
    );

    this.bind(
      () => this.nextSession.set(null),
      (campusId, date) =>
        this.attendanceService.sessions({
          ...nextSessionWindow(date),
          statuses: ['scheduled'],
          pageSize: 1,
          campusId,
        }),
      (res) => this.nextSession.set(res === FAILED ? FAILED : (res.data[0] ?? 'none')),
      undefined,
      this.noSessions,
    );
  }

  /**
   * 一支來源：頂欄分校、今天、`refresh` 一變就查；**換分校才清回 `null`**（重讀不閃骨架）。
   * 分校清單還沒到時不發（M3）；`enabled` 為 false 時不發（C1 等模式、下一堂等 0 堂）。
   * `switchMap` 讓先送出的慢回應不蓋掉後送出的。
   */
  private bind<T>(
    reset: () => void,
    load: (campusId: string | undefined, date: string) => Observable<T>,
    apply: (res: T | typeof FAILED) => void,
    refresh?: Signal<number>,
    enabled?: Signal<boolean>,
    /** 核心請求：結果交給 `CoreGate`，等齊才一起畫 */
    gateKey?: string,
    /** 回來的當下（不等閘）先看一眼 */
    onArrive?: (res: T | typeof FAILED) => void,
  ): void {
    const query = computed(() => ({
      // 讀 campus.id 不讀 campusCtx.id：常駐離開期間停在原值，不在背後清掉重讀（#3196）
      campusId: this.campus.id(),
      ready: this.campus.id() !== null || this.refData.campuses().length > 0,
      date: this.today(),
      n: (refresh?.() ?? 0) + this.pageRefresh(),
      on: enabled?.() ?? true,
    }));
    let seen: string | null | undefined;
    toObservable(query)
      .pipe(
        filter((q) => q.ready),
        tap(({ campusId }) => {
          if (campusId !== seen) {
            seen = campusId;
            reset();
            if (gateKey) this.gate.begin(campusId);
          }
        }),
        switchMap(({ campusId, date, on }) => {
          if (!on) return EMPTY;
          this.lastLoadedAt = Date.now();
          return load(campusId ?? undefined, date).pipe(
            this.live.track,
            catchError(() => of(FAILED)),
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res) => {
        onArrive?.(res as T | typeof FAILED);
        const run = () => apply(res as T | typeof FAILED);
        if (gateKey) this.gate.deliver(gateKey, run);
        else run();
      });
  }

  /** 底部列分頁常駐（#3192）：離開時停自動重讀、放掉分校計數 */
  onTabPause(): void {
    this.tabActive = false;
    this.campus.pause();
  }

  /** 回來：整頁安靜重讀（同自動刷新那條，不清回骨架） */
  onTabResume(): void {
    this.tabActive = true;
    this.campus.resume();
    const d = this.panelDialog().nativeElement;
    if (d.open) {
      this.reopening = true;
      d.close();
    }
    this.reattached.update((n) => n + 1);
    this.pageRefresh.update((n) => n + 1);
  }
}
