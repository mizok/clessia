import { Component, inject, signal } from '@angular/core';
import { ButtonModule } from 'primeng/button';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { AuthService } from '@core/auth.service';
import type { ArrivalSession, UnpaidArrivals } from '@core/invoices.service';
import { SessionsService } from '@core/sessions.service';
import { AttendanceRosterPanelComponent } from '@shared/components/attendance-roster-panel/attendance-roster-panel.component';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { shortDate } from '@shared/utils/schedule-effective.util';

/**
 * 不是收款也讓報名變正式的（少收到 0 元、退班讓同一張付清、改計費方式變 0 元、停課少收）：
 * 繳費前有刷卡的堂系統不會自己算，列出來請行政去點名名單補（#3490）。
 * 要按了才關，不是幾秒就消失的提示。一律走 `openArrivalsReminder()`。
 */
@Component({
  selector: 'app-arrivals-reminder-dialog',
  imports: [ButtonModule, DialogFrameComponent],
  providers: [DialogService],
  template: `
    <app-dialog-frame title="繳費前有來上課的，要自己點名" (closed)="ref.close()">
      @if (rows === null) {
        <p class="m-0 text-base text-zinc-700" data-part="dialog-lead" role="alert">
          報名已經變正式了，但讀不到繳費前有沒有來上課。請到點名名單看一下，有來的點「有來」。
        </p>
      } @else {
        <p class="m-0 text-base text-zinc-700" data-part="dialog-lead">
          下面這幾堂有刷卡來上課，那時還沒繳費，所以沒有算有來。
          @if (canMark) {
            要算的話按「去點名」，在他那一列點「有來」。
          } @else {
            要算的話，請有「日常行政」權限的人到點名名單點「有來」。
          }
        </p>
        @for (row of rows; track row.enrollmentId) {
          <div class="flex min-w-0 flex-col gap-1" data-testid="reminder-row">
            <p class="m-0 text-base font-semibold text-zinc-900">
              {{ row.studentName }}（{{ row.className }}）
            </p>
            @for (s of row.toConfirm; track s.sessionId) {
              <div class="flex min-h-11 items-center gap-3 text-base text-zinc-700">
                <span class="flex-1 tabular-nums">{{ short(s.date) }} {{ s.startTime }}</span>
                @if (saved().has(s.sessionId)) {
                  <span class="text-sm text-zinc-600">點名存好了</span>
                }
                @if (canMark) {
                  <p-button
                    label="去點名"
                    size="small"
                    severity="secondary"
                    [outlined]="true"
                    [ariaLabel]="'去點名：' + row.className + ' ' + short(s.date)"
                    [loading]="opening() === s.sessionId"
                    (onClick)="mark(row, s)"
                  />
                }
              </div>
            }
          </div>
        }
        @if (error(); as message) {
          <p class="m-0 text-sm text-error-700" role="alert">{{ message }}</p>
        }
      }
      <ng-container dialogFoot>
        <p-button label="知道了" (onClick)="ref.close()" />
      </ng-container>
    </app-dialog-frame>
  `,
})
export class ArrivalsReminderDialogComponent {
  private readonly sessions = inject(SessionsService);
  private readonly dialogs = inject(DialogService);
  protected readonly ref = inject(DynamicDialogRef);
  protected readonly rows = inject(DynamicDialogConfig).data.rows as UnpaidArrivals[] | null;
  protected readonly canMark = inject(AuthService).hasPermission('basic_operations');
  protected readonly short = shortDate;

  protected readonly opening = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly saved = signal<ReadonlySet<string>>(new Set());

  /** 點名名單要出勤事件；查那天的課表時伺服器會補建，所以這裡才去要 */
  protected mark(row: UnpaidArrivals, target: ArrivalSession): void {
    if (this.opening()) return;
    this.opening.set(target.sessionId);
    this.error.set(null);
    this.sessions
      .list({ classId: row.classId, from: target.date, to: target.date, pageSize: 50 })
      .subscribe({
        next: ({ data }) => {
          this.opening.set(null);
          const session = data.find((s) => s.id === target.sessionId);
          if (!session?.eventId) {
            this.error.set(`打不開 ${shortDate(target.date)} 的點名名單，請到課表找這堂課點名`);
            return;
          }
          this.dialogs
            .open(AttendanceRosterPanelComponent, {
              width: 'var(--dlg-w-md)',
              modal: true,
              showHeader: false,
              data: {
                eventId: session.eventId,
                className: session.className,
                eventDate: session.sessionDate,
                timeRange: `${session.startTime}–${session.endTime}`,
                canMakeUp: true,
              },
            })
            ?.onClose.subscribe((result?: unknown) => {
              if (result) this.saved.update((set) => new Set(set).add(target.sessionId));
            });
        },
        error: () => {
          this.opening.set(null);
          this.error.set('沒有連上伺服器，請再試一次');
        },
      });
  }
}

/** 有要補的才開；`null`＝伺服器讀不到，也要說 */
export function openArrivalsReminder(
  dialogs: DialogService,
  rows: UnpaidArrivals[] | null | undefined,
  container: HTMLElement | null = null,
): void {
  if (rows === undefined) return;
  const toMark = rows?.filter((r) => r.toConfirm.length > 0) ?? null;
  if (toMark?.length === 0) return;
  dialogs.open(ArrivalsReminderDialogComponent, {
    width: 'var(--dlg-w-md)',
    modal: true,
    showHeader: false,
    appendTo: container || 'body',
    data: { rows: toMark },
  });
}
