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
import { of, switchMap } from 'rxjs';

import { BillingCalendarsService, type BillingCalendar } from '@core/billing-calendars.service';
import { AuthService } from '@core/auth.service';
import { OrgSettingsService } from '@core/org-settings.service';
import {
  SettingSourceComponent,
  prorationSourceValue,
} from '@shared/components/setting-source/setting-source.component';
import { PERIODS_TAB_URL } from '@core/billing-periods.service';
import {
  EnrollmentsService,
  type BatchPlan,
  type ProrationPreviewInput,
} from '@core/enrollments.service';
import {
  BILLING_MODE_LABELS,
  FeeTemplatesService,
  type BillingMode,
  type FeeTemplate,
} from '@core/fee-templates.service';
import { SelectFieldComponent } from '@shared/components/select-field/select-field.component';

import {
  NO_PREVIEW,
  feeTemplateOptions,
  firstInvoiceDetail,
  firstInvoicePreview,
  type FirstInvoicePreview,
} from '../fee-template-options.util';

/**
 * 批次報名、Excel 匯入、複製名單共用的「整批一個方案」（擁有者 12-07 ②）：計費模式＋方案（必填）＋
 * 堂數制的堂數，下面寫每人首期多少。照方案價，或整批不收費（#3592：要寫原因、要 `manage_finance`，不給選堂數制）。
 * 只有幾位價格不同的，另外單人報名。
 *
 * `plan` 只在填齊、首期算得出來時有值，其餘是 null；父層拿它決定能不能送出。
 * `missing` 是還沒填齊的原因（父層顯示在送出鈕旁），填齊是 null。
 */
@Component({
  selector: 'app-batch-plan-fields',
  imports: [FormsModule, SelectFieldComponent, SettingSourceComponent],
  template: `
    <div class="grid gap-3">
      @if (canFinance) {
        <div class="grid min-w-0 gap-2">
          <label
            class="inline-flex min-h-10 cursor-pointer items-center gap-2 justify-self-start text-base font-semibold text-zinc-900 max-wide:min-h-11"
          >
            <input
              type="checkbox"
              class="m-0 size-4 accent-zinc-900"
              data-testid="batch-plan-free"
              [checked]="free()"
              (change)="onFree($any($event.target).checked)"
            />{{ freeLabel() }}
          </label>
          @if (free()) {
            <div class="min-w-0">
              <label
                class="mb-1 block text-md font-semibold text-zinc-700"
                [for]="idPrefix() + '-free-reason'"
                >不收費的原因 <span class="text-error-700" aria-hidden="true">*</span></label
              >
              <input
                type="text"
                autocomplete="off"
                maxlength="500"
                placeholder="例如：試用期間"
                class="h-10 w-full rounded-md border border-solid border-zinc-300 bg-white px-3 text-base text-zinc-900 [font-family:inherit] hover:border-zinc-500 focus:border-zinc-900 focus:shadow-[0_0_0_3px_rgb(26_22_20/14%)] focus:outline-none max-wide:h-11 max-wide:text-lg"
                [id]="idPrefix() + '-free-reason'"
                [ngModel]="freeReason()"
                (ngModelChange)="freeReason.set($event)"
              />
            </div>
          }
        </div>
      }
      <div class="min-w-0">
        <span class="mb-1 block text-md font-semibold text-zinc-700" [id]="idPrefix() + '-mode'"
          >計費模式</span
        >
        <div
          class="flex flex-wrap gap-2"
          role="radiogroup"
          [attr.aria-labelledby]="idPrefix() + '-mode'"
        >
          @for (opt of modeOptions(); track opt.value) {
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
      @if (result().preview?.trialCount) {
        <p class="m-0 text-md text-zinc-700" data-testid="batch-plan-trial">
          有試聽過這班的人，試聽那堂不收，實際金額會比較少，以帳單為準。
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
          @if (text === result().noPeriod && canFinance) {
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
      @if (!free()) {
        <p class="m-0 text-sm text-zinc-600" data-testid="batch-plan-hint">{{ hint() }}</p>
      }
    </div>
  `,
})
export class BatchPlanFieldsComponent {
  private readonly enrollmentsService = inject(EnrollmentsService);
  protected readonly periodsTabUrl = PERIODS_TAB_URL;
  /** 開收費期間、整批不收費都要 */
  protected readonly canFinance = inject(AuthService).hasPermission('manage_finance');

  /** 生效起（yyyy-MM-dd）：月繳看它的月份、期繳看涵蓋它的期 */
  readonly effectiveFrom = input.required<string>();
  /** 幾個人 —— 首期寫合計 */
  readonly count = input(1);
  /** 報進哪一班：按堂折算（#2961）照這班課表試算；還沒選班就按天 */
  readonly classId = input<string | null>(null);
  /** 選到的人：有人試聽過這班就提醒金額會不一樣（#3489） */
  readonly studentIds = input<readonly string[]>([]);
  /** 只報一位（新增家長時順便報名）：不說「這批」 */
  readonly single = input(false);
  readonly idPrefix = input('batch-plan');
  readonly appendTo = input<'body' | HTMLElement>('body');
  /** 填齊才有值 */
  readonly plan = model<BatchPlan | null>(null);

  protected readonly free = signal(false);
  protected readonly freeReason = signal('');
  protected readonly freeLabel = computed(() => (this.single() ? '不收費' : '這批不收費'));
  /** 免費的堂數改收費後還留著、會漏收，所以不收費時不給選堂數制（#3592；API 也擋） */
  protected readonly modeOptions = computed(() =>
    (Object.keys(BILLING_MODE_LABELS) as BillingMode[])
      .filter((value) => !this.free() || value !== 'session_pack')
      .map((value) => ({ label: BILLING_MODE_LABELS[value], value })),
  );
  protected readonly hint = computed(() => {
    if (this.single()) {
      return this.canFinance
        ? '照方案價收費。免費請勾「不收費」；價格不同的，報名後到「計費設定」改金額。'
        : '照方案價收費。價格不同或免費，請交給有財務管理權限的人報名。';
    }
    return this.canFinance
      ? '每位都照方案價收費。整批都免費，請勾「這批不收費」；只有幾位價格不同或免費，請先不要選他們，到學生頁「⋯」→「報名新班」另外報名。已經加進去的，到「計費設定」改金額。'
      : '每位都照方案價收費。有人價格不同或免費，請先不要選他，交給有財務管理權限的人報名。';
  });
  protected readonly mode = signal<BillingMode | null>(null);
  protected readonly feeTemplateId = signal<string | null>(null);
  /** 堂數：選了堂數包方案就帶入方案的堂數（#2945），行政可改；換方案再帶一次 */
  protected readonly sessionCount = linkedSignal<number | null>(
    () => this.template()?.sessionCount ?? null,
  );

  private readonly templates = signal<readonly FeeTemplate[]>([]);
  private readonly calendars = signal<readonly BillingCalendar[]>([]);
  protected readonly result = signal<FirstInvoicePreview>(NO_PREVIEW);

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

  private readonly previewParams = computed((): ProrationPreviewInput | null => {
    const billingMode = this.mode();
    const feeTemplateId = this.feeTemplateId();
    const effectiveFrom = this.effectiveFrom();
    const classId = this.classId();
    if (!billingMode || billingMode === 'session_pack') return null;
    if (!feeTemplateId || !effectiveFrom || !classId) return null;
    const studentIds = this.studentIds();
    return {
      billingMode,
      feeTemplateId,
      effectiveFrom,
      classId,
      ...(studentIds.length > 0 ? { studentIds } : {}),
      ...(this.free() ? { agreedAmount: 0 } : {}),
    };
  });

  /** 每人首期（同一天生效、同一個方案，每人一樣） */
  private readonly perHead = computed(() => {
    const t = this.template();
    if (!t) return null;
    if (this.mode() === 'session_pack') return { amount: t.amount, detail: '堂數制不按比例' };
    const p = this.result().preview;
    return p && { amount: p.amount, detail: firstInvoiceDetail(p) };
  });

  private readonly orgSettings = inject(OrgSettingsService);
  /** 折算試算旁的「依設定：按堂數折算」（#2991 第 12 列）；沒有折算（整期、堂數制、0 元）時 null */
  protected readonly prorationSource = computed(() =>
    !this.free() && this.mode() !== 'session_pack' && this.result().preview?.note
      ? prorationSourceValue(this.orgSettings.settings()?.prorationBasis)
      : null,
  );

  protected readonly firstText = computed(() => {
    if (this.free()) {
      const who = this.single() ? '這位' : this.count() > 0 ? `這 ${this.count()} 位` : '這批學生';
      const later = `${who}之後每期都不收費，上面的方案先不會收。要開始收費，到班級的「學生名單」，按他右邊的「⋯」→「計費設定」改。`;
      return this.mode() === 'period' ? `${later}這一期都不收費，下一期才能開始收。` : later;
    }
    const p = this.perHead();
    if (!p) return null;
    const each = `每人第一張帳單 NT$${p.amount.toLocaleString()}（${p.detail}）`;
    return this.count() > 1
      ? `${each}，${this.count()} 人共 NT$${(p.amount * this.count()).toLocaleString()}`
      : each;
  });

  /** 還沒填齊的原因；填齊是 null */
  readonly missing = computed(() => {
    const sessions = this.sessionCount();
    const lacking = [
      !this.feeTemplateId() && '費用方案',
      this.free() && !this.freeReason().trim() && '不收費的原因',
      this.mode() === 'session_pack' && !(Number.isInteger(sessions) && sessions! >= 1) && '堂數',
    ].filter(Boolean);
    if (lacking.length) return `還沒填：${lacking.join('、')}`;
    const { noPeriod, noLessons, preview } = this.result();
    if (noPeriod ?? noLessons) return noPeriod ?? noLessons;
    if (this.free()) return null;
    // 0 元要寫原因（API 也擋）。只有第一張是 0 的不叫人勾不收費：勾了之後每期都不收
    if (preview?.amount === 0 && preview.fullAmount > 0) {
      const why = preview.note ? `${preview.note}，` : '';
      return `${why}算出來是 0 元，請到學生頁「⋯」→「報名新班」逐位報名，寫原因`;
    }
    if (this.perHead()?.amount === 0) {
      return this.canFinance
        ? `這個方案是 0 元，不收費請勾「${this.freeLabel()}」並寫原因`
        : '這個方案是 0 元，請交給有財務管理權限的人報名';
    }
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
    toObservable(this.previewParams)
      .pipe(
        switchMap((params) =>
          params
            ? firstInvoicePreview(this.enrollmentsService.prorationPreview(params))
            : of(NO_PREVIEW),
        ),
      )
      .subscribe((r) => this.result.set(r));
    effect(() => {
      const id = this.feeTemplateId();
      const mode = this.mode();
      const sessions = this.sessionCount();
      const freeReason = this.free() ? this.freeReason().trim() : null;
      this.plan.set(
        this.missing() === null && id && mode
          ? {
              billingMode: mode,
              feeTemplateId: id,
              ...(mode === 'session_pack' ? { sessionCount: sessions! } : {}),
              ...(freeReason ? { freeReason } : {}),
            }
          : null,
      );
    });
  }

  protected onFree(free: boolean): void {
    this.free.set(free);
    if (free && this.mode() === 'session_pack') {
      this.mode.set(null);
      this.feeTemplateId.set(null);
    }
  }

  protected onMode(mode: BillingMode): void {
    this.mode.set(mode);
    this.feeTemplateId.set(null);
  }
}
