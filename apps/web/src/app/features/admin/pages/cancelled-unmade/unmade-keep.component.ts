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
  allPicks,
  dayLabel,
  keepBatch,
  keepClasses,
  keepKey,
  keepRows,
  keepSummary,
  keepToggle,
  keepTri,
  oneByOneText,
  PAY_LABEL,
  shortDay,
  type KeepClass,
  type KeepMember,
  type PayStatus,
  type Tri,
} from './cancelled-unmade.model';

/**
 * 不退，照收（#3472，v23 稿 80～82）：每班一列，名單在對話框。上過不只一堂的人點姓名換成他的內容，
 * 勾要照收的堂。對話框取消＝這次在裡面改的全部不留；確定至少要勾一位（第二十二版契約第 5、6 點）。
 */
@Component({
  selector: 'app-unmade-keep',
  imports: [FormsModule, MaybePaidNoteComponent],
  templateUrl: './unmade-keep.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
})
export class UnmadeKeepComponent {
  private readonly api = inject(CancelledUnmadeService);

  readonly rows = input.required<readonly UnmadeRow[]>();
  readonly money = input.required<readonly UnmadeMoney[]>();
  readonly sessionIds = input.required<ReadonlySet<string>>();
  readonly back = output<void>();
  readonly saved = output<SavedNote>();

  protected readonly dayLabel = dayLabel;
  protected readonly shortDay = shortDay;
  protected readonly payLabel = PAY_LABEL;
  protected readonly keepKey = keepKey;

  private readonly dialog = viewChild<ElementRef<HTMLDialogElement>>('roster');

  protected readonly classes = computed(() =>
    keepClasses(this.rows(), this.sessionIds(), this.money()),
  );
  /** 預設全勾（不退頁「下一步可以挑學生」：預設全部照收，沒同意的取消勾） */
  protected readonly picks = linkedSignal<Map<string, Set<string>>>(() => allPicks(this.classes()));

  protected readonly mode = signal<'all' | 'monthly' | 'period'>('all');
  protected readonly pay = signal<'all' | PayStatus>('all');
  protected readonly classId = signal<string>('all');
  protected readonly reason = signal('');
  protected readonly saving = signal(false);
  protected readonly error = signal<string | null>(null);

  /** 篩出來的：每班只留符合的人，一個都沒有的班不列 */
  protected readonly shown = computed<KeepClass[]>(() =>
    this.classes()
      .filter((c) => this.classId() === 'all' || c.classId === this.classId())
      .map((c) => ({
        ...c,
        members: c.members.filter(
          (m) =>
            (this.mode() === 'all' || m.billingMode === this.mode()) &&
            (this.pay() === 'all' || m.pay === this.pay()),
        ),
      }))
      .filter((c) => c.members.length),
  );
  protected readonly sessionCount = computed(() => this.sessionIds().size);
  protected readonly toSave = computed(() => keepRows(this.shown(), this.picks()));
  protected readonly people = computed(
    () => new Set(this.toSave().map((r) => r.enrollmentId)).size,
  );
  /** 有勾、但不在篩選裡的：這次不存 */
  protected readonly outside = computed(() => {
    const inShown = new Set(this.toSave().map((r) => r.enrollmentId));
    return new Set(
      keepRows(this.classes(), this.picks())
        .map((r) => r.enrollmentId)
        .filter((e) => !inShown.has(e)),
    ).size;
  });
  protected readonly bulk = computed(() => {
    const all = this.shown().filter((c) => keepBatch(c).length);
    const tris = all.map((c) => keepTri(c, this.picks()));
    const people = all.reduce((n, c) => n + keepBatch(c).length, 0);
    if (people < 2) return { all: false, none: false };
    return { all: tris.some((t) => t !== 'true'), none: tris.some((t) => t !== 'false') };
  });
  protected readonly toLook = computed(() => oneByOneText(this.lookCount(this.shown())));
  protected readonly why = computed(() => {
    if (!this.toSave().length) return '先勾要照收的人。';
    if (!this.reason().trim()) return '寫下不退的原因，才能存。';
    return null;
  });

  /** 對話框：哪一班、看名單還是某位 */
  protected readonly openClass = signal<KeepClass | null>(null);
  protected readonly openMember = signal<KeepMember | null>(null);
  protected readonly dialogError = signal<string | null>(null);
  private snapshot: Map<string, Set<string>> | null = null;

  protected tri(c: KeepClass): Tri {
    return keepTri(c, this.picks());
  }
  /** 還沒看過（沒勾）的才算 */
  private lookCount(cs: readonly KeepClass[]): number {
    return cs.flatMap((c) => c.members.filter((m) => m.maybe && !this.picked(c, m).size)).length;
  }
  protected lookText(c: KeepClass): string | null {
    return oneByOneText(this.lookCount([c]));
  }
  protected batchCount(c: KeepClass): number {
    return keepBatch(c).length;
  }
  protected summary(c: KeepClass) {
    return keepSummary(c, this.picks());
  }
  protected picked(c: KeepClass, m: KeepMember): ReadonlySet<string> {
    return this.picks().get(keepKey(c, m)) ?? new Set();
  }

  protected toggleClass(c: KeepClass): void {
    this.picks.set(keepToggle([c], this.picks(), this.tri(c) !== 'true'));
  }
  protected bulkSet(on: boolean): void {
    this.picks.set(keepToggle(this.shown(), this.picks(), on));
  }
  protected toggleMember(c: KeepClass, m: KeepMember): void {
    const next = new Map(this.picks());
    next.set(keepKey(c, m), this.picked(c, m).size ? new Set() : new Set(m.sessionIds));
    this.picks.set(next);
  }
  protected toggleSession(c: KeepClass, m: KeepMember, id: string): void {
    const next = new Map(this.picks());
    const s = new Set(this.picked(c, m));
    if (s.has(id)) s.delete(id);
    else s.add(id);
    next.set(keepKey(c, m), s);
    this.picks.set(next);
  }

  // --- 名單對話框 ---
  protected openRoster(c: KeepClass): void {
    this.snapshot = new Map([...this.picks()].map(([k, v]) => [k, new Set(v)]));
    this.openClass.set(c);
    this.openMember.set(null);
    this.dialogError.set(null);
    this.dialog()?.nativeElement.showModal();
  }
  protected cancelRoster(): void {
    if (this.snapshot) this.picks.set(this.snapshot);
    this.closeRoster();
  }
  protected confirmRoster(): void {
    const c = this.openClass();
    if (c && !c.members.some((m) => this.picked(c, m).size)) {
      this.dialogError.set('至少要勾一位。整班都不照收，請按取消，在頁面上取消這班的勾。');
      return;
    }
    this.closeRoster();
  }
  private closeRoster(): void {
    this.snapshot = null;
    this.dialog()?.nativeElement.close();
    this.openClass.set(null);
    this.openMember.set(null);
  }
  /** Esc 只關最上層：某位那頁＝回名單；名單＝取消（契約第 11 點） */
  protected onDialogCancel(e: Event): void {
    e.preventDefault();
    if (this.openMember()) this.openMember.set(null);
    else this.cancelRoster();
  }

  protected save(): void {
    if (this.why() || this.saving()) return;
    this.saving.set(true);
    this.error.set(null);
    const rows = this.toSave();
    this.api.decide({ choice: 'keep', reason: this.reason().trim(), rows }).subscribe({
      next: () =>
        this.saved.emit({
          text: `${this.people()} 位照收，不退`,
          sessionIds: [...this.sessionIds()],
          refunded: false,
        }),
      error: (e: unknown) => {
        this.saving.set(false);
        this.error.set(extractErrorMessage(e, '存不起來，請再試一次'));
      },
    });
  }
}
