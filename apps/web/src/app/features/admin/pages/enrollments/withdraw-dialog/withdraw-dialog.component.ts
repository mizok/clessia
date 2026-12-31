import { Component, computed, inject, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { SkeletonModule } from 'primeng/skeleton';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { catchError, EMPTY, Subject, switchMap, type Observable } from 'rxjs';

import {
  EnrollmentsService,
  type Enrollment,
  type WithdrawalPlan,
} from '@core/enrollments.service';
import type { UnpaidArrivals } from '@core/invoices.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { WithdrawalFormComponent } from './withdrawal-form.component';

/** `classId`：班已經結束時連到那一班的名單；退費視窗開的沒有 */
export type WithdrawTarget = Pick<Enrollment, 'id' | 'studentName' | 'className'> &
  Partial<Pick<Enrollment, 'classId'>>;
export type WithdrawResult =
  | {
      readonly kind: 'withdrawn';
      readonly due: number;
      readonly refund: number;
      /** 同一張付清讓別班轉正式：那班繳費前有刷卡的堂（#3490） */
      readonly arrivalsToMark?: UnpaidArrivals[] | null;
    }
  /** `shortBilledTo`：預定期間開過只算到這天的學費，差的要補收 */
  | { readonly kind: 'scheduled'; readonly lastDay: string; readonly shortBilledTo: string | null }
  | { readonly kind: 'cancelled'; readonly shortBilledTo: string | null };

/** 退班端點擋下來時都附一句給行政看的話 */
const messageOf = (err: unknown): string | null =>
  (err as { error?: { message?: string } } | null)?.error?.message ?? null;

/** 退班視窗（R23，#3300）：班級名單、報名管理、學生頁三處開同一個，一律走 `openWithdrawal()` */
@Component({
  selector: 'app-withdraw-dialog',
  imports: [
    DialogFrameComponent,
    InlineNoticeComponent,
    SkeletonModule,
    WithdrawalFormComponent,
    RouterLink,
  ],
  templateUrl: './withdraw-dialog.component.html',
})
export class WithdrawDialogComponent {
  protected readonly ref = inject<DynamicDialogRef<WithdrawDialogComponent>>(DynamicDialogRef);
  private readonly service = inject(EnrollmentsService);
  private readonly data = inject(DynamicDialogConfig).data as {
    readonly enrollment: WithdrawTarget;
    readonly reason?: string;
  };
  protected readonly target = this.data.enrollment;

  protected readonly form = viewChild(WithdrawalFormComponent);
  protected readonly subject = `${this.target.studentName}・${this.target.className}`;
  protected readonly plan = signal<WithdrawalPlan | null>(null);
  protected readonly lastDay = signal('');
  /** 沒選過就照伺服器的預設 */
  protected readonly finishToday = signal<boolean | undefined>(undefined);
  /** 一堂都不上（#3539）：能不能選、預設選不選都照伺服器回的 */
  protected readonly noClass = signal(false);
  protected readonly reason = signal(this.data.reason ?? '');
  /** 試算中：金額還是上一個日期的，先不能送 */
  protected readonly asking = signal(true);
  protected readonly saving = signal(false);
  /** 問不到這個日期的原因 */
  protected readonly askError = signal<string | null>(null);
  /** 跟著班結束的（#3404）：不在這裡算，帶他去名單 */
  protected readonly classEnded = signal(false);
  protected readonly classSettlePath = RoutesCatalog.ADMIN_CLASS_SETTLE.absolutePath;
  protected readonly saveError = signal<string | null>(null);
  protected readonly canSubmit = computed(
    () =>
      this.plan() !== null &&
      !this.asking() &&
      !this.saving() &&
      this.askError() === null &&
      this.reason().trim() !== '' &&
      this.form()?.ready() === true &&
      !this.unchanged(),
  );
  protected readonly planned = computed(() => this.lastDay() > (this.plan()?.today ?? ''));
  /** 已經預定、那天還沒到：可以取消 */
  protected readonly pending = computed(() => {
    const scheduled = this.plan()?.scheduled;
    return !!scheduled && !scheduled.due;
  });
  /** 打開原本的預定、日期還沒改 */
  private readonly unchanged = computed(
    () => this.planned() && this.plan()?.scheduled?.lastDay === this.lastDay(),
  );
  /**
   * 底部那一行（#3578 第 7 點）：試算中、預定沒改日期、還差什麼（一次一個）、都好了才寫總額，同一個位置不同時出現。
   * 收 `form` 當參數：外層剛建好時內層的輸入還沒設，不能在 computed 裡先讀
   */
  protected footText(form: WithdrawalFormComponent): string | null {
    if (this.asking()) return '重新計算中…';
    if (this.saving()) return null;
    if (this.unchanged()) return '日期沒有改';
    return form.blocker() ?? form.totalText();
  }
  protected readonly submitLabel = computed(() => {
    if (this.planned()) return this.pending() ? '改日期' : '預定退班';
    return this.plan()?.scheduled?.due ? '算完了' : '退班';
  });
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
            .withdrawalPlan(
              this.target.id,
              this.noClass()
                ? { noClass: true }
                : { lastDay: this.lastDay() || undefined, finishToday: this.finishToday() },
            )
            .pipe(
              catchError((err: unknown) => {
                this.asking.set(false);
                this.classEnded.set(
                  (err as { error?: { error?: string } } | null)?.error?.error === 'class-ended',
                );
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
        this.noClass.set(data.noClass);
        if (data.scheduled && !this.reason()) this.reason.set(data.scheduled.reason);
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

  protected changeNoClass(noClass: boolean): void {
    this.noClass.set(noClass);
    const { today, startDay } = this.plan()!;
    // 選一堂都不上：真正的日期等伺服器回，先不留剛才選的未來日期
    this.changeDay(noClass ? today : (startDay ?? today));
  }

  protected submit(): void {
    const form = this.form();
    if (!form || !this.canSubmit()) return;
    this.saving.set(true);
    this.saveError.set(null);
    const payload = form.payload();
    const { reason, cancelMeals } = payload;
    const lastDay = this.lastDay();
    if (this.planned()) {
      this.send(
        this.service.scheduleWithdrawal(this.target.id, { lastDay, reason, cancelMeals }),
        ({ data }) => ({ kind: 'scheduled', lastDay, shortBilledTo: data.shortBilledTo }),
      );
    } else {
      this.send(this.service.withdraw(this.target.id, payload), ({ data }) => ({
        kind: 'withdrawn',
        due: data.due,
        refund: data.refund,
        arrivalsToMark: data.arrivalsToMark,
      }));
    }
  }

  protected cancelPlan(): void {
    if (this.saving()) return;
    this.saving.set(true);
    this.saveError.set(null);
    this.send(this.service.cancelScheduledWithdrawal(this.target.id), ({ data }) => ({
      kind: 'cancelled',
      shortBilledTo: data.shortBilledTo,
    }));
  }

  private send<T>(request: Observable<T>, resultOf: (response: T) => WithdrawResult): void {
    request.subscribe({
      next: (response) => this.ref.close(resultOf(response)),
      error: (err: unknown) => {
        this.saving.set(false);
        this.saveError.set(messageOf(err) ?? '可能是連線問題，請再試一次');
        // 視窗開著時帳單、出席或訂餐變了：換成新的金額給他看
        if ((err as { status?: number }).status === 409) this.ask();
      },
    });
  }
}
