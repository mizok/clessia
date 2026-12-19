import {
  Component,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  model,
  signal,
} from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { catchError, of, switchMap } from 'rxjs';

import { BillingCalendarsService, type BillingCalendar } from '@core/billing-calendars.service';
import { AuthService } from '@core/auth.service';
import { OrgSettingsService } from '@core/org-settings.service';
import {
  SettingSourceComponent,
  prorationSourceValue,
} from '@shared/components/setting-source/setting-source.component';
import {
  BillingPeriodsService,
  PERIODS_TAB_URL,
  type BillingPeriod,
} from '@core/billing-periods.service';
import {
  EnrollmentsService,
  type BatchPlan,
  type ProrationPreview,
} from '@core/enrollments.service';
import {
  BILLING_MODE_LABELS,
  FeeTemplatesService,
  type BillingMode,
  type FeeTemplate,
} from '@core/fee-templates.service';
import { SelectFieldComponent } from '@shared/components/select-field/select-field.component';

import { coveringPeriod, feeTemplateOptions } from '../fee-template-options.util';

/**
 * 批次報名、Excel 匯入、複製名單共用的「整批一個方案」（擁有者 12-07 ②）：計費模式＋方案（必填）＋
 * 堂數制的堂數，下面寫每人首期多少。照方案價、不議價 —— 個別議價事後走帳單調整。
 *
 * `plan` 只在填齊、首期算得出來時有值，其餘是 null；父層拿它決定能不能送出。
 * `missing` 是還沒填齊的原因（父層顯示在送出鈕旁），填齊是 null。
 */
@Component({
  selector: 'app-batch-plan-fields',
  imports: [FormsModule, SelectFieldComponent, SettingSourceComponent],
  template: `
    <div class="grid gap-3">
      <div class="min-w-0">
        <span class="mb-1 block text-md font-semibold text-zinc-700" [id]="idPrefix() + '-mode'"
          >計費模式</span
        >
        <div
          class="flex flex-wrap gap-2"
          role="radiogroup"
          [attr.aria-labelledby]="idPrefix() + '-mode'"
        >
          @for (opt of modeOptions; track opt.value) {
            <label
              class="inline-flex h-10 cursor-pointer items-center gap-1.5 rounded-md border border-solid border-zinc-300 bg-white px-4 font-semibold has-checked:border-zinc-900 has-checked:ring-1 has-checked:ring-zinc-900 has-checked:ring-inset max-wide:h-11"
            >
              <input
                type="radio"
                class="m-0 accent-zinc-900"
                [name]="idPrefix() + '-mode'"
                [checked]="mode() === opt.value"
                (change)="onMode(opt.value)"
              />{{ opt.label }}
            </label>
          }
        </div>
      </div>
      @if (mode()) {
        <div class="min-w-0">
          <app-select-field
            label="費用方案"
            labelSize="md"
            placeholder="選一個方案"
            [required]="true"
            [options]="templateOptions()"
            [value]="feeTemplateId()"
            (valueChange)="feeTemplateId.set($event)"
            [appendTo]="appendTo()"
          />
        </div>
      }
      @if (mode() === 'session_pack') {
        <div class="min-w-0">
          <label
            class="mb-1 block text-md font-semibold text-zinc-700"
            [for]="idPrefix() + '-sessions'"
            >每人堂數 <span class="text-error-700" aria-hidden="true">*</span></label
          >
          <input
            type="number"
            min="1"
            step="1"
            inputmode="numeric"
            class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] tabular-nums hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg"
            [id]="idPrefix() + '-sessions'"
            [ngModel]="sessionCount()"
            (ngModelChange)="sessionCount.set($event)"
          />
        </div>
      }
      @if (firstText(); as text) {
        <p class="m-0 text-md text-zinc-700 tabular-nums" data-testid="batch-plan-first">
          {{ text }}
        </p>
      }
      @if (prorationSource(); as source) {
        <p class="m-0 text-zinc-600" data-testid="proration-source">
          <app-setting-source [value]="source" setting="finance" />
        </p>
      }
      @if (missing(); as text) {
        <p class="m-0 text-md text-zinc-700" data-testid="batch-plan-missing" aria-live="polite">
          {{ text }}
          @if (text === noPeriodHint && canOpenPeriods) {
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
      }
      <p class="m-0 text-sm text-zinc-600">照方案價開單；個別議價、免費，報名後到帳單調整。</p>
    </div>
  `,
})
export class BatchPlanFieldsComponent {
  private readonly enrollmentsService = inject(EnrollmentsService);
  protected readonly noPeriodHint =
    '這個方案的期制裡沒有涵蓋生效起的期，先到費用方案頁的收費期間新增';
  protected readonly periodsTabUrl = PERIODS_TAB_URL;
  protected readonly canOpenPeriods = inject(AuthService).hasPermission('manage_finance');

  /** 生效起（yyyy-MM-dd）：月繳看它的月份、期繳看涵蓋它的期 */
  readonly effectiveFrom = input.required<string>();
  /** 幾個人 —— 首期寫合計 */
  readonly count = input(1);
  /** 報進哪一班：按堂折算（#2961）照這班課表試算；還沒選班就按天 */
  readonly classId = input<string | null>(null);
  readonly idPrefix = input('batch-plan');
  readonly appendTo = input<'body' | HTMLElement>('body');
  /** 填齊才有值 */
  readonly plan = model<BatchPlan | null>(null);

  protected readonly modeOptions = (Object.keys(BILLING_MODE_LABELS) as BillingMode[]).map(
    (value) => ({ label: BILLING_MODE_LABELS[value], value }),
  );
  protected readonly mode = signal<BillingMode | null>(null);
  protected readonly feeTemplateId = signal<string | null>(null);
  /** 堂數：選了堂數包方案就帶入方案的堂數（#2945），行政可改；換方案再帶一次 */
  protected readonly sessionCount = linkedSignal<number | null>(
    () => this.template()?.sessionCount ?? null,
  );

  private readonly templates = signal<readonly FeeTemplate[]>([]);
  private readonly calendars = signal<readonly BillingCalendar[]>([]);
  private readonly periods = signal<readonly BillingPeriod[]>([]);
  private readonly preview = signal<ProrationPreview | null>(null);

  protected readonly templateOptions = computed(() =>
    feeTemplateOptions(
      this.templates(),
      this.calendars(),
      this.mode(),
      (amount) => `$${amount.toLocaleString()}`,
    ),
  );
  private readonly template = computed(() =>
    this.templates().find((t) => t.id === this.feeTemplateId()),
  );
  private readonly covering = computed(() =>
    coveringPeriod(this.periods(), this.template(), this.effectiveFrom()),
  );

  private readonly previewParams = computed(() => {
    const feeTemplateId = this.feeTemplateId();
    const effectiveFrom = this.effectiveFrom();
    if (!feeTemplateId || !effectiveFrom) return null;
    const classId = this.classId();
    const range = {
      effectiveFrom,
      effectiveTo: null,
      ...(classId ? { classId } : {}),
      feeTemplateId,
    };
    if (this.mode() === 'monthly') return { periodMonth: effectiveFrom.slice(0, 7), ...range };
    const period = this.covering();
    if (this.mode() === 'period' && period) return { billingPeriodId: period.id, ...range };
    return null;
  });

  /** 每人首期（同一天生效、同一個方案，每人一樣） */
  private readonly perHead = computed(() => {
    const t = this.template();
    if (!t) return null;
    if (this.mode() === 'session_pack') return { amount: t.amount, note: '堂數制不按比例' };
    return this.preview();
  });

  private readonly orgSettings = inject(OrgSettingsService);
  /** 折算試算旁的「依設定：按堂數折算」（#2991 第 12 列）；沒有折算（整期、堂數制、0 元）時 null */
  protected readonly prorationSource = computed(() =>
    this.mode() !== 'session_pack' && this.perHead()?.note
      ? prorationSourceValue(this.orgSettings.settings()?.prorationBasis)
      : null,
  );

  protected readonly firstText = computed(() => {
    const p = this.perHead();
    if (!p) return null;
    const each = `每人第一張帳單 NT$${p.amount.toLocaleString()}${p.note ? `（${p.note}）` : ''}`;
    return this.count() > 1
      ? `${each}，${this.count()} 人共 NT$${(p.amount * this.count()).toLocaleString()}`
      : each;
  });

  /** 還沒填齊的原因；填齊是 null */
  readonly missing = computed(() => {
    const sessions = this.sessionCount();
    const lacking = [
      !this.feeTemplateId() && '費用方案',
      this.mode() === 'session_pack' && !(Number.isInteger(sessions) && sessions! >= 1) && '堂數',
    ].filter(Boolean);
    if (lacking.length) return `還沒填：${lacking.join('、')}`;
    if (this.mode() === 'period' && !this.covering()) {
      return this.noPeriodHint;
    }
    // 0 元要寫原因，批次沒有原因欄（API 也擋）
    if (this.perHead()?.amount === 0) return '這個方案是 0 元（或算到 0 元），要逐筆報名寫原因';
    return null;
  });

  constructor() {
    if (this.orgSettings.status() === 'unloaded') this.orgSettings.load();
    inject(FeeTemplatesService)
      .list({ isActive: true })
      .subscribe({ next: (res) => this.templates.set(res.data), error: () => undefined });
    // 期制名只用來排、標方案；讀不到就不標
    inject(BillingCalendarsService)
      .list()
      .subscribe({ next: (res) => this.calendars.set(res.data), error: () => undefined });
    inject(BillingPeriodsService)
      .list()
      .subscribe({ next: (res) => this.periods.set(res.data), error: () => undefined });
    toObservable(this.previewParams)
      .pipe(
        switchMap((params) =>
          params
            ? this.enrollmentsService.prorationPreview(params).pipe(catchError(() => of(null)))
            : of(null),
        ),
      )
      .subscribe((p) => this.preview.set(p));
    effect(() => {
      const id = this.feeTemplateId();
      const mode = this.mode();
      const sessions = this.sessionCount();
      this.plan.set(
        this.missing() === null && id && mode
          ? {
              billingMode: mode,
              feeTemplateId: id,
              ...(mode === 'session_pack' ? { sessionCount: sessions! } : {}),
            }
          : null,
      );
    });
  }

  protected onMode(mode: BillingMode): void {
    this.mode.set(mode);
    this.feeTemplateId.set(null);
  }
}
