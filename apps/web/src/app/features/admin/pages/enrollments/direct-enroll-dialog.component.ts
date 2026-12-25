import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  linkedSignal,
  signal,
  viewChild,
} from '@angular/core';
import { operationErrorMessage } from '@shared/utils/api-error.util';
import { toObservable } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { MessageService } from 'primeng/api';
import { catchError, forkJoin, map, of, switchMap } from 'rxjs';

import { AuthService } from '@core/auth.service';
import { OrgSettingsService } from '@core/org-settings.service';
import {
  SettingSourceComponent,
  prorationSourceValue,
} from '@shared/components/setting-source/setting-source.component';
import { ClassesService } from '@core/classes.service';
import {
  BillingPeriodsService,
  PERIODS_TAB_URL,
  type BillingPeriod,
} from '@core/billing-periods.service';
import { BillingCalendarsService, type BillingCalendar } from '@core/billing-calendars.service';

import {
  EnrollmentsService,
  type Enrollment,
  type ProrationPreview,
  type ScheduleConflictWarning,
} from '@core/enrollments.service';
import {
  BILLING_MODE_LABELS,
  FeeTemplatesService,
  type BillingMode,
  type FeeTemplate,
} from '@core/fee-templates.service';
import { StudentsService, type Student } from '@core/students.service';
import { SystemClockService } from '@core/system-clock.service';
import {
  SelectFieldComponent,
  type SelectFieldOption,
} from '@shared/components/select-field/select-field.component';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { StudentAutocompleteComponent } from '@shared/components/student-autocomplete/student-autocomplete.component';
import { BackdropCloseDirective } from '../../../../shared/directives/backdrop-close.directive';
import {
  coveringPeriod,
  feeTemplateOptions,
  lastFittingTemplate,
} from './fee-template-options.util';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';
import { afterClassEnd } from '@shared/utils/schedule-effective.util';

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

/**
 * 直接報名（#1314 EN2，A6 enrollments.html `[data-direct]` 的 `A2.form`）。
 *
 * 寫入只有 `POST /api/enrollments`。**報名一律開單**（擁有者 12-07）：一律帶 `firstInvoice`，
 * 報名建 `pending_payment`、同一個交易開第一期帳單（跟家長申請核准共用同一段算法），收到錢才正式。
 * 原本的「繳費單：建立／不建立」那欄拿掉了 —— 免費生、先上再說、沒財務權限的櫃台都走「不建立」，
 * 之後誰該收錢系統不知道。免費生＝談定金額 0（要寫原因）：開 0 元的單、直接繳清、報名直接正式。
 * 開第一張單只要能報名（manage_students）；談定金額跟方案不同（議價、免費）要 manage_finance，
 * 沒有的人看不到那欄、照方案價開。這裡不給改首期金額／期限 —— 要改走帳單頁（要財務權限）。
 * 費用方案必填；底部一行唯讀的首期試算（`proration-preview`，同核准對話框的取法）；堂數制多一欄堂數。
 *
 * 原生 `<dialog>` 裡放共用殼 app-dialog-frame（#2290）。
 */
@Component({
  selector: 'app-direct-enroll-dialog',
  standalone: true,
  imports: [
    BackdropCloseDirective,
    FormsModule,
    SelectFieldComponent,
    StudentAutocompleteComponent,
    DialogFrameComponent,
    SettingSourceComponent,
  ],
  template: `
    <dialog
      #dialog
      class="overlay-motion overlay-motion--from-bottom-narrow m-auto max-h-[calc(100%-48px)] min-h-11 w-[min(var(--dlg-w-md),calc(100%-32px))] overflow-y-auto overscroll-contain rounded-lg border-0 bg-white p-0 text-zinc-900 shadow-[0_24px_48px_-12px_rgb(26_22_20/36%)] backdrop:bg-zinc-900/40 max-wide:inset-x-0 max-wide:top-auto max-wide:bottom-0 max-wide:m-0 max-wide:max-h-[calc(100%-24px-var(--top-chrome))] max-wide:w-full max-wide:max-w-none max-wide:rounded-none max-wide:rounded-t-xl max-wide:bg-(--sheet-bg)"
      role="dialog"
      data-testid="direct-enroll-dialog"
      (backdropClose)="close()"
      (close)="onClosed()"
    >
      @if (isOpen()) {
        <!-- 共用殼（#2290）；原生 dialog 帶 role="dialog"，殼的 appDialogTitle 才找得到它掛名稱 -->
        <app-dialog-frame title="直接報名" (closed)="close()">
          <form
            ngNoForm
            id="direct-enroll-form"
            class="grid grid-cols-2 gap-x-3 gap-y-4 max-wide:grid-cols-1"
            (submit)="$event.preventDefault(); save()"
          >
            <div class="col-span-full min-w-0">
              <label
                class="mb-1 block text-md font-semibold text-zinc-700"
                for="direct-enroll-student"
                >學生 <span class="text-error-700" aria-hidden="true">*</span></label
              >
              <app-student-autocomplete
                inputId="direct-enroll-student"
                placeholder="輸入姓名搜尋"
                [inline]="true"
                [forceSelection]="true"
                [value]="student()"
                [suggestions]="studentSuggestions()"
                (queryChange)="searchStudents($event)"
                (valueChange)="onStudent($event)"
              />
            </div>
            @if (employeeChild()) {
              <p
                class="col-span-full m-0 rounded-md bg-zinc-100 px-3 py-2 text-md text-zinc-800"
                data-testid="employee-child"
              >
                這位家長也是人員（員工子女）
              </p>
            }
            <div class="col-span-full min-w-0">
              <app-select-field
                label="開課班"
                labelSize="md"
                placeholder="選一個班"
                [required]="true"
                [options]="classes()"
                [value]="classId()"
                (valueChange)="onClass($event)"
                [appendTo]="dialog"
              />
            </div>
            <div class="col-span-full min-w-0">
              <!-- 稿是 label；radiogroup 沒有單一控制項可以 for，靠 aria-labelledby 指回來（同 campus-form-dialog） -->
              <span class="mb-1 block text-md font-semibold text-zinc-700" id="direct-enroll-mode"
                >計費模式</span
              >
              <div
                class="flex flex-wrap gap-2"
                role="radiogroup"
                aria-labelledby="direct-enroll-mode"
              >
                @for (opt of modeOptions; track opt.value) {
                  <label
                    class="inline-flex h-10 cursor-pointer items-center gap-1.5 rounded-md border border-solid border-zinc-300 bg-white px-4 font-semibold has-checked:border-zinc-900 has-checked:ring-1 has-checked:ring-zinc-900 has-checked:ring-inset max-wide:h-11"
                  >
                    <input
                      type="radio"
                      name="direct-enroll-mode"
                      class="m-0 accent-zinc-900"
                      [checked]="mode() === opt.value"
                      (change)="onMode(opt.value)"
                    />{{ opt.label }}
                  </label>
                }
              </div>
            </div>
            @if (mode()) {
              <div class="col-span-full min-w-0">
                <app-select-field
                  label="費用方案"
                  labelSize="md"
                  placeholder="選一個方案"
                  [required]="true"
                  [options]="templateOptions()"
                  [value]="feeTemplateId()"
                  (valueChange)="onTemplate($event)"
                  [appendTo]="dialog"
                />
              </div>
            }
            <div class="min-w-0">
              <label class="mb-1 block text-md font-semibold text-zinc-700" for="direct-enroll-from"
                >生效起 <span class="text-error-700" aria-hidden="true">*</span></label
              >
              <input
                id="direct-enroll-from"
                type="date"
                class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] tabular-nums hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg"
                [attr.max]="classEnd()"
                [attr.aria-invalid]="fromError() ? 'true' : null"
                [attr.aria-describedby]="fromError() ? 'direct-enroll-from-error' : null"
                [ngModel]="from()"
                (ngModelChange)="from.set($event); clearOutcome()"
              />
              @if (fromError(); as message) {
                <p
                  id="direct-enroll-from-error"
                  class="m-0 mt-1 text-sm text-error-700"
                  data-testid="direct-enroll-from-error"
                >
                  {{ message }}
                </p>
              }
            </div>
            <div class="min-w-0">
              <label class="mb-1 block text-md font-semibold text-zinc-700" for="direct-enroll-to"
                >生效迄</label
              >
              <input
                id="direct-enroll-to"
                type="date"
                class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] tabular-nums hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg"
                [ngModel]="to()"
                (ngModelChange)="to.set($event); clearOutcome()"
              />
              <p class="m-0 mt-1 text-sm text-zinc-600">留白＝讀到退班為止</p>
            </div>
            <!-- 議價、免費是錢的決定（12-07）：沒財務權限照方案價開單，欄位不給 -->
            @if (canSetPrice) {
              <div class="min-w-0">
                <label
                  class="mb-1 block text-md font-semibold text-zinc-700"
                  for="direct-enroll-agreed"
                  >談定金額</label
                >
                <input
                  id="direct-enroll-agreed"
                  type="number"
                  min="0"
                  step="1"
                  inputmode="numeric"
                  placeholder="照方案"
                  class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg tabular-nums"
                  [ngModel]="agreed()"
                  (ngModelChange)="onAgreed($event)"
                />
                <p class="m-0 mt-1 text-sm text-zinc-600">留白＝照方案；免費填 0</p>
              </div>
            } @else {
              <p
                class="m-0 self-end text-sm text-zinc-600"
                data-testid="direct-enroll-price-locked"
              >
                照方案價開單；議價、免費要財務權限
              </p>
            }
            @if (agreedDiffers()) {
              <div class="col-span-full min-w-0">
                <label
                  class="mb-1 block text-md font-semibold text-zinc-700"
                  for="direct-enroll-note"
                  >金額跟方案不同的原因
                  <span class="text-error-700" aria-hidden="true">*</span></label
                >
                <input
                  id="direct-enroll-note"
                  type="text"
                  autocomplete="off"
                  placeholder="例如：老闆親戚，免學費"
                  class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg"
                  [ngModel]="note()"
                  (ngModelChange)="note.set($event); clearOutcome()"
                />
              </div>
            }
            @if (mode() === 'session_pack') {
              <div class="min-w-0">
                <label
                  class="mb-1 block text-md font-semibold text-zinc-700"
                  for="direct-enroll-sessions"
                  >堂數 <span class="text-error-700" aria-hidden="true">*</span></label
                >
                <input
                  id="direct-enroll-sessions"
                  type="number"
                  min="1"
                  step="1"
                  inputmode="numeric"
                  class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] tabular-nums hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg"
                  [ngModel]="sessionCount()"
                  (ngModelChange)="sessionCount.set($event); clearOutcome()"
                />
              </div>
            }
            @if (firstPeriodText(); as text) {
              <p
                class="col-span-full m-0 text-md text-zinc-700 tabular-nums"
                data-testid="direct-enroll-first"
              >
                {{ text }}
              </p>
            }
            @if (prorationSource(); as source) {
              <p class="col-span-full m-0 text-zinc-600" data-testid="proration-source">
                <app-setting-source [value]="source" setting="finance" />
              </p>
            }
            @if (conflicts().length) {
              <div
                class="col-span-full rounded-md bg-warning-50 p-3 text-md text-zinc-900"
                data-testid="direct-enroll-conflict"
                role="alert"
              >
                <p class="m-0 font-semibold">跟這位學生已經在上的課撞時間：</p>
                <ul class="m-0 mt-1 pl-5">
                  @for (w of conflicts(); track w.conflictingClassId + w.weekday + w.startTime) {
                    <li>
                      {{ w.conflictingClassName }} · 週{{ weekday(w.weekday) }}
                      {{ w.startTime.slice(0, 5) }}–{{ w.endTime.slice(0, 5) }}
                    </li>
                  }
                </ul>
              </div>
            }
          </form>

          <ng-container dialogFoot>
            <p
              class="form-dialog__why"
              [class.text-error-700]="!!error()"
              [class.text-zinc-600]="!error()"
              aria-live="polite"
              data-testid="direct-enroll-hint"
            >
              {{ error() ?? missingHint() }}
              @if (!error() && missingHint() === noPeriodHint && canSetPrice) {
                <a
                  class="ml-1 inline-flex min-h-11 items-center font-semibold text-zinc-900 underline underline-offset-2"
                  [href]="periodsTabUrl"
                  target="_blank"
                  rel="noopener"
                  data-testid="periods-tab-link"
                  >開收費期間（新分頁）</a
                >
              }
            </p>
            <button
              type="button"
              class="inline-flex h-11 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-solid border-zinc-300 bg-white px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 hover:border-zinc-400 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 wide:h-9"
              [disabled]="loading()"
              (click)="close()"
            >
              取消
            </button>
            <button
              type="submit"
              form="direct-enroll-form"
              class="inline-flex h-11 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-solid border-accent-vivid bg-accent-vivid px-4 text-md leading-normal font-semibold whitespace-nowrap text-zinc-900 hover:border-accent-vivid-2 hover:bg-accent-vivid-2 aria-disabled:opacity-55 wide:h-9"
              data-testid="direct-enroll-submit"
              [attr.aria-disabled]="!!missingHint() || loading()"
            >
              {{ loading() ? '報名中…' : conflicts().length ? '仍要報名' : '報名' }}
            </button>
          </ng-container>
        </app-dialog-frame>
      }
    </dialog>
  `,
})
export class DirectEnrollDialogComponent {
  private readonly enrollmentsService = inject(EnrollmentsService);
  private readonly classesService = inject(ClassesService);
  private readonly studentsService = inject(StudentsService);
  private readonly feeTemplatesService = inject(FeeTemplatesService);
  private readonly billingPeriodsService = inject(BillingPeriodsService);
  private readonly billingCalendarsService = inject(BillingCalendarsService);
  private readonly messageService = inject(MessageService);
  private readonly today = inject(SystemClockService).todayTaipei;
  private readonly injector = inject(Injector);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  /** 頁面篩選用的同一份班級清單（不含「全部班級」） */
  readonly classes =
    input.required<readonly { label: string; value: string; endDate: string | null }[]>();
  /** 報名成功帶那一筆，取消帶 null */
  readonly closed = output<Enrollment | null>();

  protected readonly modeOptions = (Object.keys(BILLING_MODE_LABELS) as BillingMode[]).map(
    (value) => ({ label: BILLING_MODE_LABELS[value], value }),
  );

  protected readonly isOpen = signal(false);
  protected readonly employeeChild = signal(false);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly student = signal<Student | string | null>(null);
  protected readonly studentSuggestions = signal<Student[]>([]);
  protected readonly classId = signal<string | null>(null);
  protected readonly mode = signal<BillingMode | null>(null);
  protected readonly feeTemplateId = signal<string | null>(null);
  protected readonly from = signal('');
  protected readonly to = signal('');
  /** 選的班哪天結束；生效起不能晚於它（#3392，API 也擋） */
  protected readonly classEnd = computed(
    () => this.classes().find((c) => c.value === this.classId())?.endDate ?? null,
  );
  protected readonly fromError = computed(() => afterClassEnd(this.from(), this.classEnd()));
  /** 409 撞課回來的衝突；有值時送出鈕變「仍要報名」（skipConflictCheck，同學生頁加入班級） */
  protected readonly conflicts = signal<readonly ScheduleConflictWarning[]>([]);
  private readonly templates = signal<readonly FeeTemplate[]>([]);
  private readonly periods = signal<readonly BillingPeriod[]>([]);
  /** 議價／免費要 manage_finance（API 在交易裡比對方案金額也擋，403） */
  protected readonly canSetPrice = inject(AuthService).hasPermission('manage_finance');
  /** 談定金額；null＝照方案。0＝免收（要寫原因） */
  protected readonly agreed = signal<number | null>(null);
  protected readonly note = signal('');
  private readonly calendars = signal<readonly BillingCalendar[]>([]);
  /** 堂數：選了堂數包方案就帶入方案的堂數（#2945），行政可改；換方案再帶一次 */
  protected readonly sessionCount = linkedSignal<number | null>(
    () => this.templates().find((t) => t.id === this.feeTemplateId())?.sessionCount ?? null,
  );
  /** 伺服器試算（月繳、期繳）；參數不齊、堂數制回 null */
  private readonly preview = signal<ProrationPreview | null>(null);
  private saved: Enrollment | null = null;

  /**
   * 方案只列選定模式的（月繳的方案套在期繳生身上，月結會算錯錢）。期繳依期制排、標籤帶期制名：
   * 報名的期制＝它方案的期制（billing-rules 規則 1「期制」）
   */
  protected readonly templateOptions = computed<SelectFieldOption<string | null>[]>(() => [
    // 一律開單：要有方案才算得出首期
    ...feeTemplateOptions(
      this.templates(),
      this.calendars(),
      this.mode(),
      (amount) => `$${amount.toLocaleString()}`,
    ),
  ]);

  /** 談定金額跟方案不同（含 0）＝要寫原因（enrollment-rules 5.3；0 元 API 也擋） */
  protected readonly agreedDiffers = computed(() => {
    const agreed = this.agreed();
    if (agreed === null) return false;
    const t = this.templates().find((x) => x.id === this.feeTemplateId());
    return agreed === 0 || !t || t.amount !== agreed;
  });

  private readonly pickedStudent = computed(() => {
    const s = this.student();
    return s && typeof s === 'object' ? s : null;
  });

  /** 期繳的首期 = 方案期制裡涵蓋生效起的那期（同 API `enrollment-first-invoice`） */
  private readonly coveringPeriod = computed(() =>
    coveringPeriod(
      this.periods(),
      this.templates().find((t) => t.id === this.feeTemplateId()),
      this.from(),
    ),
  );

  private readonly previewParams = computed(() => {
    const feeTemplateId = this.feeTemplateId();
    const effectiveFrom = this.from();
    if (!feeTemplateId || !effectiveFrom) return null;
    const agreed = this.agreed();
    const classId = this.classId();
    const range = {
      effectiveFrom,
      effectiveTo: this.to() || null,
      ...(classId ? { classId } : {}),
      feeTemplateId,
      ...(agreed !== null ? { agreedAmount: agreed } : {}),
    };
    if (this.mode() === 'monthly') return { periodMonth: effectiveFrom.slice(0, 7), ...range };
    const period = this.coveringPeriod();
    if (this.mode() === 'period' && period) return { billingPeriodId: period.id, ...range };
    return null;
  });

  /** 唯讀的首期試算；金額只由伺服器算（堂數制不按比例＝方案金額） */
  protected readonly firstPeriodText = computed(() => {
    if (!this.feeTemplateId()) return null;
    if (this.agreed() === 0) return '第一張帳單 NT$0：開一張 0 元的帳單，直接繳清，原因寫在明細上';
    if (this.mode() === 'session_pack') {
      const t = this.templates().find((x) => x.id === this.feeTemplateId());
      return t ? `第一張帳單 NT$${t.amount.toLocaleString()}（堂數制不按比例）` : null;
    }
    const p = this.preview();
    if (!p) return null;
    return `第一張帳單 NT$${p.amount.toLocaleString()}${p.note ? `（${p.note}）` : ''}`;
  });

  private readonly orgSettings = inject(OrgSettingsService);
  /** 折算試算旁的「依設定：按堂數折算」（#2991 第 12 列）；沒有折算（整期、堂數制、0 元）時 null */
  protected readonly prorationSource = computed(() =>
    this.feeTemplateId() &&
    this.agreed() !== 0 &&
    this.mode() !== 'session_pack' &&
    this.preview()?.note
      ? prorationSourceValue(this.orgSettings.settings()?.prorationBasis)
      : null,
  );

  protected readonly noPeriodHint =
    '這個方案的期制裡沒有涵蓋生效起的期，先到費用方案頁的收費期間新增';
  protected readonly periodsTabUrl = PERIODS_TAB_URL;
  protected readonly missingHint = computed(() => {
    const sessions = this.sessionCount();
    const missing = [
      !this.pickedStudent() && '學生',
      !this.classId() && '開課班',
      !this.from() && '生效起',
      !this.feeTemplateId() && '費用方案',
      this.agreedDiffers() && !this.note().trim() && '金額跟方案不同的原因',
      this.mode() === 'session_pack' && !(Number.isInteger(sessions) && sessions! >= 1) && '堂數',
    ].filter(Boolean);
    if (missing.length) return `還沒填：${missing.join('、')}`;
    if (this.fromError()) return '生效起不能晚於班級結束日';
    if (this.to() && this.to() < this.from()) return '生效迄不能早於生效起';
    if (this.mode() === 'period' && !this.coveringPeriod()) {
      return this.noPeriodHint;
    }
    return null;
  });

  constructor() {
    if (this.orgSettings.status() === 'unloaded') this.orgSettings.load();
    // 參數一變就重算；switchMap 丟掉舊的回應（同核准對話框）
    toObservable(this.previewParams)
      .pipe(
        switchMap((params) =>
          params
            ? this.enrollmentsService.prorationPreview(params).pipe(catchError(() => of(null)))
            : of(null),
        ),
      )
      .subscribe((p) => this.preview.set(p));
  }

  /**
   * `prefill`：學生頁／家長詳情的「加入班級」選好學生與班才開（12-07 報名一律開單：不另做表單，
   * 一律走這支對話框開單）
   */
  open(prefill?: {
    student: Pick<Student, 'id' | 'name'>;
    classId: string;
    /** 家長詳情開的、而那位家長也是人員（#2920）：開單議價時看得出是員工子女 */
    employeeChild?: boolean;
  }): void {
    this.employeeChild.set(prefill?.employeeChild ?? false);
    this.student.set((prefill?.student as Student | undefined) ?? null);
    this.studentSuggestions.set([]);
    this.classId.set(prefill?.classId ?? null);
    // 稿的 radio 預設選第一個（月繳）
    this.mode.set('monthly');
    this.feeTemplateId.set(null);
    this.autoPicked = false;
    this.agreed.set(null);
    this.note.set('');
    this.sessionCount.set(null);
    this.from.set(this.today());
    this.to.set('');
    this.conflicts.set([]);
    this.error.set(null);
    this.loading.set(false);
    this.saved = null;
    this.feeTemplatesService.list({ isActive: true }).subscribe({
      next: (res) => {
        this.templates.set(res.data);
        // 預填學生不經過 onStudent：方案到了才預選上次的方案（#2865；比對要有方案清單）
        if (prefill) this.preselectLastTemplate();
      },
      // 方案載不到只是少一個選單，報名照樣能送（之後在 ⋯ 的計費設定補）
      error: () => this.templates.set([]),
    });
    // 期制名只用來排、標方案；讀不到就不標
    this.billingCalendarsService.list().subscribe({
      next: (res) => this.calendars.set(res.data),
      error: () => this.calendars.set([]),
    });
    this.billingPeriodsService.list().subscribe({
      next: (res) => this.periods.set(res.data),
      error: () => this.periods.set([]),
    });
    this.isOpen.set(true);
    afterNextRender(() => this.dialog().nativeElement.showModal(), { injector: this.injector });
  }

  close(): void {
    leaveOverlay(this.dialog().nativeElement);
  }

  protected weekday(n: number): string {
    return WEEKDAYS[n - 1] ?? `${n}`;
  }

  protected searchStudents(query: string): void {
    this.studentsService
      .list({ search: query, searchScope: 'student_name', isActive: true, pageSize: 30 })
      .subscribe({ next: (res) => this.studentSuggestions.set(res.data) });
  }

  protected onStudent(value: Student | string | null): void {
    this.student.set(value);
    this.clearOutcome();
    if (value && typeof value === 'object') this.preselectLastTemplate();
  }

  /**
   * 學生有既有報名：預選上次的方案（連同它的計費模式）。只在還沒選方案時套 ——
   * 行政已經選了就不蓋掉；讀不到就算了，不擋報名。
   */
  private preselectLastTemplate(): void {
    const studentId = this.pickedStudent()?.id;
    const classId = this.classId();
    // #2924 A14：要知道這次報哪一班才判得出合不合（年級、期制），學生與班都有了才預選
    if (!studentId || !classId || this.feeTemplateId()) return;
    const stillSame = () =>
      !this.feeTemplateId() && this.pickedStudent()?.id === studentId && this.classId() === classId;
    this.enrollmentsService
      .list({ studentId, pageSize: 20 })
      .pipe(
        switchMap((res) => {
          const withPlan = res.data.filter((e) => e.feeTemplateId);
          const ids = [...new Set([classId, ...withPlan.map((e) => e.classId)])];
          return forkJoin(ids.map((id) => this.classesService.get(id))).pipe(
            map((classes) => ({
              enrollments: withPlan,
              grades: new Map(classes.map(({ data }) => [data.id, data.gradeLevels ?? []])),
            })),
          );
        }),
      )
      .subscribe({
        next: ({ enrollments, grades }) => {
          if (!stillSame()) return;
          const last = lastFittingTemplate(
            enrollments,
            this.templates(),
            grades,
            classId,
            this.periods(),
            this.from(),
          );
          if (!last) return;
          this.mode.set(last.billingMode);
          this.feeTemplateId.set(last.id);
          this.autoPicked = true;
        },
        // 讀不到就不預選，不擋報名
        error: () => undefined,
      });
  }

  /** 方案是預選的（不是行政自己挑的）：換班要重判，合不上就清掉 */
  private autoPicked = false;

  protected onClass(classId: string | null): void {
    this.classId.set(classId);
    this.clearOutcome();
    if (this.autoPicked) {
      this.feeTemplateId.set(null);
      this.autoPicked = false;
    }
    this.preselectLastTemplate();
  }

  protected onTemplate(id: string | null): void {
    this.feeTemplateId.set(id);
    this.autoPicked = false;
  }

  /** number input 清空時 ngModel 給 null／''，都當「照方案」 */
  protected onAgreed(value: number | string | null): void {
    this.agreed.set(value === null || value === '' ? null : Number(value));
    this.clearOutcome();
  }

  protected onMode(mode: BillingMode): void {
    this.mode.set(mode);
    this.feeTemplateId.set(null);
    this.autoPicked = false;
  }

  /** 改了學生、班、日期，上一次的撞課與錯誤就不算數了 */
  protected clearOutcome(): void {
    this.conflicts.set([]);
    this.error.set(null);
  }

  protected onClosed(): void {
    this.isOpen.set(false);
    this.closed.emit(this.saved);
  }

  protected save(): void {
    const student = this.pickedStudent();
    const classId = this.classId();
    if (this.loading() || this.missingHint() || !student || !classId) return;
    const className = this.classes().find((c) => c.value === classId)?.label ?? '';
    const agreed = this.agreed();
    this.loading.set(true);
    this.error.set(null);
    this.enrollmentsService
      .create({
        classId,
        studentId: student.id,
        firstInvoice: this.mode() === 'session_pack' ? { sessionCount: this.sessionCount()! } : {},
        billingMode: this.mode()!,
        feeTemplateId: this.feeTemplateId()!,
        ...(agreed !== null
          ? { agreedAmount: agreed, adjustmentNote: this.note().trim() || undefined }
          : {}),
        effectiveFrom: this.from(),
        effectiveTo: this.to() || null,
        skipConflictCheck: this.conflicts().length > 0,
      })
      .subscribe({
        next: (res) => {
          this.messageService.add({
            severity: 'success',
            summary: `已幫 ${student.name} 報名 ${className}`,
            // 報名＝開單：0 元直接繳清、報名正式；其餘待繳費，收到錢才正式
            detail:
              res.invoice.amount === 0
                ? '開了一張 0 元的帳單，已繳清'
                : `開了第一期帳單 NT$${res.invoice.amount.toLocaleString()}，收到錢才正式`,
          });
          this.saved = res.data;
          this.loading.set(false);
          this.close();
        },
        error: (err) => {
          this.loading.set(false);
          const code = err?.error?.code;
          const warnings = err?.error?.warnings as ScheduleConflictWarning[] | undefined;
          if (code === 'SCHEDULE_CONFLICT' && warnings?.length) {
            this.conflicts.set(warnings);
            return;
          }
          const messages: Record<string, string> = {
            OVER_QUOTA: '這個班已經額滿',
            ALREADY_ENROLLED: `${student.name} 已經在這個班`,
            FINANCE_REQUIRED: '議價、免費需要財務權限',
            NO_BILLING_PERIOD: '沒有涵蓋生效起的繳費期，先到繳費期設定新增',
            INVALID_FEE_TEMPLATE: '費用方案已停用或計費模式不符，換一個方案',
            ZERO_AMOUNT_NOTE_REQUIRED: '0 元要寫原因（為什麼不收）',
          };
          // 沒對到代碼的照伺服器那句說（#2924 A3／S3：403、額滿以外的業務錯誤不再一律「請再試一次」）
          this.error.set(messages[code as string] ?? operationErrorMessage(err, '報名'));
        },
      });
  }
}
