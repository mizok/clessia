import {
  ChangeDetectionStrategy,
  Component,
  computed,
  type ElementRef,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { AuthService } from '@core/auth.service';
import {
  CancelledUnmadeService,
  type DecidedSession,
  type UnmadeList,
} from '@core/cancelled-unmade.service';
import { InvoicesService } from '@core/invoices.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { extractErrorMessage } from '@shared/utils/api-error.util';

import { firstValueFrom } from 'rxjs';

import {
  allLockedText,
  dayLabel,
  decidedLine,
  reviseRows,
  reviseSummary,
  sessionItems,
} from './cancelled-unmade.model';
import { UnmadeKeepComponent } from './unmade-keep.component';
import { UnmadeRefundComponent } from './unmade-refund.component';

/** 存好之後清單上方那塊：「✓ 存好了：…／還有 N 位沒決定〔繼續處理〕／錢不會自動退〔去帳單記退費〕」 */
export interface SavedNote {
  readonly text: string;
  /** 這次處理的那幾堂；存好後還在清單上的＝「繼續處理」要再勾回來的 */
  readonly sessionIds: readonly string[];
  /** 退錢（有已繳的）才提醒錢不會自動退 */
  readonly refunded: boolean;
}

type Step = 'list' | 'choose' | 'refund' | 'keep';

/**
 * 停課沒補課（#3472）：停了課、沒排補課的那幾堂，月繳／期繳的學生要決定退錢或不退。
 *
 * 一頁四步：清單 → 選處理方式 → 退錢／不退 → 存好回清單。畫面照第二十四版定稿（清單與選處理方式看 v19、
 * 退錢與不退看 v23）。**還沒有的**（等 #3572／#3471，見 PR 描述）：已經選過的清單與改選、買堂數的班、
 * 點某位的出缺席、補課請假；「安排補課」照樣列出但不能按（計畫席 12-27）。
 *
 * 權限照 #3524：課程管理看得到清單、看不到金額；退錢／不退只有財務（manage_finance）。
 * ponytail: 步驟只放在元件狀態，不進網址；重新整理回到清單。要能分享某一步的網址再改 query。
 */
@Component({
  selector: 'app-cancelled-unmade-page',
  imports: [FormsModule, RouterLink, UnmadeRefundComponent, UnmadeKeepComponent],
  templateUrl: './cancelled-unmade.page.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-h-full bg-zinc-100' },
})
export class CancelledUnmadePage {
  private readonly api = inject(CancelledUnmadeService);
  private readonly auth = inject(AuthService);
  private readonly invoices = inject(InvoicesService);

  protected readonly paymentsPath = RoutesCatalog.ADMIN_PAYMENTS.absolutePath;
  protected readonly dayLabel = dayLabel;
  protected readonly decidedLine = decidedLine;
  protected readonly finance = computed(() => this.auth.hasPermission('manage_finance'));

  protected readonly data = signal<UnmadeList | null>(null);
  protected readonly error = signal<string | null>(null);
  /** 已經選過的（v19-01b）；讀不到就不顯示這區，不擋上面要決定的 */
  protected readonly decided = signal<readonly DecidedSession[]>([]);

  // ============================================================
  // 改選（#3472 定案 A：先撤回、回到上面重選；只有財務能撤）
  // ============================================================
  private readonly reviseDlg = viewChild<ElementRef<HTMLDialogElement>>('revise');
  protected readonly revising = signal<DecidedSession | null>(null);
  /** 待退清單每張帳單多繳多少：寫「待退會變成 K 元」用（讀既有的清單，不另開端點） */
  private readonly overpaid = signal<ReadonlyMap<string, number>>(new Map());
  protected readonly revisePicked = signal<ReadonlySet<string>>(new Set());
  protected readonly reviseReason = signal('');
  protected readonly reviseSending = signal(false);
  /** 送過的每位：撤回了，或沒撤回加原因（一位一位送，有人失敗不能整批當成功） */
  protected readonly reviseResults = signal<ReadonlyMap<string, string | null>>(new Map());
  protected readonly reviseList = computed(() => {
    const s = this.revising();
    return s ? reviseRows(s, this.overpaid()) : [];
  });
  protected readonly reviseChosen = computed(() =>
    this.reviseList().filter(
      (r) =>
        this.revisePicked().has(r.person.enrollmentId) &&
        // 撤回了的不再送；沒撤回的可以再勾、再送一次
        this.reviseResults().get(r.person.enrollmentId) !== null,
    ),
  );
  protected readonly reviseText = computed(() => reviseSummary(this.reviseChosen()));
  protected readonly reviseLocked = computed(() => allLockedText(this.reviseList()));
  protected readonly reviseFailed = computed(() =>
    [...this.reviseResults().values()].some((v) => v !== null),
  );
  protected readonly step = signal<Step>('list');
  protected readonly picked = signal<ReadonlySet<string>>(new Set());
  protected readonly saved = signal<SavedNote | null>(null);
  /** 存好後重讀完了沒：沒讀完不寫「還有 N 位」（舊名單會把剛存的人算進去） */
  private readonly fresh = signal(false);

  protected readonly items = computed(() => sessionItems(this.data()?.data ?? []));
  /** 「還有 N 位的錢沒退」：照學生算人，同一位兩張帳單算一位（#3617） */
  protected readonly owed = computed(
    () => new Set((this.data()?.owed ?? []).map((o) => o.studentId)).size,
  );
  protected readonly pickedItems = computed(() =>
    this.items().filter((i) => this.picked().has(i.sessionId)),
  );
  /** 沒有財務權限時寫：這幾位要請財務看（#3723） */
  protected readonly askFinance = computed(() => {
    const names = [
      ...new Map(
        (this.data()?.data ?? [])
          .filter((r) => r.maybePaid && this.picked().has(r.sessionId))
          .map((r) => [r.studentId, r.studentName]),
      ).values(),
    ];
    return names.length
      ? `${names.join('、')}這${names.length > 1 ? ` ${names.length} ` : ''}位，要請有財務管理權限的人看。`
      : null;
  });
  protected readonly allPicked = computed(
    () => this.items().length > 0 && this.items().every((i) => this.picked().has(i.sessionId)),
  );
  /** 「還有 N 位沒決定」：這次處理的那幾堂存好後還剩的學生（同一位停兩堂算一位）；重讀完才算 */
  protected readonly leftAfterSave = computed(() => {
    const s = this.saved();
    if (!s || !this.fresh()) return 0;
    const ids = new Set(s.sessionIds);
    return new Set(
      (this.data()?.data ?? []).filter((r) => ids.has(r.sessionId)).map((r) => r.studentId),
    ).size;
  });

  constructor() {
    this.load();
  }

  private load(): void {
    this.api.list().subscribe({
      next: (d) => {
        this.data.set(d);
        this.error.set(null);
        this.fresh.set(true);
      },
      error: (e: unknown) => this.error.set(extractErrorMessage(e, '讀不到停課名單，請重新整理')),
    });
    this.api.decided().subscribe({
      next: (d) => this.decided.set(d.data),
      error: () => undefined,
    });
  }

  protected openRevise(s: DecidedSession): void {
    this.revising.set(s);
    this.revisePicked.set(new Set());
    this.reviseReason.set('');
    this.reviseResults.set(new Map());
    this.reviseDlg()?.nativeElement.showModal();
    this.invoices.overpaidQueue().subscribe({
      next: (rows) => this.overpaid.set(new Map(rows.map((r) => [r.invoiceId, r.overpaid]))),
      // 讀不到待退清單：照樣能撤，只是不寫待退會怎樣
      error: () => this.overpaid.set(new Map()),
    });
  }

  protected togglePerson(id: string): void {
    const next = new Set(this.revisePicked());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.revisePicked.set(next);
  }

  /** 一位一位撤：退錢走帳單的撤回（錢沒給，停課退錢本來就沒記退款），不退走 DELETE /keeps */
  protected async submitRevise(): Promise<void> {
    const s = this.revising();
    const note = this.reviseReason().trim();
    if (!s || !note || !this.reviseChosen().length || this.reviseSending()) return;
    this.reviseSending.set(true);
    for (const { person: p } of this.reviseChosen()) {
      let result: string | null = null;
      try {
        if (p.choice === 'refund' && p.invoiceId && p.actionId)
          await firstValueFrom(
            this.invoices.revokeRefund(p.invoiceId, p.actionId, { moneyReturned: false, note }),
          );
        else
          await firstValueFrom(
            this.api.unkeep({ enrollmentId: p.enrollmentId, sessionIds: [s.sessionId], note }),
          );
      } catch (e: unknown) {
        result = extractErrorMessage(e, '撤回失敗') || '撤回失敗';
      }
      this.reviseResults.set(new Map([...this.reviseResults(), [p.enrollmentId, result]]));
    }
    this.reviseSending.set(false);
    if (!this.reviseFailed()) this.closeRevise();
  }

  /** 關掉就重讀：撤回成功的人回到上面「要決定」 */
  protected closeRevise(): void {
    const changed = this.reviseResults().size > 0;
    this.reviseDlg()?.nativeElement.close();
    this.revising.set(null);
    if (changed) this.load();
  }

  protected onReviseCancel(e: Event): void {
    e.preventDefault();
    if (!this.reviseSending()) this.closeRevise();
  }

  protected toggle(id: string): void {
    const next = new Set(this.picked());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.picked.set(next);
  }

  protected toggleAllPicked(): void {
    this.picked.set(this.allPicked() ? new Set() : new Set(this.items().map((i) => i.sessionId)));
  }

  /** 點某一堂（不是勾選框）＝只處理這一堂（v19-19） */
  protected openOne(id: string): void {
    this.picked.set(new Set([id]));
    this.go('choose');
  }

  protected go(step: Step): void {
    this.step.set(step);
    if (step === 'list') this.saved.set(null);
  }

  protected clearPicked(): void {
    this.picked.set(new Set());
  }

  protected backToList(): void {
    this.picked.set(new Set());
    this.go('list');
  }

  protected onSaved(note: SavedNote): void {
    this.picked.set(new Set());
    this.step.set('list');
    this.saved.set(note);
    this.fresh.set(false);
    this.load();
  }

  /** 繼續處理：把剛才那幾堂還剩人的勾回來，直接到選處理方式 */
  protected continueSaved(): void {
    const s = this.saved();
    if (!s) return;
    const still = new Set(this.items().map((i) => i.sessionId));
    this.picked.set(new Set(s.sessionIds.filter((id) => still.has(id))));
    this.go('choose');
  }
}
