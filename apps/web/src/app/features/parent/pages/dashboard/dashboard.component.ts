import { DecimalPipe, NgTemplateOutlet } from '@angular/common';
import {
  Component,
  DestroyRef,
  ElementRef,
  OnInit,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { MessageService } from 'primeng/api';
import { catchError, forkJoin, map, of, type Observable } from 'rxjs';

import { ChildScopeService } from '@core/child-scope.service';
import { FamilyDueService, type TodayArrival } from '@core/family-due.service';
import { LiveRefreshButtonComponent } from '@shared/components/live-refresh-button/live-refresh-button.component';
import { LiveRefreshControlsComponent } from '@shared/components/live-refresh-controls/live-refresh-controls.component';
import { PullToRefreshDirective } from '@shared/directives/pull-to-refresh.directive';
import type { TabLifecycle } from '@core/tab-reuse.strategy';
import { LIVE_REFRESH_PARENT_MS, liveRefresh, type LiveRefresh } from '@core/live-refresh';
import {
  ParentApplicationsService,
  type ParentCatalogClass,
} from '@core/parent-applications.service';
import { ParentAttendanceService } from '@core/parent-attendance.service';
import { ParentBillingService, type ParentInvoiceListResponse } from '@core/parent-billing.service';
import { ParentGradesService, type ParentScoreRecord } from '@core/parent-grades.service';
import {
  ParentSessionsService,
  type ParentClassLog,
  type ParentContactBookEntry,
  type ParentSession,
} from '@core/parent-sessions.service';
import { RouteObj } from '@core/smart-enums/routes-catalog';
import { GRADE_LEVEL_LABELS, type GradeLevel } from '@core/students.service';
import {
  SystemClockService,
  addDaysToDateString,
  taipeiDateString,
} from '@core/system-clock.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { HeightFollowDirective } from '@shared/directives/height-follow.directive';
import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import { BackdropCloseDirective } from '../../../../shared/directives/backdrop-close.directive';
import { ChildScopeGateComponent } from '../../shared/child-scope-gate/child-scope-gate.component';
import { ChildSwitcherComponent } from '../../shared/child-switcher/child-switcher.component';
import { changeLabels, changeText, sessionPhase, taipeiMinutes } from '../schedule/schedule.util';
import {
  type ExamRow,
  type LogCard,
  type Tag,
  bookTag,
  canAskLeave,
  dayLabel,
  examRows,
  feeUnit,
  latestLogs,
  leaveQuery,
  lessonCount,
  monthDay,
  payStrip,
  recommendations,
  shownSessions,
  siblingBill,
  siblingToday,
  slotsLabel,
  todayStatus,
  weekdayChar,
} from './dashboard.util';
import { PushPromptComponent } from './push-prompt/push-prompt.component';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';

type Detail =
  | { kind: 'session'; session: ParentSession }
  | { kind: 'card'; card: LogCard }
  | { kind: 'class'; cls: ParentCatalogClass };

/** 每一支各自失敗：讀不到的那一節說讀不到，其他節照常（`null`＝讀不到） */
interface Loaded {
  sessions: ParentSession[] | null;
  arrival: TodayArrival | null;
  billing: ParentInvoiceListResponse['meta'] | null;
  scores: ParentScoreRecord[] | null;
  logs: ParentClassLog[] | null;
  book: ParentContactBookEntry[] | null;
  catalog: ParentCatalogClass[] | null;
}
type Source = keyof Loaded;

/** 回到分頁時，離上次讀資料超過這麼久就重讀（規格 ③A「時間會走」） */
const STALE_MS = 5 * 60_000;

/**
 * 家長首頁（規格 `kb/wiki/specs/parent/dashboard.md`，2026-12-03 重做）：
 * 色面（孩子今天的結論）→ 待繳（含怎麼繳）→ 其他孩子 → 今天／接下來的課 → 推播提示 → 聯絡簿 → 考試與成績 → 加選。
 * 狀態判斷全在 `dashboard.util.ts`（純函式）；這裡只管讀資料、時鐘與互動。
 * 稿的「續課預告」條不做：沒有自動開單日，算不出 T-5～T-0 的出現窗口（計畫席 10-22 裁定）。
 */
@Component({
  selector: 'app-dashboard',
  standalone: true,
  imports: [
    LiveRefreshButtonComponent,
    LiveRefreshControlsComponent,
    PullToRefreshDirective,
    BackdropCloseDirective,
    SkeletonComponent,
    DialogFrameComponent,
    DecimalPipe,
    NgTemplateOutlet,
    RouterLink,
    PushPromptComponent,
    LoadFailedComponent,
    PageOpenComponent,
    ChildSwitcherComponent,
    ChildScopeGateComponent,
    HeightFollowDirective,
    TextSwapDirective,
  ],
  templateUrl: './dashboard.component.html',
})
export class DashboardComponent implements OnInit, TabLifecycle {
  readonly page = input.required<RouteObj>();

  private readonly childScope = inject(ChildScopeService);
  private readonly sessionsService = inject(ParentSessionsService);
  private readonly attendanceService = inject(ParentAttendanceService);
  private readonly billingService = inject(ParentBillingService);
  private readonly gradesService = inject(ParentGradesService);
  private readonly applicationsService = inject(ParentApplicationsService);
  private readonly messageService = inject(MessageService);
  private readonly family = inject(FamilyDueService);
  private readonly clock = inject(SystemClockService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  /**
   * 「現在」每分鐘重算（伺服器時間＋經過量，`SystemClockService`）：開著的頁跨過上課時間，結論句要跟著翻。
   * 「今天」「現在幾點」一律台北時區，不用瀏覽器本地時間
   */
  private readonly nowMs = signal(this.clock.nowEpochMs());
  protected readonly today = computed(() => taipeiDateString(this.nowMs()));
  protected readonly nowMin = computed(() => taipeiMinutes(this.nowMs()));
  private loadedAt = 0;
  /** 整頁讀取還沒回 —— 自動刷新跳過這輪 */
  /** 自動刷新＋手動重整（下拉、標題列鈕、「資料舊了」重試） */
  protected readonly live: LiveRefresh;

  protected readonly data = signal<Loaded | null>(null);
  protected readonly detail = signal<Detail | null>(null);
  protected readonly signing = signal(false);
  private readonly detailDialog = viewChild<ElementRef<HTMLDialogElement>>('detailDialog');

  protected readonly childName = computed(() => this.childScope.activeChild()?.name ?? null);
  /** 學生帳號 v1：學生本人看自己的首頁 —— 色面不寫名字、不放錢、不放加選、不能請假 */
  protected readonly isSelf = computed(() => this.childScope.isSelf());
  protected readonly bandName = computed(() => this.childScope.bandName());
  /** 推薦那節的「國三適合」 */
  protected readonly gradeLabel = computed(() => {
    const grade = this.childScope.activeChild()?.grade;
    return grade ? (GRADE_LEVEL_LABELS[grade as GradeLevel] ?? null) : null;
  });

  /** 兩週沒課、目錄**有讀到**而且沒有一班報了名 → 沒報名（A9）；目錄讀不到不判 */
  protected readonly notEnrolled = computed(() => {
    const d = this.data();
    return (
      !!d?.sessions && d.sessions.length === 0 && !!d.catalog && !d.catalog.some((c) => c.enrolled)
    );
  });

  /** ③A 色面；資料還沒回來 → null（只寫名字） */
  protected readonly status = computed(() => {
    const d = this.data();
    if (!d || !this.childName()) return null;
    return todayStatus({
      sessions: d.sessions,
      arrival: d.arrival,
      notEnrolled: this.notEnrolled(),
      today: this.today(),
      nowMin: this.nowMin(),
    });
  });

  /** ③C 待繳條；`'none'`＝沒待繳（C4） */
  protected readonly pay = computed(() => {
    const meta = this.data()?.billing;
    if (!meta) return null;
    return payStrip(meta, this.today()) ?? ('none' as const);
  });
  protected readonly payInfo = computed(() => this.data()?.billing?.paymentInfo ?? []);
  protected readonly payContacts = computed(() => this.data()?.billing?.contacts ?? []);

  /** ③D 其他孩子：照孩子清單順序、跳過目前這個；單一孩子 → 空 */
  protected readonly others = computed(() => {
    if (!this.childScope.canSwitch()) return [];
    const dues = this.family.dues();
    const failed = this.family.failedIds();
    const todays = this.family.todaySessions();
    const arrivals = this.family.arrivals();
    return this.childScope
      .children()
      .filter((k) => k.id !== this.childScope.activeChildId())
      .map((k) => {
        const due = dues.find((d) => d.id === k.id);
        const bill = due
          ? siblingBill(due, this.today())
          : failed.has(k.id)
            ? { text: '帳單沒讀到', overdue: false }
            : null;
        const today = siblingToday(
          todays.has(k.id) ? todays.get(k.id) : undefined,
          arrivals.has(k.id) ? arrivals.get(k.id) : undefined,
          this.today(),
          this.nowMin(),
        );
        return { id: k.id, name: k.name, today, bill };
      });
  });

  protected readonly lessons = computed(() => {
    const sessions = this.data()?.sessions;
    return sessions ? shownSessions(sessions, this.today()) : null;
  });
  /** 「今天的課／接下來的課」：載入中一律中性的「接下來的課」，不沿用上一個孩子的（#1978、#1983） */
  protected readonly lessonsTitle = computed(() =>
    this.lessons()?.today ? '今天的課' : '接下來的課',
  );
  protected readonly lessonsCount = computed(() => {
    const l = this.lessons();
    return l?.today ? lessonCount(l.rows, this.today(), this.nowMin()) : null;
  });

  protected readonly exams = computed(() => {
    const d = this.data();
    return d?.scores && d.sessions
      ? examRows(d.scores, d.sessions, this.today(), this.nowMin())
      : null;
  });
  /** 課與考試兩節都空 → 合成一行安靜摘要（#2621 C-36）；任一節讀失敗不算空 */
  protected readonly quietEmpty = computed(
    () => this.lessons()?.rows.length === 0 && this.exams()?.rows.length === 0,
  );

  /** ③E：兩支各自讀；一支失敗時成功那支照出 */
  protected readonly cards = computed(() => {
    const d = this.data();
    return d ? latestLogs(d.logs ?? [], d.book ?? []) : [];
  });
  protected readonly cardsFailed = computed(() => {
    const d = this.data();
    return !!d && (d.logs === null || d.book === null);
  });
  /** 已報名才留「這兩週老師還沒發聯絡簿」（#2621 C-43） */
  protected readonly enrolled = computed(() => !!this.data()?.catalog?.some((c) => c.enrolled));

  protected readonly recs = computed(() => {
    const catalog = this.data()?.catalog;
    return catalog ? recommendations(catalog) : [];
  });

  protected readonly dayLabel = dayLabel;
  protected readonly monthDay = monthDay;
  protected readonly weekdayChar = weekdayChar;
  protected readonly slotsLabel = slotsLabel;
  protected readonly feeUnit = feeUnit;
  protected readonly bookTag = bookTag;
  protected readonly leaveQuery = leaveQuery;
  protected readonly changeText = changeText;

  constructor() {
    // 換孩子或換日（跨午夜）→ 整頁重讀。同一組不重讀：常駐離開期間孩子被別頁換走又換回，
    // 回來時 effect 會再跑一次（#3195），那次交給 onTabResume 安靜重讀
    effect(() => {
      const childId = this.childScope.activeChildId();
      const today = this.today();
      if (!childId) return;
      const key = `${childId}|${today}`;
      if (key === this.loadedKey) return;
      this.loadedKey = key;
      untracked(() => this.load(childId, today));
    });
    // 多孩子：首頁自己叫全家摘要（原本是 sibling-dues 在叫，#2735 D）
    effect(() => {
      if (this.childScope.children().length < 2) return;
      this.today();
      untracked(() => {
        this.family.resetArrivals();
        this.family.refresh();
      });
    });
    // 其他孩子今天有要上的課 → 打他的到班紀錄（日到班要看打卡；另一條，不在選預設孩子的路徑上）
    effect(() => {
      const todays = this.family.todaySessions();
      const active = this.childScope.activeChildId();
      if (!active) return;
      const ids = [...todays]
        .filter(([id, list]) => id !== active && !!list?.length)
        .map(([id]) => id);
      untracked(() => this.family.loadArrivals(ids));
    });

    const tick = setInterval(() => {
      if (this.tabActive) this.nowMs.set(this.clock.nowEpochMs());
    }, 60_000);
    const onVisible = () => {
      if (!this.tabActive || document.visibilityState !== 'visible') return;
      this.nowMs.set(this.clock.nowEpochMs());
      const childId = this.childScope.activeChildId();
      if (childId && Date.now() - this.loadedAt > STALE_MS) this.load(childId, this.today());
    };
    document.addEventListener('visibilitychange', onVisible);
    // 開著每 60 秒安靜重讀（不清回骨架）
    this.live = liveRefresh(
      LIVE_REFRESH_PARENT_MS,
      () => {
        const childId = this.childScope.activeChildId();
        if (childId) this.load(childId, this.today(), true);
      },
      () => !this.tabActive,
    );
    inject(DestroyRef).onDestroy(() => {
      clearInterval(tick);
      document.removeEventListener('visibilitychange', onVisible);
    });
  }

  ngOnInit(): void {
    this.childScope.load();
  }

  /** 上次整頁載入的「孩子｜日期」：換孩子的 effect 去重、onTabResume 判斷離開期間換了沒 */
  private loadedKey = '';
  /** 底部列分頁常駐（#3195）：被收進快取時 false——自動刷新、分鐘拍、回前景重讀都不接 */
  private tabActive = true;

  onTabPause(): void {
    this.tabActive = false;
  }

  /** 回來：同一個孩子、同一天就安靜重讀；換了交給換孩子的 effect（整頁重讀） */
  onTabResume(): void {
    this.tabActive = true;
    this.nowMs.set(this.clock.nowEpochMs());
    const childId = this.childScope.activeChildId();
    if (childId && `${childId}|${this.today()}` === this.loadedKey) {
      this.load(childId, this.today(), true);
    }
  }

  /** ③D：換成看他，焦點移到色面大字（不留在已經消失的那一列） */
  protected switchTo(id: string): void {
    this.childScope.setActiveChild(id);
    const h1 = this.host.querySelector<HTMLElement>('h1');
    if (!h1) return;
    h1.tabIndex = -1;
    h1.focus();
  }

  protected hhmm(time: string | null): string {
    return time ? time.slice(0, 5) : '';
  }

  /** 詳情對話框的標題與副標（共用殼 app-dialog-frame 收字串，#2290） */
  protected detailHead(d: Detail): { title: string; sub: string } {
    switch (d.kind) {
      case 'session':
        return {
          title: d.session.className ?? '',
          sub: `${dayLabel(d.session.date)}${this.hhmm(d.session.startTime)}–${this.hhmm(d.session.endTime)}`,
        };
      case 'card':
        return d.card.kind === 'log'
          ? { title: `${d.card.log.className ?? ''} 聯絡簿`, sub: dayLabel(d.card.date) }
          : { title: '個人聯絡簿', sub: dayLabel(d.card.date) };
      case 'class':
        return { title: d.cls.className, sub: slotsLabel(d.cls) };
    }
  }

  /** 列右邊的標籤：課務異動、有小考、上課中、已請假、逐堂點名結果 */
  protected sessionTags(s: ParentSession): Tag[] {
    const tags: Tag[] = changeLabels(s).map((label) => ({
      tone: label === '停課' ? 'warn' : 'quiet',
      label,
    }));
    if (s.trial) tags.unshift({ tone: 'quiet', label: '試聽' });
    if (s.examCount > 0) tags.push({ tone: 'quiet', label: '有小考' });
    if (this.phase(s) === 'live') tags.push({ tone: 'live', label: '上課中' });
    const att = s.attendance?.status;
    if (att === 'on_leave') tags.push({ tone: 'quiet', label: '已請假' });
    // 逐堂點名的結果只在逐堂點名分校的堂上出（日到班的 present 是打卡推的，不重講）
    else if (att && !this.isDaily(s))
      tags.push(
        att === 'present' ? { tone: 'quiet', label: '有到' } : { tone: 'warn', label: '沒到' },
      );
    return tags;
  }

  private isDaily(s: ParentSession): boolean {
    const ids = this.data()?.arrival?.dailyCampusIds;
    return !ids || (s.campusId !== null && ids.has(s.campusId));
  }

  /** 詳情對話框的「狀態」：同列上的標籤 */
  protected tagText(s: ParentSession): string {
    return this.sessionTags(s)
      .map((t) => t.label)
      .join('、');
  }

  protected phase(s: ParentSession) {
    return sessionPhase(s, this.today(), this.nowMin());
  }

  protected canAskLeave(s: ParentSession): boolean {
    // 請假是家長的事（擁有者 12-07 Q2）
    return !this.isSelf() && canAskLeave(s, this.today(), this.nowMin());
  }

  /** 「王老師 · 文山」／代課「林老師代課 · 文山」；停課有原因再接原因 */
  protected sessionMeta(s: ParentSession): string {
    const who = s.teacherName
      ? s.isSubstitute
        ? `${s.teacherName} 老師代課`
        : `${s.teacherName} 老師`
      : null;
    const reason =
      this.phase(s) === 'off'
        ? s.changes.find((c) => c.changeType === 'cancellation')?.reason
        : null;
    return [who, s.campusName, reason].filter(Boolean).join(' · ');
  }

  protected tagClass(tag: Tag): string {
    switch (tag.tone) {
      case 'error':
        return 'text-error-700';
      case 'warn':
        return 'bg-warning-50 px-2 text-warning-800 shadow-[inset_0_0_0_1px_var(--warning-200)]';
      case 'ok':
        return 'text-success-600';
      case 'live':
        return 'bg-zinc-900 px-2 text-white';
      default:
        return 'bg-zinc-100 px-2 text-zinc-700';
    }
  }

  protected examLabel(x: ExamRow): string {
    return [
      `${monthDay(x.date)}`,
      x.title,
      x.score !== null ? `${x.score} 分` : null,
      ...x.tags.map((t) => t.label),
    ]
      .filter(Boolean)
      .join('，');
  }

  protected open(detail: Detail): void {
    this.detail.set(detail);
    queueMicrotask(() => this.detailDialog()?.nativeElement.showModal());
  }

  protected closeDetail(): void {
    leaveOverlay(this.detailDialog()?.nativeElement);
  }

  /** ③E：就地簽收（同課表詳情那一支）；成功換成回來的那則（可能是另一位家長先簽了） */
  protected sign(entry: ParentContactBookEntry): void {
    if (this.signing()) return;
    this.signing.set(true);
    this.sessionsService.signContactBook(entry.id).subscribe({
      next: (signed) => {
        this.signing.set(false);
        this.data.update((d) =>
          d?.book ? { ...d, book: d.book.map((e) => (e.id === signed.id ? signed : e)) } : d,
        );
        const d = this.detail();
        if (d?.kind === 'card' && d.card.kind === 'book' && d.card.entry.id === signed.id)
          this.detail.set({ kind: 'card', card: { ...d.card, entry: signed } });
        this.messageService.add({
          severity: 'success',
          summary: `已簽收 ${monthDay(signed.entryDate)} 的聯絡簿`,
        });
      },
      error: () => {
        this.signing.set(false);
        this.messageService.add({ severity: 'error', summary: '沒有簽收成功，可能是連線問題' });
      },
    });
  }

  /** 某一節讀失敗時只重打那一支（C-29） */
  protected retry(...keys: Source[]): void {
    const childId = this.childScope.activeChildId();
    if (!childId) return;
    const all = this.sources(childId, this.today());
    for (const key of keys) {
      (all[key] as () => Observable<unknown>)().subscribe((v) => {
        if (this.childScope.activeChildId() !== childId) return; // 換孩子很快時，舊回應不蓋新的
        this.data.update((d) => (d ? { ...d, [key]: v } : d));
      });
    }
  }

  /** 每一支的來源（規格 ④），惰性：重試只叫那一支；失敗一律回 null，不拋 */
  private sources(childId: string, today: string): { [K in Source]: () => Observable<Loaded[K]> } {
    const safe =
      <T>(source: () => Observable<T>) =>
      () =>
        source().pipe(
          this.live.track,
          catchError(() => of(null)),
        );
    const from14 = addDaysToDateString(today, -14);
    return {
      sessions: safe(() =>
        this.sessionsService
          .list(childId, today, addDaysToDateString(today, 14))
          .pipe(map((r) => r.data)),
      ),
      // 到班時間只讀這支（不讀 sessions[].attendance.checkedInAt：同一張表的第二個出口）
      arrival: safe(() =>
        this.attendanceService.checkins(childId, today, today).pipe(
          map((r): TodayArrival => ({
            time: r.data.find((c) => c.date === today)?.time,
            recordedByRole: r.data.find((c) => c.date === today)?.recordedByRole,
            dailyCampusIds: new Set(r.dailyCheckinCampusIds),
          })),
        ),
      ),
      // 學生本人不看錢、不報名（Q4、申請＝家長權責）：不打，API 也會回 NOT_PARENT
      billing: this.isSelf()
        ? () => of(null)
        : safe(() =>
            this.billingService.list({ childId, page: 1, pageSize: 50 }).pipe(map((r) => r.meta)),
          ),
      scores: safe(() =>
        this.gradesService
          .list({ childId, dateFrom: addDaysToDateString(today, -7), dateTo: today, pageSize: 50 })
          .pipe(map((r) => r.data)),
      ),
      logs: safe(() =>
        this.sessionsService.homework(childId, from14, today).pipe(map((r) => r.data)),
      ),
      book: safe(() =>
        this.sessionsService.contactBook(childId, from14, today).pipe(map((r) => r.data)),
      ),
      catalog: this.isSelf()
        ? () => of(null)
        : safe(() => this.applicationsService.catalog(childId).pipe(map((r) => r.data))),
    };
  }

  /** `quiet`：自動刷新，不先清成骨架 */
  private load(childId: string, today: string, quiet = false): void {
    if (!quiet) this.data.set(null);
    this.loadedAt = Date.now();
    const all = this.sources(childId, today);
    const keys = Object.keys(all) as Source[];
    forkJoin(
      Object.fromEntries(keys.map((k) => [k, all[k]()])) as {
        [K in Source]: Observable<Loaded[K]>;
      },
    ).subscribe((r) => {
      // 換孩子很快時，舊孩子的回應不能蓋掉新的
      if (this.childScope.activeChildId() !== childId) return;
      this.data.set(r);
    });
  }
}
