import { DecimalPipe, NgTemplateOutlet } from '@angular/common';
import {
  Component,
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
import { HeightFollowDirective } from '@shared/directives/height-follow.directive';
import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import { catchError, forkJoin, of, type Observable } from 'rxjs';

import { ChildScopeService } from '@core/child-scope.service';
import { FamilyDueService } from '@core/family-due.service';
import {
  ParentApplicationsService,
  type ParentCatalogClass,
} from '@core/parent-applications.service';
import { ParentAttendanceService } from '@core/parent-attendance.service';
import { ParentBillingService, type ParentInvoice } from '@core/parent-billing.service';
import { ParentGradesService, type ParentScoreRecord } from '@core/parent-grades.service';
import {
  ParentSessionsService,
  type ParentClassLog,
  type ParentSession,
} from '@core/parent-sessions.service';
import { RouteObj } from '@core/smart-enums/routes-catalog';
import { GRADE_LEVEL_LABELS, type GradeLevel } from '@core/students.service';
import {
  SystemClockService,
  addDaysToDateString,
  taipeiDateString,
} from '@core/system-clock.service';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { ChildScopeGateComponent } from '../../shared/child-scope-gate/child-scope-gate.component';
import { ChildSwitcherComponent } from '../../shared/child-switcher/child-switcher.component';
import { SiblingDuesComponent } from '../../shared/sibling-dues/sibling-dues.component';
import { changeLabels, sessionPhase, taipeiMinutes } from '../schedule/schedule.util';
import {
  type Tag,
  arrivalLine,
  dayLabel,
  examRows,
  feeUnit,
  latestLogs,
  monthDay,
  payStrip,
  recommendations,
  shownSessions,
  slotsLabel,
  subLine,
  weekdayChar,
} from './dashboard.util';
import { PushPromptComponent } from './push-prompt/push-prompt.component';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { BackdropCloseDirective } from '../../../../shared/directives/backdrop-close.directive';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';

type Detail =
  | { kind: 'session'; session: ParentSession }
  | { kind: 'log'; log: ParentClassLog }
  | { kind: 'class'; cls: ParentCatalogClass };

/** 六支各自失敗：讀不到的那一節說讀不到，其他節照常 */
interface Loaded {
  sessions: ParentSession[] | null;
  checkins: { time: string | undefined; dailyCampusIds: ReadonlySet<string> } | null;
  invoices: { rows: ParentInvoice[]; totalDue: number } | null;
  scores: ParentScoreRecord[] | null;
  logs: ParentClassLog[] | null;
  catalog: ParentCatalogClass[] | null;
}

/**
 * 家長首頁（A6 p-dashboard）：色面（孩子今天到了嗎）→ 待繳 → 今天／接下來的課 → 考試與成績 →
 * 最新聯絡簿 → 可以加選的課。節的順序照「需要家長做事」排（稿的說明）。
 * 稿的「續課預告」條這次不做：沒有自動開單日，算不出 T-5～T-0 的出現窗口（計畫席 10-22 裁定）。
 */
@Component({
  selector: 'app-dashboard',
  standalone: true,
  imports: [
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
    SiblingDuesComponent,
    ChildScopeGateComponent,
    HeightFollowDirective,
    TextSwapDirective,
  ],
  templateUrl: './dashboard.component.html',
})
export class DashboardComponent implements OnInit {
  readonly page = input.required<RouteObj>();

  private readonly childScope = inject(ChildScopeService);
  private readonly sessionsService = inject(ParentSessionsService);
  private readonly attendanceService = inject(ParentAttendanceService);
  private readonly billingService = inject(ParentBillingService);
  private readonly gradesService = inject(ParentGradesService);
  private readonly applicationsService = inject(ParentApplicationsService);
  private readonly family = inject(FamilyDueService);

  /** 進頁取一次（同出缺席頁）：開著跨過上課時間，「上課中」不會自己翻 */
  private readonly nowMs = inject(SystemClockService).nowEpochMs();
  protected readonly today = taipeiDateString(this.nowMs);
  private readonly nowMin = taipeiMinutes(this.nowMs);
  private readonly nowHHmm = `${String(Math.floor(this.nowMin / 60)).padStart(2, '0')}:${String(this.nowMin % 60).padStart(2, '0')}`;

  protected readonly data = signal<Loaded | null>(null);
  protected readonly detail = signal<Detail | null>(null);
  private readonly detailDialog = viewChild<ElementRef<HTMLDialogElement>>('detailDialog');

  protected readonly childName = computed(() => this.childScope.activeChild()?.name ?? null);
  /** 推薦那節的「國三適合」 */
  protected readonly gradeLabel = computed(() => {
    const grade = this.childScope.activeChild()?.grade;
    return grade ? (GRADE_LEVEL_LABELS[grade as GradeLevel] ?? null) : null;
  });

  /**
   * 兩週沒有課、目錄裡也沒有一班報了名 → 這孩子**沒報名**（#2621 C-41）。
   * 跟「今天剛好沒課」是兩件事：前者家長要做事（報名），後者什麼都不用做。
   */
  protected readonly notEnrolled = computed(() => {
    const d = this.data();
    return (
      !!d?.sessions && d.sessions.length === 0 && !!d.catalog && !d.catalog.some((c) => c.enrolled)
    );
  });
  /** 課與考試兩節都是空的 → 合成一行安靜摘要（#2621 C-36）；任一節讀失敗（null）不算空 */
  protected readonly quietEmpty = computed(
    () => this.lessons()?.rows.length === 0 && this.exams()?.length === 0,
  );

  protected readonly arrival = computed(() => {
    const d = this.data();
    if (!d?.sessions || !this.childName()) return null;
    if (this.notEnrolled()) return '目前沒有報名的課。';
    const todays = d.sessions.filter((s) => s.date === this.today);
    return arrivalLine(
      todays,
      d.checkins?.time,
      d.checkins?.dailyCampusIds ?? new Set(),
      this.nowHHmm,
    );
  });
  protected readonly sub = computed(() => {
    const sessions = this.data()?.sessions;
    return sessions && this.childName() ? subLine(sessions, this.today) : '';
  });

  protected readonly pay = computed(() => {
    const inv = this.data()?.invoices;
    if (!inv) return null;
    const strip = payStrip(inv.rows, this.today);
    return strip && inv.totalDue > 0 ? { ...strip, amount: inv.totalDue } : null;
  });
  /** 「全家今天」（#2651 N-16）：其他孩子今天有沒有課；課表讀不到的那個略過，不說成沒課 */
  protected readonly familyToday = computed(() =>
    this.family
      .dues()
      .filter((d) => d.id !== this.childScope.activeChildId() && d.todayStart !== undefined),
  );
  /**
   * 待繳條的一行說明（#2651 H10）：多孩子才畫 ——「只算這個孩子」＋有疑問打給哪個分校。
   * 電話取這個孩子課堂上的分校電話（不動 API）；接下來兩週沒課就只留前半。
   */
  protected readonly payNote = computed(() => {
    if (!this.childScope.canSwitch()) return null;
    const s = this.data()?.sessions?.find((x) => x.campusPhone);
    return {
      name: this.childName(),
      family: this.familyNote(),
      campus: s?.campusName ?? '',
      phone: s?.campusPhone ?? null,
      hours: s?.campusBusinessHours ?? null,
    };
  });
  /**
   * 「只算 X 的帳單」後面的結論（#2735 R4-11）：手足沒有待繳時 sibling-dues 整塊不畫，
   * 家長分不出是繳清、沒開單還是沒讀到。讀完才講；手足有待繳時下面就列了，不重複。
   */
  protected readonly familyNote = computed(() => {
    if (!this.family.settled()) return '';
    const activeId = this.childScope.activeChildId();
    const others = this.childScope.children().filter((k) => k.id !== activeId);
    const dues = new Map(this.family.dues().map((d) => [d.id, d.totalDue]));
    if (others.some((k) => (dues.get(k.id) ?? 0) > 0)) return '';
    const clear = others.filter((k) => dues.has(k.id)).map((k) => k.name);
    const failed = others.filter((k) => !dues.has(k.id)).map((k) => k.name);
    return [
      clear.length ? `${clear.join('、')}${clear.length > 1 ? '都' : ''}沒有待繳` : '',
      failed.length ? `${failed.join('、')}的帳單讀不到` : '',
    ]
      .filter(Boolean)
      .join('，');
  });
  protected readonly lessons = computed(() => {
    const sessions = this.data()?.sessions;
    return sessions ? shownSessions(sessions, this.today) : null;
  });
  /**
   * 「今天的課／接下來的課」：載入中一律是中性的「接下來的課」，資料回來才換（#1983）。
   * **不能沿用上一個孩子的標題**：「今天的課」是在說這個孩子今天有課，換到 B 時還寫著 A 的，
   * 就是 #1978 修掉的「資料標錯孩子」（計畫席 10-23）。代價是兩個孩子都有今天的課時，換孩子會多播一次換字。
   */
  protected readonly lessonsTitle = computed(() =>
    this.lessons()?.today ? '今天的課' : '接下來的課',
  );
  protected readonly exams = computed(() => {
    const d = this.data();
    return d?.scores && d.sessions ? examRows(d.scores, d.sessions, this.today) : null;
  });
  protected readonly logs = computed(() => {
    const logs = this.data()?.logs;
    return logs ? latestLogs(logs) : null;
  });
  protected readonly recs = computed(() => {
    const catalog = this.data()?.catalog;
    return catalog ? recommendations(catalog) : null;
  });

  protected readonly dayLabel = dayLabel;
  protected readonly monthDay = monthDay;
  protected readonly weekdayChar = weekdayChar;
  protected readonly slotsLabel = slotsLabel;
  protected readonly feeUnit = feeUnit;

  constructor() {
    effect(() => {
      const childId = this.childScope.activeChildId();
      if (!childId) return;
      untracked(() => this.load(childId));
    });
  }

  ngOnInit(): void {
    this.childScope.load();
  }

  protected switchTo(id: string): void {
    this.childScope.setActiveChild(id);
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
      case 'log':
        return { title: `${d.log.className ?? ''} 聯絡簿`, sub: dayLabel(d.log.logDate) };
      case 'class':
        return { title: d.cls.className, sub: slotsLabel(d.cls) };
    }
  }

  /** 列右邊的標籤：課務異動、有小考、上課中（A6 `tagsOf`） */
  protected sessionTags(s: ParentSession): Tag[] {
    const tags: Tag[] = changeLabels(s).map((label) => ({
      tone: label === '停課' ? 'warn' : 'quiet',
      label,
    }));
    if (s.examCount > 0) tags.push({ tone: 'quiet', label: '有小考' });
    if (this.phase(s) === 'live') tags.push({ tone: 'live', label: '上課中' });
    return tags;
  }

  /** 詳情對話框的「狀態」：同列上的標籤 */
  protected tagText(s: ParentSession): string {
    return this.sessionTags(s)
      .map((t) => t.label)
      .join('、');
  }

  /**
   * 這堂課現在叫得出「請假」嗎（#2735 R4-10）：今天、沒停課、還沒請假。列外的「請假」與對話框的
   * 「幫他請假」同一支——原本對話框沒排除已請假的課，請過假還叫人請假。
   */
  protected canAskLeave(s: ParentSession): boolean {
    return s.date === this.today && s.status !== 'cancelled' && s.attendance?.status !== 'on_leave';
  }

  protected phase(s: ParentSession) {
    return sessionPhase(s, this.today, this.nowMin);
  }

  /** 「王老師」／代課時「林老師代課」，再接分校 */
  protected sessionMeta(s: ParentSession): string {
    const who = s.teacherName
      ? s.isSubstitute
        ? `${s.teacherName} 老師代課`
        : `${s.teacherName} 老師`
      : null;
    return [who, s.campusName].filter(Boolean).join(' · ');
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

  protected open(detail: Detail): void {
    this.detail.set(detail);
    queueMicrotask(() => this.detailDialog()?.nativeElement.showModal());
  }

  protected closeDetail(): void {
    this.detailDialog()?.nativeElement.close();
  }

  /** 課表那一節讀失敗時只重打課表這支，其他節不動（C-29） */
  protected retrySessions(): void {
    const childId = this.childScope.activeChildId();
    if (!childId) return;
    const today = this.today;
    this.sessionsService
      .list(childId, today, addDaysToDateString(today, 14))
      .pipe(catchError(() => of(null)))
      .subscribe((r) => this.patchData(childId, { sessions: r?.data ?? null }));
  }

  /** 成績那一節同上 */
  protected retryScores(): void {
    const childId = this.childScope.activeChildId();
    if (!childId) return;
    const today = this.today;
    this.gradesService
      .list({
        childId,
        dateFrom: addDaysToDateString(today, -7),
        dateTo: today,
        pageSize: 50,
      })
      .pipe(catchError(() => of(null)))
      .subscribe((r) => this.patchData(childId, { scores: r?.data ?? null }));
  }

  private patchData(childId: string, patch: Partial<Loaded>): void {
    // 換孩子很快時，舊孩子的回應不能蓋掉新的
    if (this.childScope.activeChildId() !== childId) return;
    this.data.update((d) => (d ? { ...d, ...patch } : d));
  }

  private load(childId: string): void {
    const today = this.today;
    const safe = <T>(source: Observable<T>) => source.pipe(catchError(() => of(null)));
    this.data.set(null);
    forkJoin({
      sessions: safe(this.sessionsService.list(childId, today, addDaysToDateString(today, 14))),
      checkins: safe(this.attendanceService.checkins(childId, today, today)),
      invoices: safe(this.billingService.list({ childId, page: 1, pageSize: 50 })),
      scores: safe(
        this.gradesService.list({
          childId,
          dateFrom: addDaysToDateString(today, -7),
          dateTo: today,
          pageSize: 50,
        }),
      ),
      logs: safe(this.sessionsService.homework(childId, addDaysToDateString(today, -14), today)),
      catalog: safe(this.applicationsService.catalog(childId)),
    }).subscribe((r) => {
      // 換孩子很快時，舊孩子的回應不能蓋掉新的
      if (this.childScope.activeChildId() !== childId) return;
      this.data.set({
        sessions: r.sessions?.data ?? null,
        checkins: r.checkins
          ? {
              time: r.checkins.data.find((c) => c.date === today)?.time,
              dailyCampusIds: new Set(r.checkins.dailyCheckinCampusIds),
            }
          : null,
        invoices: r.invoices ? { rows: r.invoices.data, totalDue: r.invoices.meta.totalDue } : null,
        scores: r.scores?.data ?? null,
        logs: r.logs?.data ?? null,
        catalog: r.catalog?.data ?? null,
      });
    });
  }
}
