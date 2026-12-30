import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { SkeletonModule } from 'primeng/skeleton';
import { TextareaModule } from 'primeng/textarea';

import { EnrollmentsService, type Enrollment, type ResumePlan } from '@core/enrollments.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { shortDate } from '@shared/utils/schedule-effective.util';

export type ResumeTarget = Pick<Enrollment, 'id' | 'studentName' | 'className'>;
export interface ResumeResult {
  /** 減完之後多繳、可以退的 */
  readonly refundable: number;
}

type ApiError = { error?: { code?: string; message?: string } } | null;

const money = (n: number): string => `${n.toLocaleString('en-US')} 元`;

type Choice = 'reduce' | 'keep';

/** 恢復停權的視窗（#3455）：列出錯過的課，每張帳單填少收（退）多少或照收，填完才能恢復。系統只做減法 */
@Component({
  selector: 'app-resume-dialog',
  imports: [
    DialogFrameComponent,
    FormsModule,
    InlineNoticeComponent,
    RouterLink,
    SkeletonModule,
    TextareaModule,
  ],
  templateUrl: './resume-dialog.component.html',
})
export class ResumeDialogComponent {
  protected readonly ref = inject<DynamicDialogRef<ResumeDialogComponent>>(DynamicDialogRef);
  private readonly service = inject(EnrollmentsService);
  private readonly target = inject(DynamicDialogConfig).data.enrollment as ResumeTarget;

  protected readonly money = money;
  protected readonly subject = `${this.target.studentName}・${this.target.className}`;
  protected readonly plan = signal<ResumePlan | null>(null);
  protected readonly loadError = signal<string | null>(null);
  protected readonly saveError = signal<string | null>(null);
  protected readonly saving = signal(false);
  protected readonly note = signal('');
  private readonly choices = signal<Readonly<Record<string, Choice>>>({});
  private readonly amounts = signal<Readonly<Record<string, number | null>>>({});

  protected readonly rows = computed(() =>
    (this.plan()?.invoices ?? []).map((invoice) => {
      const { id, total, paid, max } = invoice;
      const cleared = paid >= total;
      const verb = cleared ? '退' : '少收';
      // 沒有預設：照收還是少收，一定要有人選
      const choice = this.choices()[id] ?? null;
      const typed = this.amounts()[id] ?? null;
      const valid = typed !== null && Number.isInteger(typed) && typed > 0 && typed <= max;
      const amount = choice === 'reduce' && valid ? typed : null;
      const left = total - (amount ?? 0);
      const refund = amount === null ? 0 : Math.max(0, paid - left);
      const invalid = choice === 'reduce' && typed !== null && !valid;
      return {
        invoice,
        verb,
        choice,
        typed,
        amount,
        refund,
        invalid,
        ready: choice === 'keep' || amount !== null,
        dates: invoice.dates.map((d) => shortDate(d)).join('、'),
        options: [
          { value: 'reduce' as const, label: `${verb}一部分` },
          { value: 'keep' as const, label: cleared ? '不退' : '全部照收' },
        ],
        effect:
          choice === null
            ? '請選一個'
            : choice === 'reduce' && amount === null
              ? `請填 1 到 ${max.toLocaleString('en-US')} 的整數`
              : `帳單會是 ${money(left)}` +
                (amount !== null && paid > 0 ? `，這次退 ${money(refund)}` : ''),
      };
    }),
  );
  /** 停權期間還沒排的課，這裡記不了少收，請人到帳單改 */
  protected readonly unscheduled = computed(() =>
    (this.plan()?.unscheduled ?? []).map(({ id, title, dates }) => ({
      id,
      title,
      text:
        dates.length > 0
          ? `${title}：停權期間 ${dates.map((d) => shortDate(d)).join('、')} 的課還沒排出來，這裡不能少收。`
          : `${title}：後面的課還沒排，算不出停權幾堂，這裡不能少收。`,
    })),
  );
  protected readonly willRefund = computed(() => this.rows().some((r) => r.refund > 0));
  protected readonly canSubmit = computed(
    () =>
      this.plan() !== null &&
      !this.saving() &&
      this.rows().every((r) => r.ready) &&
      (this.rows().length === 0 || this.note().trim() !== ''),
  );

  protected readonly pillClass =
    'flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-solid border-zinc-300 bg-white px-3 py-1 font-semibold text-zinc-900 has-checked:border-zinc-900 has-checked:ring-1 has-checked:ring-zinc-900 has-checked:ring-inset wide:min-h-10';
  protected readonly buttonClass =
    'inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid px-4 text-md font-semibold whitespace-nowrap text-zinc-900 wide:h-9';

  constructor() {
    this.load();
  }

  protected load(): void {
    this.loadError.set(null);
    this.service.resumePlan(this.target.id).subscribe({
      next: ({ data }) => {
        this.choices.set({});
        this.amounts.set({});
        this.plan.set(data);
      },
      error: (err: ApiError) =>
        this.loadError.set(err?.error?.message ?? '沒有讀到帳單，可能是連線問題，請再試一次'),
    });
  }

  protected choose(invoiceId: string, choice: Choice): void {
    this.choices.update((c) => ({ ...c, [invoiceId]: choice }));
  }

  protected setAmount(invoiceId: string, amount: number | null): void {
    this.amounts.update((a) => ({ ...a, [invoiceId]: amount }));
  }

  protected submit(): void {
    const plan = this.plan();
    if (!plan || !this.canSubmit()) return;
    this.saving.set(true);
    this.saveError.set(null);
    this.service
      .resume(this.target.id, {
        invoices: this.rows().map(({ invoice, amount }) => ({
          id: invoice.id,
          amount,
          total: invoice.total,
          paid: invoice.paid,
          dates: invoice.dates,
        })),
        newInvoicesTotal: plan.newInvoices.reduce((sum, i) => sum + i.amount, 0),
        note: this.rows().length > 0 ? this.note().trim() : null,
      })
      .subscribe({
        next: ({ data }) => this.ref.close({ refundable: data.refundable } satisfies ResumeResult),
        error: (err: ApiError) => {
          this.saving.set(false);
          this.saveError.set(err?.error?.message ?? '可能是連線問題，請再試一次');
          // 金額變了：重抓、重選，不拿舊的選擇套新的金額
          if (err?.error?.code === 'RESUME_CHANGED') {
            this.plan.set(null);
            this.load();
          }
        },
      });
  }
}
