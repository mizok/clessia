import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import {
  SessionsService,
  type Session,
  type SessionDeleteBlock,
  type SessionDeleteCheck,
} from '@core/sessions.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { extractErrorMessage } from '@shared/utils/api-error.util';

/** 擋下來的原因，照給完全不懂系統的人看的話寫（#3481） */
const BLOCK_TEXT: Record<SessionDeleteBlock, string> = {
  started: '已經開始上課了',
  taken: '已經點過名',
  attendance: '有學生的出勤紀錄',
  leave: '有人請假',
  checkin: '那天有學生刷卡到班',
  trial: '有人排了這堂試聽',
  makeup: '跟補課連在一起（補別堂，或有補課補這堂）',
  waiver: '停課名單已經決定過退不退',
  notified: '家長收過這堂的異動通知（加開、調課、代課、改時間）',
  class_end: '是收班時取消的',
  class_log: '老師寫過這天的聯絡簿',
};

const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

/**
 * 刪除一堂（排錯了，#3481）：先問伺服器能不能刪。
 * 能刪：寫清楚不通知、帳單不變、怎麼加回來、那天訂餐的人；停課的那堂另寫「收過停課通知」與還沒決定的人數。
 * 不能刪：列原因，請改用停課。送出時才被擋（剛好有人點名）也照樣列原因。
 */
@Component({
  selector: 'app-session-delete-dialog',
  imports: [DialogFrameComponent],
  templateUrl: './session-delete-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionDeleteDialogComponent {
  private readonly config = inject(DynamicDialogConfig);
  private readonly ref = inject(DynamicDialogRef);
  private readonly sessionsService = inject(SessionsService);

  protected readonly session = signal<Session | null>(this.config.data?.session ?? null);
  protected readonly check = signal<SessionDeleteCheck | null>(null);
  protected readonly loadError = signal<string | null>(null);
  protected readonly submitError = signal<string | null>(null);
  protected readonly submitting = signal(false);

  protected readonly when = computed(() => {
    const c = this.check();
    return c ? `${md(c.sessionDate)} ${c.startTime}–${c.endTime}` : '';
  });
  protected readonly reasons = computed(() =>
    (this.check()?.blocks ?? []).map((b) => BLOCK_TEXT[b]),
  );
  protected readonly mealNames = computed(() =>
    (this.check()?.mealStudents ?? []).map((m) => m.name).join('、'),
  );

  constructor() {
    const s = this.session();
    if (!s) return;
    this.sessionsService.deleteCheck(s.id).subscribe({
      next: (c) => this.check.set(c),
      error: (err: unknown) => this.loadError.set(extractErrorMessage(err, '讀不到這堂課')),
    });
  }

  protected close(): void {
    this.ref.close();
  }

  protected submit(): void {
    const s = this.session();
    const c = this.check();
    if (!s || !c || c.blocks.length > 0 || this.submitting()) return;
    this.submitting.set(true);
    this.submitError.set(null);
    this.sessionsService.deleteSession(s.id).subscribe({
      next: () => this.ref.close({ result: 'refresh', session: s }),
      error: (err: unknown) => {
        this.submitting.set(false);
        const blocks = err instanceof HttpErrorResponse ? err.error?.blocks : undefined;
        if (Array.isArray(blocks) && blocks.length > 0) {
          this.check.set({ ...c, blocks });
          return;
        }
        this.submitError.set(extractErrorMessage(err, '刪除失敗') || '刪除失敗');
      },
    });
  }
}
