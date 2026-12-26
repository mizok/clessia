import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { SkeletonModule } from 'primeng/skeleton';
import { TextareaModule } from 'primeng/textarea';

import {
  EnrollmentsService,
  type Enrollment,
  type ResumeChoice,
  type ResumePlan,
} from '@core/enrollments.service';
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

/** 恢復停權的視窗（#3455）：錯過的課還沒繳的減不減、已經繳的退不退，選完才能恢復 */
@Component({
  selector: 'app-resume-dialog',
  imports: [
    DialogFrameComponent,
    FormsModule,
    InlineNoticeComponent,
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
  private readonly picks = signal<Readonly<Record<string, ResumeChoice>>>({});

  protected readonly rows = computed(() =>
    (this.plan()?.invoices ?? []).map((invoice) => {
      const refund = invoice.options.find((o) => o.value === 'refund');
      // 還沒繳的預設從帳單減；要不要退沒有預設，一定要有人選
      const value =
        this.picks()[invoice.id] ??
        (invoice.options.some((o) => o.value === 'reduce') ? 'reduce' : null);
      return {
        invoice,
        dates: invoice.sessions.map((s) => shortDate(s.date)).join('、'),
        missed: invoice.sessions.reduce((sum, s) => sum + s.amount, 0),
        picked: invoice.options.find((o) => o.value === value) ?? null,
        options: invoice.options.map((o) => ({
          value: o.value,
          label:
            o.value === 'reduce'
              ? '從帳單減掉'
              : o.value === 'no_reduce'
                ? '不減'
                : o.value === 'refund'
                  ? `退 ${money(refund!.refundable)}`
                  : '不退',
        })),
      };
    }),
  );
  /** 有選「不退」要填原因，選「不減」可以不填 */
  protected readonly noteRequired = computed(() =>
    this.rows().some((r) => r.picked?.value === 'no_refund'),
  );
  protected readonly showNote = computed(
    () => this.noteRequired() || this.rows().some((r) => r.picked?.value === 'no_reduce'),
  );
  protected readonly willRefund = computed(() =>
    this.rows().some((r) => (r.picked?.refundable ?? 0) > 0),
  );
  protected readonly canSubmit = computed(
    () =>
      this.plan() !== null &&
      !this.saving() &&
      this.rows().every((r) => r.picked !== null) &&
      (!this.noteRequired() || this.note().trim() !== ''),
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
        this.picks.set({});
        this.plan.set(data);
      },
      error: (err: ApiError) =>
        this.loadError.set(err?.error?.message ?? '沒有讀到帳單，可能是連線問題，請再試一次'),
    });
  }

  protected choose(invoiceId: string, choice: ResumeChoice): void {
    this.picks.update((p) => ({ ...p, [invoiceId]: choice }));
  }

  protected submit(): void {
    const plan = this.plan();
    if (!plan || !this.canSubmit()) return;
    this.saving.set(true);
    this.saveError.set(null);
    this.service
      .resume(this.target.id, {
        invoices: this.rows().map(({ invoice, picked }) => ({
          id: invoice.id,
          choice: picked!.value,
          waived: picked!.waived,
        })),
        newInvoicesTotal: plan.newInvoices.reduce((sum, i) => sum + i.amount, 0),
        note: this.showNote() ? this.note().trim() || null : null,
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
