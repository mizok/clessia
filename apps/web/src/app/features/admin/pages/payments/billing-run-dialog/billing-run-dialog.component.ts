import { Component, computed, effect, inject, signal, untracked, type Signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { addDays, addMonths, format, parseISO } from 'date-fns';

import { ButtonModule } from 'primeng/button';
import { SelectModule } from 'primeng/select';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { BillingCalendarsService } from '@core/billing-calendars.service';
import { BillingPeriodsService, runTitle, type BillingPeriod } from '@core/billing-periods.service';
import {
  BillingRunsService,
  type BillingRunInput,
  type BillingRunPreview,
  type BillingRunResult,
} from '@core/billing-runs.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { SystemClockService } from '@core/system-clock.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { PeriodMoveDialogComponent } from '../period-move-dialog/period-move-dialog.component';

/**
 * 開帳單（原餐費頁的「月結」，開帳入口搬家 12-07）：先挑「要開哪一筆」→ 看預覽（會開幾張、多少錢、
 * 誰不開）→ 按「開 N 張帳單」。規格見 kb/wiki/specs/admin/finance/payments.md J11。
 *
 * **開帳是冪等的**：已經開過的不會再開，之後補登的便當下次會一起開 —— 所以同一筆可以重複按，
 * 畫面上要講出來（「這個月到底開過沒」正是行政會猶豫的地方）。
 *
 * **`failedStudents` 非空最急**（#1943）：每位學生一筆交易，失敗的那位這次沒有帳單，其他人照開。
 * **`anomalies` 非空要人看**（餐費金額對不上便當紀錄），不能吞在成功裡。
 *
 * 候選（`runChoices`）由帳務頁連預覽一起傳進來（#3017），分三段（提案 B，擁有者 12-12）：
 * ①「還沒開」②「開過了，又有新報名」（列尾「已開過 N 位 · 補開 M 位」）都有 radio、都算能開，預選其中最早到期；
 * ③「沒東西要開（N）」（已開過或沒人報名）收進預設收起的摺疊、灰字、沒有 radio（只是狀態，不是選項）。都開過寫「這個月都開過了」。
 * 候選沒齊（頁面還在讀）整塊骨架、主鈕停用，齊了一次整份換上 —— 不會先畫一列再補。
 * 「進階：其他月份或期…」只留清單外的（期依期制分組）。
 * 儀表板／帳務頁待開單帶 `{ mode: 'period', periodId }` 進來也會預選那一期（#1293）。
 */
export interface BillingRunDialogData {
  readonly mode?: 'month' | 'period';
  readonly periodId?: string;
  /** `yyyy-MM`：預選這個月 */
  readonly month?: string;
  /** 頂欄分校（#2924 A2）：預覽與開帳都只算這間的學生（學費與餐費）。不帶＝權限範圍全部 */
  readonly campusId?: string;
  readonly campusName?: string;
  /**
   * 候選與各自的預覽（#3017）：頁面為了算工具列鈕字已經拿過同一份（`runChoices`＋預覽），直接傳進來，
   * 不再自己問。null＝頁面還在讀（整塊骨架，#3023）、'error' 或不帶＝讀不到（從「進階」挑）
   */
  readonly candidates?: Signal<readonly RunCandidate[] | 'error' | null>;
}

export interface Choice {
  readonly key: string;
  readonly label: string;
  readonly input: BillingRunInput;
  readonly kind: 'month' | 'period';
  /** 標題用：「12 月」「寒假班」→「開 12 月的帳單」 */
  readonly name: string;
  /** 期：開始日（還沒開始的期，狀態字寫「{M}/{D} 起繳費期間」） */
  readonly startDate?: string;
  /** 繳費期間從哪天開始（月＝當月 1 日、期＝開始日）：預選「最早到期」那筆用（#3013） */
  readonly dueFrom: string;
}

/** 候選＋頁面讀到的預覽（列尾狀態與分組用；下面「會開 N 張」那塊打開時再讀一次） */
export interface RunCandidate extends Choice {
  readonly preview: BillingRunPreview;
}

type PreviewState = BillingRunPreview | 'loading' | 'error';

/**
 * 要看預覽的月份：本月與前兩個月（台北的今天，yyyy-MM，新到舊）。工具列鈕的 N 數這三個；
 * 清單預設只列本月，前兩個月**還有要開的才列**（易用性第 2 線③，擁有者 12-10）
 */
export function recentMonths(todayTaipei: string): string[] {
  const first = parseISO(`${todayTaipei.slice(0, 7)}-01`);
  return [0, -1, -2].map((n) => format(addMonths(first, n), 'yyyy-MM'));
}

/** 「其他月份」最多挑到下個月（後端同一條：超過回 400「還沒到可以開帳的月份」） */
export function maxBillableMonth(todayTaipei: string): string {
  return format(addMonths(parseISO(`${todayTaipei.slice(0, 7)}-01`), 1), 'yyyy-MM');
}

/** 「其他」期選單只列開始日在今天起 45 天內的期（後端同一條） */
const PERIOD_PICK_LEAD_DAYS = 45;
export function pickablePeriods(periods: readonly BillingPeriod[], todayTaipei: string) {
  const lead = format(addDays(parseISO(todayTaipei), PERIOD_PICK_LEAD_DAYS), 'yyyy-MM-dd');
  return periods.filter((p) => p.startDate <= lead);
}

/**
 * 清單裡的期（易用性第 2 線③，擁有者 12-10：原 14 天改成跟「進階」期選單同一條 45 天）：
 * 開始日 ≤ 今天＋45 天、而且還沒結束（今天 ≤ 結束日），依開始日排。
 * 已結束還沒開的不在清單（待辦會帶它進來、「進階」也選得到）
 */
export function activePeriods(periods: readonly BillingPeriod[], todayTaipei: string) {
  const lead = format(addDays(parseISO(todayTaipei), PERIOD_PICK_LEAD_DAYS), 'yyyy-MM-dd');
  return periods
    .filter((p) => p.startDate <= lead && p.endDate >= todayTaipei)
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
}

/** 這筆還有沒有要開的（工具列鈕數這個） */
export const hasPending = (p: BillingRunPreview): boolean => p.students > 0;

/** 這筆之前開過（有人已經有帳單）：有要開的話算「開過了，又有新報名」 */
const openedBefore = (p: BillingRunPreview): boolean =>
  p.alreadyBilledStudents > 0 || p.invoicesAlreadyOpened > 0;

/** 候選的名字：今年的月「12 月」、別年「2027 年 1 月」；期用期名 */
export function monthName(month: string, thisYear: string): string {
  const [y, m] = month.split('-');
  return y === thisYear ? `${Number(m)} 月` : `${y} 年 ${Number(m)} 月`;
}

/**
 * 按鈕與對話框同一個口徑（#3013，擁有者 12-11）：候選依繳費期間開始日排，最早到期的在前。
 * 對話框沒挑時預選第一筆還有要開的；工具列鈕（#3023，擁有者 12-12）：只一筆寫它的名字，
 * 其他一律「開帳單」（兩筆以上另帶數字徽章，頁面畫）
 */
export function byDue<T extends { readonly dueFrom: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.dueFrom.localeCompare(b.dueFrom));
}

export function runButtonLabel(pendingNames: readonly string[]): string {
  return pendingNames.length === 1 ? runTitle(pendingNames[0]!) : '開帳單';
}

export function monthChoice(month: string, thisYear: string): Choice {
  const name = monthName(month, thisYear);
  return {
    key: `m:${month}`,
    label: `${name} · 月繳學費＋餐費`,
    input: { periodMonth: month },
    kind: 'month',
    name,
    dueFrom: `${month}-01`,
  };
}

export function periodChoice(period: BillingPeriod): Choice {
  return {
    key: `p:${period.id}`,
    label: `${period.name} · 期繳學費`,
    input: { billingPeriodId: period.id },
    kind: 'period',
    name: period.name,
    startDate: period.startDate,
    dueFrom: period.startDate,
  };
}

/** 候選：本月與前兩個月＋ 45 天內開始或正在期內的期（工具列鈕與對話框同一份，#3013／#3017） */
export function runChoices(periods: readonly BillingPeriod[], todayTaipei: string): Choice[] {
  const thisYear = todayTaipei.slice(0, 4);
  return [
    ...recentMonths(todayTaipei).map((m) => monthChoice(m, thisYear)),
    ...activePeriods(periods, todayTaipei).map(periodChoice),
  ];
}

const money = (n: number) => n.toLocaleString('en-US');

@Component({
  selector: 'app-billing-run-dialog',
  standalone: true,
  imports: [
    DialogFrameComponent,
    InlineNoticeComponent,
    LoadFailedComponent,
    SkeletonComponent,
    FormsModule,
    ButtonModule,
    SelectModule,
  ],
  templateUrl: './billing-run-dialog.component.html',
  // 改期視窗從這個對話框裡開（#3529）
  providers: [DialogService],
})
export class BillingRunDialogComponent {
  private readonly service = inject(BillingRunsService);
  private readonly dialogService = inject(DialogService);
  private readonly messageService = inject(MessageService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly router = inject(Router);
  private readonly clock = inject(SystemClockService);
  private readonly periodsService = inject(BillingPeriodsService);
  private readonly calendarsService = inject(BillingCalendarsService);
  private readonly data = (inject(DynamicDialogConfig, { optional: true })?.data ??
    {}) as BillingRunDialogData;

  private readonly thisYear = this.clock.todayTaipei().slice(0, 4);
  protected readonly money = money;
  protected readonly maxMonth = maxBillableMonth(this.clock.todayTaipei());
  protected readonly campusName = this.data.campusName ?? null;
  protected readonly campusLine = `這次只開${this.campusName}的帳單，其他分校請切換後再開`;

  protected readonly periods = signal<BillingPeriod[]>([]);
  private readonly calendarNames = signal<ReadonlyMap<string, string>>(new Map());
  /** 「進階」的期選單：依期制分組（期制名讀不到就寫「期制」） */
  protected readonly periodGroups = computed(() => {
    const names = this.calendarNames();
    const groups = new Map<string, BillingPeriod[]>();
    for (const p of pickablePeriods(this.periods(), this.clock.todayTaipei()))
      groups.set(p.calendarId, [...(groups.get(p.calendarId) ?? []), p]);
    return [...groups].map(([calendarId, items]) => ({
      label: names.get(calendarId) ?? '期制',
      items,
    }));
  });

  private readonly candidateState = this.data.candidates ?? signal('error' as const);
  /** 頁面還在讀候選：radio 與預覽整塊骨架、主鈕停用（#3023：不先畫一列再補） */
  protected readonly candidatesLoading = computed(() => this.candidateState() === null);
  /** 頁面讀不到候選：上面寫「沒有讀到」、進階直接打開 */
  protected readonly candidatesFailed = computed(() => this.candidateState() === 'error');
  /**
   * 清單（#3023）：全部候選依到期排，前兩個月開完了不列（要補看從「其他月份」挑）。
   * 沒有要開的照列、灰掉
   */
  protected readonly listed = computed(() => {
    const state = this.candidateState();
    const thisMonth = `m:${this.clock.todayTaipei().slice(0, 7)}`;
    return Array.isArray(state)
      ? byDue(
          state.filter((c) => hasPending(c.preview) || c.kind === 'period' || c.key === thisMonth),
        )
      : [];
  });
  /** 還有要開的，最早到期的在前（#3013）：預選第一筆 */
  protected readonly pending = computed(() => this.listed().filter((c) => hasPending(c.preview)));
  /** ①還沒開：有要開的、這筆一張都還沒開過 */
  protected readonly fresh = computed(() => this.pending().filter((c) => !openedBefore(c.preview)));
  /** ②開過了，又有新報名：有要開的、之前開過 */
  protected readonly topUp = computed(() => this.pending().filter((c) => openedBefore(c.preview)));
  /** ①②兩段（空段不畫）：段標題小字 */
  protected readonly groups = computed(() =>
    [
      { title: '還沒開', items: this.fresh() },
      { title: '開過了，又有新報名', items: this.topUp() },
    ].filter((g) => g.items.length > 0),
  );
  /** ③沒東西要開（已開過或沒人報名）：摺疊裡只看狀態、不能選 */
  protected readonly done = computed(() => this.listed().filter((c) => !hasPending(c.preview)));

  /** 選的那一筆；都開過了沒有（主鈕停用、寫「這個月都開過了」） */
  protected readonly selected = signal<Choice | null>(null);
  /**
   * 清單下面那一行：沒選到寫「這個月都開過了」／「沒有讀到…」；從進階挑了清單外的寫「要開：…」；
   * 選的是清單裡的不寫（radio 已經講了）
   */
  protected readonly targetLine = computed(() => {
    const choice = this.selected();
    if (!choice)
      return this.candidatesFailed() ? '沒有讀到要開哪幾筆，從「進階」挑' : '這個月都開過了';
    return this.pending().some((c) => c.key === choice.key) ? null : `要開：${choice.label}`;
  });
  /** 標題跟著選的那一筆（易用性第 2 線，擁有者 12-10）：「開 12 月的帳單 · 景美」 */
  protected readonly title = computed(() => {
    const choice = this.selected();
    const t = choice ? runTitle(choice.name) : '開帳單';
    return this.campusName ? `${t} · ${this.campusName}` : t;
  });
  /** 「會開 N 張」那塊：打開時讀選的那一筆（候選的預覽可能是幾分鐘前的），讀到之前是骨架 */
  protected readonly previews = signal<ReadonlyMap<string, PreviewState>>(new Map());
  protected readonly selectedPreview = computed(() => {
    const choice = this.selected();
    return choice ? this.previews().get(choice.key) : undefined;
  });
  protected readonly readyPreview = computed(() => {
    const p = this.selectedPreview();
    return typeof p === 'object' ? p : null;
  });
  protected readonly canRun = computed(() => {
    const p = this.readyPreview();
    return p !== null && hasPending(p);
  });
  /** 按之前就看到數量：「開 38 張帳單」 */
  protected readonly runLabel = computed(() => {
    const p = this.readyPreview();
    return p && hasPending(p) ? `開 ${p.invoices} 張帳單` : '開帳單';
  });

  protected readonly otherOpen = signal(false);
  protected otherMonth = '';
  protected otherPeriodId: string | null = null;

  protected readonly running = signal(false);
  protected readonly result = signal<BillingRunResult | null>(null);

  private initialized = false;

  constructor() {
    // 候選齊了（或讀不到）才挑預設：沒齊之前整塊是骨架，沒有東西可挑
    effect(() => {
      if (this.candidateState() !== null && !this.initialized) untracked(() => this.init());
    });
    this.periodsService.list().subscribe({
      next: (res) => {
        this.periods.set(res.data);
        if (this.initialized && !this.selected()) this.pickDataPeriod();
      },
      error: () => this.periods.set([]),
    });
    this.calendarsService.list().subscribe({
      next: (res) => this.calendarNames.set(new Map(res.data.map((c) => [c.id, c.name]))),
      error: () => undefined, // 分組標題退回「期制」
    });
  }

  private init(): void {
    this.initialized = true;
    if (this.candidatesFailed()) this.otherOpen.set(true);
    const periodKey = this.data.periodId ? `p:${this.data.periodId}` : null;
    // 帶月／期進來（待辦，#1293）預選它；沒帶預選最早到期那筆還有要開的（#3013）
    const first = this.data.month
      ? monthChoice(this.data.month, this.thisYear)
      : periodKey
        ? this.listed().find((c) => c.key === periodKey)
        : this.pending()[0];
    if (first) this.pick(first);
    else this.pickDataPeriod();
  }

  /** 帶進來的期不在候選裡（已結束還沒開的）：讀到期清單才知道名字 */
  private pickDataPeriod(): void {
    const period = this.periods().find((p) => p.id === this.data.periodId);
    if (period) this.pick(periodChoice(period));
  }

  /** 挑一筆，沒預覽過就去拿 */
  protected pick(choice: Choice): void {
    this.selected.set(choice);
    if (!this.previews().has(choice.key)) this.loadPreview(choice);
  }

  /** 點候選（①②）：「其他」欄位清空，畫面上只剩一個在用的值（#2924 A8） */
  protected pickCandidate(choice: Choice): void {
    this.otherMonth = '';
    this.otherPeriodId = null;
    this.pick(choice);
  }

  protected pickOtherMonth(month: string): void {
    this.otherMonth = month;
    this.otherPeriodId = null; // #2924 A8：月份跟期繳只留一個
    if (/^\d{4}-\d{2}$/.test(month) && month <= this.maxMonth)
      this.pick(monthChoice(month, this.thisYear));
  }

  protected pickOtherPeriod(id: string | null): void {
    this.otherPeriodId = id;
    this.otherMonth = ''; // #2924 A8：月份跟期繳只留一個
    const period = this.periods().find((p) => p.id === id);
    if (period) this.pick(periodChoice(period));
  }

  protected loadPreview(choice: Choice): void {
    this.setPreview(choice.key, 'loading');
    this.service.preview(choice.input, this.data.campusId).subscribe({
      next: (p) => this.setPreview(choice.key, p),
      error: () => this.setPreview(choice.key, 'error'),
    });
  }

  private setPreview(key: string, state: PreviewState): void {
    this.previews.update((map) => new Map(map).set(key, state));
  }

  /**
   * 清單每一筆右邊那句。**數位不數張、跟下面預覽同一次回應同一個數**（#2962 第 3 列，計畫席 12-10）：
   * N＝預覽的「N 位已經開過，不會重開」（`alreadyBilledStudents`，含別的 run、手動、首期單），
   * M＝預覽的「會開 M 張給 M 位」（`students`）。
   * ①「還沒開」（期還沒開始先講「{M}/{D} 起繳費期間」）②「已開過 N 位 · 補開 M 位」③「已開過 N 位」
   */
  protected statusOf(choice: RunCandidate): string {
    const p = choice.preview;
    const opened = p.alreadyBilledStudents > 0 ? `已開過 ${p.alreadyBilledStudents} 位` : null;
    if (p.students === 0) return opened ?? '沒有要開的';
    if (openedBefore(p))
      return opened ? `${opened} · 補開 ${p.students} 位` : `補開 ${p.students} 位`;
    const start = choice.startDate;
    if (start && start > this.clock.todayTaipei()) {
      const [, m, d] = start.split('-');
      return `${Number(m)}/${Number(d)} 起繳費期間 · 還沒開`;
    }
    return '還沒開';
  }

  /** R26：「衝刺班 3/10 結束，3 月只上 2 堂（2 位）」——只提醒，照原價開，要不要少收由行政決定 */
  protected endingLine(cls: BillingRunPreview['endingClasses'][number], choice: Choice): string {
    const [, m, d] = cls.endDate.split('-');
    const span = choice.kind === 'month' ? choice.name : '這期';
    return `${cls.className} ${Number(m)}/${Number(d)} 結束，${span}只上 ${cls.sessions} 堂（${cls.enrollments} 位）`;
  }

  /** 停權過、數不出停幾堂的（#3455）：這期還沒排課、後面的課還沒排各一行 */
  protected uncountedLines(p: BillingRunPreview): string[] {
    const why = { none_scheduled: '這期還沒排課', open_ended: '後面的課還沒排' } as const;
    return (['none_scheduled', 'open_ended'] as const).flatMap((kind) => {
      const names = p.suspendedUncounted
        .filter((s) => s.uncounted === kind)
        .map((s) => `${s.studentName ?? '（讀不到姓名）'}（${s.className}）`);
      return names.length === 0
        ? []
        : `${names.join('、')}停權過，但${why[kind]}，算不出停幾堂；停權沒上的堂先沒扣，要少收請開完到帳單改`;
    });
  }

  /** #3501：「國三班 這期 12 堂，其中 8 堂還沒排，照固定課表數（2 位…）」；數不出堂數的寫照天數算 */
  protected unscheduledLine(
    cls: BillingRunPreview['unscheduledClasses'][number],
    choice: Choice,
  ): string {
    const month = choice.kind === 'month';
    const how =
      cls.unscheduled === null
        ? `${cls.sessions === 0 ? '這段期間還沒排課' : '後面的課還沒排'}，照天數算`
        : `${month ? choice.name : '這期'} ${cls.sessions} 堂，其中 ${cls.unscheduled} 堂還沒排，照固定課表數`;
    return `${cls.className} ${how}（${cls.enrollments} 位不是整${month ? '個月' : '期'}在讀）`;
  }

  /** #3529：班延期、學費還掛在原本那期的，這次先不開（開了會收兩次） */
  protected periodMoveLines(cls: BillingRunPreview['periodMoves'][number]): string[] {
    const [, m, d] = cls.opensOn.split('-');
    return [
      cls.enrollments > 0 &&
        `${cls.className} 改到 ${Number(m)}/${Number(d)} 開課，${cls.enrollments} 位的學費先前開過了，還掛在舊的那期。先不開，免得收兩次；改到這期之後就不用再開`,
      cls.billingChanged > 0 &&
        `${cls.className} 有 ${cls.billingChanged} 位改過計費方式，舊的那期學費要先處理。處理好之前先不開新的學費`,
      cls.leaving > 0 && `${cls.className} 有 ${cls.leaving} 位開課前就會離開，這次不開學費`,
    ].filter((line) => line !== false);
  }

  protected openPeriodMoves(classId: string, choice: Choice): void {
    this.dialogService
      .open(PeriodMoveDialogComponent, {
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        appendTo: 'body',
        data: { classId },
      })
      ?.onClose.subscribe((moved) => {
        if (moved) this.loadPreview(choice);
      });
  }

  protected skippedNames(p: BillingRunPreview): string {
    return p.skipped.map((s) => s.studentName ?? '（讀不到姓名）').join('、');
  }

  protected run(): void {
    if (this.canRun()) this.submit();
  }

  /** 結果頁「再按一次」：同一筆重送，補開沒開成的學生（已開好的不會重開） */
  protected retry(): void {
    this.result.set(null);
    this.submit();
  }

  private submit(): void {
    const choice = this.selected();
    if (!choice) return;
    this.running.set(true);
    this.service.run(choice.input, this.data.campusId).subscribe({
      next: (res) => {
        this.result.set(res);
        this.running.set(false);
        this.loadPreview(choice);
      },
      error: (err) => {
        this.messageService.add({
          severity: 'error',
          summary: '開帳單失敗',
          detail: err.error?.error || '請稍後再試',
        });
        this.running.set(false);
      },
    });
  }

  protected pausedNames(done: BillingRunResult): string {
    return (done.pausedStudents ?? []).map((p) => p.studentName ?? '（讀不到姓名）').join('、');
  }

  /** 開過就回 true，讓帳務頁重新取數 */
  protected close(): void {
    this.ref.close(this.result() !== null);
  }

  /** 產生了東西就要能走到它：回帳務頁的帳單列表 */
  protected goToInvoices(): void {
    this.ref.close(true);
    void this.router.navigate([RoutesCatalog.ADMIN_PAYMENTS.absolutePath]);
  }
}
