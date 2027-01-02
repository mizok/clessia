import { ChangeDetectionStrategy, Component, inject, OnInit, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule } from '@angular/forms';
import { TextareaModule } from 'primeng/textarea';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import type { Session } from '@core/sessions.service';
import { SessionsService } from '@core/sessions.service';

import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { operationErrorMessage } from '@shared/utils/api-error.util';
import { SessionMealPicksComponent } from '../../components/session-meal-picks/session-meal-picks.component';
import {
  SessionMealsState,
  isMealsChanged,
} from '../../components/session-meal-picks/session-meals-state';
@Component({
  selector: 'app-session-cancel-dialog',
  imports: [
    DialogFrameComponent,
    InlineNoticeComponent,
    ReactiveFormsModule,
    SessionMealPicksComponent,
    TextareaModule,
  ],
  templateUrl: './session-cancel-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionCancelDialogComponent implements OnInit {
  private readonly config = inject(DynamicDialogConfig);
  private readonly ref = inject(DynamicDialogRef);
  private readonly sessionsService = inject(SessionsService);
  private readonly fb = inject(FormBuilder);

  readonly session = signal<Session | null>(null);
  readonly isSubmitting = signal(false);
  readonly submitError = signal<string | null>(null);
  /** 那天的餐（#3479）：查完才能按停課 */
  protected readonly meals = new SessionMealsState();

  readonly form = this.fb.group({
    reason: [''],
  });

  ngOnInit() {
    if (this.config.data?.session) {
      this.session.set(this.config.data.session);
      this.loadMeals();
    }
  }

  protected loadMeals(): void {
    const s = this.session();
    if (s) this.meals.load(this.sessionsService.previewCancel(s.id));
  }

  protected closeDialog(): void {
    this.ref.close();
  }

  protected submit(): void {
    const s = this.session();
    if (!s || !this.meals.ready()) return;

    this.isSubmitting.set(true);
    this.submitError.set(null);
    this.meals.changed.set(false);
    const reason = this.form.value.reason || undefined;

    this.sessionsService.cancel(s.id, reason, this.meals.choice()).subscribe({
      next: () => {
        this.ref.close({ result: 'refresh', session: s });
      },
      error: (err: unknown) => {
        this.isSubmitting.set(false);
        if (isMealsChanged(err)) {
          this.meals.changed.set(true);
          this.loadMeals();
        } else {
          this.submitError.set(operationErrorMessage(err, '停課'));
        }
      },
    });
  }
}
