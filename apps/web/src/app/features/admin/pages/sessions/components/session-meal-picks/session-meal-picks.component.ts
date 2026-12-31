import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';

import type { SessionMeal } from '@core/sessions.service';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import type { SessionMealsState } from './session-meals-state';

/** 超過這個人數，名單先收起來 */
const FOLD_OVER = 8;

interface Row {
  readonly id: string;
  readonly name: string;
  readonly notes: readonly string[];
}
interface Group {
  readonly key: string;
  readonly title: string;
  /** 勾之前要先知道的 */
  readonly hint: string;
  readonly result: string;
  readonly all: string;
  /** 每位後面寫勾了、沒勾會怎樣 */
  readonly on: string;
  readonly off: string;
  readonly rows: readonly Row[];
}

const md = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

function groupBy<T>(list: readonly T[], key: (m: T) => string): [T, readonly T[]][] {
  const map = new Map<string, T[]>();
  for (const m of list) map.set(key(m), [...(map.get(key(m)) ?? []), m]);
  return [...map.values()].map((meals) => [meals[0]!, meals]);
}

const toRow = (m: SessionMeal, ...notes: string[]): Row => ({
  id: m.mealId,
  name: m.studentName,
  notes: [...notes, m.trialOnly ? '試聽，請自己通知家長' : ''].filter(Boolean),
});

/** 停課、調課、恢復上課的視窗共用：那天訂的餐要不要取消、之前取消的要不要訂回（#3479） */
@Component({
  selector: 'app-session-meal-picks',
  imports: [InlineNoticeComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
  template: `
    @if (meals().changed()) {
      <app-inline-notice
        severity="warning"
        [dismissible]="false"
        detail="訂餐剛剛有變動，請再看一次。課還沒有改。"
      />
    }
    @switch (meals().status()) {
      @case ('loading') {
        <p class="m-0 text-sm text-zinc-600" role="status">正在看那天的餐…</p>
      }
      @case ('failed') {
        <div class="flex flex-col items-start gap-1" role="alert">
          <p class="m-0 text-sm text-zinc-700">{{ meals().failure() }}</p>
          <button
            type="button"
            class="min-h-11 cursor-pointer border-0 bg-transparent p-0 text-md font-semibold text-zinc-900 underline underline-offset-3 wide:min-h-0"
            (click)="retry.emit()"
          >
            再試一次
          </button>
        </div>
      }
      @default {
        @for (g of groups(); track g.key) {
          <fieldset
            class="m-0 flex min-w-0 flex-col gap-1 border-0 p-0"
            data-testid="session-meals"
          >
            <legend class="p-0 text-md font-semibold text-zinc-900">{{ g.title }}</legend>
            @if (g.hint) {
              <p class="m-0 text-sm text-zinc-700">{{ g.hint }}</p>
            }
            @if (g.rows.length > 1) {
              <label
                class="flex min-h-11 cursor-pointer items-center gap-2 text-base font-semibold text-zinc-900"
              >
                <input
                  type="checkbox"
                  class="m-0 size-4 shrink-0 accent-zinc-900"
                  [checked]="count(g) === g.rows.length"
                  [indeterminate]="count(g) > 0 && count(g) < g.rows.length"
                  (change)="toggleAll(g)"
                />
                <span>{{ g.all }}</span>
              </label>
            }
            <details [open]="g.rows.length <= foldOver">
              <summary
                class="min-h-11 cursor-pointer content-center text-sm text-zinc-700"
                [class.hidden]="g.rows.length <= foldOver"
              >
                {{ summary(g) }}
              </summary>
              @for (r of g.rows; track r.id) {
                <label
                  class="flex min-h-11 cursor-pointer items-center gap-2 border-b border-zinc-200 py-1 text-base text-zinc-900"
                >
                  <input
                    type="checkbox"
                    class="m-0 size-4 shrink-0 accent-zinc-900"
                    [checked]="picked().has(r.id)"
                    (change)="toggle(r.id)"
                  />
                  <span class="min-w-0 flex-1 wrap-anywhere">
                    {{ r.name }}
                    @for (note of r.notes; track note) {
                      <span class="block text-sm text-zinc-600">{{ note }}</span>
                    }
                  </span>
                  <span
                    class="shrink-0 text-sm"
                    [class]="picked().has(r.id) ? 'font-semibold text-zinc-900' : 'text-zinc-600'"
                    >{{ picked().has(r.id) ? g.on : g.off }}</span
                  >
                </label>
              }
            </details>
            <p class="m-0 text-sm text-zinc-600">{{ g.result }}</p>
          </fieldset>
        }
        @for (line of billed(); track line.text) {
          <p class="m-0 text-sm text-zinc-700" data-testid="session-meals-billed">
            {{ line.text }}<strong>{{ line.feature }}</strong
            >{{ line.end }}
          </p>
        }
        @if (reorder() && lostAny()) {
          <p class="m-0 text-sm text-zinc-700" data-testid="session-meals-reorder">
            {{ reorder() }}
          </p>
        }
      }
    }
  `,
})
export class SessionMealPicksComponent {
  readonly meals = input.required<SessionMealsState>();
  /** 停課還是調課，標題用 */
  readonly action = input<'停課' | '調課'>('停課');
  /** 調課：改過去那天的餐不會自動訂，有人的餐受影響才寫 */
  readonly reorder = input('');
  /** 沒讀到，按了「再試一次」 */
  readonly retry = output<void>();
  protected readonly foldOver = FOLD_OVER;

  protected readonly picked = computed(() => this.meals().picked());
  protected readonly lostAny = computed(() => {
    const { cancellable, billed } = this.meals().plan();
    return cancellable.length + billed.length > 0;
  });

  protected readonly groups = computed<readonly Group[]>(() => [
    ...groupBy(this.meals().plan().cancellable, (m) => m.date).map(([first, list]) => ({
      key: `cancel-${first.date}`,
      title: `${md(first.date)} 有 ${list.length} 位訂餐，${this.action()}後要取消嗎？`,
      hint: first.today ? '今天的餐可能已經訂出去了' : '',
      result: '勾著的會取消，不收費。沒勾的照訂、照收費。',
      all: '全部取消',
      on: '會取消',
      off: '照訂、照收費',
      rows: list.map((m) =>
        toRow(
          m,
          // 便當在這校、人在別校：留著也吃不到（#3479 討論席 12-31）
          m.elsewhere.length > 0
            ? `便當訂在${m.campusName}。那天${m.elsewhere.join('、')}還有課，要吃請在${m.elsewhere.join('或')}重訂`
            : '',
          m.campusName === m.classCampusName
            ? ''
            : `便當訂在${m.campusName}，取消後請告訴${m.campusName}`,
        ),
      ),
    })),
    ...groupBy(this.meals().plan().restorable, (m) => m.date).map(([first, list]) => ({
      key: `restore-${first.date}`,
      title: `${md(first.date)} 有 ${list.length} 位的餐之前取消了，要訂回嗎？`,
      hint: first.today ? '今天的餐請先確認還訂得到' : '',
      result: '勾著的會訂回，照原本收費。',
      all: '全部訂回',
      on: '會訂回',
      off: '不訂',
      rows: list.map((m) =>
        toRow(
          m,
          m.campusName === m.restoreCampusName
            ? ''
            : `原本訂在${m.campusName}，會改訂在${m.restoreCampusName}`,
          m.onLeave ? '那天請假' : '',
        ),
      ),
    })),
  ]);

  protected readonly billed = computed(() =>
    groupBy(
      this.meals().plan().billed,
      (m) => `${m.date}|${m.campusName === m.classCampusName ? '' : m.campusName}`,
    ).map(([first, list]) => {
      const names = list.map((m) => m.studentName).join('、');
      const other = first.campusName === first.classCampusName ? '' : first.campusName;
      const plain = (text: string) => ({ text, feature: '', end: '' });
      if (first.today) return plain(`${names}今天的餐已經開進${other}帳單，照收。`);
      const text = `${names} ${md(first.date)} 的餐已經開進帳單，`;
      // 功能名稱用粗體（擁有者 12-31）
      return other
        ? plain(`${text}請${other}處理。`)
        : { text: `${text}要退，到帳單按「`, feature: '退費', end: '」。' };
    }),
  );

  protected count(g: Group): number {
    return g.rows.filter((r) => this.picked().has(r.id)).length;
  }

  /** 收起來也看得到會怎樣、有幾位要打開看 */
  protected summary(g: Group): string {
    const on = this.count(g);
    const off = g.rows.length - on;
    const noted = g.rows.filter((r) => r.notes.length > 0).length;
    const counts = [on > 0 ? `${g.on} ${on} 位` : '', off > 0 ? `${g.off} ${off} 位` : '']
      .filter(Boolean)
      .join('，');
    return `${counts}，看名單${noted > 0 ? `（${noted} 位有提醒）` : ''}`;
  }

  protected toggle(id: string): void {
    this.meals().set([id], !this.picked().has(id));
  }

  /** 全勾了就全部拿掉，否則全部勾上 */
  protected toggleAll(g: Group): void {
    this.meals().set(
      g.rows.map((r) => r.id),
      this.count(g) < g.rows.length,
    );
  }
}
