import { computed, signal } from '@angular/core';
import type { Observable, Subscription } from 'rxjs';

import type { SessionMeal, SessionMealChoice, SessionMealPlan } from '@core/sessions.service';
import { operationErrorMessage } from '@shared/utils/api-error.util';

/** 送出時那天的餐跟剛才看到的不一樣（剛開帳、剛有人訂）：課沒有動，要重看一次 */
export const isMealsChanged = (err: unknown): boolean =>
  (err as { error?: { code?: string } } | null)?.error?.code === 'MEALS_CHANGED';

const EMPTY: SessionMealPlan = { cancellable: [], billed: [], restorable: [] };

/** 一開始勾哪些：之後的餐取消、今天的照收；訂回預設都要，那天請假的不要 */
const defaults = (plan: SessionMealPlan): ReadonlyMap<string, boolean> =>
  new Map([
    ...plan.cancellable.map((m) => [m.mealId, !m.today] as const),
    ...plan.restorable.map((m) => [m.mealId, !m.onLeave] as const),
  ]);

/** 停課、調課、恢復上課的視窗共用：查那天的餐、記行政怎麼選（#3479） */
export class SessionMealsState {
  private request: Subscription | undefined;
  /** 行政自己點過的；重查之後照樣留著 */
  private readonly touched = signal<ReadonlyMap<string, boolean>>(new Map());

  readonly plan = signal<SessionMealPlan>(EMPTY);
  readonly status = signal<'ready' | 'loading' | 'failed'>('ready');
  readonly failure = signal('');
  /** 送出時名單變了，重查過 */
  readonly changed = signal(false);
  /** 查完才能送：查不到不能當成沒有餐 */
  readonly ready = computed(() => this.status() === 'ready');

  readonly picked = computed<ReadonlySet<string>>(() => {
    const touched = this.touched();
    return new Set(
      [...defaults(this.plan())].filter(([id, on]) => touched.get(id) ?? on).map(([id]) => id),
    );
  });

  /** 送出去的選擇，沒勾的也要送；沒有要問的餐就不帶 */
  readonly choice = computed<SessionMealChoice | undefined>(() => {
    const { cancellable, restorable } = this.plan();
    if (cancellable.length + restorable.length === 0) return undefined;
    const ids = (list: readonly SessionMeal[], on: boolean) =>
      list.filter((m) => this.picked().has(m.mealId) === on).map((m) => m.mealId);
    return {
      cancel: ids(cancellable, true),
      keep: ids(cancellable, false),
      restore: ids(restorable, true),
      drop: ids(restorable, false),
    };
  });

  load(preview: Observable<{ readonly meals?: SessionMealPlan }>): void {
    this.request?.unsubscribe();
    this.status.set('loading');
    this.request = preview.subscribe({
      next: (result) => this.show(result.meals),
      error: (err: unknown) => {
        this.plan.set(EMPTY);
        this.failure.set(operationErrorMessage(err, '讀那天的便當'));
        this.status.set('failed');
      },
    });
  }

  show(plan: SessionMealPlan | undefined): void {
    this.plan.set(plan ?? EMPTY);
    this.status.set('ready');
  }

  clear(): void {
    this.request?.unsubscribe();
    this.changed.set(false);
    this.show(undefined);
  }

  set(ids: readonly string[], on: boolean): void {
    this.touched.update((m) => new Map([...m, ...ids.map((id) => [id, on] as const)]));
  }
}
