import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';

import { AuthService } from '@core/auth.service';
import { ReferenceDataService } from '@core/reference-data.service';
import type { SessionMeal } from '@core/sessions.service';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import type { SessionMealsState } from './session-meals-state';

/** 沒有提醒的超過這個人數，先收起來；有提醒的一律列在外面 */
const FOLD_OVER = 8;

/** 一行字；`feature` 是裡面提到的功能名稱，用粗體（擁有者 12-31） */
interface Line {
  readonly text: string;
  readonly feature: string;
  readonly end: string;
}
interface Row {
  readonly id: string;
  readonly name: string;
  readonly notes: readonly Line[];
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
  /** 直接列出來的；其餘在 `folded` */
  readonly shown: readonly Row[];
  readonly folded: readonly Row[];
}

const md = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

function groupBy<T>(list: readonly T[], key: (m: T) => string): [T, readonly T[]][] {
  const map = new Map<string, T[]>();
  for (const m of list) map.set(key(m), [...(map.get(key(m)) ?? []), m]);
  return [...map.values()].map((meals) => [meals[0]!, meals]);
}

const line = (text: string, feature = '', end = ''): Line => ({ text, feature, end });

const TODAY_ORDERED = '今天的便當可能已經訂出去了';
const TODAY_CHECK = '今天的便當請先確認還訂得到';
const CALL_PARENT = '他是來試聽的，系統不會通知他的家長，請您打個電話說一聲。';

/** 1/4（一） */
const mdw = (date: string) =>
  `${md(date)}（${'日一二三四五六'[new Date(`${date}T00:00:00Z`).getUTCDay()]}）`;

const toRow = (m: SessionMeal, ...notes: Line[]): Row => ({
  id: m.mealId,
  name: m.studentName,
  notes: [...notes, line(m.trialOnly ? CALL_PARENT : '')].filter((n) => n.text),
});

const dates = (list: readonly SessionMeal[]) => list.map((m) => md(m.date)).join('、');

/** 只有一位學生的試聽：名字在標題，每列寫日期 */
const toDay = (m: SessionMeal, ...notes: Line[]): Row => ({
  id: m.mealId,
  name: mdw(m.date),
  notes: notes.filter((n) => n.text),
});

/** 要有人去做事的（去哪重訂、通知家長）收起來等於沒寫，所以只收沒有提醒的 */
const fold = (rows: readonly Row[]): Pick<Group, 'rows' | 'shown' | 'folded'> => {
  const plain = rows.filter((r) => r.notes.length === 0);
  return plain.length > FOLD_OVER
    ? { rows, shown: rows.filter((r) => r.notes.length > 0), folded: plain }
    : { rows, shown: rows, folded: [] };
};

/** 停課、調課、恢復上課，和試聽取消、改日期（#3765）共用：那天訂的餐要不要取消、之前取消的要不要訂回（#3479） */
@Component({
  selector: 'app-session-meal-picks',
  imports: [InlineNoticeComponent, NgTemplateOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
  template: `
    @if (meals().changed()) {
      <app-inline-notice severity="warning" [dismissible]="false" [detail]="changedText()" />
    }
    @switch (meals().status()) {
      @case ('loading') {
        <p class="m-0 text-sm text-zinc-600" role="status">正在看那天的便當…</p>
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
            @if ($first && reorder() && lost()) {
              <p class="m-0 text-sm text-zinc-700" data-testid="session-meals-reorder">
                {{ reorderLine().text }}<strong>{{ reorderLine().feature }}</strong
                >{{ reorderLine().end }}
              </p>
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
            <ng-container
              [ngTemplateOutlet]="list"
              [ngTemplateOutletContext]="{ g, rows: g.shown }"
            />
            @if (g.folded.length > 0) {
              <details>
                <summary class="min-h-11 cursor-pointer content-center text-sm text-zinc-700">
                  {{ summary(g) }}
                </summary>
                <ng-container
                  [ngTemplateOutlet]="list"
                  [ngTemplateOutletContext]="{ g, rows: g.folded }"
                />
              </details>
            }
            <p class="m-0 text-sm text-zinc-600">{{ g.result }}</p>
          </fieldset>
        }
        @if (trial() && groups().length > 0) {
          <p class="m-0 text-sm text-zinc-700" data-testid="session-meals-call">{{ callParent }}</p>
        }
        @for (line of billed(); track line.text) {
          <p class="m-0 text-sm text-zinc-700" data-testid="session-meals-billed">
            {{ line.text }}<strong>{{ line.feature }}</strong
            >{{ line.end }}
          </p>
        }
        @if (reorder() && !lost() && billed().length > 0) {
          <p class="m-0 text-sm text-zinc-700" data-testid="session-meals-reorder">
            {{ reorderLine().text }}<strong>{{ reorderLine().feature }}</strong
            >{{ reorderLine().end }}
          </p>
        }
      }
    }

    <ng-template #list let-g="g" let-rows="rows">
      @for (r of $any(rows); track r.id) {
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
            @for (note of r.notes; track note.text) {
              <span class="block text-sm text-zinc-600"
                >{{ note.text }}<strong>{{ note.feature }}</strong
                >{{ note.end }}</span
              >
            }
          </span>
          <span
            class="shrink-0 text-sm"
            [class]="picked().has(r.id) ? 'font-semibold text-zinc-900' : 'text-zinc-600'"
            >{{ picked().has(r.id) ? g.on : g.off }}</span
          >
        </label>
      }
    </ng-template>
  `,
})
export class SessionMealPicksComponent {
  private readonly auth = inject(AuthService);
  private readonly refData = inject(ReferenceDataService);
  readonly meals = input.required<SessionMealsState>();
  /** 按下去會做的事，標題與「課還沒有…」用 */
  readonly action = input<'停課' | '調課' | '恢復上課'>('停課');
  /** 動的是一位學生的試聽，不是整堂課：標題寫他的名字（#3765） */
  readonly trial = input<'取消' | '退回' | '改安排' | '安排'>();
  protected readonly changedText = computed(() => {
    const trial = this.trial();
    const undone = trial
      ? `試聽還沒有${trial}`
      : `課還沒有${{ 停課: '停', 調課: '改', 恢復上課: '恢復' }[this.action()]}`;
    return `剛剛有人改了便當，請您再看一次。${undone}。`;
  });
  /** 調課：改過去是哪一天。那天的便當不會自動訂，有人的便當受影響才寫 */
  readonly reorder = input('');
  /** 沒讀到，按了「再試一次」 */
  readonly retry = output<void>();

  /** 訂便當（`/api/meals`）、帳單退費都收 manage_finance；能調課、停課、排試聽的人不一定有 */
  private readonly manageFinance = computed(() => this.auth.hasPermission('manage_finance'));
  protected readonly reorderLine = computed(() =>
    this.manageFinance()
      ? line(`${this.reorder()}要吃便當的話，請到「`, '餐費管理', '」另外訂。')
      : line(`${this.reorder()}要吃便當的話，請有財務管理權限的人另外訂。`),
  );

  protected readonly callParent = CALL_PARENT;

  protected readonly picked = computed(() => this.meals().picked());
  protected readonly lost = computed(() => this.meals().plan().cancellable.length > 0);

  /** 一天一段；試聽只有一位學生，幾天併成一段 */
  private readonly groupKey = (m: SessionMeal) => (this.trial() ? '' : m.date);

  protected readonly groups = computed<readonly Group[]>(() => [
    ...groupBy(this.meals().plan().cancellable, this.groupKey).map(([first, list]) => ({
      key: `cancel-${first.date}`,
      title: this.trial()
        ? `${first.studentName} ${dates(list)} 訂了便當。試聽${this.trial()}以後，便當也要取消嗎？`
        : `${md(first.date)} 有 ${list.length} 位學生訂了便當。${this.action()}以後，要取消嗎？`,
      hint: first.today && !this.trial() ? TODAY_ORDERED : '',
      result: '打勾的會取消，不收錢。沒有打勾的照樣訂、照樣收錢。',
      all: '全部取消',
      on: '會取消',
      off: '照訂、照收費',
      ...fold(
        list.map((m) =>
          this.trial()
            ? toDay(m, line(m.today ? TODAY_ORDERED : ''), this.elsewhereNote(m))
            : toRow(m, this.elsewhereNote(m)),
        ),
      ),
    })),
    ...groupBy(this.meals().plan().restorable, this.groupKey).map(([first, list]) => ({
      key: `restore-${first.date}`,
      title: this.trial()
        ? `${first.studentName} ${dates(list)} 的便當之前取消了，要訂回來嗎？`
        : `${md(first.date)} 有 ${list.length} 位學生的便當之前取消了，要訂回來嗎？`,
      hint: first.today && !this.trial() ? TODAY_CHECK : '',
      result: '打勾的會訂回來，照原本的價錢收。',
      all: '全部訂回',
      on: '會訂回',
      off: '不訂',
      ...fold(
        list.map((m) => {
          const leave = line(m.onLeave ? '那天請假' : '');
          return this.trial() ? toDay(m, line(m.today ? TODAY_CHECK : ''), leave) : toRow(m, leave);
        }),
      ),
    })),
  ]);

  protected readonly billed = computed(() =>
    groupBy(this.meals().plan().billed, (m) => m.date).map(([first, list]) => {
      const names = list.map((m) => m.studentName).join('、');
      return first.today
        ? line(`${names}今天的便當已經算在帳單裡，照樣收錢。`)
        : this.manageFinance()
          ? line(
              `${names} ${md(first.date)} 的便當已經算在帳單裡，這裡不會取消。要退錢的話，請到帳單按「`,
              '退費',
              '」。',
            )
          : line(
              `${names} ${md(first.date)} 的便當已經算在帳單裡，這裡不會取消。要退錢的話，請找有高級權限的人幫忙。`,
            );
    }),
  );

  /**
   * 便當在這校、人那天在別校：留著也吃不到。重訂要先取消（別校看得到但改不了），
   * 而且要管餐費（`/api/meals` 收 manage_finance）、管得到那一校；做不到的人就寫請那校訂
   */
  private elsewhereNote({
    date,
    elsewhere,
  }: SessionMeal & { readonly elsewhere: readonly string[] }): Line {
    if (elsewhere.length === 0) return line('');
    // 寫日期：調課視窗上面剛寫完新日期，「那天」會看成那一天
    const text = `他 ${md(date)} 在${elsewhere.join('、')}還有課。還要吃的話，請取消這份，再`;
    // 清單由課表頁載入；還沒到時先寫請那校訂，到了會換
    const mine = this.manageFinance() ? this.refData.campuses().map((c) => c.name) : [];
    const canOrder = elsewhere.filter((name) => mine.includes(name));
    return canOrder.length > 0
      ? line(`${text}到「`, '餐費管理', `」幫他在${canOrder.join('或')}訂一份。`)
      : line(`${text}請${elsewhere.join('或')}幫他訂一份。`);
  }

  protected count(g: Group): number {
    return g.rows.filter((r) => this.picked().has(r.id)).length;
  }

  /** 收起來也看得到裡面那幾位會怎樣 */
  protected summary(g: Group): string {
    const on = g.folded.filter((r) => this.picked().has(r.id)).length;
    const off = g.folded.length - on;
    const counts = [on > 0 ? `${g.on} ${on} 位` : '', off > 0 ? `${g.off} ${off} 位` : '']
      .filter(Boolean)
      .join('，');
    return `${g.shown.length > 0 ? '其他人：' : ''}${counts}，看名單`;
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
