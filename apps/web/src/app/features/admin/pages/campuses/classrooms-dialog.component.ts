import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MessageService } from 'primeng/api';
import type { Observable } from 'rxjs';

import { CampusesService, type Campus, type Classroom } from '@core/campuses.service';

/**
 * 分校的教室（#1314 SE3，A6 settings.html#campuses「⋮ › 教室」的 `form()`）。
 *
 * 稿只畫了新增：標題「教室：○○」、副標列出現有教室、三個欄位、送出「新增教室」，送出後關掉。
 * 改名／刪除（使用者 10-21 裁 Q4）放在副標每間教室後面的小「⋯」（R2：稿沒畫的收進⋯）——
 * 改名把那間帶進同一組欄位，刪除在副標下就地確認（不疊第二個對話框）。
 *
 * 原生 `<dialog>`＋`showModal()`（同 admin/notifications、家長端請假）：Esc、焦點圈住、
 * 關掉焦點回入口由瀏覽器做。modal 在 top layer —— CDK overlay 的 popup-menu 會被蓋住，
 * 所以每間教室的「⋯」用原生 popover（也在 top layer，後開的在上）。
 */
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { BackdropCloseDirective } from '../../../../shared/directives/backdrop-close.directive';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';
@Component({
  selector: 'app-classrooms-dialog',
  standalone: true,
  imports: [EmptyStateComponent, BackdropCloseDirective, DialogFrameComponent, FormsModule],
  template: `
    <dialog
      #dialog
      class="overlay-motion overlay-motion--from-bottom-narrow m-auto max-h-[calc(100%-48px)] min-h-11 w-[min(var(--dlg-w-md),calc(100%-32px))] overflow-y-auto overscroll-contain rounded-lg border-0 bg-white p-0 text-zinc-900 shadow-[0_24px_48px_-12px_rgb(26_22_20/36%)] backdrop:bg-zinc-900/40 max-wide:inset-x-0 max-wide:top-auto max-wide:bottom-0 max-wide:m-0 max-wide:max-h-[calc(100%-24px-var(--top-chrome))] max-wide:w-full max-wide:max-w-none max-wide:rounded-none max-wide:rounded-t-xl max-wide:bg-(--sheet-bg)"
      role="dialog"
      (backdropClose)="close()"
      (close)="onClosed()"
    >
      @if (campus(); as campus) {
        <!-- 共用殼（#2290）。A6 的副標是教室清單＋每間「⋯」；#2396 彈窗不放副標 → 清單搬進內容區第一行（D 類） -->
        <app-dialog-frame [title]="'教室：' + campus.name" (closed)="close()">
          @if (!loadFailed() && rooms()?.length === 0) {
            <!-- 沒有教室：空狀態（#3074）；下面的新增欄照舊 -->
            <app-empty-state
              data-rooms
              illustration="no-building"
              small
              title="這個分校還沒有教室"
            />
          } @else {
            <p class="m-0 text-md text-zinc-600" data-rooms>
              @if (loadFailed()) {
                沒有讀到教室清單。<button
                  type="button"
                  class="inline-flex min-h-11 cursor-pointer items-center border-0 bg-transparent p-0 font-semibold text-zinc-900 underline [font:inherit] wide:min-h-0"
                  (click)="load()"
                >
                  重試
                </button>
              } @else if (rooms() === null) {
                讀取中…
              } @else {
                @for (room of rooms(); track room.id; let last = $last) {
                  <span class="whitespace-nowrap"
                    >{{ roomLabel(room)
                    }}<button
                      type="button"
                      class="ml-0.5 inline-grid size-11 cursor-pointer place-items-center rounded-md border-0 bg-transparent align-middle text-zinc-700 hover:bg-zinc-100 wide:-my-1 wide:size-7"
                      [attr.aria-label]="room.name + ' 的更多動作'"
                      (click)="openRoomMenu($event, room)"
                    >
                      <i class="pi pi-ellipsis-h text-sm" aria-hidden="true"></i></button
                    >{{ last ? '' : '、' }}</span
                  >
                }
              }
            </p>
          }

          @if (deleting(); as room) {
            <div
              class="flex flex-wrap items-center gap-2 rounded-md bg-zinc-100 p-3 text-md max-wide:bg-white"
              role="alert"
            >
              <span class="mr-auto"
                >刪除「{{ room.name }}」？指定這間教室的時段會改回不指定教室。</span
              >
              <button
                type="button"
                class="inline-flex h-11 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-solid px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:opacity-55 wide:h-9 border-zinc-300 bg-white hover:border-zinc-400 hover:bg-zinc-50"
                [disabled]="busy()"
                (click)="deleting.set(null)"
              >
                取消
              </button>
              <button
                type="button"
                class="inline-flex h-11 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-solid px-4 text-md leading-normal font-semibold whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:opacity-55 wide:h-9 border-error-700 bg-error-700 text-white"
                [attr.aria-disabled]="busy()"
                (click)="remove(room)"
              >
                {{ busy() ? '刪除中…' : '刪除' }}
              </button>
            </div>
          }

          <!-- A6 .acset__body.fdlg__body：桌機兩欄（名稱、容量各半），手機一欄 -->
          <form
            id="classroom-form"
            ngNoForm
            class="grid grid-cols-2 gap-x-3 gap-y-4 max-wide:grid-cols-1"
            (submit)="$event.preventDefault(); submit()"
          >
            <div class="min-w-0">
              <label class="mb-1 block text-md font-semibold text-zinc-700" for="room-name"
                >{{ editing() ? '教室名稱' : '新增教室' }}
                <span class="text-error-700" aria-hidden="true">*</span></label
              >
              <input
                id="room-name"
                [attr.autofocus]="autofocus() ? '' : null"
                type="text"
                maxlength="50"
                autocomplete="off"
                placeholder="例如：C 教室"
                class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] tabular-nums hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg"
                [ngModel]="name()"
                (ngModelChange)="name.set($event); error.set(null)"
              />
            </div>
            <div class="min-w-0">
              <label class="mb-1 block text-md font-semibold text-zinc-700" for="room-capacity"
                >容納人數</label
              >
              <input
                id="room-capacity"
                type="text"
                inputmode="numeric"
                autocomplete="off"
                class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] tabular-nums hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg"
                [(ngModel)]="capacity"
              />
            </div>
            <div class="col-span-full min-w-0">
              <label class="mb-1 block text-md font-semibold text-zinc-700" for="room-equipment"
                >設備（選填）</label
              >
              <input
                id="room-equipment"
                type="text"
                maxlength="200"
                autocomplete="off"
                placeholder="例如：投影機、白板"
                class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] tabular-nums hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg"
                [(ngModel)]="equipment"
              />
            </div>
          </form>

          <!-- A6 .fdlg__foot：必填沒填不鎖死送出鈕，旁邊寫還差什麼（#723）；失敗訊息也寫這裡，填的內容不清。黏在捲動區底 -->
          <ng-container dialogFoot>
            <p
              class="form-dialog__why"
              [class.text-error-700]="!!error()"
              [class.text-zinc-600]="!error()"
              aria-live="polite"
            >
              {{ error() ?? missingHint() }}
            </p>
            <button
              type="button"
              class="inline-flex h-11 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-solid px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:opacity-55 wide:h-9 border-zinc-300 bg-white hover:border-zinc-400 hover:bg-zinc-50"
              [disabled]="busy()"
              (click)="editing() ? stopEditing() : close()"
            >
              取消
            </button>
            <!-- 指回表單、不綁 click：欄位按 Enter 照樣送出（dialog-frame.md） -->
            <button
              type="submit"
              form="classroom-form"
              class="inline-flex h-11 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-solid px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:opacity-55 wide:h-9 border-accent-vivid bg-accent-vivid hover:border-accent-vivid-2 hover:bg-accent-vivid-2"
              [attr.aria-disabled]="!!missingHint() || busy()"
            >
              {{ busy() ? (editing() ? '儲存中…' : '新增中…') : editing() ? '儲存' : '新增教室' }}
            </button>
          </ng-container>
        </app-dialog-frame>
      }

      <!-- 每間教室的「⋯」：原生 popover，定位在按鈕下緣靠右（openRoomMenu） -->
      <div
        #roomMenu
        popover
        (toggle)="onMenuToggle($event)"
        class="m-0 min-w-36 rounded-lg border border-solid border-zinc-200 bg-white p-1 text-md text-zinc-900 shadow-[0_10px_15px_-3px_rgba(0,0,0,0.08)]"
      >
        <button
          type="button"
          class="flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-3 text-left [font:inherit] hover:bg-zinc-100 wide:min-h-9"
          (click)="startEditing()"
        >
          <i class="pi pi-pencil text-sm" aria-hidden="true"></i>改名／修改
        </button>
        <button
          type="button"
          class="flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-3 text-left [font:inherit] hover:bg-zinc-100 wide:min-h-9 text-error-700"
          (click)="askDelete()"
        >
          <i class="pi pi-trash text-sm" aria-hidden="true"></i>刪除
        </button>
      </div>
    </dialog>
  `,
})
export class ClassroomsDialogComponent {
  private readonly campusesService = inject(CampusesService);
  private readonly messageService = inject(MessageService);
  private readonly injector = inject(Injector);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');
  private readonly roomMenu = viewChild.required<ElementRef<HTMLElement>>('roomMenu');

  /** 關掉時發出；`true` = 有新增／改／刪，列上的教室數要重數 */
  readonly closed = output<boolean>();

  protected readonly campus = signal<Campus | null>(null);
  /** null = 還在讀 */
  protected readonly rooms = signal<Classroom[] | null>(null);
  protected readonly loadFailed = signal(false);
  protected readonly editing = signal<Classroom | null>(null);
  protected readonly deleting = signal<Classroom | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly name = signal('');
  /** 稿的預設 20 */
  protected capacity = '20';
  protected equipment = '';
  /** 桌機開啟時聚焦第一欄；沒有它焦點會落在副標的第一顆「⋯」或「重試」 */
  protected readonly autofocus = signal(false);
  /** 這一輪有沒有改過任何東西 */
  private changed = false;
  /** 選單開著沒（popover 的 toggle 事件維護；點外面 light dismiss 也會關） */
  private menuOpen = false;
  protected onMenuToggle(event: Event): void {
    this.menuOpen = (event as ToggleEvent).newState === 'open';
  }
  /** 「⋯」點的是哪一間 */
  private menuRoom: Classroom | null = null;

  protected readonly missingHint = computed(() =>
    this.name().trim() ? null : `還沒填：${this.editing() ? '教室名稱' : '新增教室'}`,
  );

  /** 每次打開都是新的一輪（同稿每次 new 一個 dialog） */
  open(campus: Campus): void {
    this.campus.set(campus);
    this.changed = false;
    this.deleting.set(null);
    this.busy.set(false);
    this.stopEditing();
    this.load();
    // 稿：桌機聚焦第一個欄位、手機不聚焦（不要一開就彈鍵盤）—— 交給 showModal 的 autofocus
    this.autofocus.set(matchMedia('(min-width: 861px)').matches);
    // 等 @if 把內容畫進 dialog 再 showModal（microtask 太早：內容還沒畫，焦點落在 dialog 本身）
    afterNextRender(() => this.dialog().nativeElement.showModal(), { injector: this.injector });
  }

  close(): void {
    leaveOverlay(this.dialog().nativeElement);
  }

  /**
   * 點背景（dialog 本身，不是裡面的東西）關掉，同 A6 `form()`。
   * **不能寫成模板裡的 `target === dialog && close()`**：點裡面時那個運算式回 false，
   * Angular 會當成 preventDefault —— radio 點不下去。
   */
  protected onClosed(): void {
    this.hideRoomMenu();
    this.closed.emit(this.changed);
  }

  protected load(): void {
    const campus = this.campus();
    if (!campus) return;
    this.loadFailed.set(false);
    this.rooms.set(null);
    this.campusesService.listClassrooms(campus.id).subscribe({
      next: (res) => this.rooms.set(res.data),
      error: () => this.loadFailed.set(true),
    });
  }

  protected roomLabel(room: Classroom): string {
    return room.capacity ? `${room.name}（${room.capacity} 人）` : room.name;
  }

  protected openRoomMenu(event: MouseEvent, room: Classroom): void {
    const menu = this.roomMenu().nativeElement;
    if (this.menuOpen && this.menuRoom?.id === room.id) {
      this.hideRoomMenu();
      return;
    }
    this.menuRoom = room;
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    // popover 是 fixed、在 top layer；右緣對齊按鈕右緣，貼在按鈕下方 4px
    menu.style.position = 'fixed';
    menu.style.inset = 'auto';
    menu.style.top = `${rect.bottom + 4}px`;
    menu.style.right = `${document.documentElement.clientWidth - rect.right}px`;
    menu.showPopover();
  }

  private hideRoomMenu(): void {
    // 沒開時 hidePopover 什麼都不做；jsdom 沒有這支
    this.roomMenu().nativeElement.hidePopover?.();
  }

  protected startEditing(room: Classroom | null = this.menuRoom): void {
    this.hideRoomMenu();
    if (!room) return;
    this.deleting.set(null);
    this.editing.set(room);
    this.name.set(room.name);
    this.capacity = room.capacity === null ? '' : String(room.capacity);
    this.equipment = room.equipment ?? '';
    this.error.set(null);
  }

  protected askDelete(): void {
    this.hideRoomMenu();
    this.deleting.set(this.menuRoom);
  }

  protected stopEditing(): void {
    this.editing.set(null);
    this.name.set('');
    this.capacity = '20';
    this.equipment = '';
    this.error.set(null);
  }

  protected submit(): void {
    const campus = this.campus();
    if (!campus || this.busy() || this.missingHint()) return;
    const capacityText = this.capacity.trim();
    const capacity = capacityText ? Number(capacityText) : null;
    if (capacity !== null && !(Number.isInteger(capacity) && capacity > 0)) {
      this.error.set('容納人數要是大於 0 的整數，或留空');
      return;
    }
    const input = { name: this.name().trim(), capacity, equipment: this.equipment.trim() || null };
    const room = this.editing();
    const request$: Observable<unknown> = room
      ? this.campusesService.updateClassroom(campus.id, room.id, input)
      : this.campusesService.createClassroom(campus.id, input);

    this.busy.set(true);
    this.error.set(null);
    request$.subscribe({
      next: () => {
        this.messageService.add({
          severity: 'success',
          summary: room ? `已儲存「${input.name}」` : `已在${campus.name}新增「${input.name}」`,
        });
        this.changed = true;
        this.busy.set(false);
        this.close();
      },
      error: (err) => {
        this.busy.set(false);
        this.error.set(
          err.error?.code === 'CLASSROOM_NAME_TAKEN'
            ? `${campus.name}已經有「${input.name}」了`
            : (err.error?.error ?? '沒有存成功，請再試一次'),
        );
      },
    });
  }

  protected remove(room: Classroom): void {
    const campus = this.campus();
    if (!campus || this.busy()) return;
    this.busy.set(true);
    this.campusesService.deleteClassroom(campus.id, room.id).subscribe({
      next: (res) => {
        this.busy.set(false);
        this.changed = true;
        this.deleting.set(null);
        if (this.editing()?.id === room.id) this.stopEditing();
        this.rooms.update((list) => list?.filter((r) => r.id !== room.id) ?? null);
        this.messageService.add({
          severity: 'success',
          summary: `已刪除「${room.name}」`,
          detail: res.affectedSchedules
            ? `${res.affectedSchedules} 個時段改回不指定教室`
            : undefined,
        });
      },
      error: (err) => {
        this.busy.set(false);
        this.error.set(err.error?.error ?? `沒有刪掉「${room.name}」，請再試一次`);
      },
    });
  }
}
