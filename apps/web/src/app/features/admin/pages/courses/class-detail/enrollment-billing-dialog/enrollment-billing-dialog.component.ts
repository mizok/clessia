import {
  ConfirmDialogComponent,
  type ConfirmDialogData,
} from '@shared/components/confirm-dialog/confirm-dialog.component';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { Component, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { catchError, debounceTime, EMPTY, map, of, switchMap, tap } from 'rxjs';
import { FormsModule } from '@angular/forms';

import { ButtonModule } from 'primeng/button';
import { InputNumberModule } from 'primeng/inputnumber';
import { SelectModule } from 'primeng/select';
import { TextareaModule } from 'primeng/textarea';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import {
  EnrollmentsService,
  type BillingChangeInput,
  type BillingChangePlan,
  type Enrollment,
} from '@core/enrollments.service';
import {
  BILLING_MODE_LABELS,
  FeeTemplatesService,
  type BillingMode,
  type FeeTemplate,
} from '@core/fee-templates.service';
import {
  SessionPacksService,
  type SessionPack,
  type SessionPackSummary,
} from '@core/session-packs.service';
import { openArrivalsReminder } from '../../../payments/unpaid-arrivals/arrivals-reminder-dialog.component';
import { OverlayContainerService } from '@core/overlay-container.service';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';

import {
  billingModeOptions,
  feeTemplateOptions,
  findTemplate,
  isAdjusted,
  pricingHint,
} from '../enrollment-billing.util';
import { SessionPackFormDialogComponent } from '../session-pack-form-dialog/session-pack-form-dialog.component';

const monthDay = (date: string) => date.split('-').map(Number).slice(1).join('/');

/**
 * 單筆報名的計費設定 —— 見 kb/wiki/rules/billing-rules.md 規則 1 與 2。
 *
 * **計費模式是報名層級的選擇，不是班級屬性** —— 同一班可以同時有月繳生與期繳生，
 * 所以這個 dialog 掛在班級名單的單筆動作上，不是班級設定裡。
 *
 * **金額：定價 + 人工覆寫，沒有折扣引擎。** 議定金額留空 = 照價目表定價；
 * 填了數字 = 這個學生就是這個價。改動定價要留原因（自由文字），因為現實中
 * 「折數看老闆當下心情，每個客人還有可能不一樣」—— 那是議價不是規則。
 *
 * 只有「財務管理」開得到（R36，#3373）。待繳費的存了就作廢舊單重開；付過錢的下一期才用新方式。
 */
@Component({
  selector: 'app-enrollment-billing-dialog',
  standalone: true,
  imports: [
    FormsModule,
    ButtonModule,
    InputNumberModule,
    SelectModule,
    TextareaModule,
    InlineNoticeComponent,
    DialogFrameComponent,
  ],
  templateUrl: './enrollment-billing-dialog.component.html',
})
export class EnrollmentBillingDialogComponent {
  private readonly enrollmentsService = inject(EnrollmentsService);
  private readonly feeTemplatesService = inject(FeeTemplatesService);
  private readonly sessionPacksService = inject(SessionPacksService);
  private readonly messageService = inject(MessageService);
  private readonly dialogService = inject(DialogService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly config = inject(DynamicDialogConfig);

  protected readonly enrollment: Enrollment = this.config.data.enrollment;
  private readonly isPending = this.enrollment.status === 'pending_payment';
  protected readonly saving = signal(false);
  protected readonly templates = signal<FeeTemplate[]>([]);

  protected readonly packs = signal<SessionPack[]>([]);
  protected readonly packSummary = signal<SessionPackSummary | null>(null);
  protected readonly loadingPacks = signal(false);

  protected readonly form = signal({
    billingMode: this.enrollment.billingMode as BillingMode | null,
    feeTemplateId: this.enrollment.feeTemplateId,
    agreedAmount: this.enrollment.agreedAmount,
    adjustmentNote: this.enrollment.adjustmentNote ?? '',
    /** null＝照方案的堂數 */
    sessionCount: null as number | null,
  });

  // 這五個判斷跟 student-picker 的計費區塊共用同一份 —— 兩邊的畫面不一樣，
  // 但「什麼算調整」「該收多少」必須是同一個答案（見 enrollment-billing.util）
  protected readonly billingModeOptions = billingModeOptions().filter((o) => o.value !== null);

  protected readonly templateOptions = computed(() =>
    feeTemplateOptions(
      this.templates().filter((t) => t.billingMode === this.form().billingMode),
    ).filter((o) => o.value !== null),
  );

  private readonly selectedTemplate = computed(() =>
    findTemplate(this.templates(), this.form().feeTemplateId),
  );

  protected readonly pricingHint = computed(() => pricingHint(this.selectedTemplate()));

  protected readonly isAdjusted = computed(() =>
    isAdjusted(this.form().agreedAmount, this.selectedTemplate()),
  );

  /** 堂數帳：現在就是堂數制才有；剛改成堂數制的存好再來記 */
  protected readonly showPacks = computed(
    () =>
      this.enrollment.billingMode === 'session_pack' && this.form().billingMode === 'session_pack',
  );

  /** 待繳費改成堂數制：第一張帳單要寫買幾堂 */
  protected readonly asksSessionCount = computed(
    () => this.isPending && !this.showPacks() && this.form().billingMode === 'session_pack',
  );
  protected readonly sessionCount = computed(
    () => this.form().sessionCount ?? this.selectedTemplate()?.sessionCount ?? null,
  );

  // ── 試算（R36，#3373）：存之前看得到會怎樣；看到的數字連同存檔一起送，對不上就不寫 ──
  protected readonly plan = signal<BillingChangePlan | null>(null);
  protected readonly planError = signal<string | null>(null);
  protected readonly planning = signal(false);
  private readonly retry = signal(0);

  /** 選齊了才有得算；沒改任何東西也不用算 */
  private readonly draft = computed<BillingChangeInput | null>(() => {
    const form = this.form();
    const note = form.adjustmentNote.trim();
    if (!form.billingMode || this.selectedTemplate()?.billingMode !== form.billingMode) return null;
    if (this.isAdjusted() && !note) return null;
    if (this.asksSessionCount() && !this.sessionCount()) return null;
    return {
      billingMode: form.billingMode,
      feeTemplateId: form.feeTemplateId!,
      // 留空是「照定價」，不是「免費」—— 送 0 會變成後者
      agreedAmount: form.agreedAmount ?? null,
      adjustmentNote: note || null,
      sessionCount: this.asksSessionCount() ? this.sessionCount() : null,
    };
  });
  protected readonly unchanged = computed(() => {
    const form = this.form();
    const e = this.enrollment;
    return (
      form.billingMode === e.billingMode &&
      form.feeTemplateId === e.feeTemplateId &&
      (form.agreedAmount ?? null) === (e.agreedAmount ?? null) &&
      form.adjustmentNote.trim() === (e.adjustmentNote ?? '')
    );
  });
  protected readonly canSave = computed(
    () => this.plan() !== null && !this.planning() && !this.unchanged(),
  );

  /** 算出 0 元又沒寫原因：定價沒改也要給地方寫 */
  protected readonly needsNote = signal(false);

  protected readonly planLines = computed<string[]>(() => {
    const plan = this.plan();
    if (!plan) return [];
    const mode = BILLING_MODE_LABELS[this.form().billingMode!];
    if (plan.reissue) {
      const { dueDate, note, reported } = plan.reissue;
      return [
        dueDate ? `繳費期限照舊：${monthDay(dueDate)}` : '',
        note ?? '',
        plan.reissue.newTotal === 0 ? '新帳單 0 元，不用收款，報名會直接變正式。' : '',
        reported ? '家長回報過這張已轉帳，會跟到新帳單，請對一下金額。' : '',
      ].filter(Boolean);
    }
    if (this.isPending) return ['沒有要重開的帳單，只改設定。'];
    if (!plan.from) return ['已經開的帳單照舊，還沒開的照新設定。'];
    return [
      `已經開的帳單照舊，${monthDay(plan.from)} 起用${mode}。`,
      plan.sessionsLeft ? `還有 ${plan.sessionsLeft} 堂沒用完，要退請到帳單處理。` : '',
      this.form().billingMode === 'session_pack' ? '存好後再打開這裡，記錄買了幾堂。' : '',
    ].filter(Boolean);
  });

  /** 存檔時帳單剛好變了：重算，說明留著 */
  private stale = false;

  private get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  constructor() {
    toObservable(computed(() => ({ draft: this.draft(), retry: this.retry() })))
      .pipe(
        tap(({ draft }) => {
          this.plan.set(null);
          this.planning.set(draft !== null && !this.unchanged());
        }),
        debounceTime(300),
        switchMap(({ draft }) =>
          !draft || this.unchanged()
            ? EMPTY
            : this.enrollmentsService.previewBilling(this.enrollment.id, draft).pipe(
                map(({ data }) => ({ plan: data, error: null, code: null })),
                catchError((err) =>
                  of({
                    plan: null,
                    error: (err.error?.error as string) || '沒有算出來，請再試一次',
                    code: err.error?.code as string | null,
                  }),
                ),
              ),
        ),
        takeUntilDestroyed(),
      )
      .subscribe(({ plan, error, code }) => {
        this.plan.set(plan);
        // 存檔時對不上（409）的說明留著，重算出新金額也不清掉
        if (error || !this.stale) this.planError.set(error);
        this.stale = false;
        if (code === 'note-required') this.needsNote.set(true);
        this.planning.set(false);
      });

    this.feeTemplatesService.list({ isActive: true }).subscribe({
      next: (res) => this.templates.set(res.data),
      error: () => this.templates.set([]),
    });

    // 堂數帳跟表單模式無關（查的是這個報名本來就有的購買紀錄），
    // 不等使用者切到堂數制才載入——一次打完，模式切換只是決定要不要顯示。
    this.loadPacks();
  }

  private loadPacks(): void {
    this.loadingPacks.set(true);
    this.sessionPacksService.list(this.enrollment.id).subscribe({
      next: (res) => {
        this.packs.set(res.data);
        this.packSummary.set(res.summary);
        this.loadingPacks.set(false);
      },
      error: () => {
        this.packs.set([]);
        this.packSummary.set(null);
        this.loadingPacks.set(false);
      },
    });
  }

  protected openBuyPackDialog(): void {
    const dialogRef = this.dialogService.open(SessionPackFormDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: {
        enrollmentId: this.enrollment.id,
        studentName: this.enrollment.studentName,
        // 續買預設＝方案的堂數（#2945）
        defaultCount: this.selectedTemplate()?.sessionCount ?? null,
      },
    });

    dialogRef?.onClose.subscribe((created: SessionPack | undefined) => {
      if (!created) return;
      this.loadPacks();
    });
  }

  protected confirmDeletePack(pack: SessionPack): void {
    this.confirm(
      '確認刪除',
      {
        message: `確定要刪除「${pack.purchasedAt} 購買 ${pack.purchasedCount} 堂」這筆紀錄嗎？`,
        acceptLabel: '刪除',
        rejectLabel: '取消',
      },
      () => this.deletePack(pack),
    );
  }

  private deletePack(pack: SessionPack): void {
    this.sessionPacksService.delete(pack.id).subscribe({
      next: () => {
        this.messageService.add({
          severity: 'success',
          summary: '已刪除',
          detail: '購買紀錄已刪除',
        });
        this.loadPacks();
      },
      error: (err) => {
        this.messageService.add({
          severity: 'error',
          summary: '刪除失敗',
          detail: err.error?.error || '請稍後再試',
        });
      },
    });
  }

  protected update<K extends keyof ReturnType<typeof this.form>>(
    field: K,
    value: ReturnType<typeof this.form>[K],
  ): void {
    this.planError.set(null);
    // 批次報名會把方案定價存成議定金額：沒議過價的換方案要跟著換，不能把舊定價帶過去
    const atListPrice = !this.isAdjusted();
    this.form.update((f) => ({
      ...f,
      [field]: value,
      // 方案跟著計費方式走，換了方式就要重選；談好的金額是舊方式的，也不沿用
      ...(field === 'billingMode' && value !== f.billingMode
        ? { feeTemplateId: null, agreedAmount: null, adjustmentNote: '' }
        : {}),
      ...(field === 'feeTemplateId' && value !== f.feeTemplateId && atListPrice
        ? { agreedAmount: null }
        : {}),
    }));
  }

  protected save(): void {
    const draft = this.draft();
    const plan = this.plan();
    if (!draft || !plan || !this.canSave() || this.saving()) return;

    this.saving.set(true);
    this.enrollmentsService.changeBilling(this.enrollment.id, draft, plan).subscribe({
      next: (res) => {
        const reissue = res.plan.reissue;
        this.messageService.add({
          severity: 'success',
          summary: reissue ? '舊帳單已作廢，重開了一張' : '已儲存',
          detail: `${this.enrollment.studentName ?? '這位學生'}・${
            reissue
              ? reissue.newTotal === 0
                ? '新帳單 0 元，報名已經變正式'
                : `新帳單 ${reissue.newTotal.toLocaleString('en-US')} 元`
              : '計費設定已更新'
          }`,
        });
        openArrivalsReminder(this.dialogService, res.arrivalsToMark);
        this.ref.close(res.data);
      },
      error: (err) => {
        this.saving.set(false);
        this.planError.set(err.error?.error || '沒有存成，請再試一次');
        if (err.error?.code !== 'stale') return;
        this.stale = true;
        this.retry.update((n) => n + 1);
      },
    });
  }

  protected cancel(): void {
    this.ref.close();
  }

  /** 確認對話框（#2290：p-confirmdialog 改走共用殼的 ConfirmDialog，同 staff／parents 頁） */
  private confirm(header: string, data: ConfirmDialogData, onAccept: () => void): void {
    this.dialogService
      .open(ConfirmDialogComponent, {
        header,
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        data,
      })
      ?.onClose.subscribe((ok) => {
        if (ok) onAccept();
      });
  }
}
