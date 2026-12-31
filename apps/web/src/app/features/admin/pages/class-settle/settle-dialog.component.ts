import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { InputTextModule } from 'primeng/inputtext';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { TextareaModule } from 'primeng/textarea';

import { ClassSettlementsService, type ClassSettleForm } from '@core/class-settlements.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { extractErrorMessage } from '@shared/utils/api-error.util';

import { openArrivalsReminder } from '../payments/unpaid-arrivals/arrivals-reminder-dialog.component';
import {
  afterText,
  blocker,
  formRow,
  initialPicks,
  mealGroups,
  monthDay,
  needsNote,
  unbilledRow,
  type Mode,
  type Picks,
} from './class-settle.model';

/** 決定或改決定一位（#3404）。送成才回傳一句給人看的；關掉回 undefined */
@Component({
  selector: 'app-class-settle-dialog',
  imports: [
    DialogFrameComponent,
    FormsModule,
    InlineNoticeComponent,
    InputTextModule,
    RouterLink,
    TextareaModule,
  ],
  templateUrl: './settle-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ClassSettleDialogComponent {
  protected readonly ref = inject(DynamicDialogRef);
  private readonly api = inject(ClassSettlementsService);
  /** 頁面的那一個：這個視窗關掉後，提醒還要留著 */
  private readonly dialogs = inject(DialogService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly enrollmentId =
    inject<DynamicDialogConfig<{ enrollmentId: string }>>(DynamicDialogConfig).data!.enrollmentId;

  protected readonly form = signal<ClassSettleForm | null>(null);
  protected readonly loadError = signal<string | null>(null);
  protected readonly saveError = signal<string | null>(null);
  protected readonly saving = signal(false);
  private readonly picks = signal<Picks>({ modes: {}, amounts: {}, unbilled: {} });
  protected readonly note = signal('');

  protected readonly redo = computed(() => this.form()?.settledAt != null);
  protected readonly title = computed(() => (this.redo() ? '改決定' : '決定少收或照收'));
  protected readonly subject = computed(() => {
    const f = this.form();
    return f ? `${f.studentName}・${f.className}・上到 ${monthDay(f.endDate)}` : '';
  });
  protected readonly rows = computed(() =>
    (this.form()?.invoices ?? []).map((i) => formRow(i, this.picks())),
  );
  protected readonly unbilled = computed(() =>
    (this.form()?.unbilled ?? []).map((u) => unbilledRow(u, this.picks())),
  );
  /** 同一張還有餐沒退：少收後帳單可能變多繳，退餐費會被擋，要先退 */
  protected readonly meals = computed(() => {
    const asked = new Set(this.rows().flatMap((r) => (r.invoice.asked ? [r.invoice.id] : [])));
    return mealGroups(this.form()?.meals ?? []).filter((g) => asked.has(g.invoiceId));
  });
  protected readonly askNote = computed(() => needsNote(this.rows(), this.unbilled()));
  protected readonly blocker = computed(() => blocker(this.rows(), this.unbilled(), this.note()));
  protected readonly foot = computed(
    () => this.blocker() ?? afterText(this.rows(), this.unbilled()),
  );

  protected readonly paymentsPath = RoutesCatalog.ADMIN_PAYMENTS.absolutePath;
  protected readonly pillClass =
    'flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-solid border-zinc-300 bg-white px-3 py-1 font-semibold text-zinc-900 has-checked:border-zinc-900 has-checked:ring-1 has-checked:ring-zinc-900 has-checked:ring-inset wide:min-h-10';
  protected readonly buttonClass =
    'inline-flex min-h-11 cursor-pointer items-center justify-center rounded-md border border-solid px-4 text-md font-semibold whitespace-nowrap text-zinc-900';

  constructor() {
    this.load();
  }

  private load(): void {
    this.api
      .form(this.enrollmentId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (f) => {
          // 重讀（別人剛改過）時，已經選的留著，只換數字
          if (!this.form()) {
            this.picks.set(initialPicks(f));
            this.note.set(f.invoices.find((i) => i.previous?.note)?.previous?.note ?? '');
          }
          this.form.set(f);
        },
        error: (e: unknown) => {
          this.form.set(null);
          this.loadError.set(extractErrorMessage(e, '沒有讀到，請關掉再打開一次'));
        },
      });
  }

  protected choose(id: string, mode: Mode): void {
    this.picks.update((p) => ({ ...p, modes: { ...p.modes, [id]: mode } }));
  }

  protected typeAmount(id: string, text: string): void {
    this.picks.update((p) => ({ ...p, amounts: { ...p.amounts, [id]: text } }));
  }

  protected typeUnbilled(key: string, text: string): void {
    this.picks.update((p) => ({ ...p, unbilled: { ...p.unbilled, [key]: text } }));
  }

  protected submit(): void {
    const f = this.form();
    if (!f || this.blocker() !== null || this.saving()) return;
    this.saving.set(true);
    this.saveError.set(null);
    this.api
      .decide(this.enrollmentId, {
        settledAt: f.settledAt,
        invoices: this.rows().map(({ invoice, waive }) => ({
          id: invoice.id,
          waive: waive ?? null,
          total: invoice.total,
          netPaid: invoice.netPaid,
        })),
        unbilled: this.unbilled().map(({ row, amount }) => ({
          periodMonth: row.periodMonth,
          billingPeriodId: row.billingPeriodId,
          amount: amount ?? 0,
        })),
        note: this.askNote() ? this.note().trim() : null,
      })
      .subscribe({
        next: ({ arrivalsToMark }) => {
          openArrivalsReminder(this.dialogs, arrivalsToMark);
          this.ref.close(
            `${f.studentName}・${f.className}。${afterText(this.rows(), this.unbilled())}`,
          );
        },
        error: (e: { status?: number }) => {
          this.saving.set(false);
          this.saveError.set(extractErrorMessage(e, '可能是連線問題，請再試一次'));
          if (e.status === 409) this.load();
        },
      });
  }
}
