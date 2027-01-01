import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { ParentRequestsService, type ParentRequest } from '@core/parent-requests.service';
import type { SessionMealPlan } from '@core/sessions.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { operationErrorMessage } from '@shared/utils/api-error.util';
import { SessionMealPicksComponent } from '../../sessions/components/session-meal-picks/session-meal-picks.component';
import {
  SessionMealsState,
  isMealsChanged,
} from '../../sessions/components/session-meal-picks/session-meals-state';

export interface TrialRemoveDialogData {
  readonly request: ParentRequest;
  readonly status: 'cancelled' | 'pending';
  /** 預覽查到的；沒有便當要說的不開這個視窗 */
  readonly meals: SessionMealPlan;
}

/** 取消試聽、退回待處理時，那天有便當要問才開（#3765）。做完帶回 `TrialStatusResult`，不做帶 undefined */
@Component({
  selector: 'app-trial-remove-dialog',
  imports: [DialogFrameComponent, SessionMealPicksComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-dialog-frame [title]="label + ' · ' + data.request.student.name" (closed)="ref.close()">
      <form
        id="trial-remove-form"
        class="flex min-w-0 flex-col gap-4"
        (submit)="$event.preventDefault(); submit()"
      >
        <app-session-meal-picks [meals]="meals" [trial]="verb" (retry)="loadMeals()" />
        @if (error(); as e) {
          <p class="m-0 text-sm text-error-700" role="alert">{{ e }}</p>
        }
      </form>
      <ng-container dialogFoot>
        <button
          type="button"
          class="inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 hover:border-zinc-400 hover:bg-zinc-50 wide:h-9"
          (click)="ref.close()"
        >
          先不要{{ verb }}
        </button>
        <button
          type="submit"
          form="trial-remove-form"
          class="inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid border-accent-vivid bg-accent-vivid px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 hover:border-accent-vivid-2 hover:bg-accent-vivid-2 disabled:cursor-not-allowed disabled:opacity-50 wide:h-9"
          [disabled]="saving() || !meals.ready()"
          data-testid="trial-remove-submit"
        >
          {{ saving() ? '處理中…' : label }}
        </button>
      </ng-container>
    </app-dialog-frame>
  `,
})
export class TrialRemoveDialogComponent {
  protected readonly ref = inject(DynamicDialogRef);
  private readonly parentRequests = inject(ParentRequestsService);
  protected readonly data = inject(DynamicDialogConfig).data as TrialRemoveDialogData;

  protected readonly verb = this.data.status === 'cancelled' ? '取消' : '退回';
  protected readonly label = this.data.status === 'cancelled' ? '取消試聽' : '退回待處理';
  protected readonly meals = new SessionMealsState();
  protected readonly saving = signal(false);
  protected readonly error = signal<string | null>(null);

  constructor() {
    this.meals.show(this.data.meals);
  }

  protected loadMeals(): void {
    const { request, status } = this.data;
    this.meals.load(this.parentRequests.previewTrialStatus(request.id, status));
  }

  protected submit(): void {
    if (this.saving() || !this.meals.ready()) return;
    this.saving.set(true);
    this.error.set(null);
    this.meals.changed.set(false);
    const { request, status } = this.data;
    this.parentRequests.setTrialStatus(request.id, status, this.meals.choice()).subscribe({
      next: (res) => this.ref.close(res),
      error: (err: unknown) => {
        this.saving.set(false);
        if (isMealsChanged(err)) {
          this.meals.changed.set(true);
          this.loadMeals();
        } else {
          this.error.set(operationErrorMessage(err, this.label));
        }
      },
    });
  }
}
