import {
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { addDays, format, parseISO } from 'date-fns';
import { catchError, map, of, switchMap, timer } from 'rxjs';

import { AuthService } from '@core/auth.service';
import { ClassesService, type Class } from '@core/classes.service';
import {
  ParentRequestsService,
  type ParentRequest,
  type ScheduleTrialResult,
} from '@core/parent-requests.service';
import { SessionsService, type Session } from '@core/sessions.service';
import { SystemClockService } from '@core/system-clock.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import {
  SelectFieldComponent,
  type SelectFieldOption,
} from '@shared/components/select-field/select-field.component';
import { SessionMealPicksComponent } from '../../sessions/components/session-meal-picks/session-meal-picks.component';
import {
  SessionMealsState,
  isMealsChanged,
} from '../../sessions/components/session-meal-picks/session-meals-state';

/** 列出今天起幾天內的堂（試聽排得太遠的少見；要更遠先到課表加堂） */
const WINDOW_DAYS = 60;
/** 最多列幾堂可勾 */
const MAX_LISTED = 12;

/**
 * 安排試聽（擁有者 12-07「報名一律開單」提案第二段；計畫席 12-08）。
 *
 * 選這門課底下的班 → 勾那個班接下來的 1～N 堂（預設 1 堂、快選 2 堂）→ 試聽費（預設 0）
 * → 「安排並開試聽單」：一個交易寫試聽的堂、開一張試聽單、申請轉已排定（`POST /trial/:id/schedule`）。
 * 已安排的再開＝改安排：舊的試聽單作廢、開新的（收過錢伺服器回 409，照它的話說）。
 * 嵌在申請頁的原生 `<dialog>` 裡，每次打開都是新的元件；成功帶回結果，取消帶 null。
 */
@Component({
  selector: 'app-trial-schedule-dialog',
  imports: [DialogFrameComponent, SelectFieldComponent, SessionMealPicksComponent],
  template: `
    <app-dialog-frame
      [title]="(rescheduling ? '改安排試聽 · ' : '安排試聽 · ') + request().student.name"
      (closed)="closed.emit(null)"
    >
      <form
        ngNoForm
        id="trial-schedule-form"
        class="flex min-w-0 flex-col gap-4 py-2"
        aria-label="安排試聽"
        (submit)="$event.preventDefault(); submit()"
      >
        <p class="m-0 text-sm text-zinc-600" data-part="dialog-context">
          想試聽「{{ request().target.name }}」
          @if (request().preferredTimes) {
            · 方便時段：{{ request().preferredTimes }}
          }
        </p>

        <app-select-field
          label="試聽哪一班"
          [required]="true"
          [options]="classOptions()"
          [value]="classId()"
          placeholder="選班"
          [appendTo]="appendTo()"
          (valueChange)="pickClass($event)"
        />

        @if (classesLoaded() && classOptions().length === 0) {
          <p class="m-0 text-md text-zinc-600" data-testid="no-classes">
            這門課還沒有開班，先到班級頁開班
          </p>
        }

        @if (classId()) {
          <fieldset class="m-0 flex flex-col gap-2 border-0 p-0" data-testid="trial-sessions">
            <legend class="mb-1 p-0 text-md font-semibold text-zinc-700">
              試聽哪幾堂 <span class="text-error-700" aria-hidden="true">*</span>
            </legend>
            @if (sessions() === null) {
              <p class="m-0 text-md text-zinc-600">載入課堂…</p>
            } @else if (sessions()!.length === 0) {
              <p class="m-0 text-md text-zinc-600" data-testid="no-sessions">
                這班接下來 {{ windowDays }} 天沒有課堂，先到課表加堂
              </p>
            } @else {
              <div class="flex flex-wrap gap-2">
                @for (n of quickCounts(); track n) {
                  <button
                    type="button"
                    class="inline-flex h-11 cursor-pointer items-center rounded-md border border-solid px-4 text-md font-semibold wide:h-9 aria-pressed:border-zinc-900 aria-pressed:bg-zinc-900 aria-pressed:text-white not-aria-pressed:border-zinc-300 not-aria-pressed:bg-white not-aria-pressed:text-zinc-900"
                    [attr.aria-pressed]="isQuick(n)"
                    [attr.data-testid]="'quick-' + n"
                    (click)="pickFirst(n)"
                  >
                    {{ n }} 堂
                  </button>
                }
              </div>
              <ul class="m-0 flex list-none flex-col p-0">
                @for (s of sessions(); track s.id) {
                  <li>
                    <label class="flex min-h-11 cursor-pointer items-center gap-3 text-md">
                      <input
                        type="checkbox"
                        class="size-4"
                        [checked]="picked().has(s.id)"
                        [attr.data-testid]="'session-' + s.id"
                        (change)="toggle(s.id)"
                      />
                      <span class="tabular-nums">{{ sessionLabel(s) }}</span>
                    </label>
                  </li>
                }
              </ul>
            }
          </fieldset>
        }

        <div class="flex min-w-0 flex-col gap-1">
          <label class="text-md font-semibold text-zinc-700" for="trial-fee">試聽費</label>
          @if (canSetFee) {
            <div class="flex items-center gap-2">
              <span class="text-md text-zinc-600">NT$</span>
              <input
                id="trial-fee"
                type="number"
                min="0"
                step="1"
                inputmode="numeric"
                class="h-11 w-40 rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font:inherit]"
                [value]="fee()"
                (input)="setFee($any($event.target).value)"
              />
              <span class="text-sm text-zinc-600">要收就填</span>
            </div>
          } @else {
            <p class="m-0 text-md text-zinc-700" data-testid="fee-locked">
              NT$0（要收試聽費需要財務權限）
            </p>
          }
        </div>

        <app-session-meal-picks
          [meals]="meals"
          [trial]="rescheduling ? '改安排' : '安排'"
          [reorder]="newDates()"
          (retry)="loadMeals()"
        />

        @if (summary(); as text) {
          <p class="m-0 rounded-md bg-zinc-100 p-3 text-md text-zinc-800" data-testid="summary">
            {{ text }}
          </p>
        }
      </form>

      <ng-container dialogFoot>
        <p
          class="form-dialog__why m-0 mr-auto text-md"
          [class.text-error-700]="!!error()"
          [class.text-zinc-600]="!error()"
          aria-live="polite"
          data-testid="hint"
        >
          {{ error() ?? missing() }}
        </p>
        <button
          type="button"
          class="inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 hover:border-zinc-400 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 wide:h-9"
          [disabled]="saving()"
          (click)="closed.emit(null)"
        >
          {{ rescheduling ? '先不改' : '取消' }}
        </button>
        <button
          type="submit"
          form="trial-schedule-form"
          class="inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid border-accent-vivid bg-accent-vivid px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 hover:border-accent-vivid-2 hover:bg-accent-vivid-2 aria-disabled:opacity-55 wide:h-9"
          [attr.aria-disabled]="!!missing() || saving() || !meals.ready()"
          data-testid="submit"
        >
          {{ saving() ? '安排中…' : rescheduling ? '改安排並重開試聽單' : '安排並開試聽單' }}
        </button>
      </ng-container>
    </app-dialog-frame>
  `,
})
export class TrialScheduleDialogComponent {
  readonly request = input.required<ParentRequest>();
  /** 下拉的浮層要掛在原生 dialog 裡（top layer），不然被蓋住 */
  readonly appendTo = input<HTMLElement | 'body'>('body');
  readonly closed = output<ScheduleTrialResult | null>();

  private readonly classesApi = inject(ClassesService);
  private readonly sessionsApi = inject(SessionsService);
  private readonly parentRequests = inject(ParentRequestsService);
  protected readonly canSetFee = inject(AuthService).hasPermission('manage_finance');
  protected readonly windowDays = WINDOW_DAYS;
  private readonly today = inject(SystemClockService).todayTaipei();

  /** 已經安排過＝改安排（舊單作廢、開新單） */
  protected get rescheduling(): boolean {
    return this.request().trial !== null;
  }

  private readonly classes = signal<Class[]>([]);
  protected readonly classesLoaded = signal(false);
  protected readonly classOptions = computed<SelectFieldOption<string>[]>(() =>
    this.classes().map((c) => ({ label: c.name, value: c.id })),
  );
  protected readonly classId = signal<string | null>(null);
  protected readonly picked = signal<ReadonlySet<string>>(new Set());
  protected readonly fee = signal(0);
  protected readonly saving = signal(false);
  protected readonly error = signal<string | null>(null);

  /** 選定班今天起的課堂（沒取消的，日期排序）；null＝載入中 */
  protected readonly sessions = toSignal(
    toObservable(this.classId).pipe(
      switchMap((classId) =>
        classId
          ? this.sessionsApi
              .list({
                classId,
                from: this.today,
                to: format(addDays(parseISO(this.today), WINDOW_DAYS), 'yyyy-MM-dd'),
                statuses: ['scheduled'],
                pageSize: 100,
              })
              .pipe(
                map((res) =>
                  [...res.data]
                    .sort((a, b) =>
                      (a.sessionDate + a.startTime).localeCompare(b.sessionDate + b.startTime),
                    )
                    .slice(0, MAX_LISTED),
                ),
                catchError(() => of([] as Session[])),
              )
          : of([] as Session[]),
      ),
    ),
    { initialValue: null },
  );

  /** 快選：1 堂、2 堂（課堂不夠就少列） */
  protected readonly quickCounts = computed(() =>
    [1, 2].filter((n) => n <= (this.sessions()?.length ?? 0)),
  );

  /** 那幾天的便當（#3765）：查完才能送 */
  protected readonly meals = new SessionMealsState();
  /** 班或勾的堂變了才重查 */
  private readonly mealsKey = computed(() =>
    this.missing() ? '' : [this.classId(), ...this.sessionIds()].join(' '),
  );
  private readonly sessionIds = computed(() =>
    (this.sessions() ?? []).filter((s) => this.picked().has(s.id)).map((s) => s.id),
  );
  /** 改安排才多出來的日子：那天的便當不會自動訂；下面會問要不要訂回的那天不用寫 */
  protected readonly newDates = computed(() => {
    const before = new Set(this.request().trial?.sessions.map((s) => s.date));
    const asked = new Set(this.meals.plan().restorable.map((m) => m.date));
    const added = (this.sessions() ?? [])
      .filter(({ id, sessionDate: d }) => this.picked().has(id) && !before.has(d) && !asked.has(d))
      .map((s) => format(parseISO(s.sessionDate), 'M/d'));
    return before.size > 0 && added.length > 0 ? `${[...new Set(added)].join('、')} ` : '';
  });

  protected readonly missing = computed(() => {
    if (!this.classId()) return '還沒選班';
    if (this.picked().size === 0) return '還沒勾試聽哪幾堂';
    return null;
  });

  /** 會開出的試聽單長怎樣（照提案的句子；伺服器的備註同一套：試聽 N 堂 · 班名 · M/D） */
  protected readonly summary = computed(() => {
    const cls = this.classes().find((c) => c.id === this.classId());
    const chosen = (this.sessions() ?? []).filter((s) => this.picked().has(s.id));
    if (!cls || chosen.length === 0) return null;
    const dates = chosen.map((s) => format(parseISO(s.sessionDate), 'M/d')).join('、');
    const money =
      this.fee() > 0 ? `NT$${this.fee().toLocaleString()}，收到錢才繳清` : '0 元，自動繳清';
    const old = this.rescheduling ? '舊的試聽單會作廢，' : '';
    return `${old}會開一張試聽單：「試聽 ${chosen.length} 堂 · ${cls.name} · ${dates}」，${money}。上完要留下來就走正式報名。`;
  });

  constructor() {
    effect(() => {
      const r = this.request();
      untracked(() => this.loadClasses(r));
    });
    effect(() => {
      this.mealsKey();
      untracked(() => this.loadMeals());
    });
    // 課堂載好：改安排沿用原本勾的（還在清單上的），不然預設勾第一堂
    effect(() => {
      const list = this.sessions();
      if (!list) return;
      untracked(() => {
        const before = new Set(this.request().trial?.sessions.map((s) => s.id) ?? []);
        const kept = list.filter((s) => before.has(s.id)).map((s) => s.id);
        this.picked.set(new Set(kept.length ? kept : list.slice(0, 1).map((s) => s.id)));
      });
    });
  }

  protected loadMeals(): void {
    if (!this.mealsKey()) {
      this.meals.clear();
      return;
    }
    const body = { classId: this.classId()!, sessionIds: this.sessionIds() };
    // 還在勾的時候不送
    this.meals.load(
      timer(300).pipe(
        switchMap(() => this.parentRequests.previewScheduleTrial(this.request().id, body)),
        map((res) => res.data),
      ),
    );
  }

  private loadClasses(r: ParentRequest): void {
    if (!r.courseId) return;
    this.classesApi.list({ courseId: r.courseId, isActive: true, pageSize: 100 }).subscribe({
      next: (res) => {
        this.classes.set(res.data);
        this.classesLoaded.set(true);
        // 改安排預選原本的班；還沒安排預選家長申請時選的班（擁有者 12-08）；只有一班就直接選它
        const preset =
          r.trial?.classId ?? r.classId ?? (res.data.length === 1 ? res.data[0]!.id : null);
        if (preset && res.data.some((c) => c.id === preset)) this.classId.set(preset);
      },
      error: () => {
        this.classesLoaded.set(true);
        this.error.set('載入班級失敗，請稍後再試');
      },
    });
  }

  protected pickClass(id: string | null): void {
    this.classId.set(id);
    this.picked.set(new Set());
    this.error.set(null);
  }

  protected toggle(id: string): void {
    const next = new Set(this.picked());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.picked.set(next);
  }

  /** 快選：勾最前面 n 堂 */
  protected pickFirst(n: number): void {
    this.picked.set(new Set((this.sessions() ?? []).slice(0, n).map((s) => s.id)));
  }

  /** 目前勾的剛好是最前面 n 堂 */
  protected isQuick(n: number): boolean {
    const first = (this.sessions() ?? []).slice(0, n).map((s) => s.id);
    return this.picked().size === n && first.every((id) => this.picked().has(id));
  }

  protected setFee(raw: string): void {
    const n = Math.max(0, Math.floor(Number(raw) || 0));
    this.fee.set(n);
  }

  /** `12/9（二） 17:00–19:00` */
  protected sessionLabel(s: Session): string {
    const d = parseISO(s.sessionDate);
    return `${format(d, 'M/d')}（${'日一二三四五六'[d.getDay()]}） ${s.startTime}–${s.endTime}`;
  }

  protected submit(): void {
    if (this.missing() || this.saving() || !this.meals.ready()) return;
    this.saving.set(true);
    this.error.set(null);
    this.meals.changed.set(false);
    const meals = this.meals.choice();
    this.parentRequests
      .scheduleTrial(this.request().id, {
        classId: this.classId()!,
        sessionIds: this.sessionIds(),
        ...(this.fee() > 0 ? { fee: this.fee() } : {}),
        ...(meals ? { meals } : {}),
      })
      .subscribe({
        next: (res) => {
          this.saving.set(false);
          this.closed.emit(res.data);
        },
        error: (err: { error?: { error?: string } }) => {
          this.saving.set(false);
          if (isMealsChanged(err)) {
            this.meals.changed.set(true);
            this.loadMeals();
            return;
          }
          // 伺服器的話已經是人話（班不對、堂過了、收過錢…），照說；錯誤留在表單、勾的不清
          this.error.set(err?.error?.error ?? '安排失敗，請稍後再試');
        },
      });
  }
}
