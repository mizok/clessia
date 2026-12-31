import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import type { BatchActionResult, Session } from '@core/sessions.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { operationErrorMessage } from '@shared/utils/api-error.util';
import { SessionsActionsService } from '../../services/sessions-actions.service';
import { SessionMealPicksComponent } from '../../components/session-meal-picks/session-meal-picks.component';
import {
  SessionMealsState,
  isMealsChanged,
} from '../../components/session-meal-picks/session-meals-state';

/** 恢復一堂停課（#2621 C-07：會再通知家長，先問）；那天取消的餐要不要訂回一起問（#3479）。成功帶結果關窗 */
@Component({
  selector: 'app-session-uncancel-dialog',
  imports: [DialogFrameComponent, InlineNoticeComponent, SessionMealPicksComponent],
  templateUrl: './session-uncancel-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionUncancelDialogComponent {
  private readonly ref = inject<DynamicDialogRef<unknown>>(DynamicDialogRef);
  private readonly actions = inject(SessionsActionsService);
  protected readonly session =
    inject<DynamicDialogConfig<{ session: Session }>>(DynamicDialogConfig).data!.session;

  protected readonly when = `${Number(this.session.sessionDate.slice(5, 7))}/${Number(this.session.sessionDate.slice(8, 10))}`;
  protected readonly isSubmitting = signal(false);
  protected readonly submitError = signal<string | null>(null);
  protected readonly meals = new SessionMealsState();

  constructor() {
    this.loadMeals();
  }

  protected loadMeals(): void {
    this.meals.load(this.actions.previewUncancelSingle(this.session.id));
  }

  protected close(): void {
    this.ref.close();
  }

  protected submit(): void {
    if (!this.meals.ready()) return;

    this.isSubmitting.set(true);
    this.submitError.set(null);
    this.meals.changed.set(false);
    this.actions.uncancelSingle(this.session.id, this.meals.choice()).subscribe({
      next: (result: BatchActionResult) => this.ref.close(result),
      error: (err: unknown) => {
        this.isSubmitting.set(false);
        if (isMealsChanged(err)) {
          this.meals.changed.set(true);
          this.loadMeals();
        } else {
          this.submitError.set(operationErrorMessage(err, '恢復上課'));
        }
      },
    });
  }
}
