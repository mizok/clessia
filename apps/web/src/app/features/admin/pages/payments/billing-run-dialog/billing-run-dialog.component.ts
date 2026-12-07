import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { addMonths, format, parseISO } from 'date-fns';

import { ButtonModule } from 'primeng/button';
import { SelectModule } from 'primeng/select';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { BillingPeriodsService, type BillingPeriod } from '@core/billing-periods.service';
import {
  BillingRunsService,
  type BillingRunInput,
  type BillingRunPreview,
  type BillingRunResult,
} from '@core/billing-runs.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { SystemClockService } from '@core/system-clock.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';

/**
 * 開帳單（原餐費頁的「月結」，開帳入口搬家 12-07）：先挑「要開哪一筆」→ 看預覽（會開幾張、多少錢、
 * 誰不開）→ 按「開 N 張帳單」。規格見 kb/wiki/specs/admin/finance/payments.md「開帳單」。
 *
 * **開帳是冪等的**：已經開過的不會再開，之後補登的便當下次會一起開 —— 所以同一筆可以重複按，
 * 畫面上要講出來（「這個月到底開過沒」正是行政會猶豫的地方）。
 *
 * **`failedStudents` 非空最急**（#1943）：每位學生一筆交易，失敗的那位這次沒有帳單，其他人照開。
 * **`anomalies` 非空要人看**（餐費金額對不上便當紀錄），不能吞在成功裡。
 *
 * 清單這張只列月（本月與前兩個月）；期繳的清單項目等「期制」合入後另做。期 run 仍可從
 * 「其他月份或期…」選，儀表板待開單卡片帶 `{ mode: 'period', periodId }` 進來也會預選那一期（#1293）。
 */
export interface BillingRunDialogData {
  readonly mode?: 'month' | 'period';
  readonly periodId?: string;
  /** `yyyy-MM`：預選這個月 */
  readonly month?: string;
}

interface Choice {
  readonly key: string;
  readonly label: string;
  readonly input: BillingRunInput;
  readonly kind: 'month' | 'period';
}

type PreviewState = BillingRunPreview | 'loading' | 'error';

/** 「要開哪一筆」的月份：本月與前兩個月（台北的今天，yyyy-MM，新到舊） */
export function recentMonths(todayTaipei: string): string[] {
  const first = parseISO(`${todayTaipei.slice(0, 7)}-01`);
  return [0, -1, -2].map((n) => format(addMonths(first, n), 'yyyy-MM'));
}

/** 這筆還有沒有要開的（工具列「開帳單 N」的 N 數這個） */
export const hasPending = (p: BillingRunPreview): boolean => p.students > 0;

const money = (n: number) => n.toLocaleString('en-US');

@Component({
  selector: 'app-billing-run-dialog',
  standalone: true,
  imports: [DialogFrameComponent, LoadFailedComponent, FormsModule, ButtonModule, SelectModule],
  templateUrl: './billing-run-dialog.component.html',
})
export class BillingRunDialogComponent {
  private readonly service = inject(BillingRunsService);
  private readonly messageService = inject(MessageService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly router = inject(Router);
  private readonly clock = inject(SystemClockService);
  private readonly periodsService = inject(BillingPeriodsService);
  private readonly data = (inject(DynamicDialogConfig, { optional: true })?.data ??
    {}) as BillingRunDialogData;

  private readonly thisYear = this.clock.todayTaipei().slice(0, 4);
  protected readonly money = money;

  protected readonly periods = signal<BillingPeriod[]>([]);
  /** 清單外挑的那一筆（「其他月份或期…」或帶進來的期） */
  private readonly extra = signal<Choice | null>(null);
  protected readonly choices = computed<Choice[]>(() => {
    const months = recentMonths(this.clock.todayTaipei()).map((m) => this.monthChoice(m));
    const extra = this.extra();
    return extra && !months.some((c) => c.key === extra.key) ? [extra, ...months] : months;
  });
  protected readonly previews = signal<ReadonlyMap<string, PreviewState>>(new Map());
  private readonly picked = signal<string | null>(null);
  /** 沒挑時預選第一筆還有要開的；都沒有就本月 */
  protected readonly selected = computed<Choice>(() => {
    const list = this.choices();
    const key = this.picked();
    const byKey = key ? list.find((c) => c.key === key) : undefined;
    if (byKey) return byKey;
    const pending = list.find((c) => {
      const p = this.previews().get(c.key);
      return typeof p === 'object' && hasPending(p);
    });
    return pending ?? list[0]!;
  });
  protected readonly selectedPreview = computed(() => this.previews().get(this.selected().key));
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
    return p && hasPending(p) ? `開 ${p.students} 張帳單` : '開帳單';
  });

  protected readonly otherOpen = signal(false);
  protected otherMonth = '';
  protected otherPeriodId: string | null = null;

  protected readonly running = signal(false);
  protected readonly result = signal<BillingRunResult | null>(null);

  constructor() {
    this.periodsService.list().subscribe({
      next: (res) => {
        this.periods.set(res.data);
        // 儀表板待開單卡片帶期進來（#1293）：清單最上面放那一期、預選它
        const period = res.data.find((p) => p.id === this.data.periodId);
        if (period) this.pick(this.periodChoice(period));
      },
      error: () => this.periods.set([]),
    });
    for (const choice of this.choices()) this.loadPreview(choice);
    if (this.data.month) this.pick(this.monthChoice(this.data.month));
  }

  private monthChoice(month: string): Choice {
    const [y, m] = month.split('-');
    const name = y === this.thisYear ? `${Number(m)} 月` : `${y} 年 ${Number(m)} 月`;
    return {
      key: `m:${month}`,
      label: `${name} · 月繳學費＋餐費`,
      input: { periodMonth: month },
      kind: 'month',
    };
  }

  private periodChoice(period: BillingPeriod): Choice {
    return {
      key: `p:${period.id}`,
      label: `${period.name} · 期繳學費`,
      input: { billingPeriodId: period.id },
      kind: 'period',
    };
  }

  /** 挑一筆：清單外的放到清單最上面，沒預覽過就去拿 */
  protected pick(choice: Choice): void {
    if (!this.choices().some((c) => c.key === choice.key)) this.extra.set(choice);
    this.picked.set(choice.key);
    if (!this.previews().has(choice.key)) this.loadPreview(choice);
  }

  protected pickKey(key: string): void {
    const choice = this.choices().find((c) => c.key === key);
    if (choice) this.pick(choice);
  }

  protected pickOtherMonth(month: string): void {
    this.otherMonth = month;
    if (/^\d{4}-\d{2}$/.test(month)) this.pick(this.monthChoice(month));
  }

  protected pickOtherPeriod(id: string | null): void {
    this.otherPeriodId = id;
    const period = this.periods().find((p) => p.id === id);
    if (period) this.pick(this.periodChoice(period));
  }

  protected loadPreview(choice: Choice): void {
    this.setPreview(choice.key, 'loading');
    this.service.preview(choice.input).subscribe({
      next: (p) => this.setPreview(choice.key, p),
      error: () => this.setPreview(choice.key, 'error'),
    });
  }

  private setPreview(key: string, state: PreviewState): void {
    this.previews.update((map) => new Map(map).set(key, state));
  }

  /** 清單每一筆右邊那句：還沒開／已開 N 張（· 可補開 M 張）／沒有要開的 */
  protected statusOf(choice: Choice): string {
    const p = this.previews().get(choice.key);
    if (p === undefined || p === 'loading') return '讀取中…';
    if (p === 'error') return '沒有讀到';
    // 月：數這個月開帳開出的張數（手動開的不算）；沒有那種帳單但學費／便當已經開過（期 run、
    // 手動或核准時開的首期）就數人 —— 不然預覽說「N 位已經開過」、清單卻寫「還沒開」
    const opened = p.invoicesAlreadyOpened
      ? `已開 ${p.invoicesAlreadyOpened} 張`
      : p.alreadyBilledStudents > 0
        ? `已開過 ${p.alreadyBilledStudents} 位`
        : null;
    if (!opened) return p.students > 0 ? '還沒開' : '沒有要開的';
    return p.students > 0 ? `${opened} · 可補開 ${p.students} 張` : opened;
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
    this.running.set(true);
    this.service.run(choice.input).subscribe({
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
