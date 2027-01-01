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

import {
  CampusesService,
  type Campus,
  type CreateCampusInput,
  type UpdateCampusInput,
} from '@core/campuses.service';
import type { AttendanceMode } from '@core/org-settings.service';
import { AuthService } from '@core/auth.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { ImageUploadFieldComponent } from '@shared/components/image-upload-field/image-upload-field.component';
import {
  AttendanceModeFieldComponent,
  MODE_OPTIONS,
  MODE_OPTION_CLASS,
} from './attendance-mode-field.component';
import { BackdropCloseDirective } from '../../../../shared/directives/backdrop-close.directive';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';

/**
 * 新增／編輯分校（A6 settings.html#campuses 的 `campusForm`，#1314 SE3 全採）。
 *
 * 欄位照稿：名稱*｜電話＋狀態（各半）｜地址｜點名方式｜帳戶。兩處跟稿不同：
 * - **帳戶**：稿拆「收款銀行＋帳號」兩欄；使用者 10-21 裁不拆（SE3 Q1，R5）—— 多帳戶、LINE Pay 寫不進兩欄，
 *   維持一個多行欄位，標籤用稿的「收款帳戶」語氣。
 * - **點名方式、帳戶只在有權限時出現**（新增、編輯都是）：點名方式要 `manage_org_settings`（#1112）、
 *   帳戶要 `manage_finance`（#1073）—— 沒權限的人帶了這個 key，API 403，整張表單（改名、改電話）一起存不了。
 *   點名方式只有分校一層（擁有者 12-05 裁定拿掉機構層）：新增時必選；編輯時是另一個動作，不跟表單一起存（#3493）。
 *
 * 原生 `<dialog>`（同教室對話框）。
 */
@Component({
  selector: 'app-campus-form-dialog',
  standalone: true,
  imports: [
    AttendanceModeFieldComponent,
    BackdropCloseDirective,
    DialogFrameComponent,
    FormsModule,
    ImageUploadFieldComponent,
  ],
  template: `
    <dialog
      #dialog
      class="overlay-motion overlay-motion--from-bottom-narrow m-auto max-h-[calc(100%-48px)] min-h-11 w-[min(var(--dlg-w-md),calc(100%-32px))] overflow-y-auto overscroll-contain rounded-lg border-0 bg-white p-0 text-zinc-900 shadow-[0_24px_48px_-12px_rgb(26_22_20/36%)] backdrop:bg-zinc-900/40 max-wide:inset-x-0 max-wide:top-auto max-wide:bottom-0 max-wide:m-0 max-wide:max-h-[calc(100%-24px-var(--top-chrome))] max-wide:w-full max-wide:max-w-none max-wide:rounded-none max-wide:rounded-t-xl max-wide:bg-(--sheet-bg)"
      role="dialog"
      (backdropClose)="close()"
      (close)="onClosed()"
    >
      @if (isOpen()) {
        <!-- 共用殼（#2290）：h2 掛 appDialogTitle，指回這個 dialog 的 aria-labelledby（所以 dialog 帶 role） -->
        <app-dialog-frame
          [title]="campus() ? '編輯分校：' + campus()!.name : '新增分校'"
          (closed)="close()"
        >
          <form
            id="campus-form"
            ngNoForm
            class="grid grid-cols-2 gap-x-3 gap-y-4 max-wide:grid-cols-1"
            (submit)="$event.preventDefault(); save()"
          >
            <div class="col-span-full min-w-0">
              <label class="mb-1 block text-md font-semibold text-zinc-700" for="campus-name"
                >分校名稱 <span class="text-error-700" aria-hidden="true">*</span></label
              >
              <input
                id="campus-name"
                type="text"
                maxlength="100"
                autocomplete="off"
                placeholder="例如：台北分校"
                [attr.autofocus]="autofocus() ? '' : null"
                class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] tabular-nums hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg"
                [ngModel]="name()"
                (ngModelChange)="name.set($event); error.set(null)"
              />
            </div>
            <div class="min-w-0">
              <label class="mb-1 block text-md font-semibold text-zinc-700" for="campus-phone"
                >電話</label
              >
              <input
                id="campus-phone"
                type="text"
                maxlength="30"
                autocomplete="off"
                placeholder="02-12345678"
                class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] tabular-nums hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg"
                [(ngModel)]="phone"
              />
            </div>
            <div class="min-w-0">
              <!-- 稿是 label（同其他欄位）；radiogroup 沒有單一控制項可以 for，靠 aria-labelledby 指回來 -->
              <span class="mb-1 block text-md font-semibold text-zinc-700" id="campus-status-label"
                >狀態</span
              >
              <!-- A6 .fdlg__seg／.fdlg__opt：radio 包成框，選中的框加深 -->
              <div
                class="flex flex-wrap gap-2"
                role="radiogroup"
                aria-labelledby="campus-status-label"
              >
                @for (opt of statusOptions; track opt.label) {
                  <label
                    class="inline-flex h-10 cursor-pointer items-center gap-1.5 rounded-md border border-solid border-zinc-300 bg-white px-4 font-semibold has-checked:border-zinc-900 has-checked:ring-1 has-checked:ring-zinc-900 has-checked:ring-inset max-wide:h-11"
                  >
                    <input
                      type="radio"
                      name="campus-status"
                      class="m-0 accent-zinc-900"
                      [checked]="isActive() === opt.value"
                      (change)="isActive.set(opt.value)"
                    />{{ opt.label }}
                  </label>
                }
              </div>
            </div>
            <div class="col-span-full min-w-0">
              <label class="mb-1 block text-md font-semibold text-zinc-700" for="campus-address"
                >地址</label
              >
              <input
                id="campus-address"
                type="text"
                maxlength="255"
                autocomplete="off"
                placeholder="完整收件地址"
                class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] tabular-nums hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg"
                [(ngModel)]="address"
              />
            </div>
            <!-- #3506：收據要載明的，照立案證書抄 -->
            <div class="col-span-full min-w-0">
              <label class="mb-1 block text-md font-semibold text-zinc-700" for="campus-legal-name"
                >立案名稱</label
              >
              <input
                id="campus-legal-name"
                type="text"
                maxlength="100"
                autocomplete="off"
                placeholder="立案證書上的全名"
                aria-describedby="campus-legal-help"
                class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] tabular-nums hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg"
                [(ngModel)]="legalName"
              />
            </div>
            <div class="col-span-full min-w-0">
              <label class="mb-1 block text-md font-semibold text-zinc-700" for="campus-license-no"
                >立案證號</label
              >
              <input
                id="campus-license-no"
                type="text"
                maxlength="100"
                autocomplete="off"
                placeholder="立案證書上的號碼"
                aria-describedby="campus-legal-help"
                class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] tabular-nums hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg"
                [(ngModel)]="licenseNo"
              />
              <p id="campus-legal-help" class="m-0 mt-1 text-sm text-zinc-600">
                這兩格照立案證書抄，會跟地址一起印在收據和退費證明上。立案名稱留白就印補習班名稱。
              </p>
            </div>
            <div class="col-span-full min-w-0">
              <label class="mb-1 block text-md font-semibold text-zinc-700" for="campus-hours"
                >營業時間</label
              >
              <input
                id="campus-hours"
                type="text"
                maxlength="60"
                autocomplete="off"
                placeholder="例：週一至週五 14:00–21:00、週六 9:00–17:00"
                class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] tabular-nums hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg"
                [(ngModel)]="businessHours"
              />
            </div>
            <!-- #2695：圖片是獨立端點，選了就傳；新增時還沒有 id，只留一行 -->
            <div class="col-span-full min-w-0">
              @if (campus(); as c) {
                <app-image-upload-field
                  label="門口照片"
                  hint="家長報名完成時看得到，幫他們認門口"
                  aspect="wide"
                  [endpoint]="photoEndpoint(c.id)"
                  [url]="c.photoUrl"
                  (urlChange)="onPhotoChanged($event)"
                />
              } @else {
                <p class="m-0 text-sm text-zinc-600" data-part="photo-later">
                  建立之後就能上傳照片
                </p>
              }
            </div>
            @if (canEditAttendanceMode()) {
              <div class="col-span-full min-w-0">
                @if (campus(); as c) {
                  <app-attendance-mode-field [campus]="c" (changed)="outsideChanged = true" />
                } @else {
                  <span
                    class="mb-1 block text-md font-semibold text-zinc-700"
                    id="campus-new-mode-label"
                    >點名方式 <span class="text-error-700" aria-hidden="true">*</span></span
                  >
                  <div
                    class="flex flex-col gap-2"
                    role="radiogroup"
                    aria-labelledby="campus-new-mode-label"
                    aria-required="true"
                  >
                    @for (opt of modeOptions; track opt.value) {
                      <label [class]="modeOptionClass">
                        <input
                          type="radio"
                          name="campus-new-mode"
                          class="m-0 mt-1 flex-none accent-zinc-900"
                          [value]="opt.value"
                          [checked]="attendanceMode() === opt.value"
                          (change)="attendanceMode.set(opt.value)"
                        />
                        <span class="min-w-0">
                          {{ opt.label }}
                          <small class="block text-sm font-normal text-zinc-700">{{
                            opt.help
                          }}</small>
                        </span>
                      </label>
                    }
                  </div>
                }
              </div>
            }
            @if (canEditPaymentInfo()) {
              <div class="col-span-full min-w-0">
                <label
                  class="mb-1 block text-md font-semibold text-zinc-700"
                  for="campus-payment-info"
                  >收款帳戶</label
                >
                <textarea
                  id="campus-payment-info"
                  rows="4"
                  maxlength="1000"
                  class="min-h-24 w-full resize-y rounded-md border border-solid border-zinc-300 bg-white px-3 py-2 text-base leading-normal text-zinc-900 [font-family:inherit] hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:text-lg"
                  placeholder="例如：台灣銀行 景美分行（004）&#10;帳號 000-000-000000&#10;留白＝沿用「一般」設定的機構帳戶"
                  [(ngModel)]="paymentInfo"
                ></textarea>
                <p class="m-0 mt-1 text-sm text-zinc-600" data-part="payment-help">
                  家長在帳單與首頁「怎麼繳」看到這段。留白就沿用「一般」分頁的機構帳戶，兩邊都空家長看到「請洽補習班櫃檯」。
                </p>
              </div>
            }
          </form>

          <!-- A6 .fdlg__foot：必填沒填不鎖死送出鈕，旁邊寫還差什麼（#723）；失敗訊息也寫這裡，填的內容不清 -->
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
              [disabled]="loading()"
              (click)="close()"
            >
              取消
            </button>
            <!-- 指回表單、不綁 click：欄位按 Enter 照樣送出（dialog-frame.md；順手修既有，換殼前就在 form 外） -->
            <button
              type="submit"
              form="campus-form"
              class="inline-flex h-11 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-solid px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:opacity-55 wide:h-9 border-accent-vivid bg-accent-vivid hover:border-accent-vivid-2 hover:bg-accent-vivid-2"
              [attr.aria-disabled]="!!missingHint() || loading()"
            >
              {{ loading() ? (campus() ? '儲存中…' : '建立中…') : campus() ? '儲存' : '建立' }}
            </button>
          </ng-container>
        </app-dialog-frame>
      }
    </dialog>
  `,
})
export class CampusFormDialogComponent {
  private readonly campusesService = inject(CampusesService);
  private readonly messageService = inject(MessageService);
  private readonly auth = inject(AuthService);
  private readonly injector = inject(Injector);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  /** 關掉時發出；存成功帶那一筆分校，取消帶 null */
  readonly closed = output<Campus | null>();

  protected readonly statusOptions = [
    { label: '啟用', value: true },
    { label: '停用', value: false },
  ] as const;
  protected readonly modeOptions = MODE_OPTIONS;
  protected readonly modeOptionClass = MODE_OPTION_CLASS;

  protected readonly isOpen = signal(false);
  /** null = 新增 */
  protected readonly campus = signal<Campus | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly autofocus = signal(false);
  protected readonly name = signal('');
  protected readonly isActive = signal(true);
  /** 點名方式只在分校（12-05），一定有值；新增時預設日到班（同 DB 預設，#976） */
  protected readonly attendanceMode = signal<AttendanceMode>('daily_checkin');
  protected phone = '';
  protected businessHours = '';
  protected address = '';
  protected legalName = '';
  protected licenseNo = '';
  protected paymentInfo = '';
  private saved: Campus | null = null;
  /** 換過照片或點名方式：這兩個不等表單送出，就算按取消也要讓列表重讀 */
  protected outsideChanged = false;

  /** 點名方式：要 manage_org_settings（同 API） */
  protected readonly canEditAttendanceMode = computed(() =>
    this.auth.hasPermission('manage_org_settings'),
  );
  /** 帳戶（#1073）：改帳號＝改家長匯款的去向 */
  protected readonly canEditPaymentInfo = computed(() => this.auth.hasPermission('manage_finance'));
  protected readonly missingHint = computed(() => (this.name().trim() ? null : '還沒填：分校名稱'));

  /** `campus` 給了是編輯，沒給是新增。每次打開都是新的一輪 */
  open(campus: Campus | null = null): void {
    this.campus.set(campus);
    this.name.set(campus?.name ?? '');
    this.phone = campus?.phone ?? '';
    this.businessHours = campus?.businessHours ?? '';
    this.address = campus?.address ?? '';
    this.legalName = campus?.legalName ?? '';
    this.licenseNo = campus?.licenseNo ?? '';
    this.paymentInfo = campus?.paymentInfo ?? '';
    this.isActive.set(campus?.isActive ?? true);
    this.attendanceMode.set('daily_checkin');
    this.error.set(null);
    this.loading.set(false);
    this.saved = null;
    this.outsideChanged = false;
    // 稿：桌機聚焦第一個欄位、手機不聚焦（不要一開就彈鍵盤）—— 交給 showModal 的 autofocus
    this.autofocus.set(matchMedia('(min-width: 861px)').matches);
    this.isOpen.set(true);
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
    this.isOpen.set(false);
    this.closed.emit(this.saved ?? (this.outsideChanged ? this.campus() : null));
  }

  protected photoEndpoint(id: string): string {
    return this.campusesService.photoEndpoint(id);
  }

  protected onPhotoChanged(photoUrl: string | null): void {
    this.campus.update((c) => (c ? { ...c, photoUrl } : c));
    this.outsideChanged = true;
  }

  protected save(): void {
    if (this.loading() || this.missingHint()) return;
    const name = this.name().trim();
    const base = {
      name,
      address: this.address.trim() || null,
      phone: this.phone.trim() || null,
      legalName: this.legalName.trim() || null,
      licenseNo: this.licenseNo.trim() || null,
      businessHours: this.businessHours.trim() || null,
      isActive: this.isActive(),
    };
    const editing = this.campus();
    const input: CreateCampusInput & UpdateCampusInput = {
      ...base,
      // 沒權限就不帶這個 key —— 帶了 API 會 403，整張表單一起存不了
      ...(!editing && this.canEditAttendanceMode()
        ? { attendanceMode: this.attendanceMode() }
        : {}),
      ...(this.canEditPaymentInfo()
        ? { paymentInfo: this.paymentInfo.trim() ? this.paymentInfo : null }
        : {}),
    };
    const request$: Observable<{ data: Campus }> = editing
      ? this.campusesService.update(editing.id, input)
      : this.campusesService.create(input);

    this.loading.set(true);
    this.error.set(null);
    request$.subscribe({
      next: (res) => {
        this.messageService.add({
          severity: 'success',
          summary: editing ? `已儲存「${name}」` : `已新增分校「${name}」`,
        });
        this.saved = res.data;
        this.loading.set(false);
        this.close();
      },
      error: (err) => {
        this.loading.set(false);
        this.error.set(
          err.error?.error ?? (editing ? '沒有存成功' : '沒有建立成功') + '，請再試一次',
        );
      },
    });
  }
}
