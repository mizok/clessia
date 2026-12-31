import type { TabLifecycle } from '@core/tab-reuse.strategy';
import {
  WITHDRAW_KEPT_TEXT,
  isFreeInvoice,
  movedFromText,
  zeroItemText,
} from '@core/invoices.service';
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
import type { HttpErrorResponse } from '@angular/common/http';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { MessageService } from 'primeng/api';
import type { Subscription } from 'rxjs';

import { ChildScopeService } from '@core/child-scope.service';
import { FamilyDueService } from '@core/family-due.service';
import {
  ParentBillingService,
  type ParentInvoice,
  type ParentInvoiceListResponse,
} from '@core/parent-billing.service';
import { RouteObj } from '@core/smart-enums/routes-catalog';
import { SystemClockService } from '@core/system-clock.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { StatusDotComponent } from '@shared/components/status/status-dot/status-dot.component';
import { BackdropCloseDirective } from '@shared/directives/backdrop-close.directive';
import { HeightFollowDirective } from '@shared/directives/height-follow.directive';
import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import { mealSheet, type MealSheet } from '@shared/utils/meal-sheet.util';
import { ChildScopeGateComponent } from '../../shared/child-scope-gate/child-scope-gate.component';
import { ChildSwitcherComponent } from '../../shared/child-switcher/child-switcher.component';
import { dayLabel, siblingBill } from '../../shared/pay-due.util';
import {
  itemTypeLabel,
  PAYMENT_METHOD_LABELS,
  REPORTED_TAG,
  accountNumber,
  bandText,
  canReport,
  dueTag,
  groupInvoices,
  howToPay,
  invoicePeriodLabel,
  invoiceTitle,
  itemPeriod,
  monthDay,
  moreLabel,
  paidOn,
  reportFormError,
  reportNotice,
  rowLabel,
  statusText,
  voidedOn,
  paidLine,
  type Band,
} from './payments.util';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';

/**
 * 每頁 100（API 上限）。**待繳一次載完**（#2672）：推播指的那張可能排在第 21 張之後；
 * 待繳排在最前，沒抓齊就接著抓。已繳清逐年累積，剩下的才用「看更早的已繳清」。
 */
const PAGE_SIZE = 100;
/** 輸入框（同家長端異動申請表單） */
const FIELD =
  'w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:text-lg';

interface ReportForm {
  readonly last5: string;
  readonly amount: string;
  readonly note: string;
}

/** H7：頁面藏起來這麼久再回來就重讀（家長在櫃檯繳完、回到 LINE 點開的那一刻） */
const STALE_MS = 5 * 60_000;

type Meta = ParentInvoiceListResponse['meta'];

/** C 其他孩子一列 */
interface SiblingRow {
  readonly id: string;
  readonly name: string;
  readonly text: string;
  readonly overdue: boolean;
  readonly when: string | null;
}

/**
 * 家長繳費頁（規格 kb/wiki/specs/parent/payments.md）：色面 → 待繳 → 怎麼繳 → 其他孩子 → 已繳清 → 作廢 → 餐費連結。
 * 所有字與判準在 `payments.util.ts`／`shared/pay-due.util.ts`（純函式），這裡只接資料與動作。
 */
@Component({
  selector: 'app-payments',
  imports: [
    BackdropCloseDirective,
    ChildScopeGateComponent,
    ChildSwitcherComponent,
    DecimalPipe,
    DialogFrameComponent,
    HeightFollowDirective,
    LoadFailedComponent,
    NgTemplateOutlet,
    PageOpenComponent,
    RouterLink,
    SkeletonComponent,
    StatusDotComponent,
    TextSwapDirective,
  ],
  templateUrl: './payments.page.html',
})
export class PaymentsPage implements OnInit, TabLifecycle {
  readonly page = input.required<RouteObj>();

  private readonly childScope = inject(ChildScopeService);
  private readonly messageService = inject(MessageService);
  private readonly billingService = inject(ParentBillingService);
  private readonly family = inject(FamilyDueService);
  protected readonly today = inject(SystemClockService).todayTaipei;

  /** 目前孩子的帳單 meta；換孩子時清成 null（A11：不留上一個孩子的數字） */
  protected readonly meta = signal<Meta | null>(null);
  protected readonly invoices = signal<ParentInvoice[]>([]);
  private readonly currentPage = signal(1);
  protected readonly loading = signal(false);
  /** 第一頁讀不到（H4） */
  protected readonly failed = signal(false);
  /** 「看更多」讀不到（E6）：已載入的列照留 */
  protected readonly moreFailed = signal(false);

  protected readonly copiedText = signal<string | null>(null);
  /** 剛複製的是什麼（帳號／金額／帳戶資訊），給螢幕閱讀器的 status 唸 */
  protected readonly copiedWhat = signal('');

  protected readonly selected = signal<ParentInvoice | null>(null);
  /** 打開的這張的訂餐表（擁有者 12-08）：沒餐費明細不讀也不畫；`failed`＝讀不到 */
  protected readonly mealSheet = signal<MealSheet | 'failed' | null>(null);
  private mealSheetSub: Subscription | null = null;
  /** R5-7：明細裡打開「我已轉帳」表單；null＝看明細 */
  protected readonly reportForm = signal<ReportForm | null>(null);
  protected readonly reportError = signal<string | null>(null);
  protected readonly reportSending = signal(false);
  private readonly detailDialog = viewChild<ElementRef<HTMLDialogElement>>('detailDialog');
  private readonly howTitle = viewChild<ElementRef<HTMLElement>>('howTitle');

  protected readonly childName = computed(() => this.childScope.activeChild()?.name ?? '');
  /** A13：孩子清單讀不到或沒綁孩子 —— 下面是 child-scope-gate */
  private readonly noKids = computed(
    () =>
      this.childScope.status() === 'failed' ||
      (this.childScope.status() === 'ready' && this.childScope.children().length === 0),
  );
  private readonly others = computed(() =>
    this.childScope.children().filter((k) => k.id !== this.childScope.activeChildId()),
  );
  /** 全家摘要讀完了沒：每個其他孩子不是讀到就是讀不到（單一孩子＝沒有要等的） */
  private readonly familySettled = computed(() =>
    this.others().every(
      (k) => this.family.failedIds().has(k.id) || this.family.dues().some((d) => d.id === k.id),
    ),
  );
  private readonly siblingsDue = computed(() => {
    const ids = new Set(this.others().map((k) => k.id));
    return this.family.dues().filter((d) => ids.has(d.id) && d.totalDue > 0);
  });
  private readonly anySiblingFailed = computed(() =>
    this.others().some((k) => this.family.failedIds().has(k.id)),
  );

  /** ③A 色面；null＝骨架（A10／A11），A13 是 `{ title: ['繳費', ''] }` */
  protected readonly band = computed((): Band | null => {
    if (this.noKids()) return { title: ['繳費', ''], sub: '', stats: false };
    const meta = this.meta();
    if (meta === null && !this.failed()) return null;
    return bandText(
      this.childName(),
      meta,
      {
        settled: this.familySettled(),
        anyDue: this.siblingsDue().length > 0,
        anyFailed: this.anySiblingFailed(),
      },
      this.today(),
    );
  });

  protected readonly groups = computed(() => groupInvoices(this.invoices()));
  /** 帳單分屬兩間以上分校才寫分校名（帳戶不同，要知道匯到哪個；#3298） */
  protected readonly showCampus = computed(
    () => new Set(this.invoices().map((i) => i.campusName)).size > 1,
  );
  protected readonly hasMore = computed(() => this.invoices().length < (this.meta()?.total ?? 0));
  protected readonly moreLabel = computed(() =>
    moreLabel(this.meta()?.counts ?? { pending: 0, paid: 0, voided: 0, free: 0 }, this.groups()),
  );

  /** ③C：全家摘要讀完才畫；照孩子清單順序；讀不到的不略過 */
  protected readonly siblingRows = computed((): SiblingRow[] => {
    if (!this.familySettled()) return [];
    const today = this.today();
    return this.others().flatMap((k): SiblingRow[] => {
      if (this.family.failedIds().has(k.id))
        return [{ id: k.id, name: k.name, text: '帳單沒讀到', overdue: false, when: null }];
      const due = this.family.dues().find((d) => d.id === k.id);
      if (!due || due.totalDue <= 0) return [];
      return [{ id: k.id, name: k.name, ...siblingBill(due, today) }];
    });
  });

  /** ③D 怎麼繳：帳戶與電話同一組孩子（Q6） */
  protected readonly how = computed(() => {
    const meta = this.meta();
    return howToPay(
      {
        name: this.childName(),
        totalDue: meta?.totalDue ?? 0,
        paymentInfo: meta?.paymentInfo ?? [],
        contacts: meta?.contacts ?? [],
      },
      this.familySettled() ? this.siblingsDue() : [],
      this.familySettled() && this.anySiblingFailed(),
    );
  });

  /** D7：這個孩子只有一張待繳、而且還能回報 → 怎麼繳那段直接給「我已轉帳」（多張要先選是哪張） */
  protected readonly soleReportable = computed((): ParentInvoice | null => {
    const pending = this.groups().pending;
    return this.meta()?.counts.pending === 1 && pending.length === 1 && canReport(pending[0]!)
      ? pending[0]!
      : null;
  });

  protected readonly field = FIELD;
  protected readonly withdrawKeptText = WITHDRAW_KEPT_TEXT;
  protected readonly reportedTag = REPORTED_TAG;
  protected readonly canReport = canReport;
  protected readonly reportNotice = reportNotice;
  protected readonly itemTypeLabel = itemTypeLabel;
  protected readonly paymentMethodLabels = PAYMENT_METHOD_LABELS;
  protected readonly accountNumber = accountNumber;
  protected readonly monthDay = monthDay;
  protected readonly dayLabel = dayLabel;
  protected readonly title = invoiceTitle;
  protected readonly periodLabel = invoicePeriodLabel;
  protected readonly itemPeriod = itemPeriod;
  protected readonly movedFromText = movedFromText;
  protected readonly paidLine = paidLine;
  protected readonly paidOn = paidOn;
  protected readonly voidedOn = voidedOn;
  protected dueTag(invoice: ParentInvoice) {
    return dueTag(invoice, this.today());
  }
  protected statusText(invoice: ParentInvoice): string {
    return statusText(invoice, this.today());
  }
  /** 還沒結完的（多退、退班結算中 #3512）與不用繳的（#3469）不畫綠勾 */
  protected paidTone(invoice: ParentInvoice): 'inactive' | 'done' {
    const settling = invoice.withdrawal !== null && !invoice.withdrawal.kept;
    return invoice.status === 'overrefunded' || settling || isFreeInvoice(invoice)
      ? 'inactive'
      : 'done';
  }
  protected readonly isFreeInvoice = isFreeInvoice;
  protected readonly zeroItemText = zeroItemText;
  protected rowLabel(invoice: ParentInvoice): string {
    return rowLabel(invoice, this.today());
  }
  protected siblingLabel(r: SiblingRow): string {
    return `看${r.name}的帳單，${r.text}${r.when ? `，${r.when}` : ''}`;
  }

  /** 負數寫 U+2212（明細的調整項、付款紀錄的退款） */
  protected signed(n: number): string {
    return (n < 0 ? '−' : '') + Math.abs(n).toLocaleString('en-US');
  }

  private hiddenAt: number | null = null;
  /** `?invoice=<id>`（課表「待繳費」的「看帳單」，#3375）：讀到那張就開它的明細，只開一次 */
  private wantInvoice = inject(ActivatedRoute).snapshot.queryParamMap.get('invoice');

  constructor() {
    // 換孩子：列表立刻清空、對話框關掉、讀新孩子的第一頁（H8）
    // 同一個孩子不重來：常駐離開期間孩子被別頁換走又換回，回來時 effect 會再跑一次（#3195）——
    // 那次不清列表，交給 onTabResume 走 H7 的重讀
    effect(() => {
      const childId = this.childScope.activeChildId();
      if (!childId || childId === this.loadedChild) return;
      this.loadedChild = childId;
      untracked(() => {
        this.meta.set(null);
        this.invoices.set([]);
        this.closeDetail();
        this.load(childId, 1);
      });
    });
    // 孩子清單變了就重讀全家摘要（C、D 的資料；原本在 sibling-dues 元件裡，Q2 搬過來）
    effect(() => {
      this.childScope.children();
      untracked(() => this.family.refresh());
    });
    // H7：藏起來 ≥ 5 分鐘再回來就重讀（不清空、不閃骨架）
    const onVisibility = () => {
      if (!this.tabActive) return;
      if (document.visibilityState === 'hidden') {
        this.hiddenAt = Date.now();
        return;
      }
      const away = this.hiddenAt === null ? 0 : Date.now() - this.hiddenAt;
      this.hiddenAt = null;
      const childId = this.childScope.activeChildId();
      if (away >= STALE_MS && childId) {
        this.load(childId, 1);
        this.family.refresh();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    inject(DestroyRef).onDestroy(() => {
      document.removeEventListener('visibilitychange', onVisibility);
      this.loadSub?.unsubscribe();
    });
  }

  ngOnInit(): void {
    this.childScope.load();
  }

  protected copy(text: string, what: string): void {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        this.copiedText.set(text);
        this.copiedWhat.set(what);
      })
      .catch(() =>
        this.messageService.add({
          severity: 'warn',
          summary: matchMedia('(pointer: coarse)').matches
            ? '無法自動複製，請長按文字複製'
            : '無法自動複製，請選取文字後複製',
        }),
      );
  }

  protected openDetail(invoice: ParentInvoice): void {
    this.selected.set(invoice);
    this.loadMealSheet(invoice);
    queueMicrotask(() => this.detailDialog()?.nativeElement.showModal());
  }

  /** 先退場，退完 close 事件再叫一次這支才清內容（#3175） */
  protected closeDetail(): void {
    const dialog = this.detailDialog()?.nativeElement;
    if (dialog?.open) return leaveOverlay(dialog);
    this.selected.set(null);
    this.mealSheetSub?.unsubscribe();
    this.mealSheet.set(null);
    this.cancelReport();
  }

  private loadMealSheet(invoice: ParentInvoice): void {
    this.mealSheetSub?.unsubscribe();
    this.mealSheet.set(null);
    if (!invoice.items.some((item) => item.type === 'meal')) return;
    this.mealSheetSub = this.billingService.mealRecords(invoice.id).subscribe({
      next: (res) => this.mealSheet.set(mealSheet(res.data)),
      error: () => this.mealSheet.set('failed'),
    });
  }

  /** R5-7「我已轉帳」：在明細對話框裡換成表單，金額預填這張還要繳的 */
  protected openReport(invoice: ParentInvoice): void {
    if (this.selected()?.id !== invoice.id) this.openDetail(invoice);
    this.reportError.set(null);
    this.reportForm.set({ last5: '', amount: String(invoice.total - invoice.netPaid), note: '' });
  }

  protected cancelReport(): void {
    this.reportForm.set(null);
    this.reportError.set(null);
  }

  protected patchReport(key: keyof ReportForm, value: string): void {
    const form = this.reportForm();
    if (!form) return;
    this.reportForm.set({ ...form, [key]: value });
    this.reportError.set(null);
  }

  protected submitReport(event: Event): void {
    event.preventDefault();
    const form = this.reportForm();
    const invoice = this.selected();
    if (!form || !invoice || this.reportSending()) return;
    const invalid = reportFormError(form);
    if (invalid) {
      this.reportError.set(invalid);
      return;
    }
    this.reportSending.set(true);
    this.billingService
      .report(invoice.id, {
        last5: form.last5.trim() || undefined,
        amount: form.amount.trim() ? Number(form.amount.trim()) : undefined,
        note: form.note.trim() || undefined,
      })
      .subscribe({
        next: ({ data }) => {
          this.reportSending.set(false);
          const updated = { ...invoice, report: data };
          this.invoices.update((list) => list.map((i) => (i.id === invoice.id ? updated : i)));
          this.selected.set(updated);
          this.cancelReport();
          this.messageService.add({ severity: 'success', summary: '已告訴櫃檯，對完帳會更新' });
        },
        error: (err: HttpErrorResponse) => {
          this.reportSending.set(false);
          const code = (err.error as { code?: string } | null)?.code;
          if (code === 'ALREADY_REPORTED') {
            // 另一支手機先報了：重讀，畫面換成「等櫃檯確認」
            this.messageService.add({ severity: 'info', summary: '這張已經回報過了，等櫃檯確認' });
            this.retry();
            return;
          }
          if (code === 'INVOICE_SETTLED' || code === 'INVOICE_VOIDED') {
            this.messageService.add({
              severity: 'info',
              summary: code === 'INVOICE_SETTLED' ? '這張帳單已經繳清了' : '這張帳單已作廢，不用繳',
            });
            this.retry();
            return;
          }
          this.reportError.set('沒有送出，請再試一次');
        },
      });
  }

  /** G5「看怎麼繳」：關對話框、捲到怎麼繳、焦點落在它的 h2 */
  protected goHow(): void {
    this.closeDetail();
    queueMicrotask(() => {
      const h2 = this.howTitle()?.nativeElement;
      h2?.scrollIntoView({ block: 'start' });
      h2?.focus();
    });
  }

  protected retry(): void {
    const childId = this.childScope.activeChildId();
    if (childId) this.load(childId, 1);
  }

  protected loadMore(): void {
    const childId = this.childScope.activeChildId();
    if (childId) this.load(childId, this.currentPage() + 1, true);
  }

  /** 上次整頁載入的孩子：換孩子的 effect 去重、onTabResume 判斷離開期間換了沒 */
  private loadedChild: string | null = null;
  /** 底部列分頁常駐（#3195）：被收進快取時 false——回前景重讀不接 */
  private tabActive = true;

  onTabPause(): void {
    this.tabActive = false;
    this.hiddenAt = null;
  }

  /** 回來：同一個孩子就走 H7 的重讀（不清空、不閃骨架）＋全家摘要；換了交給換孩子的 effect */
  onTabResume(): void {
    this.tabActive = true;
    const childId = this.childScope.activeChildId();
    if (!childId || childId !== this.loadedChild) return;
    this.load(childId, 1);
    this.family.refresh();
  }

  /** 換孩子很快（A→B→A）時，上一個請求晚到不能蓋掉現在這個孩子的 —— 新的一發出就取消舊的（#1978） */
  private loadSub?: Subscription;

  private load(childId: string, page: number, append = false): void {
    this.loading.set(true);
    if (append) this.moreFailed.set(false);
    else this.failed.set(false);

    this.loadSub?.unsubscribe();
    this.loadSub = this.billingService.list({ childId, page, pageSize: PAGE_SIZE }).subscribe({
      next: (res) => {
        if (!append) this.closeDetail();
        this.invoices.set(append ? [...this.invoices(), ...res.data] : res.data);
        this.meta.set(res.meta);
        this.currentPage.set(page);
        this.loading.set(false);
        const wanted = this.invoices().find((i) => i.id === this.wantInvoice);
        if (wanted) {
          this.wantInvoice = null;
          this.openDetail(wanted);
        }
        // 待繳排在最前：已載張數還沒蓋過待繳張數就接著抓（#2672）
        if (this.invoices().length < res.meta.counts.pending && this.hasMore()) {
          this.load(childId, page + 1, true);
        }
      },
      error: () => {
        this.loading.set(false);
        if (append) {
          this.moreFailed.set(true);
          return;
        }
        this.failed.set(true);
        this.meta.set(null);
        this.invoices.set([]);
      },
    });
  }
}
