import { Component, computed, inject, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { SkeletonModule } from 'primeng/skeleton';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { catchError, EMPTY, Subject, switchMap } from 'rxjs';

import {
  EnrollmentsService,
  type Enrollment,
  type WithdrawalPlan,
} from '@core/enrollments.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { WithdrawalFormComponent } from './withdrawal-form.component';

export type WithdrawTarget = Pick<Enrollment, 'id' | 'studentName' | 'className'>;
export interface WithdrawResult {
  readonly due: number;
  readonly refund: number;
}

/** 退班端點擋下來時都附一句給行政看的話 */
const messageOf = (err: unknown): string | null =>
  (err as { error?: { message?: string } } | null)?.error?.message ?? null;

/** 退班視窗（R23，#3300）：班級名單、報名管理、學生頁三處開同一個，一律走 `openWithdrawal()` */
@Component({
  selector: 'app-withdraw-dialog',
  imports: [DialogFrameComponent, InlineNoticeComponent, SkeletonModule, WithdrawalFormComponent],
  templateUrl: './withdraw-dialog.component.html',
})
export class WithdrawDialogComponent {
  protected readonly ref = inject<DynamicDialogRef<WithdrawDialogComponent>>(DynamicDialogRef);
  private readonly service = inject(EnrollmentsService);
  private readonly target = inject(DynamicDialogConfig).data.enrollment as WithdrawTarget;

  protected readonly form = viewChild(WithdrawalFormComponent);
  protected readonly subject = `${this.target.studentName}・${this.target.className}`;
  protected readonly plan = signal<WithdrawalPlan | null>(null);
  protected readonly lastDay = signal('');
  protected readonly finishToday = signal(false);
  protected readonly reason = signal('');
  /** 試算中：金額還是上一個日期的，先不能送 */
  protected readonly asking = signal(true);
  protected readonly saving = signal(false);
  /** 問不到這個日期的原因 */
  protected readonly askError = signal<string | null>(null);
  protected readonly saveError = signal<string | null>(null);
  protected readonly canSubmit = computed(
    () =>
      this.plan() !== null &&
      !this.asking() &&
      !this.saving() &&
      this.askError() === null &&
      this.reason().trim() !== '',
  );
  protected readonly buttonClass =
    'inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid px-4 text-md font-semibold whitespace-nowrap text-zinc-900 wide:h-9';
  protected readonly primaryClass =
    'border-accent-vivid bg-accent-vivid hover:bg-accent-vivid-2 disabled:cursor-not-allowed disabled:opacity-55';

  private readonly ask$ = new Subject<void>();

  constructor() {
    this.ask$
      .pipe(
        switchMap(() =>
          this.service
            .withdrawalPlan(this.target.id, {
              lastDay: this.lastDay() || undefined,
              finishToday: this.finishToday(),
            })
            .pipe(
              catchError((err: unknown) => {
                this.asking.set(false);
                this.askError.set(messageOf(err) ?? '沒有讀到帳單，可能是連線問題，請再試一次');
                return EMPTY;
              }),
            ),
        ),
        takeUntilDestroyed(),
      )
      .subscribe(({ data }) => {
        this.plan.set(data);
        this.lastDay.set(data.lastDay);
        this.asking.set(false);
      });
    this.ask();
  }

  protected ask(): void {
    this.asking.set(true);
    this.askError.set(null);
    this.ask$.next();
  }

  protected changeDay(day: string): void {
    this.lastDay.set(day);
    this.saveError.set(null);
    if (day) this.ask();
    else this.askError.set('請選最後上課日');
  }

  protected changeFinish(finish: boolean): void {
    this.finishToday.set(finish);
    this.ask();
  }

  protected submit(): void {
    const form = this.form();
    if (!form || !this.canSubmit()) return;
    this.saving.set(true);
    this.saveError.set(null);
    this.service.withdraw(this.target.id, form.payload()).subscribe({
      next: ({ data }) => this.ref.close({ due: data.due, refund: data.refund }),
      error: (err: unknown) => {
        this.saving.set(false);
        this.saveError.set(messageOf(err) ?? '沒有退成，請稍後再試');
        // 視窗開著時帳單、出席或訂餐變了：換成新的金額給他看
        if ((err as { status?: number }).status === 409) this.ask();
      },
    });
  }
}
