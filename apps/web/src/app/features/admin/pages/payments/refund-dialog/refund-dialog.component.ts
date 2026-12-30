import { Component, computed, effect, inject, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { SkeletonModule } from 'primeng/skeleton';
import { TextareaModule } from 'primeng/textarea';
import { catchError, of, Subject, switchMap } from 'rxjs';

import { ClassSettlementsService } from '@core/class-settlements.service';
import {
  InvoicesService,
  PAYMENT_METHOD_LABELS,
  type Invoice,
  type PaymentMethod,
  type RefundOptions,
  type RefundPlan,
  type RefundReason,
  type RefundRequest,
  type RefundSessionMark,
  type RefundSessionState,
} from '@core/invoices.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { SystemClockService } from '@core/system-clock.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { openWithdrawal } from '../../enrollments/withdraw-dialog/open-withdrawal';
import { openArrivalsReminder } from '../unpaid-arrivals/arrivals-reminder-dialog.component';
import { PRINT_BLOCKED_TOAST } from '../print-doc';
import { RefundProofPrintComponent } from '../refund-proof-print/refund-proof-print.component';

/** 視窗關掉時帶回：更新後的帳單、`'reload'`（退班視窗改了帳，要重讀）、或沒動 */
export type RefundDialogResult = Invoice | 'reload' | undefined;

/** 先問原因（R22）。`withdraw`＝他不來了，開退班視窗、不走這裡的 API */
type Choice = 'overpaid' | 'withdraw' | 'sessions' | 'item' | 'mistake';

const CHOICE_LABEL: Record<Choice, string> = {
  overpaid: '退多繳的',
  withdraw: '他不來了',
  sessions: '還會來，有幾堂不收',
  item: '退教材或餐費',
  mistake: '收錯了，全退',
};

/** 「已不收 N 元」帶金額和〔補收〕，在 template 寫 */
const MARK_LABEL: Record<Exclude<RefundSessionMark, 'waived'>, string> = {
  recharged: '已補收',
  kept: '之前決定不退',
  class_cancel: '停課的堂到停課名單改',
  deducted: '停權，開帳時已扣',
  // 可能開帳時扣過、也可能照原價收：不能說「處理過」（計畫席 12-27）
  handled: '停權沒來，先看帳單明細有沒有扣過',
  suspended: '停權沒來',
};
const STATE_LABEL: Record<RefundSessionState, string> = {
  attended: '出席',
  future: '還沒上',
  absent: '缺席',
  on_leave: '請假',
  open: '沒點名',
  cancelled: '停課',
  class_ended: '收班取消',
};

const REASON_LABEL: Record<RefundReason, string> = {
  overpaid: '退多繳的',
  withdrawn: '退班後退多繳的',
  class_ended: '班結束後退多繳的',
  sessions: '有幾堂不收',
  item: '退教材或餐費',
  mistake: '收錯了，全退',
  transfer: '轉班',
  withdrawal_settle: '退班時的決定',
  class_end_settle: '班結束時的決定',
  keep_overpaid: '決定不退多繳的',
};

const money = (n: number) => `${n.toLocaleString('en-US')} 元`;
/** 金額、堂數只收大於 0 的整數；其他當沒填（API 也擋） */
const positiveInt = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const messageOf = (err: unknown): string | null =>
  (err as { error?: { error?: string } } | null)?.error?.error ?? null;

/**
 * 退費視窗（#3434 R22）：先問原因，少收多少由財務自己填（擁有者 12-27），系統只做減法；
 * 勾哪幾堂選填、只當紀錄。
 * 同一個視窗也撤回最近一筆退費、補收之前不收的堂。從帳單詳情的〔退費〕開。
 */
@Component({
  selector: 'app-refund-dialog',
  providers: [DialogService],
  imports: [
    FormsModule,
    SkeletonModule,
    TextareaModule,
    DialogFrameComponent,
    InlineNoticeComponent,
    RefundProofPrintComponent,
    RouterLink,
  ],
  templateUrl: './refund-dialog.component.html',
})
export class RefundDialogComponent {
  protected readonly ref = inject<DynamicDialogRef<RefundDialogComponent>>(DynamicDialogRef);
  private readonly service = inject(InvoicesService);
  private readonly messages = inject(MessageService);
  private readonly dialogs = inject(DialogService);
  protected readonly today = inject(SystemClockService).todayTaipei();
  private readonly invoiceId = (inject(DynamicDialogConfig).data.invoice as Invoice).id;

  protected readonly options = signal<RefundOptions | null>(null);
  protected readonly loadError = signal<string | null>(null);
  protected readonly enrollmentId = signal<string | null>(null);
  protected readonly choice = signal<Choice | null>(null);
  protected readonly picked = signal<ReadonlySet<string>>(new Set());
  protected readonly packCount = signal<number | null>(null);
  protected readonly amount = signal<number | null>(null);
  protected readonly itemId = signal<string | null>(null);
  protected readonly method = signal<PaymentMethod>('cash');
  protected readonly paidAt = signal(this.today);
  protected readonly note = signal('');

  protected readonly plan = signal<RefundPlan | null>(null);
  protected readonly planError = signal<string | null>(null);
  protected readonly asking = signal(false);
  protected readonly saving = signal(false);
  /** 退到錢存好：換成結果畫面，可印退費證明（#3505）；只減帳單的照舊直接關 */
  protected readonly done = signal<{
    readonly amount: number;
    readonly receiptNo: number | null;
    readonly paymentId: string;
  } | null>(null);
  /** 班結束了、這張少收或照收還沒決定的是哪一班（#3404）：提醒到名單處理，不擋。讀不到就不寫 */
  protected readonly undecided = signal<string | null>(null);
  protected readonly classSettlePath = RoutesCatalog.ADMIN_CLASS_SETTLE.absolutePath;
  private readonly proofPrint = viewChild.required(RefundProofPrintComponent);
  protected readonly saveError = signal<string | null>(null);

  /** 撤回、補收的確認列：一次只開一個 */
  protected readonly revoking = signal<string | null>(null);
  protected readonly recharging = signal<string | null>(null);
  protected readonly moneyReturned = signal<boolean | null>(null);
  protected readonly sideNote = signal('');
  /** 撤回、補收改了帳：關窗時帶回最新的帳單 */
  private latest: Invoice | undefined;

  protected readonly methodOptions = (Object.keys(PAYMENT_METHOD_LABELS) as PaymentMethod[]).map(
    (value) => ({ value, label: PAYMENT_METHOD_LABELS[value] }),
  );
  protected readonly stateLabel = STATE_LABEL;
  protected readonly markLabel = MARK_LABEL;
  protected readonly reasonLabel = REASON_LABEL;
  protected readonly money = money;
  protected readonly pillClass =
    'flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-solid border-zinc-300 bg-white px-3 py-1 font-semibold text-zinc-900 has-checked:border-zinc-900 has-checked:ring-1 has-checked:ring-zinc-900 has-checked:ring-inset wide:min-h-10';
  protected readonly buttonClass =
    'inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid px-4 text-md font-semibold whitespace-nowrap text-zinc-900 wide:h-9';
  protected readonly primaryClass =
    'border-accent-vivid bg-accent-vivid hover:bg-accent-vivid-2 disabled:cursor-not-allowed disabled:opacity-55';
  protected readonly linkClass =
    'cursor-pointer border-0 bg-transparent p-0 text-sm font-semibold text-zinc-900 underline disabled:cursor-not-allowed disabled:text-zinc-400 disabled:no-underline';

  protected readonly subject = computed(() => {
    const o = this.options();
    const e = o?.enrollments.find((x) => x.id === this.enrollmentId());
    return e ? `${e.studentName}・${e.className}` : (o?.enrollments[0]?.studentName ?? '');
  });
  protected readonly pack = computed(
    () => this.options()?.enrollments.find((e) => e.id === this.enrollmentId())?.pack ?? false,
  );
  /** 已退班、剩 0 堂的堂數制：只填金額（#3477 (c)，退班時沒用完的堂數已經收回） */
  protected readonly packAmountOnly = computed(
    () =>
      this.pack() && this.options()?.packRemaining === 0 && this.options()?.ended === 'withdrawn',
  );

  /** 這張單現在能選的原因：有多繳先退多繳；已退班的也能再退學費（填金額），只是不用開退班視窗 */
  protected readonly choices = computed((): ReadonlyArray<{ value: Choice; label: string }> => {
    const o = this.options();
    if (!o) return [];
    const list: Choice[] = [];
    if (o.overpaid > 0) list.push('overpaid');
    else {
      if (this.enrollmentId() && !o.ended) list.push('withdraw');
      if (this.enrollmentId()) list.push('sessions');
      if (o.items.length > 0) list.push('item');
    }
    if (o.netPaid > 0) list.push('mistake');
    return list.map((value) => ({
      value,
      label:
        value === 'overpaid'
          ? `退多繳的 ${money(o.overpaid)}`
          : value === 'sessions' && o.ended
            ? '退一部分學費'
            : CHOICE_LABEL[value],
    }));
  });

  protected readonly endedNote = computed(() => {
    const ended = this.options()?.ended;
    if (!ended) return null;
    return ended === 'withdrawn' ? '已經退班了。' : '這班已經結束了。';
  });

  /** 已繳清寫「退多少」，沒繳清寫「少收多少」（存的都是帳單少收多少） */
  protected readonly amountLabel = computed(() => {
    const o = this.options();
    return o && o.netPaid >= o.total ? '退多少' : '少收多少';
  });

  /** 上課狀況：只列事實，不列一堂多少錢（擁有者 12-27） */
  protected readonly attendanceText = computed(() => {
    const sessions = this.options()?.sessions ?? [];
    if (sessions.length === 0) return null;
    const count = (state: RefundSessionState) => sessions.filter((s) => s.state === state).length;
    const parts = (
      ['attended', 'on_leave', 'absent', 'open', 'future', 'cancelled', 'class_ended'] as const
    )
      .filter((state) => count(state) > 0)
      .map((state) => `${STATE_LABEL[state]} ${count(state)} 堂`);
    const deducted = sessions.filter((s) => s.mark === 'deducted').length;
    return `這期排了 ${sessions.length} 堂：${parts.join('、')}${deducted ? `；開帳時已扣停權 ${deducted} 堂` : ''}`;
  });

  protected readonly selectedItem = computed(
    () => this.options()?.items.find((i) => i.id === this.itemId()) ?? null,
  );
  /** 教材雜項要填金額（上限那一項）；餐費照單價退沒吃的 */
  protected readonly itemNeedsAmount = computed(() => this.selectedItem()?.type === 'misc');

  /** 送給 API 的那一份；還沒選齊就是 null */
  protected readonly request = computed((): RefundRequest | null => {
    const o = this.options();
    const choice = this.choice();
    if (!o || !choice || choice === 'withdraw') return null;
    // 一張好幾班要先選班，不然伺服器只會回「請先選退哪一班」（#3540：沒選班就出紅字、主鈕寫減帳單）
    if (o.enrollments.length > 1 && !this.enrollmentId()) return null;
    const enrollmentId = this.enrollmentId() ?? undefined;
    const amount = this.amount();
    switch (choice) {
      case 'overpaid':
        return { reason: o.ended ?? 'overpaid', enrollmentId };
      case 'mistake':
        return { reason: 'mistake', enrollmentId };
      case 'item': {
        const itemId = this.itemId();
        if (!itemId) return null;
        if (!this.itemNeedsAmount()) return { reason: 'item', enrollmentId, itemId };
        return amount ? { reason: 'item', enrollmentId, itemId, amount } : null;
      }
      case 'sessions': {
        if (!amount) return null;
        if (this.packAmountOnly()) return { reason: 'sessions', enrollmentId, amount };
        if (this.pack()) {
          const n = this.packCount();
          return n ? { reason: 'sessions', enrollmentId, packCount: n, amount } : null;
        }
        const ids = [...this.picked()];
        return {
          reason: 'sessions',
          enrollmentId,
          amount,
          ...(ids.length ? { sessionIds: ids } : {}),
        };
      }
    }
  });

  /** 主鈕照會做的事寫；試算還沒回來時先照有沒有繳過錢猜（沒繳過不可能退錢），不要一律寫減帳單（#3540） */
  protected readonly submitLabel = computed(() => {
    const p = this.plan();
    const refund = p ? p.refund > 0 : (this.options()?.netPaid ?? 0) > 0;
    return refund ? '退費' : '減帳單';
  });

  /** 少收、退教材餐費、收錯了要寫原因；退多繳的不問（同 API NOTE_REQUIRED） */
  protected readonly noteRequired = computed(() =>
    ['sessions', 'item', 'mistake'].includes(this.request()?.reason ?? ''),
  );

  protected readonly canSubmit = computed(
    () =>
      this.plan() !== null &&
      this.request() !== null &&
      (!this.noteRequired() || this.note().trim() !== '') &&
      !this.asking() &&
      !this.saving() &&
      this.planError() === null,
  );

  /** 底部那句：帳單減多少、退多少 */
  protected readonly totalText = computed(() => {
    const p = this.plan();
    if (!p || !this.request()) return null;
    const parts = [
      p.lowerBy > 0 ? `帳單減 ${money(p.lowerBy)}` : '',
      `這次退 ${money(p.refund)}`,
    ].filter(Boolean);
    return parts.join('，');
  });

  private readonly ask$ = new Subject<RefundRequest | null>();

  constructor() {
    inject(ClassSettlementsService)
      .undecidedInvoices()
      .pipe(takeUntilDestroyed())
      .subscribe((ids) => this.undecided.set(ids.get(this.invoiceId) ?? null));
    this.ask$
      .pipe(
        // ponytail: 不 debounce，switchMap 取消上一個；打字太頻繁再加
        switchMap((req) => {
          if (!req) return of(null);
          return this.service.previewRefund(this.invoiceId, req).pipe(
            catchError((err: unknown) => {
              this.planError.set(messageOf(err) ?? '算不出來，可能是連線問題，請再試一次');
              return of(null);
            }),
          );
        }),
        takeUntilDestroyed(),
      )
      .subscribe((res) => {
        this.plan.set(res?.data ?? null);
        this.asking.set(false);
      });
    // 選的、填的一變就重算退多少（系統只做減法）
    effect(() => {
      const req = this.request();
      // saveError 不在這裡清：409 後重讀選項也會讓 request 重算，清了就看不到被擋的原因
      this.planError.set(null);
      this.asking.set(req !== null);
      if (req === null) this.plan.set(null);
      this.ask$.next(req);
    });
    this.load();
  }

  private load(enrollmentId?: string): void {
    this.service.refundOptions(this.invoiceId, enrollmentId).subscribe({
      next: ({ data }) => {
        this.options.set(data);
        this.enrollmentId.set(data.enrollmentId);
        this.picked.set(new Set(data.sessions.filter((s) => s.defaultOn).map((s) => s.id)));
        this.packCount.set(null);
        this.amount.set(null);
        const choices = this.choices();
        // 只剩一個能選就幫他選好；有多繳一定是退多繳
        if (!this.choices().some((c) => c.value === this.choice())) {
          this.choice.set(choices.length === 1 || data.overpaid > 0 ? choices[0]!.value : null);
        }
      },
      error: (err: unknown) =>
        this.loadError.set(messageOf(err) ?? '沒有讀到帳單，可能是連線問題，請再試一次'),
    });
  }

  protected chooseEnrollment(id: string): void {
    this.saveError.set(null);
    this.enrollmentId.set(id);
    this.load(id);
  }

  protected chooseReason(value: Choice): void {
    this.saveError.set(null);
    this.choice.set(value);
  }

  protected chooseItem(id: string): void {
    this.saveError.set(null);
    this.itemId.set(id);
    this.amount.set(null);
  }

  protected toggle(id: string): void {
    this.saveError.set(null);
    this.picked.update((set) => {
      const next = new Set(set);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  protected setPackCount(value: string): void {
    this.saveError.set(null);
    this.packCount.set(positiveInt(value));
  }

  protected setAmount(value: string): void {
    this.saveError.set(null);
    this.amount.set(positiveInt(value));
  }

  /** 他不來了：開退班視窗（退班視窗自己算清帳單、堂數、餐費），這個視窗關掉讓帳單重讀 */
  protected openWithdraw(): void {
    const o = this.options();
    const e = o?.enrollments.find((x) => x.id === this.enrollmentId());
    if (!e) return;
    openWithdrawal({ dialogs: this.dialogs, container: null }, e).subscribe((toast) => {
      this.messages.add(toast);
      this.ref.close('reload' satisfies RefundDialogResult);
    });
  }

  protected submit(): void {
    const req = this.request();
    const o = this.options();
    if (!req || !o || !this.plan() || !this.canSubmit()) return;
    this.saving.set(true);
    this.saveError.set(null);
    this.service
      .refund(this.invoiceId, {
        ...req,
        method: this.method(),
        paidAt: this.paidAt(),
        note: this.note().trim() || undefined,
        // 比對畫面上方那份（選項），別人中途收款才擋得到（#3434 二讀 3）
        expected: { total: o.total, netPaid: o.netPaid },
      })
      .subscribe({
        next: ({ data, refund, paymentId, receiptNo, arrivalsToMark }) => {
          openArrivalsReminder(this.dialogs, arrivalsToMark);
          if (paymentId) {
            this.latest = data;
            this.saving.set(false);
            this.done.set({ amount: refund.refund, receiptNo, paymentId });
            return;
          }
          this.messages.add({
            severity: 'success',
            summary: refund.refund > 0 ? '已退費' : '已減帳單',
            detail: [
              refund.lowerBy > 0 ? `帳單減 ${money(refund.lowerBy)}` : '',
              `這次退 ${money(refund.refund)}`,
            ]
              .filter(Boolean)
              .join('，'),
          });
          this.ref.close(data satisfies RefundDialogResult);
        },
        error: (err: unknown) => {
          this.saving.set(false);
          this.saveError.set(messageOf(err) ?? '沒有退成，請稍後再試');
          // 視窗開著時帳單變了：重讀選項、重算
          if ((err as { status?: number }).status === 409)
            this.load(this.enrollmentId() ?? undefined);
        },
      });
  }

  /** 錢記在作廢的舊單上（重開搬過來的）只剩「給了」一個選項，先選好 */
  protected startRevoke(actionId: string, moneyOnVoided = false, keptOverpaid = false): void {
    this.recharging.set(null);
    this.rechargingAction.set(null);
    this.revoking.set(actionId);
    // 決定不退那筆沒有錢：不問錢給了沒（#3477 PR2）
    this.moneyReturned.set(keptOverpaid ? false : moneyOnVoided ? true : null);
    this.sideNote.set('');
  }

  protected startRecharge(sessionId: string): void {
    this.revoking.set(null);
    this.rechargingAction.set(null);
    this.recharging.set(sessionId);
    this.sideNote.set('');
  }

  protected cancelSide(): void {
    this.revoking.set(null);
    this.recharging.set(null);
    this.rechargingAction.set(null);
  }

  protected confirmRevoke(): void {
    const actionId = this.revoking();
    const returned = this.moneyReturned();
    if (!actionId || returned === null || !this.sideNote().trim()) return;
    this.saving.set(true);
    this.service
      .revokeRefund(this.invoiceId, actionId, {
        moneyReturned: returned,
        note: this.sideNote().trim(),
      })
      .subscribe(this.sideWrite('已撤回這筆退費'));
  }

  protected confirmRecharge(): void {
    const sessionId = this.recharging();
    const enrollmentId = this.enrollmentId();
    if (!sessionId || !enrollmentId || !this.sideNote().trim()) return;
    this.saving.set(true);
    this.service
      .recharge(this.invoiceId, {
        enrollmentId,
        sessionIds: [sessionId],
        note: this.sideNote().trim(),
      })
      .subscribe(this.sideWrite('已補收這堂'));
  }

  /** 退班時少收、列不出堂的那筆：整筆補收（#3477） */
  protected readonly rechargingAction = signal<string | null>(null);

  protected startRechargeAction(actionId: string): void {
    this.cancelSide();
    this.sideNote.set('');
    this.rechargingAction.set(actionId);
  }

  protected confirmRechargeAction(): void {
    const actionId = this.rechargingAction();
    if (!actionId || !this.sideNote().trim()) return;
    this.saving.set(true);
    this.service
      .recharge(this.invoiceId, { actionId, note: this.sideNote().trim() })
      .subscribe(this.sideWrite('已加回帳單'));
  }

  /** 撤回、補收：成功就留在視窗、重讀選項；擋下來把那句話寫在確認列上 */
  private sideWrite(summary: string) {
    return {
      next: ({ data }: { data: Invoice }) => {
        this.latest = data;
        this.saving.set(false);
        this.cancelSide();
        this.messages.add({ severity: 'success', summary });
        this.load(this.enrollmentId() ?? undefined);
      },
      error: (err: unknown) => {
        this.saving.set(false);
        this.saveError.set(messageOf(err) ?? '沒有改成，請稍後再試');
      },
    };
  }

  /** 正本與補印同一支；要在點擊的同一個 tick 呼叫（先開視窗再讀快照） */
  protected printProof(paymentId: string, reprint: boolean): void {
    this.proofPrint()
      .print(this.service.refundProof(this.invoiceId, paymentId), reprint)
      .then((r) => {
        if (r === 'blocked') this.messages.add(PRINT_BLOCKED_TOAST);
      })
      .catch((err: unknown) =>
        this.messages.add({
          severity: 'error',
          summary: '印不出退費證明',
          detail: messageOf(err) ?? '請稍後再試',
        }),
      );
  }

  protected close(): void {
    this.ref.close(this.latest satisfies RefundDialogResult);
  }
}
