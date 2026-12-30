import { Component, computed, inject, input, linkedSignal, signal } from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { catchError, map, of, switchMap, timer } from 'rxjs';

import {
  InvoicesService,
  type ArrivalsInput,
  type ArrivalsPreviewInput,
  type ArrivalSession,
  type UnpaidArrivals,
} from '@core/invoices.service';
import { shortDate } from '@shared/utils/schedule-effective.util';

const days = (sessions: readonly ArrivalSession[]) =>
  [...new Set(sessions.map((s) => shortDate(s.date)))].join('、');

/**
 * 繳費前有刷卡來上課的堂（#3490）：收款（單張、多張）與作廢重開成 0 元共用這一塊，沒有要列的就不出現。
 *
 * 外層把「這次要收什麼」給 `request`（null＝不會讓誰轉正式），送出前看 `ready()`、帶上 `value()`。
 * 伺服器說清單變了（409 `ARRIVALS_STALE`）就呼叫 `reload(true)`，取消勾的留著。
 */
@Component({
  selector: 'app-unpaid-arrivals-picker',
  template: `
    @if (failed()) {
      <p class="m-0 text-sm text-error-700" role="alert" data-testid="arrivals-failed">
        讀不到繳費前有沒有來上課，先不能收。
        <button
          type="button"
          class="min-h-11 cursor-pointer border-0 bg-transparent px-1 font-semibold text-error-700 underline"
          (click)="reload()"
        >
          重試
        </button>
      </p>
    }
    @if (stale()) {
      <p class="m-0 text-sm text-error-700" role="alert" data-testid="arrivals-stale">
        清單剛剛有變動，請再看一次。
      </p>
    }
    @if (shown().length > 0) {
      <section
        class="flex min-w-0 flex-col gap-3"
        [attr.aria-busy]="loading()"
        data-testid="arrivals"
      >
        @for (row of shown(); track row.enrollmentId) {
          <div class="flex min-w-0 flex-col gap-1">
            @if (row.toConfirm.length > 0) {
              <fieldset class="m-0 min-w-0 border-0 p-0">
                <legend class="mb-1 p-0 text-base font-semibold text-zinc-900">
                  {{ row.className }}：繳費前有刷卡來上課
                </legend>
                @for (s of row.toConfirm; track s.sessionId) {
                  <label
                    class="flex min-h-11 cursor-pointer items-center gap-3 text-base text-zinc-700"
                    data-testid="arrival"
                  >
                    <input
                      type="checkbox"
                      class="size-4 accent-zinc-900"
                      [checked]="!unticked().has(s.sessionId)"
                      (change)="toggle(s.sessionId)"
                    />
                    <span class="tabular-nums">{{ short(s.date) }} {{ s.startTime }}</span>
                  </label>
                }
                @if (row === firstAsked()) {
                  <p class="m-0 text-sm text-zinc-600">
                    勾的算有來、會算堂數；沒勾的不算堂數，點名名單上會寫「繳費前」。
                  </p>
                }
              </fieldset>
            } @else {
              <p class="m-0 text-base font-semibold text-zinc-900">{{ row.className }}</p>
            }
            @if (row.present.length > 0) {
              <p class="m-0 text-sm text-zinc-700">{{ days(row.present) }} 有刷卡，算有來</p>
            }
            @if (row.absent.length > 0) {
              <p class="m-0 text-sm text-zinc-700">{{ days(row.absent) }} 沒刷卡，會算缺席</p>
            }
            @if (row.unmarked.length > 0) {
              <p class="m-0 text-sm text-zinc-700">
                {{ days(row.unmarked) }} 還沒點名，請到點名名單補
              </p>
            }
          </div>
        }
      </section>
    }
  `,
})
export class UnpaidArrivalsPickerComponent {
  private readonly service = inject(InvoicesService);

  readonly request = input.required<ArrivalsPreviewInput | null>();

  protected readonly short = shortDate;
  protected readonly days = days;
  /** 同樣的內容不重問（外層每次改備註、付款方式都會重算出一個新物件） */
  private readonly key = computed(() => JSON.stringify(this.request()));
  private readonly attempt = signal(0);
  private readonly asked = computed(() => ({ key: this.key(), attempt: this.attempt() }));
  /** 哪一次問的答案；跟現在要問的不同＝還在算 */
  private readonly answer = signal<{ asked: unknown; rows: UnpaidArrivals[] | null } | null>(null);
  /** 條件一變（收款日、金額、勾哪幾張）就是新的清單，那句就不用留 */
  protected readonly stale = linkedSignal({ source: this.key, computation: () => false });
  /** 只記取消勾的：重算之後新出現的堂照樣預設勾 */
  protected readonly unticked = signal<ReadonlySet<string>>(new Set());

  protected readonly loading = computed(() => this.answer()?.asked !== this.asked());
  protected readonly failed = computed(() => !this.loading() && this.answer()?.rows === null);
  /** 重算時先留著上一份，不閃；重算完才換 */
  private readonly rows = computed(() => (this.request() ? (this.answer()?.rows ?? []) : []));
  protected readonly shown = computed(() =>
    this.rows().filter(
      (r) => r.toConfirm.length + r.present.length + r.absent.length + r.unmarked.length > 0,
    ),
  );

  /** 好幾班時說明只寫一次 */
  protected readonly firstAsked = computed(() => this.shown().find((r) => r.toConfirm.length > 0));

  /** 清單算好了才能送出 */
  readonly ready = computed(
    () => this.request() === null || (!this.loading() && this.answer()?.rows != null),
  );
  /** 帶去後端的；沒有會轉正式的報名就不帶。空清單也帶：後端才比得出「剛剛多了一堂」 */
  readonly value = computed<ArrivalsInput | undefined>(() => {
    if (this.request() === null) return undefined;
    const toConfirm = this.rows().flatMap((r) => r.toConfirm.map((s) => s.sessionId));
    return {
      toConfirm,
      present: this.rows().flatMap((r) => r.present.map((s) => s.sessionId)),
      ticked: toConfirm.filter((id) => !this.unticked().has(id)),
    };
  });

  constructor() {
    toObservable(this.asked)
      .pipe(
        switchMap((asked) => {
          const request = JSON.parse(asked.key) as ArrivalsPreviewInput | null;
          if (!request) return of({ asked, rows: [] });
          // 金額一個字一個字打：停下來才問
          return timer(250).pipe(
            switchMap(() => this.service.previewArrivals(request)),
            map((rows) => ({ asked, rows })),
            catchError(() => of({ asked, rows: null })),
          );
        }),
        takeUntilDestroyed(),
      )
      .subscribe((answer) => this.answer.set(answer));
  }

  /** `stale`：伺服器說清單剛剛變了，要寫出來請行政再看一次 */
  reload(stale = false): void {
    this.stale.set(stale);
    this.attempt.update((n) => n + 1);
  }

  protected toggle(id: string): void {
    this.unticked.update((set) => {
      const next = new Set(set);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }
}
