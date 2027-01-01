import {
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { MessageService } from 'primeng/api';

import { CampusesService, type Campus, type CampusAttendanceMode } from '@core/campuses.service';
import type { AttendanceMode } from '@core/org-settings.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { BackdropCloseDirective } from '../../../../shared/directives/backdrop-close.directive';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';

export const MODE_LABEL: Record<AttendanceMode, string> = {
  per_session: '隨堂點名',
  daily_checkin: '日到班',
};

/** 新增、編輯分校共用的兩個選項（#3767） */
export const MODE_OPTIONS: readonly { value: AttendanceMode; label: string; help: string }[] = [
  {
    value: 'daily_checkin',
    label: MODE_LABEL.daily_checkin,
    help: '學生到門口刷一次卡，當天的課就都算有來，老師不用一堂一堂點名。',
  },
  {
    value: 'per_session',
    label: MODE_LABEL.per_session,
    help: '每堂課都要點名，由老師或行政來點。',
  },
];

export const MODE_OPTION_CLASS =
  'flex min-h-11 cursor-pointer items-start gap-2 rounded-md border border-solid border-zinc-300 bg-white px-3 py-2 text-base font-semibold has-checked:border-zinc-900 has-checked:ring-1 has-checked:ring-zinc-900 has-checked:ring-inset has-disabled:cursor-not-allowed';

/**
 * 編輯分校裡的「點名方式」：兩個附說明的選項框，選著的是現況（#3492、#3493、#3767）。
 * 點另一個只開確認視窗，確認成功、重讀之後才換過去。
 * 不跟表單一起存：切換、預約、取消都是當下就生效的動作。讀不到時給重試，不猜現況。
 */
@Component({
  selector: 'app-attendance-mode-field',
  standalone: true,
  imports: [BackdropCloseDirective, DialogFrameComponent],
  template: `
    <span class="mb-1 block text-md font-semibold text-zinc-700" id="campus-mode-label"
      >點名方式</span
    >
    @if (state(); as s) {
      <div class="flex flex-col gap-2" role="radiogroup" aria-labelledby="campus-mode-label">
        @for (opt of modes; track opt.value) {
          <label
            [class]="modeOptionClass"
            [class.opacity-55]="opt.value !== s.mode && !canChange()"
          >
            <input
              type="radio"
              name="campus-mode"
              class="m-0 mt-1 flex-none accent-zinc-900"
              [value]="opt.value"
              [checked]="opt.value === s.mode"
              [disabled]="opt.value !== s.mode && !canChange()"
              (change)="choose($event)"
            />
            <span class="min-w-0">
              {{ opt.label }}
              <small class="block text-sm font-normal text-zinc-700">{{ opt.help }}</small>
            </span>
          </label>
        }
      </div>
      @if (s.scheduled; as next) {
        <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
          <p
            class="m-0 min-w-0 flex-1 text-base text-zinc-900"
            data-part="mode-scheduled"
            role="status"
          >
            {{ day(next.from) }} 起會改成{{ labels[next.mode] }}。
            @if (s.locked) {
              這個月已經有點名紀錄，所以要等 {{ day(next.from) }} 才會改。
            }
          </p>
          <button
            type="button"
            class="inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 hover:border-zinc-400 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 wide:h-9"
            [disabled]="busy()"
            (click)="cancelScheduled()"
          >
            取消預約
          </button>
          @if (!s.locked) {
            <button
              type="button"
              data-part="mode-change"
              class="inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 hover:border-zinc-400 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 wide:h-9"
              [disabled]="busy()"
              (click)="open()"
            >
              現在就改
            </button>
          }
        </div>
      }
    } @else if (failed()) {
      <p class="m-0 text-base text-zinc-700" data-part="mode-failed">
        沒有讀到點名方式，可能是連線問題
        <button
          type="button"
          class="inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 hover:border-zinc-400 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 wide:h-9"
          (click)="load()"
        >
          重試
        </button>
      </p>
    } @else {
      <p class="m-0 text-base text-zinc-600" data-part="mode-loading">讀取中…</p>
    }
    @if (rowError()) {
      <p class="m-0 mt-1 text-sm font-semibold text-error-700" role="alert">{{ rowError() }}</p>
    }

    <dialog
      #dialog
      class="overlay-motion overlay-motion--from-bottom-narrow m-auto max-h-[calc(100%-48px)] min-h-11 w-[min(var(--dlg-w-sm),calc(100%-32px))] overflow-y-auto overscroll-contain rounded-lg border-0 bg-white p-0 text-zinc-900 shadow-[0_24px_48px_-12px_rgb(26_22_20/36%)] backdrop:bg-zinc-900/40 max-wide:inset-x-0 max-wide:top-auto max-wide:bottom-0 max-wide:m-0 max-wide:max-h-[calc(100%-24px-var(--top-chrome))] max-wide:w-full max-wide:max-w-none max-wide:rounded-none max-wide:rounded-t-xl max-wide:bg-(--sheet-bg)"
      role="dialog"
      (backdropClose)="close()"
      (close)="isOpen.set(false)"
    >
      @if (isOpen() && state(); as s) {
        <app-dialog-frame [title]="campus().name + '改成' + targetLabel()" (closed)="close()">
          <div class="flex flex-col gap-4">
            <div role="radiogroup" aria-label="什麼時候開始" class="flex flex-col gap-2">
              <label [class]="option" [class.opacity-55]="s.locked">
                <input
                  type="radio"
                  name="mode-from"
                  class="m-0 accent-zinc-900"
                  [checked]="from() === 'now'"
                  [disabled]="s.locked"
                  (change)="from.set('now')"
                />
                <span>
                  現在就改
                  @if (s.locked) {
                    <small class="block text-sm font-normal text-zinc-700" data-part="mode-locked"
                      >這個月已有出勤紀錄，只能從下個月開始</small
                    >
                  }
                </span>
              </label>
              @if (!s.scheduled) {
                <label [class]="option">
                  <input
                    type="radio"
                    name="mode-from"
                    class="m-0 accent-zinc-900"
                    [checked]="from() === s.nextMonth"
                    (change)="from.set(s.nextMonth)"
                  />
                  {{ day(s.nextMonth) }} 起
                </label>
              }
            </div>
            <ul
              class="m-0 flex list-disc flex-col gap-1 pl-5 text-base text-zinc-800"
              data-part="mode-effects"
            >
              @for (line of effects(); track line) {
                <li>{{ line }}</li>
              }
            </ul>
          </div>
          <ng-container dialogFoot>
            <p class="form-dialog__why text-error-700" aria-live="polite">{{ error() }}</p>
            <button
              type="button"
              class="inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 hover:border-zinc-400 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 wide:h-9"
              [disabled]="busy()"
              (click)="close()"
            >
              取消
            </button>
            <button
              type="button"
              data-part="mode-submit"
              class="inline-flex h-11 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-solid border-accent-vivid bg-accent-vivid px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 hover:border-accent-vivid-2 hover:bg-accent-vivid-2 disabled:cursor-not-allowed disabled:opacity-50 wide:h-9"
              [disabled]="busy()"
              (click)="submit()"
            >
              {{ submitLabel() }}
            </button>
          </ng-container>
        </app-dialog-frame>
      }
    </dialog>
  `,
})
export class AttendanceModeFieldComponent {
  private readonly campuses = inject(CampusesService);
  private readonly messages = inject(MessageService);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  readonly campus = input.required<Campus>();
  /** 切換、預約、取消成功：列表要重讀 */
  readonly changed = output<void>();

  protected readonly modes = MODE_OPTIONS;
  protected readonly modeOptionClass = MODE_OPTION_CLASS;
  protected readonly labels = MODE_LABEL;

  protected readonly option =
    'flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-solid border-zinc-300 bg-white px-3 py-2 text-base font-semibold has-checked:border-zinc-900 has-checked:ring-1 has-checked:ring-zinc-900 has-checked:ring-inset has-disabled:cursor-not-allowed';

  protected readonly state = signal<CampusAttendanceMode | null>(null);
  protected readonly failed = signal(false);
  protected readonly busy = signal(false);
  protected readonly isOpen = signal(false);
  protected readonly from = signal('now');
  protected readonly error = signal<string | null>(null);
  protected readonly rowError = signal<string | null>(null);

  protected readonly target = computed<AttendanceMode>(() =>
    this.state()?.mode === 'daily_checkin' ? 'per_session' : 'daily_checkin',
  );
  protected readonly targetLabel = computed(() => MODE_LABEL[this.target()]);
  /** 另一個選項能不能點：已經預約、這個月又有紀錄時，只能取消預約 */
  protected readonly canChange = computed(() => {
    const s = this.state();
    return !!s && !this.busy() && !(s.scheduled && s.locked);
  });
  protected readonly submitLabel = computed(() => {
    if (this.busy()) return '處理中…';
    const from = this.from();
    return from === 'now'
      ? `現在改成${this.targetLabel()}`
      : `${this.day(from)} 起改成${this.targetLabel()}`;
  });
  /** 按下去會怎樣，照選的時間換 */
  protected readonly effects = computed(() => {
    const s = this.state();
    if (!s) return [];
    const now = this.from() === 'now';
    const left = s.remainingToday > 0 ? [`今天還有 ${s.remainingToday} 堂課沒下課。`] : [];
    if (this.target() === 'per_session') {
      return now
        ? ['以前缺席扣掉的堂數不變。', ...left, '正在上的課和之後的課都要逐堂點名。']
        : ['以前缺席扣掉的堂數不變。', `${this.day(this.from())} 起要逐堂點名，在那之前照常刷卡。`];
    }
    const cards = s.withoutCard > 0 ? [`還有 ${s.withoutCard} 位學生沒有到班卡。`] : [];
    return now
      ? [...cards, ...left, '正在上的課也算刷卡，沒刷的算缺席。', '以前的課不變。']
      : [...cards, `${this.day(this.from())} 起刷卡，沒刷的算缺席。在那之前照常逐堂點名。`];
  });

  constructor() {
    // 換了一間分校才重讀；傳照片會換掉 campus 物件，id 沒變就不動
    const id = computed(() => this.campus().id);
    effect(() => {
      id();
      untracked(() => {
        this.state.set(null);
        this.load();
      });
    });
  }

  protected day(date: string): string {
    const [, month, day] = date.split('-');
    return `${Number(month)}/${Number(day)}`;
  }

  /** 剛改完的重讀：舊的先留著，不要閃一下「讀取中」 */
  protected load(): void {
    const id = this.campus().id;
    this.failed.set(false);
    this.campuses.attendanceMode(id).subscribe({
      next: ({ data }) => {
        if (this.campus().id === id) this.state.set(data);
      },
      error: () => {
        if (this.campus().id === id) this.failed.set(true);
      },
    });
  }

  /** 還沒確認以前，選著的要留在原本那個：瀏覽器已經改選了，先放回去再開視窗 */
  protected choose(event: Event): void {
    const now = (event.target as HTMLElement)
      .closest('[role="radiogroup"]')
      ?.querySelector<HTMLInputElement>(`input[value="${this.state()?.mode}"]`);
    if (now) now.checked = true;
    this.open();
  }

  protected open(): void {
    const s = this.state();
    if (!s) return;
    const missingCards = this.target() === 'daily_checkin' && s.withoutCard > 0;
    // 有人沒卡就先幫他選下個月：現在改的話那些人來了也刷不到
    this.from.set(!s.scheduled && (s.locked || missingCards) ? s.nextMonth : 'now');
    this.error.set(null);
    this.rowError.set(null);
    this.isOpen.set(true);
    this.dialog().nativeElement.showModal();
  }

  protected close(): void {
    leaveOverlay(this.dialog().nativeElement);
  }

  protected submit(): void {
    if (this.busy()) return;
    const summary = `「${this.campus().name}」${this.submitLabel()}`;
    this.busy.set(true);
    this.error.set(null);
    this.campuses
      .changeAttendanceMode(this.campus().id, { mode: this.target(), from: this.from() })
      .subscribe({
        next: ({ checkToday }) => {
          this.done(summary);
          if (checkToday) {
            this.messages.add({
              severity: 'warn',
              summary: '剛才刷的卡可能沒記成出席，請看一下今天的名單',
              sticky: true,
            });
          }
          this.close();
        },
        error: (err) => {
          this.busy.set(false);
          const message = err.error?.error ?? '沒有切換成功，請再試一次';
          if (err.status !== 409) {
            this.error.set(message);
            return;
          }
          // 畫面過期：關掉、重讀現況，讓他照新的重選（留著的話，標題與按鈕可能變成反方向）
          this.rowError.set(message);
          this.close();
          this.load();
        },
      });
  }

  protected cancelScheduled(): void {
    const scheduled = this.state()?.scheduled;
    if (!scheduled || this.busy()) return;
    this.busy.set(true);
    this.rowError.set(null);
    this.campuses.cancelAttendanceModeChange(this.campus().id, scheduled.mode).subscribe({
      next: () =>
        this.done(`已取消，「${this.campus().name}」維持${MODE_LABEL[this.state()!.mode]}`),
      error: (err) => {
        this.busy.set(false);
        this.rowError.set(err.error?.error ?? '沒有取消成功，請再試一次');
        if (err.status === 409) this.load();
      },
    });
  }

  private done(summary: string): void {
    this.busy.set(false);
    this.messages.add({ severity: 'success', summary });
    this.changed.emit();
    this.load();
  }
}
