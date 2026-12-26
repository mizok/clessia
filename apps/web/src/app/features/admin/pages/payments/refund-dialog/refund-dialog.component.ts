import { Component, computed, effect, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { SkeletonModule } from 'primeng/skeleton';
import { TextareaModule } from 'primeng/textarea';
import { catchError, of, Subject, switchMap } from 'rxjs';

import {
  InvoicesService,
  PAYMENT_METHOD_LABELS,
  type Invoice,
  type PaymentMethod,
  type RefundOptions,
  type RefundPlan,
  type RefundReason,
  type RefundRequest,
  type RefundSessionState,
} from '@core/invoices.service';
import { SystemClockService } from '@core/system-clock.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { openWithdrawal } from '../../enrollments/withdraw-dialog/open-withdrawal';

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

const STATE_LABEL: Record<RefundSessionState, string> = {
  attended: '出席',
  future: '還沒上',
  absent: '缺席',
  on_leave: '請假',
  open: '沒點名',
};

const REASON_LABEL: Record<RefundReason, string> = {
  overpaid: '退多繳的',
  withdrawn: '退班後退多繳的',
  class_ended: '班結束後退多繳的',
  sessions: '有幾堂不收',
  item: '退教材或餐費',
  mistake: '收錯了，全退',
  transfer: '轉班',
};

const money = (n: number) => `${n.toLocaleString('en-US')} 元`;
const messageOf = (err: unknown): string | null =>
  (err as { error?: { error?: string } } | null)?.error?.error ?? null;

/**
 * 退費視窗（#3434 R22）：先問原因，金額由系統算、不能改；多退少退另加折扣或補收。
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
  protected readonly notes = signal<Readonly<Partial<Record<string, string>>>>({});
  protected readonly packCount = signal<number | null>(null);
  protected readonly itemId = signal<string | null>(null);
  protected readonly method = signal<PaymentMethod>('cash');
  protected readonly paidAt = signal(this.today);
  protected readonly note = signal('');

  protected readonly plan = signal<RefundPlan | null>(null);
  protected readonly planError = signal<string | null>(null);
  protected readonly asking = signal(false);
  protected readonly saving = signal(false);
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

  /** 這張單現在能選的原因：有多繳先退多繳；已退班只剩教材餐費與收錯了 */
  protected readonly choices = computed((): ReadonlyArray<{ value: Choice; label: string }> => {
    const o = this.options();
    if (!o) return [];
    const list: Choice[] = [];
    if (o.overpaid > 0) list.push('overpaid');
    else if (o.ended) list.push(...(o.items.length > 0 ? (['item'] as const) : []));
    else {
      if (this.enrollmentId()) list.push('withdraw', 'sessions');
      if (o.items.length > 0) list.push('item');
    }
    if (o.netPaid > 0) list.push('mistake');
    return list.map((value) => ({
      value,
      label: value === 'overpaid' ? `退多繳的 ${money(o.overpaid)}` : CHOICE_LABEL[value],
    }));
  });

  protected readonly endedNote = computed(() => {
    const ended = this.options()?.ended;
    if (!ended) return null;
    return ended === 'withdrawn'
      ? '已經退班了：只能退多繳的、教材或餐費，或收錯了全退。'
      : '這班已經結束了：只能退多繳的、教材或餐費，或收錯了全退。';
  });

  /** 送給 API 的那一份；還沒選齊就是 null */
  protected readonly request = computed((): RefundRequest | null => {
    const o = this.options();
    const choice = this.choice();
    if (!o || !choice || choice === 'withdraw') return null;
    const enrollmentId = this.enrollmentId() ?? undefined;
    switch (choice) {
      case 'overpaid':
        return { reason: o.ended ?? 'overpaid', enrollmentId };
      case 'mistake':
        return { reason: 'mistake', enrollmentId };
      case 'item':
        return this.itemId() ? { reason: 'item', enrollmentId, itemId: this.itemId()! } : null;
      case 'sessions': {
        if (this.pack()) {
          const n = this.packCount();
          return n && n > 0 ? { reason: 'sessions', enrollmentId, packCount: n } : null;
        }
        const ids = [...this.picked()];
        if (ids.length === 0) return null;
        const notes = Object.fromEntries(
          ids.filter((id) => this.notes()[id]?.trim()).map((id) => [id, this.notes()[id]!.trim()]),
        );
        return { reason: 'sessions', enrollmentId, sessionIds: ids, sessionNotes: notes };
      }
    }
  });

  protected readonly needsNote = (state: RefundSessionState) =>
    state === 'absent' || state === 'on_leave';

  protected readonly canSubmit = computed(
    () =>
      this.plan() !== null &&
      this.request() !== null &&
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
      p.refund > 0 ? `退 ${money(p.refund)}` : '這次不會退錢',
    ].filter(Boolean);
    return parts.join('，');
  });

  private readonly ask$ = new Subject<RefundRequest | null>();

  constructor() {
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
    // 選的東西一變就重算（金額由系統算，畫面只顯示）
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
        this.notes.set({});
        this.packCount.set(null);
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
  }

  protected toggle(id: string): void {
    this.saveError.set(null);
    this.picked.update((set) => {
      const next = new Set(set);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  protected setNote(id: string, text: string): void {
    this.saveError.set(null);
    this.notes.update((n) => ({ ...n, [id]: text }));
  }

  protected setPackCount(value: string): void {
    this.saveError.set(null);
    const n = Number(value);
    this.packCount.set(Number.isInteger(n) && n > 0 ? n : null);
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
    const p = this.plan();
    if (!req || !p || !this.canSubmit()) return;
    this.saving.set(true);
    this.saveError.set(null);
    this.service
      .refund(this.invoiceId, {
        ...req,
        method: this.method(),
        paidAt: this.paidAt(),
        note: this.note().trim() || undefined,
        expected: { lowerBy: p.lowerBy, refund: p.refund },
      })
      .subscribe({
        next: ({ data, refund }) => {
          this.messages.add({
            severity: 'success',
            summary: refund.refund > 0 ? '已退費' : '已減帳單',
            detail: [
              refund.lowerBy > 0 ? `帳單減 ${money(refund.lowerBy)}` : '',
              refund.refund > 0 ? `退 ${money(refund.refund)}` : '這次不會退錢',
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

  protected startRevoke(actionId: string): void {
    this.recharging.set(null);
    this.revoking.set(actionId);
    this.moneyReturned.set(null);
    this.sideNote.set('');
  }

  protected startRecharge(sessionId: string): void {
    this.revoking.set(null);
    this.recharging.set(sessionId);
    this.sideNote.set('');
  }

  protected cancelSide(): void {
    this.revoking.set(null);
    this.recharging.set(null);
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

  protected close(): void {
    this.ref.close(this.latest satisfies RefundDialogResult);
  }
}
