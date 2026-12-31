import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

import { type MakeupAttendee, type MakeupNote } from '@core/sessions.service';
import { bulkButtons } from '../../cancelled-unmade/cancelled-unmade.model';
import { type MakeupRoster } from './makeup-roster';

const NOTE: Record<MakeupNote, string> = {
  refunded: '已經退過錢',
  not_enrolled_then: '停課那天還不在這班',
  no_sessions_left: '堂數用完',
  class_end_unbilled: '班結束時那堂沒收費',
  suspended_unbilled: '停權，那堂沒收費',
};

/** 勾誰要來補課；下面寫存檔後會發生什麼（#3471） */
@Component({
  selector: 'app-makeup-roster-list',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-3' },
  template: `
    @if (roster().problem(); as text) {
      <p class="session-op-form__hint" role="alert" data-testid="roster-problem">{{ text }}</p>
    }
    @if (roster().people().length > 0) {
      <div
        role="group"
        aria-labelledby="makeup-roster-title"
        class="min-w-0"
        [attr.aria-busy]="roster().loading()"
        data-testid="makeup-roster"
      >
        <div class="flex min-h-11 items-center justify-between gap-4">
          <p id="makeup-roster-title" class="m-0 text-base font-semibold text-zinc-900">
            誰要來（{{ count() }}／{{ roster().people().length }} 位）
          </p>
          <span class="flex shrink-0 gap-6">
            @if (bulk().all) {
              <button
                type="button"
                class="inline-flex min-h-11 cursor-pointer items-center border-0 bg-transparent p-0 text-base text-zinc-900 underline underline-offset-4 hover:text-zinc-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-400"
                (click)="roster().setAll(true)"
              >
                全選
              </button>
            }
            @if (bulk().none) {
              <button
                type="button"
                class="inline-flex min-h-11 cursor-pointer items-center border-0 bg-transparent p-0 text-base text-zinc-900 underline underline-offset-4 hover:text-zinc-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-400"
                (click)="roster().setAll(false)"
              >
                全部取消
              </button>
            }
          </span>
        </div>
        <div class="max-h-72 overflow-y-auto border border-solid border-zinc-200 px-3">
          @for (p of roster().people(); track p.studentId) {
            <label
              class="flex min-h-11 cursor-pointer items-center gap-3 text-base text-zinc-900"
              data-testid="roster-person"
            >
              <input
                type="checkbox"
                class="size-4 shrink-0 accent-zinc-900"
                [checked]="roster().isOn(p)"
                [disabled]="p.attended"
                (change)="roster().toggle(p)"
              />
              <span class="shrink-0">{{ p.name }}</span>
              <span class="min-w-0 text-sm text-zinc-600">{{ note(p) }}</span>
            </label>
          }
        </div>
      </div>
      <ul
        class="m-0 flex list-none flex-col gap-1 p-0 text-sm text-zinc-700"
        aria-live="polite"
        data-testid="roster-effects"
      >
        @for (line of effects(); track line) {
          <li>{{ line }}</li>
        }
        @if (count() === 0 && !roster().loading()) {
          <li class="text-error-700">至少要勾一位。沒有人要來的話，請把這堂停課。</li>
        }
      </ul>
    }
  `,
})
export class MakeupRosterListComponent {
  readonly roster = input.required<MakeupRoster>();
  readonly effects = input.required<readonly string[]>();

  protected count(): number {
    return this.roster().people().filter(this.roster().isOn).length;
  }

  /** 跟停課退費名單同一條規則；已出席的不能動，不算在內 */
  protected readonly bulk = computed(() => {
    const able = this.roster()
      .people()
      .filter((p) => !p.attended);
    const on = able.filter(this.roster().isOn).length;
    const tri = on === 0 ? 'false' : on === able.length ? 'true' : 'mixed';
    return bulkButtons(tri, able.length);
  });

  protected note(p: MakeupAttendee): string {
    return [
      ...(p.attended ? ['已出席，不能取消'] : []),
      ...(p.onLeave ? ['這堂請假'] : []),
      ...p.notes.map((n) => NOTE[n]),
      // 0 或負數由「堂數用完」說，不印數字
      ...(p.sessionsLeft !== null && p.sessionsLeft > 0 ? [`剩 ${p.sessionsLeft} 堂`] : []),
    ].join('・');
  }
}
