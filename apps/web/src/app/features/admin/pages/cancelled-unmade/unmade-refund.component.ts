import {
  ChangeDetectionStrategy,
  Component,
  computed,
  type ElementRef,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  CancelledUnmadeService,
  type UnmadeMoney,
  type UnmadeRow,
} from '@core/cancelled-unmade.service';
import { extractErrorMessage } from '@shared/utils/api-error.util';

import { MaybePaidNoteComponent } from './maybe-paid-note.component';
import type { SavedNote } from './cancelled-unmade.page';
import {
  ALL,
  applyAmount,
  batchTargets,
  bulkButtons,
  canBatch,
  canCheck,
  exceedText,
  groupTri,
  listed,
  memberLines,
  modeLabel,
  nextEmptyGroup,
  oneByOneText,
  overwriteText,
  PAY_LABEL,
  parseAmount,
  refundGroups,
  splitFor,
  splitText,
  totalText,
  rowSummary,
  savePlan,
  shortDay,
  toggleAll,
  yuan,
  type Member,
  type PayStatus,
  type RefundFilter,
  type RefundGroup,
  type RefundState,
} from './cancelled-unmade.model';

/** 批次填金額小對話框從哪裡開：頁面那列（有「確定，填下一組」）或名單裡（「寫進名單」） */
type BatchFrom = 'page' | 'roster';

/**
 * 退錢（#3472，v23 稿 60～79）：每組一列，名單在對話框；金額只存在每個人身上（沒有整組金額）。
 * 規則都在 `cancelled-unmade.model.ts`；這裡管勾選、金額、三層對話框（名單、某位、批次）。
 *
 * 對話框用原生 `<dialog>`：批次小對話框疊在名單上是瀏覽器的 top layer，Esc 只關最上層、點灰背景不關
 * （契約第 9、11 點）。點某位是在名單裡換內容，不疊第三層。
 * 灰框還沒有出缺席（上過幾堂、請假、缺席、還沒上）：等 #3572 的後端。
 */
@Component({
  selector: 'app-unmade-refund',
  imports: [FormsModule, MaybePaidNoteComponent],
  templateUrl: './unmade-refund.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
})
export class UnmadeRefundComponent {
  private readonly api = inject(CancelledUnmadeService);

  readonly rows = input.required<readonly UnmadeRow[]>();
  readonly money = input.required<readonly UnmadeMoney[]>();
  readonly sessionIds = input.required<ReadonlySet<string>>();
  readonly back = output<void>();
  readonly saved = output<SavedNote>();

  protected readonly shortDay = shortDay;
  protected readonly yuan = yuan;
  protected readonly modeLabel = modeLabel;
  protected readonly payLabel = PAY_LABEL;
  protected readonly canCheck = canCheck;

  private readonly rosterDlg = viewChild<ElementRef<HTMLDialogElement>>('roster');
  private readonly batchDlg = viewChild<ElementRef<HTMLDialogElement>>('batch');
  private readonly batchInput = viewChild<ElementRef<HTMLInputElement>>('batchInput');
  private readonly rosterList = viewChild<ElementRef<HTMLElement>>('rosterList');

  protected readonly groups = computed(() =>
    refundGroups(this.rows(), this.sessionIds(), this.money()),
  );
  /** 預設勾帳單開了的每一位（v23 稿 60：一進來每組都是勾的）；要一位一位看的除外（#3723） */
  protected readonly checked = linkedSignal<ReadonlySet<string>>(
    () => new Set(this.groups().flatMap((g) => g.members.filter(canBatch).map((m) => m.key))),
  );
  protected readonly amounts = signal<ReadonlyMap<string, number>>(new Map());

  protected readonly filter = signal<RefundFilter>(ALL);
  protected readonly reason = signal('');
  protected readonly saving = signal(false);
  protected readonly error = signal<string | null>(null);

  protected readonly state = computed<RefundState>(() => ({
    checked: this.checked(),
    amounts: this.amounts(),
  }));
  protected readonly classOptions = computed(() => [
    ...new Map(this.groups().map((g) => [g.classId, g.title.split('・')[0]!])).entries(),
  ]);
  /** 篩選後還有人的組（頁面順序就是這一份，第幾組、下一組都照它，契約第 1 點） */
  protected readonly shown = computed(() =>
    this.groups().filter((g) => listed(g, this.filter()).length),
  );
  protected readonly allListed = computed(() =>
    this.shown().flatMap((g) => listed(g, this.filter())),
  );
  protected readonly bulk = computed(() =>
    bulkButtons(
      groupTri(this.allListed(), this.state().checked),
      this.allListed().filter(canBatch).length,
    ),
  );
  protected readonly toLook = computed(() => this.lookText(this.allListed()));
  protected readonly plan = computed(() => savePlan(this.groups(), this.state(), this.filter()));
  protected readonly why = computed(() => {
    const p = this.plan();
    if (!p.rows.length) return '先填金額才能存。';
    if (p.over) return '有人的金額要改（超過剩下的學費，或每堂不到 1 元），改好才能存。';
    if (!this.reason().trim()) return '寫下退錢的原因，才能存。';
    return null;
  });
  protected readonly saveLabel = computed(() => {
    const p = this.plan();
    if (!p.rows.length) return '存好';
    return `存好：共 ${p.people} 位，${totalText(p.refund, p.less)}`;
  });

  /** 還沒看過（沒勾）的才算 */
  private lookText(ms: readonly Member[]): string | null {
    return oneByOneText(ms.filter((m) => m.maybe && !this.state().checked.has(m.key)).length);
  }
  protected setFilter(patch: Partial<RefundFilter>): void {
    this.filter.set({ ...this.filter(), ...patch });
  }
  protected setMode(v: string): void {
    this.setFilter({ mode: v as RefundFilter['mode'] });
  }
  protected setPay(v: string): void {
    this.setFilter({ pay: v as 'all' | PayStatus });
  }

  protected list(g: RefundGroup): Member[] {
    return listed(g, this.filter());
  }
  protected tri(g: RefundGroup) {
    return groupTri(this.list(g), this.state().checked);
  }
  protected summary(g: RefundGroup) {
    return rowSummary(this.list(g), this.state());
  }
  protected filled(g: RefundGroup): boolean {
    return this.list(g).some((m) => this.state().amounts.has(m.key));
  }
  /** 沒有人可以整組勾（還沒開帳、都要一位一位看）＝勾選框 disabled（不然瀏覽器會自己打勾） */
  protected checkable(g: RefundGroup): boolean {
    return this.list(g).some(canBatch);
  }
  /** 整組都要一位一位看：沒有批次可填，改開名單 */
  protected onlyLook(g: RefundGroup): boolean {
    return !this.checkable(g) && this.list(g).some((m) => m.maybe);
  }
  /** 點某位那頁：照現在格子裡的數字即時寫「少收 500 元、退 500 元」 */
  protected memberSplit(m: Member): string {
    const v = parseAmount(this.memberText());
    if (v === null || Number.isNaN(v)) return '';
    const x = splitFor(this.groups(), this.state(), this.filter(), m.key, v);
    return x ? splitText(x) : '';
  }
  protected hasChecked(g: RefundGroup): boolean {
    return batchTargets(this.list(g), this.state().checked).length > 0;
  }
  protected tuitionText(g: RefundGroup): string {
    const fee = g.tuition === null ? '' : ` ${yuan(g.tuition)}`;
    return `${modeLabel(g.billingMode)}${fee}・停 ${g.dates.map(shortDay).join('、')}`;
  }
  protected toggleGroup(g: RefundGroup): void {
    this.checked.set(toggleAll(this.list(g), this.state().checked));
  }
  protected bulkSet(on: boolean): void {
    const next = new Set(this.state().checked);
    for (const m of this.allListed().filter(canBatch)) {
      if (on) next.add(m.key);
      else next.delete(m.key);
    }
    this.checked.set(next);
  }
  protected toggleMember(m: Member): void {
    const next = new Set(this.state().checked);
    if (next.has(m.key)) next.delete(m.key);
    else next.add(m.key);
    this.checked.set(next);
  }

  // ============================================================
  // 名單對話框（第一層）＋某位（同一層換內容）
  // ============================================================
  protected readonly rosterGroup = signal<RefundGroup | null>(null);
  protected readonly member = signal<Member | null>(null);
  protected readonly memberText = signal('');
  protected readonly memberError = signal<string | null>(null);
  /** 灰框的堂數與出缺席：點進去才問；讀不到就只寫帳單上有的 */
  protected readonly memberFacts = signal<string[]>([]);
  protected readonly rosterError = signal<string | null>(null);
  private rosterSnapshot: RefundState | null = null;
  private rosterScroll = 0;

  protected readonly rosterMembers = computed(() => {
    const g = this.rosterGroup();
    return g ? this.list(g) : [];
  });
  protected readonly rosterOutside = computed(() => {
    const g = this.rosterGroup();
    return g ? g.members.length - this.list(g).length : 0;
  });
  protected readonly rosterTargets = computed(() =>
    batchTargets(this.rosterMembers(), this.state().checked),
  );
  protected readonly rosterBulk = computed(() =>
    bulkButtons(
      groupTri(this.rosterMembers(), this.state().checked),
      this.rosterMembers().filter(canBatch).length,
    ),
  );
  /** 沒有人能一起填（都要一位一位看）＝不放批次填金額，勾了也不會亮 */
  protected readonly rosterCanBatch = computed(() => this.rosterMembers().some(canBatch));
  protected readonly rosterToLook = computed(() => this.lookText(this.rosterMembers()));

  protected openRoster(g: RefundGroup): void {
    this.rosterSnapshot = this.state();
    this.rosterGroup.set(g);
    this.member.set(null);
    this.rosterError.set(null);
    this.rosterDlg()?.nativeElement.showModal();
  }
  /** 取消＝開名單後的勾選與金額（含裡面的批次）全部不留（契約第 7 點） */
  protected cancelRoster(): void {
    if (this.rosterSnapshot) {
      this.checked.set(this.rosterSnapshot.checked);
      this.amounts.set(this.rosterSnapshot.amounts);
    }
    this.closeRoster();
  }
  /** 確定不擋沒填的人，只擋一位都沒勾 */
  protected confirmRoster(): void {
    if (!this.rosterMembers().some((m) => this.state().checked.has(m.key))) {
      this.rosterError.set('至少要勾一位。整組都不退，請按取消，在頁面上取消這組的勾。');
      return;
    }
    this.closeRoster();
  }
  private closeRoster(): void {
    this.rosterSnapshot = null;
    this.rosterDlg()?.nativeElement.close();
    this.rosterGroup.set(null);
    this.member.set(null);
  }
  protected onRosterCancel(e: Event): void {
    e.preventDefault();
    if (this.member()) this.leaveMember();
    else this.cancelRoster();
  }
  protected rosterToggleAll(on: boolean): void {
    const next = new Set(this.state().checked);
    for (const m of this.rosterMembers().filter(canBatch)) {
      if (on) next.add(m.key);
      else next.delete(m.key);
    }
    this.checked.set(next);
  }

  /** 名單那列右邊寫什麼 */
  protected memberRight(m: Member): string {
    if (!canCheck(m)) return '開帳後才能填';
    const a = this.state().amounts.get(m.key);
    if (m.maybe && a === undefined && !this.state().checked.has(m.key)) return '請先點進去看';
    if (!this.state().checked.has(m.key))
      return a === undefined ? '不退' : `不退（填過 ${yuan(a)}）`;
    if (a === undefined) return '還沒填';
    const x = splitFor(this.groups(), this.state(), this.filter(), m.key, a);
    return x ? splitText(x) : `${yuan(a)}`;
  }

  protected openMember(m: Member): void {
    if (!canCheck(m)) return;
    this.rosterScroll = this.rosterList()?.nativeElement.scrollTop ?? 0;
    const a = this.state().amounts.get(m.key);
    this.memberText.set(a === undefined ? '' : String(a));
    this.memberError.set(null);
    this.member.set(m);
    this.memberFacts.set([]);
    if (!m.invoiceId) return;
    this.api.member(m.enrollmentId, m.invoiceId).subscribe({
      // 回來前已經回名單或換了另一位：不寫進別人的灰框
      next: (r) => {
        if (this.member()?.key === m.key) this.memberFacts.set(memberLines(r));
      },
      error: () => undefined,
    });
  }
  /** 回名單：格式不對或超過剩下學費就擋；金額有改才自動勾上（契約第 6 點） */
  protected leaveMember(): void {
    const m = this.member();
    if (!m) return;
    const v = parseAmount(this.memberText());
    if (Number.isNaN(v)) {
      this.memberError.set('金額要是大於 0 的整數。');
      return;
    }
    if (v !== null && m.money && v > m.money.left) {
      this.memberError.set(`${m.studentName}只剩 ${yuan(m.money.left)}，請改小。`);
      return;
    }
    if (v !== null && v < m.sessionIds.length) {
      this.memberError.set(
        `每堂至少 1 元：停 ${m.sessionIds.length} 堂，至少 ${yuan(m.sessionIds.length)}。`,
      );
      return;
    }
    const before = this.state().amounts.get(m.key);
    if ((v ?? undefined) !== before) {
      const next = new Map(this.state().amounts);
      if (v === null) next.delete(m.key);
      else next.set(m.key, v);
      this.amounts.set(next);
      if (v !== null) this.checked.set(new Set([...this.state().checked, m.key]));
    }
    this.member.set(null);
    queueMicrotask(() => {
      const el = this.rosterList()?.nativeElement;
      if (el) el.scrollTop = this.rosterScroll;
    });
  }

  // ============================================================
  // 批次填金額（從頁面開＝第一層；從名單開＝疊在名單上的第二層）
  // ============================================================
  protected readonly batchFrom = signal<BatchFrom>('page');
  protected readonly batchIndex = signal(0);
  protected readonly batchText = signal('');
  protected readonly batchError = signal<string | null>(null);

  protected readonly batchGroup = computed(() =>
    this.batchFrom() === 'roster' ? this.rosterGroup() : (this.shown()[this.batchIndex()] ?? null),
  );
  protected readonly batchTargets = computed(() => {
    const g = this.batchGroup();
    return g ? batchTargets(this.list(g), this.state().checked) : [];
  });
  protected readonly batchOverwrite = computed(() => {
    const v = parseAmount(this.batchText());
    return overwriteText(this.batchTargets(), this.state().amounts, Number.isNaN(v) ? null : v);
  });
  protected readonly nextIndex = computed(() =>
    this.batchFrom() === 'page'
      ? nextEmptyGroup(this.shown(), this.batchIndex(), this.state(), this.filter())
      : null,
  );

  protected openBatchFromPage(g: RefundGroup): void {
    this.batchFrom.set('page');
    this.batchIndex.set(this.shown().indexOf(g));
    this.startBatch();
  }
  protected openBatchFromRoster(): void {
    this.batchFrom.set('roster');
    this.startBatch();
  }
  private startBatch(): void {
    this.batchText.set('');
    this.batchError.set(null);
    this.batchDlg()?.nativeElement.showModal();
    queueMicrotask(() => this.batchInput()?.nativeElement.focus());
  }
  protected cancelBatch(): void {
    this.batchDlg()?.nativeElement.close();
  }
  protected onBatchCancel(e: Event): void {
    e.preventDefault();
    this.cancelBatch();
  }
  /** 寫進每一位勾選的人；超過剩下學費就一個都不寫（契約第 5 點）。next＝寫完跳下一組 */
  protected confirmBatch(next: boolean): void {
    const v = parseAmount(this.batchText());
    if (v === null || Number.isNaN(v)) {
      this.batchError.set('金額要是大於 0 的整數。');
      return;
    }
    const targets = this.batchTargets();
    const over = exceedText(targets, v);
    if (over) {
      this.batchError.set(over);
      return;
    }
    const nextIdx = next ? this.nextIndex() : null;
    this.amounts.set(applyAmount(this.state().amounts, targets, v));
    if (nextIdx === null) {
      this.cancelBatch();
      return;
    }
    this.batchIndex.set(nextIdx);
    this.batchText.set('');
    this.batchError.set(null);
    queueMicrotask(() => this.batchInput()?.nativeElement.focus());
  }
  /** 頁面開的小對話框超過剩下學費時附「看名單」：關掉小的、開那組名單 */
  protected batchToRoster(): void {
    const g = this.batchGroup();
    this.cancelBatch();
    if (g) this.openRoster(g);
  }

  protected save(): void {
    if (this.why() || this.saving()) return;
    const p = this.plan();
    this.saving.set(true);
    this.error.set(null);
    this.api.decide({ choice: 'refund', reason: this.reason().trim(), rows: p.rows }).subscribe({
      next: () => {
        this.saved.emit({
          text: `共 ${p.people} 位，${totalText(p.refund, p.less)}`,
          sessionIds: [...this.sessionIds()],
          refunded: p.refund > 0,
        });
      },
      error: (e: unknown) => {
        this.saving.set(false);
        this.error.set(extractErrorMessage(e, '存不起來，請再試一次'));
      },
    });
  }
}
