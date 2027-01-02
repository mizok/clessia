import { Component, computed, inject, input, model } from '@angular/core';

import { AuthService } from '@core/auth.service';
import type { BatchClassEnd, ClassEndPreview } from '@core/classes.service';
import {
  day,
  days,
  hasMeals,
  money,
  notTold,
  sum,
  tellsParents,
  tellsSome,
} from './class-end-format';

/** 提前結束／停用幾個班的那份內容，拆成小塊：停用幾個班（#3454）與停用課程（#3463）共用 */

/** 要不要取消的餐：別校還有課的（預設勾，#3468）、停用時今天訂了的（預設不勾，#3459） */
@Component({
  selector: 'app-class-end-meal-picks',
  host: { class: 'contents' },
  template: `
    @if (elsewhereMeals().length > 0) {
      <section class="flex flex-col gap-1" data-testid="end-elsewhere-meals">
        <h3 class="m-0 text-md font-semibold text-zinc-700">
          {{ elsewhereMeals().length }} 份餐那天別校還有課，要取消哪幾份？
        </h3>
        <p class="m-0 text-sm text-zinc-600">勾了的會取消、不收費。還會來吃的，取消勾選就留著。</p>
        <div class="flex flex-col">
          @for (m of elsewhereMeals(); track m.mealId) {
            <label
              class="flex min-h-11 cursor-pointer items-center gap-2 py-1 text-base text-zinc-900"
            >
              <input
                type="checkbox"
                class="m-0 size-4 shrink-0 accent-zinc-900"
                [checked]="picked().has(m.mealId)"
                (change)="toggle(m.mealId)"
              />
              <span class="flex min-w-0 flex-1 flex-col">
                <span>{{ m.name }} {{ day(m.date) }}</span>
                <span class="text-sm text-zinc-600"
                  >{{ m.campusName }}沒課了，{{ m.campusNames.join('、') }}還有課</span
                >
              </span>
            </label>
          }
        </div>
      </section>
    }
    @if (todayMeals().length > 0) {
      <section class="flex flex-col gap-1" data-testid="end-today-meals">
        <h3 class="m-0 text-md font-semibold text-zinc-700">
          今天訂了 {{ todayMeals().length }} 份餐，要取消哪幾份？
        </h3>
        <p class="m-0 text-sm text-zinc-600">勾了的會取消、不收費。已經送來或吃了的不要勾。</p>
        <div class="flex flex-col">
          @for (m of todayMeals(); track m.mealId) {
            <label class="flex min-h-11 cursor-pointer items-center gap-2 text-base text-zinc-900">
              <input
                type="checkbox"
                class="m-0 size-4 accent-zinc-900"
                [checked]="picked().has(m.mealId)"
                (change)="toggle(m.mealId)"
              />
              <span class="flex-1">{{ m.name }}</span>
            </label>
          }
        </div>
      </section>
    }
  `,
})
export class ClassEndMealPicksComponent {
  readonly elsewhereMeals = input.required<ClassEndPreview['elsewhereMeals']>();
  readonly todayMeals = input.required<ClassEndPreview['todayMeals']>();
  readonly picked = model.required<ReadonlySet<string>>();
  protected readonly day = day;

  protected toggle(id: string): void {
    const next = new Set(this.picked());
    if (!next.delete(id)) next.add(id);
    this.picked.set(next);
  }
}

/** 來試聽的人的便當（#3765）：之後的預設勾、今天的不勾，已經開進帳單的只說一聲 */
@Component({
  selector: 'app-class-end-trial-meals',
  host: { class: 'contents' },
  template: `
    @if (trialMeals().length > 0) {
      <section class="flex flex-col gap-1" data-testid="end-trial-meals">
        @if (trialPicks().length > 0) {
          <h3 class="m-0 text-md font-semibold text-zinc-700">
            來試聽的同學訂了 {{ trialPicks().length }} 份便當，要取消哪幾份？
          </h3>
          <p class="m-0 text-sm text-zinc-600">
            打勾的會取消，不收錢。沒有打勾的照樣訂、照樣收錢。
          </p>
          <p class="m-0 text-sm text-zinc-900">來試聽的同學不會收到通知，請打電話告訴家長。</p>
          <div class="flex flex-col">
            @for (m of trialPicks(); track m.mealId) {
              <label
                class="flex min-h-11 cursor-pointer items-center gap-2 py-1 text-base text-zinc-900"
              >
                <input
                  type="checkbox"
                  class="m-0 size-4 shrink-0 accent-zinc-900"
                  [checked]="picked().has(m.mealId)"
                  (change)="toggle(m.mealId)"
                />
                <span class="flex min-w-0 flex-1 flex-col">
                  <span>{{ m.name }} {{ day(m.date) }}</span>
                  @if (m.today) {
                    <span class="text-sm text-zinc-600">今天的便當可能已經訂出去了</span>
                  }
                  @if (m.campusNames.length > 0) {
                    <span class="text-sm text-zinc-600"
                      >{{ m.campusName }}沒課了，{{ m.campusNames.join('、') }}還有課</span
                    >
                  }
                </span>
              </label>
            }
          </div>
        }
        @for (m of trialBilled(); track m.mealId) {
          <p class="m-0 text-sm text-zinc-700" data-testid="end-trial-billed">
            @if (m.today) {
              來試聽的{{ m.name }}今天的便當已經算在帳單裡，照樣收錢。
            } @else if (canRefund) {
              來試聽的{{ m.name }}
              {{
                day(m.date)
              }}的便當已經算在帳單裡，這裡不會取消。要退錢的話，請到帳單按「<strong>退費</strong>」。
            } @else {
              來試聽的{{ m.name }}
              {{
                day(m.date)
              }}的便當已經算在帳單裡，這裡不會取消。要退錢的話，請找有高級權限的人幫忙。
            }
          </p>
        }
      </section>
    }
  `,
})
export class ClassEndTrialMealsComponent {
  readonly trialMeals = input.required<ClassEndPreview['trialMeals']>();
  readonly picked = model.required<ReadonlySet<string>>();
  protected readonly trialPicks = computed(() => this.trialMeals().filter((m) => !m.billed));
  protected readonly trialBilled = computed(() => this.trialMeals().filter((m) => m.billed));
  /** 帳單退費收這個權限 */
  protected readonly canRefund = inject(AuthService).hasPermission('manage_finance');
  protected readonly day = day;

  protected toggle(id: string): void {
    const next = new Set(this.picked());
    if (!next.delete(id)) next.add(id);
    this.picked.set(next);
  }
}

/** 一個班底下的細項：還沒排的課、漏排的日子、試聽、申請、已繳的錢 */
@Component({
  selector: 'app-class-end-lines',
  host: { class: 'contents' },
  template: `
    @let c = cls();
    @if (c.unscheduledCount > 0) {
      <span class="text-sm text-zinc-600"
        >{{ c.sessionCount > 0 ? '另外 ' : '' }}{{ c.unscheduledCount }} 堂還沒排、也不上了</span
      >
    }
    @if (c.missedDates.length > 0) {
      <span class="text-sm text-warning-800"
        >{{ days(c.missedDates) }}照上課時段有課，但還沒排</span
      >
    }
    @if (c.trials.length > 0) {
      <span class="text-sm text-zinc-900"
        >試聽排在要取消的課：
        @for (t of c.trials; track t.requestId; let last = $last) {
          <span class="whitespace-nowrap"
            >{{ t.name }} {{ days(t.dates) }}{{ last ? '' : '、' }}</span
          >
        }
      </span>
    }
    @if (c.requestCount > 0) {
      <span class="text-sm text-zinc-900"
        >還有 {{ c.requestCount }} 筆報名申請沒處理，不用先處理也能停用。{{
          keep() ? day(c.endDate) + '之後' : '停用後'
        }}不能核准進這個班，申請會留在「公開申請」</span
      >
    }
    @if (c.paidAfterCount > 0 && c.paidAfter.length === 0) {
      <span class="text-sm text-zinc-900">{{ c.paidAfterCount }} 位有已繳的錢或剩堂</span>
    }
    @if (c.paidAfter.length > 0) {
      <span class="text-sm text-zinc-600">有已繳的錢或剩堂的學生</span>
    }
    @for (row of c.paidAfter; track $index) {
      <div class="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
        <span class="text-zinc-900">{{ row.name }}</span>
        <span class="text-zinc-600 tabular-nums"
          >{{ row.label }}{{ row.paid === null ? '' : '・已繳 ' + money(row.paid) + ' 元' }}</span
        >
      </div>
    }
  `,
})
export class ClassEndLinesComponent {
  readonly cls = input.required<BatchClassEnd['classes'][number]>();
  /** 班照常上到結束日（同 `ClassEndTotalsComponent`）：那天之前還能核准報名申請 */
  readonly keep = input(false);
  protected readonly day = day;
  protected readonly days = days;
  protected readonly money = money;
}

/** 名單下面的整批合計：怎麼處理、錢、餐 */
@Component({
  selector: 'app-class-end-totals',
  imports: [ClassEndMealPicksComponent, ClassEndTrialMealsComponent],
  host: { class: 'contents' },
  template: `
    <div class="flex flex-col gap-2">
      @if (totals().missed) {
        <p class="m-0 text-sm text-zinc-700" data-testid="end-many-missed">
          還沒排的課要上的話，先關掉這個視窗，用「產生課堂」排好再來停用；不上就不用處理。
        </p>
      }
      @if (totals().toHandle) {
        <p class="m-0 text-sm text-zinc-700" data-testid="end-many-to-handle">
          @if (canHandleApplications) {
            試聽不會自動改期、申請不會自動取消，請到「公開申請」處理。
          } @else {
            試聽不會自動改期、申請不會自動取消，請有「學生管理」權限的人到「公開申請」處理。
          }
        </p>
      }
      <p class="m-0 text-sm text-zinc-700" data-testid="end-many-paid">
        @if (totals().paid > 0) {
          {{ totals().paid }}
          筆報名有已繳的錢或剩堂，不會自動退。確認後會通知能處理退費的同事，由他們決定退費或轉班。
        } @else {
          沒有人繳了{{ after() }}的學費或餐費
        }
      </p>
    </div>

    @if (data().meals.length > 0 || data().elsewhereMeals.length + data().trialMeals.length === 0) {
      <section class="flex flex-col gap-1" data-testid="end-many-meals">
        <h3 class="m-0 text-md font-semibold text-zinc-700">
          @if (data().meals.length > 0) {
            取消 {{ sum(data().meals) }} 份{{ after() }}的餐
          } @else {
            沒有要取消的餐
          }
        </h3>
        @if (data().meals.length > 0) {
          <p class="m-0 text-sm text-zinc-600">
            @for (m of data().meals; track m.studentId; let last = $last) {
              <span class="whitespace-nowrap"
                >{{ m.name }} {{ m.count }} 份{{ last ? '' : '、' }}</span
              >
            }
          </p>
          <p class="m-0 text-sm text-zinc-600">
            {{
              keep() ? '班結束後' : '這些班都停用後'
            }}，那幾天在這間分校沒有他的課了，訂了的餐取消{{ keep() ? '，並通知那位家長' : '' }}。
          </p>
        }
      </section>
    }

    <app-class-end-meal-picks
      [elsewhereMeals]="data().elsewhereMeals"
      [todayMeals]="data().todayMeals"
      [(picked)]="picked"
    />
    <app-class-end-trial-meals [trialMeals]="data().trialMeals" [(picked)]="picked" />
  `,
})
export class ClassEndTotalsComponent {
  readonly data = input.required<BatchClassEnd>();
  readonly picked = model.required<ReadonlySet<string>>();
  /** 每班各自的結束日（停用課程、班照常上，#3463）：不寫「今天」 */
  readonly keep = input(false);

  protected readonly canHandleApplications = inject(AuthService).hasPermission('manage_students');
  protected readonly sum = sum;
  protected readonly after = computed(() =>
    this.keep() ? '結束日之後' : ` ${day(this.data().endDate)}之後`,
  );
  protected readonly totals = computed(() => {
    const list = this.data().classes;
    return {
      paid: list.reduce((n, x) => n + x.paidAfterCount, 0),
      missed: list.some((x) => x.missedDates.length > 0),
      toHandle: list.some((x) => x.trials.length + x.requestCount > 0),
    };
  });
}

/** 停用幾個班：合計、每班一段、餐 */
@Component({
  selector: 'app-class-end-many',
  imports: [ClassEndLinesComponent, ClassEndTotalsComponent],
  host: { class: 'contents' },
  template: `
    <section class="flex flex-col gap-2" data-testid="end-many-classes">
      <h3 class="m-0 text-md font-semibold text-zinc-700">
        一共取消 {{ sessions() }} 堂課、結束 {{ ending() }} 筆報名
      </h3>
      <p class="m-0 text-sm text-zinc-600">今天還沒開始的課也會取消；已經開始或上過的不動。</p>
      <ul class="m-0 flex list-none flex-col gap-2 p-0">
        @for (c of data().classes; track c.classId) {
          <li class="flex flex-col gap-1 rounded-md bg-zinc-50 p-3" data-testid="end-many-class">
            <div class="flex flex-wrap items-baseline justify-between gap-x-3">
              <span class="text-base font-semibold text-zinc-900">{{ c.className }}</span>
              <span class="text-sm text-zinc-600 tabular-nums"
                >取消 {{ c.sessionCount }} 堂・{{ c.endingCount }} 位學生</span
              >
            </div>
            @if (c.endDate < data().endDate) {
              <span class="text-sm text-zinc-600"
                >{{ day(c.endDate, true) }}已經結束，結束日不動</span
              >
            }
            @if (!tellsParents([c])) {
              @if (notTold(c.endingCount, hasMeals(data())); as text) {
                <span class="text-sm text-zinc-900">{{ text }}</span>
              }
            } @else if (marked()) {
              <span class="text-sm text-zinc-900">會通知這班的家長</span>
            }
            <app-class-end-lines [cls]="c" />
          </li>
        }
      </ul>
    </section>
    <app-class-end-totals [data]="data()" [(picked)]="picked" />
  `,
})
export class ClassEndManyComponent {
  readonly data = input.required<BatchClassEnd>();
  readonly picked = model.required<ReadonlySet<string>>();
  protected readonly day = day;
  protected readonly tellsParents = tellsParents;
  protected readonly notTold = notTold;
  protected readonly hasMeals = hasMeals;
  /** 每班都會通知時首句就說完了，不逐班標 */
  protected readonly marked = computed(() => tellsSome(this.data()));
  protected readonly sessions = computed(() =>
    this.data().classes.reduce((n, x) => n + x.sessionCount, 0),
  );
  protected readonly ending = computed(() =>
    this.data().classes.reduce((n, x) => n + x.endingCount, 0),
  );
}
