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
import { Router } from '@angular/router';
import { MessageService } from 'primeng/api';

import { AuthService } from '@core/auth.service';
import { CampusContextService } from '@core/campus-context.service';
import { CampusesService, type Campus, type CampusAttendanceMode } from '@core/campuses.service';
import type { AttendanceMode } from '@core/org-settings.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { BackdropCloseDirective } from '../../../../shared/directives/backdrop-close.directive';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';
import { StudentsFilterStateService } from '../students/students-filter-state.service';

export const MODE_LABEL: Record<AttendanceMode, string> = {
  per_session: '隨堂點名',
  daily_checkin: '日到班',
};

/**
 * 編輯分校裡的「點名方式」：一行現況＋一顆鈕（#3492、#3493，擁有者定案⑬）。
 * 不跟表單一起存：切換、預約、取消都是當下就生效的動作。讀不到時給重試，不猜現況。
 */
@Component({
  selector: 'app-attendance-mode-field',
  standalone: true,
  imports: [BackdropCloseDirective, DialogFrameComponent],
  template: `
    <span class="mb-1 block text-md font-semibold text-zinc-700">點名方式</span>
    @if (state(); as s) {
      <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p class="m-0 min-w-0 flex-1 text-base text-zinc-900" data-part="mode-now" role="status">
          {{ nowText() }}
        </p>
        @if (s.scheduled) {
          <button
            type="button"
            class="inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 hover:border-zinc-400 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 wide:h-9"
            [disabled]="busy()"
            (click)="cancelScheduled()"
          >
            取消預約
          </button>
        }
        @if (!s.scheduled || !s.locked) {
          <button
            type="button"
            data-part="mode-change"
            class="inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 hover:border-zinc-400 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 wide:h-9"
            [disabled]="busy()"
            (click)="open()"
          >
            {{ s.scheduled ? '現在就改' : '改成' + targetLabel() }}
          </button>
        }
      </div>
      @if (cardsToIssue() > 0) {
        <p class="m-0 text-base text-zinc-900" data-part="mode-cards">
          還有 {{ cardsToIssue() }} 位學生沒有到班卡。
          @if (canIssueCards) {
            <button
              type="button"
              class="inline-flex min-h-11 cursor-pointer items-center border-0 bg-transparent p-0 text-base font-semibold text-zinc-900 underline underline-offset-4"
              (click)="openWithoutCard()"
            >
              看名單
            </button>
          }
        </p>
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
    <p class="m-0 mt-1 text-sm text-zinc-600" data-part="mode-help">
      日到班：學生在門口刷一次卡，當天所有的課都算到，不逐堂點名。<br />
      隨堂點名：每堂課逐一點名，由老師或行政點（看「一般」分頁的「誰負責點名」）。<br />
      在這裡改完就算數，不用再按「儲存」。
    </p>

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
              <label [class]="option" [class.text-zinc-500]="s.locked">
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
  private readonly router = inject(Router);
  private readonly campusCtx = inject(CampusContextService);
  private readonly studentsFilter = inject(StudentsFilterStateService);
  /** 第一次發卡要「學生管理」，同名冊 */
  protected readonly canIssueCards = inject(AuthService).hasPermission('manage_students');
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  readonly campus = input.required<Campus>();
  /** 切換、預約、取消成功：列表要重讀 */
  readonly changed = output<void>();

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
  protected readonly nowText = computed(() => {
    const s = this.state();
    if (!s) return '';
    const now = MODE_LABEL[s.mode];
    return s.scheduled
      ? `${now}，${this.day(s.scheduled.from)} 起改成${MODE_LABEL[s.scheduled.mode]}`
      : now;
  });
  protected readonly submitLabel = computed(() => {
    if (this.busy()) return '處理中…';
    const from = this.from();
    return from === 'now'
      ? `現在改成${this.targetLabel()}`
      : `${this.day(from)} 起改成${this.targetLabel()}`;
  });
  /** 在刷卡或已約好要刷：還要發幾張。隨堂點名、沒預約的分校發不了卡，不提 */
  protected readonly cardsToIssue = computed(() => {
    const s = this.state();
    const uses = s?.mode === 'daily_checkin' || s?.scheduled?.mode === 'daily_checkin';
    return s && uses ? s.withoutCard : 0;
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
    const cards =
      s.withoutCard > 0 ? [`還有 ${s.withoutCard} 位學生沒有到班卡，要先發卡，不然會算缺席。`] : [];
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

  /** 名冊切到這間分校、只篩「還沒有卡」：人數就是這裡的數字，那頁有批次發卡 */
  protected openWithoutCard(): void {
    this.campusCtx.select(this.campus().id);
    this.studentsFilter.openWithoutCard = true;
    void this.router.navigateByUrl(RoutesCatalog.ADMIN_STUDENTS.absolutePath);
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
        },
        error: (err) => {
          const message = err.error?.error ?? '沒有切換成功，請再試一次';
          if (err.status !== 409) {
            this.busy.set(false);
            this.error.set(message);
            return;
          }
          // 畫面過期：關掉、重讀現況，讓他照新的重選（留著的話，標題與按鈕可能變成反方向）
          this.rowError.set(message);
          this.finish();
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
    this.messages.add({ severity: 'success', summary });
    this.changed.emit();
    this.finish();
  }

  /**
   * 視窗真的關完才能再按、才重讀：淡出那段時間重讀先回來的話，方向會反過來，
   * 再按一下就把剛切好的切回去
   */
  private finish(): void {
    const dialog = this.dialog().nativeElement;
    const settle = () => {
      this.busy.set(false);
      this.load();
    };
    if (!dialog.open) return settle();
    dialog.addEventListener('close', settle, { once: true });
    this.close();
  }
}
