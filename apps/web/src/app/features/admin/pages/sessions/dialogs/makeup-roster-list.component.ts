import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  computed,
  input,
  signal,
  viewChild,
} from '@angular/core';

import { type MakeupAttendee, type MakeupNote } from '@core/sessions.service';
import { type MakeupRoster, whyNot } from './makeup-roster';

const NOTE: Record<MakeupNote, string> = {
  refunded: '這堂已經退過錢，來補課不會自動收回',
  not_enrolled_then: '停課以後才報名',
  not_listed_then: '停掉的那堂沒有排他',
  suspended_then: '停課那天停權中',
  no_sessions_left: '堂數用完',
  class_end_unbilled: '班結束時那堂沒收費',
  suspended_unbilled: '停權，那堂沒收費',
};

/** 誰要來補課：列名單上的人，可以拿掉、加別人；下面寫誰為什麼不在、存檔後會發生什麼（#3471） */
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
        <p
          #title
          id="makeup-roster-title"
          tabindex="-1"
          class="m-0 mb-2 text-base font-semibold text-zinc-900 outline-none"
        >
          {{ afterClass() ? '這堂算補課的學生' : '要來補課的學生' }}（{{ on().length }} 位）
        </p>
        @if (on().length > 0) {
          <ul
            class="m-0 max-h-72 list-none overflow-y-auto border border-solid border-zinc-200 px-3 py-0"
          >
            @for (p of on(); track p.studentId) {
              <li
                class="flex min-h-11 items-center gap-3 text-base text-zinc-900"
                data-testid="roster-person"
              >
                <span class="shrink-0">{{ p.name }}</span>
                <span class="min-w-0 flex-1 text-sm text-zinc-600">{{ note(p) }}</span>
                @if (!p.attended) {
                  <button
                    type="button"
                    class="inline-flex min-h-11 shrink-0 cursor-pointer items-center border-0 bg-transparent p-0 text-sm text-zinc-600 underline underline-offset-4 hover:text-zinc-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-400"
                    [attr.aria-label]="'拿掉' + p.name"
                    (click)="move(p)"
                  >
                    拿掉
                  </button>
                }
              </li>
            }
          </ul>
          @if (removable()) {
            <p class="m-0 mt-2 text-sm text-zinc-600">
              「拿掉」是加錯人或補登時才用。不能來的，請先存好，再到<strong>「學生請假管理」</strong>幫他請假。
            </p>
          }
        } @else if (!roster().loading()) {
          <p class="m-0 text-base text-zinc-700" data-testid="roster-empty">{{ empty() }}</p>
        }
      </div>
      @if (reasons().length > 0) {
        <ul
          class="m-0 flex list-none flex-col gap-1 p-0 text-sm text-zinc-700"
          data-testid="roster-why-not"
        >
          @for (line of reasons(); track line.text) {
            <li class="flex items-center gap-3">
              <p class="m-0 min-w-0 flex-1">
                @for (part of parts(line.text); track $index) {
                  <span [class.font-semibold]="part === page">{{ part }}</span>
                }
              </p>
              @if (line.person; as p) {
                <button
                  type="button"
                  class="inline-flex min-h-11 shrink-0 cursor-pointer items-center border-0 bg-transparent p-0 text-base text-zinc-900 underline underline-offset-4 hover:text-zinc-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-400"
                  [attr.aria-label]="'把' + p.name + '加進來'"
                  (click)="move(p)"
                >
                  加進來
                </button>
              }
            </li>
          }
        </ul>
      }
      @if (others().length > 0) {
        <div class="min-w-0">
          <button
            type="button"
            class="inline-flex min-h-11 cursor-pointer items-center border-0 bg-transparent p-0 text-base text-zinc-900 underline underline-offset-4 hover:text-zinc-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-400"
            [attr.aria-expanded]="open()"
            data-testid="roster-more"
            (click)="open.set(!open())"
          >
            {{ open() ? '收起其他學生' : '加其他學生' }}
          </button>
          @if (open()) {
            <ul
              class="m-0 max-h-72 list-none overflow-y-auto border border-solid border-zinc-200 px-3 py-0"
              aria-label="其他學生"
            >
              @for (p of others(); track p.studentId) {
                <li
                  class="flex min-h-11 items-center gap-3 text-base text-zinc-900"
                  data-testid="roster-other"
                >
                  <span class="shrink-0">{{ p.name }}</span>
                  <span class="min-w-0 flex-1 text-sm text-zinc-600">{{ note(p) }}</span>
                  <button
                    type="button"
                    class="inline-flex min-h-11 shrink-0 cursor-pointer items-center border-0 bg-transparent p-0 text-base text-zinc-900 underline underline-offset-4 hover:text-zinc-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-400"
                    [attr.aria-label]="'把' + p.name + '加進來'"
                    (click)="move(p)"
                  >
                    加進來
                  </button>
                </li>
              }
            </ul>
          }
        </div>
      }
      <ul
        class="m-0 flex list-none flex-col gap-1 p-0 text-sm text-zinc-700"
        aria-live="polite"
        data-testid="roster-effects"
      >
        @for (line of effects(); track line) {
          <li>{{ line }}</li>
        }
      </ul>
    }
  `,
})
export class MakeupRosterListComponent {
  readonly roster = input.required<MakeupRoster>();
  readonly effects = input.required<readonly string[]>();
  /** 上完才第一次指定：不在名單上的是沒來 */
  readonly afterClass = input(false);

  private readonly title = viewChild<ElementRef<HTMLElement>>('title');
  protected readonly open = signal(false);
  protected readonly on = computed(() => this.roster().people().filter(this.roster().isOn));
  private readonly off = computed(() =>
    this.roster()
      .people()
      .filter((p) => !this.roster().isOn(p)),
  );
  protected readonly removable = computed(() => this.on().some((p) => !p.attended));
  protected readonly reasons = computed(() =>
    whyNot(this.off(), this.roster().suspended(), this.afterClass()),
  );
  /** 原因那行已經有「加進來」的不再列一次 */
  protected readonly others = computed(() => {
    const listed = new Set(this.reasons().map((r) => r.person));
    return this.off().filter((p) => !listed.has(p));
  });
  protected readonly empty = computed(() => {
    if (this.off().some((p) => p.checked)) return '名單上至少要有一位，才能儲存。';
    return this.afterClass() ? '這堂課沒有人來。' : '沒有學生需要補這堂課。';
  });

  /** 按的那顆會消失，焦點移到標題，鍵盤使用者才不會掉回頁首 */
  protected move(p: MakeupAttendee): void {
    this.roster().toggle(p);
    this.title()?.nativeElement.focus();
  }

  /** 功能名稱用粗體（討論席 1/1） */
  protected readonly page = '「停課沒補課」';
  protected readonly parts = (text: string): string[] => text.split(/(「停課沒補課」)/);

  protected note(p: MakeupAttendee): string {
    return [
      ...(p.attended ? ['已出席'] : []),
      ...(p.onLeave ? ['這堂請假'] : []),
      ...p.notes.map((n) => NOTE[n]),
      // 0 或負數由「堂數用完」說，不印數字
      ...(p.sessionsLeft !== null && p.sessionsLeft > 0 ? [`剩 ${p.sessionsLeft} 堂`] : []),
    ].join('・');
  }
}
