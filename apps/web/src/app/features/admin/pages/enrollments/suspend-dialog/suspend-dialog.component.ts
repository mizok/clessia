import { Component, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { SkeletonModule } from 'primeng/skeleton';
import { TextareaModule } from 'primeng/textarea';
import { catchError, EMPTY, Subject, switchMap } from 'rxjs';

import {
  EnrollmentsService,
  type Enrollment,
  type SuspensionPlan,
} from '@core/enrollments.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { shortDate } from '@shared/utils/schedule-effective.util';
import {
  MealCancelListComponent,
  type MealPick,
} from '../withdraw-dialog/meal-cancel-list.component';

export type SuspendTarget = Pick<
  Enrollment,
  'id' | 'studentName' | 'className' | 'scheduledWithdrawal'
>;
export interface SuspendResult {
  readonly mealsCancelled: number;
}

const messageOf = (err: unknown): string | null =>
  (err as { error?: { message?: string } } | null)?.error?.message ?? null;

/** 停權視窗（R47、R48，#3403）：原因、之後的餐（預設取消）、今天的餐（預設照收）。學費不動，只提醒 */
@Component({
  selector: 'app-suspend-dialog',
  imports: [
    DialogFrameComponent,
    FormsModule,
    InlineNoticeComponent,
    MealCancelListComponent,
    SkeletonModule,
    TextareaModule,
  ],
  templateUrl: './suspend-dialog.component.html',
})
export class SuspendDialogComponent {
  protected readonly ref = inject<DynamicDialogRef<SuspendDialogComponent>>(DynamicDialogRef);
  private readonly service = inject(EnrollmentsService);
  private readonly target = inject(DynamicDialogConfig).data.enrollment as SuspendTarget;

  protected readonly subject = `${this.target.studentName}・${this.target.className}`;
  protected readonly plan = signal<SuspensionPlan | null>(null);
  protected readonly loadError = signal<string | null>(null);
  protected readonly saveError = signal<string | null>(null);
  protected readonly saving = signal(false);
  protected readonly reason = signal('');
  /** 改過的餐；沒改的照預設 */
  private readonly picks = signal<Readonly<Record<string, boolean>>>({});

  protected readonly notes = computed(() => {
    const plan = this.target.scheduledWithdrawal;
    const unpaid = this.plan()?.unpaid ?? 0;
    return [
      // 停權不會動到預定退班的日期（#3405）
      plan ? `已經預定上到 ${shortDate(plan.lastDay)}，停權後還是那天退班。` : '',
      unpaid > 0 ? `帳單還有 ${unpaid.toLocaleString('en-US')} 元沒繳，停權不會改金額。` : '',
    ].filter(Boolean);
  });
  protected readonly after = computed(() => this.rowsOf(this.plan()?.mealsAfter ?? [], true));
  protected readonly todays = computed(() => this.rowsOf(this.plan()?.mealsToday ?? [], false));
  protected readonly canSubmit = computed(
    () => this.plan() !== null && !this.saving() && this.reason().trim() !== '',
  );
  protected readonly buttonClass =
    'inline-flex h-11 min-h-11 cursor-pointer items-center justify-center rounded-md border border-solid px-4 text-md font-semibold whitespace-nowrap text-zinc-900 wide:h-9';
  protected readonly primaryClass =
    'border-accent-vivid bg-accent-vivid hover:bg-accent-vivid-2 disabled:cursor-not-allowed disabled:opacity-55';

  private readonly load$ = new Subject<void>();

  constructor() {
    this.load$
      .pipe(
        switchMap(() =>
          this.service.suspensionPlan(this.target.id).pipe(
            catchError((err: unknown) => {
              this.plan.set(null);
              this.loadError.set(messageOf(err) ?? '沒有讀到訂餐，可能是連線問題，請再試一次');
              return EMPTY;
            }),
          ),
        ),
        takeUntilDestroyed(),
      )
      .subscribe(({ data }) => this.plan.set(data));
    this.load();
  }

  protected load(): void {
    this.loadError.set(null);
    this.load$.next();
  }

  protected toggle(meal: string): void {
    const row = [...this.after(), ...this.todays()].find((m) => m.date === meal)!;
    this.picks.update((prev) => ({ ...prev, [meal]: !row.cancelled }));
  }

  protected submit(): void {
    if (!this.canSubmit()) return;
    this.saving.set(true);
    this.saveError.set(null);
    this.service
      .suspend(this.target.id, {
        reason: this.reason().trim(),
        cancelMeals: [...this.after(), ...this.todays()]
          .filter((meal) => meal.cancelled)
          .map((meal) => meal.date),
      })
      .subscribe({
        next: ({ data }) => this.ref.close(data satisfies SuspendResult),
        error: (err: unknown) => {
          this.saving.set(false);
          this.saveError.set(messageOf(err) ?? '可能是連線問題，請再試一次');
          // 視窗開著時訂餐變了：換成新的給他看
          if ((err as { status?: number }).status === 409) this.load();
        },
      });
  }

  private rowsOf(meals: SuspensionPlan['mealsAfter'], byDefault: boolean): MealPick[] {
    return meals.map((meal) => ({ ...meal, cancelled: this.picks()[meal.date] ?? byDefault }));
  }
}
