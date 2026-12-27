import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DecimalPipe, NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { format, parseISO } from 'date-fns';
import { ButtonModule } from 'primeng/button';
import { DatePickerModule } from 'primeng/datepicker';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { PERIODS_TAB_URL } from '@core/billing-periods.service';
import { PeriodMovesService, type PeriodMove } from '@core/period-moves.service';
import { SystemClockService } from '@core/system-clock.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';

const monthDay = (date: string) => format(parseISO(date), 'M/d');

/** 要看的那張帳單：新那期另外有一張還沒收錢的就是它，其餘是這張（已經改好的寫新的那期） */
export function invoiceToOpen(m: PeriodMove): { id: string; label: string } {
  return m.blocked === 'TARGET_BILLED' && m.paid && m.otherInvoice && !m.otherInvoice.paid
    ? { id: m.otherInvoice.id, label: m.to!.label }
    : { id: m.invoiceId, label: (m.blocked || !m.to ? m.from : m.to).label };
}

const VOID_STEPS = [
  '先記下那張帳單上還有沒有別班學費或餐費',
  '按「作廢帳單」。如果問要不要重開，選不要重開',
  '剛才記下的，再手動開一張補回來',
];

/**
 * 不能直接改的：先寫原因，再一步一步寫怎麼做（每一種都要有路，不然那位會一直被開帳跳過）。
 * 兩段＝二選一。開課前就離開的不在這裡：不用改，視窗另外列。
 */
export function blockedReason(m: PeriodMove): { why: string; steps: string[] }[] {
  const open = `按下面的「看 ${invoiceToOpen(m).label}的帳單」`;
  const back = '回到這個畫面，重新打開再改';
  const mode = m.from.periodMonth ? '月繳' : '期繳';
  switch (m.blocked) {
    case 'NO_BILLING_PERIOD':
      return [
        { why: `還沒有包含 ${monthDay(m.startsOn)} 的收費期間`, steps: ['先建立那一期', back] },
      ];
    case 'TARGET_BILLED':
      if (m.paid && m.otherInvoice?.paid)
        return [
          {
            why: `${m.to!.label}的學費也收過了，兩期都收了錢`,
            steps: [open, '按「退費」，退掉這一期'],
          },
        ];
      return [
        {
          why: `${m.to!.label}已經有一筆學費，不能再放第二筆`,
          steps: [open, ...VOID_STEPS, ...(m.paid ? [back] : [])],
        },
      ];
    default:
      return [
        {
          why: `這筆是${mode}的學費，他現在改成別的計費方式了。下面兩種選一種做。要用原本的${mode}：`,
          steps: [`到班級的「學生名單」，按他右邊的「⋯」→「計費設定」，改回${mode}`, back],
        },
        {
          why: '要用新的方式，這一期不收了：',
          steps: m.paid ? [open, '按「退費」，把這班這一期全部退掉'] : [open, ...VOID_STEPS],
        },
      ];
  }
}

/**
 * 班延期後把學費改到新開課那期（#3529，擁有者 12-27 選甲）：先列名單、勾了才改，金額不變、不再另收。
 * 班級頁與開帳視窗共用。關閉時回 `true`＝有改過，開啟的那頁要重讀。
 */
@Component({
  selector: 'app-period-move-dialog',
  standalone: true,
  imports: [
    DecimalPipe,
    NgTemplateOutlet,
    FormsModule,
    ButtonModule,
    DatePickerModule,
    DialogFrameComponent,
    InlineNoticeComponent,
    LoadFailedComponent,
    SkeletonComponent,
  ],
  templateUrl: './period-move-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PeriodMoveDialogComponent {
  private readonly service = inject(PeriodMovesService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly destroyRef = inject(DestroyRef);
  private readonly classId =
    inject<DynamicDialogConfig<{ classId: string }>>(DynamicDialogConfig).data!.classId;

  private readonly today = parseISO(inject(SystemClockService).todayTaipei());
  protected readonly rows = signal<PeriodMove[] | 'loading' | 'error'>('loading');
  private readonly list = computed(() => {
    const rows = this.rows();
    return typeof rows === 'string' ? [] : rows;
  });
  protected readonly movable = computed(() => this.list().filter((m) => !m.blocked));
  protected readonly blocked = computed(() =>
    this.list().filter((m) => m.blocked && m.blocked !== 'LEAVES_BEFORE_OPENING'),
  );
  /** 開課前就會離開：不用改，也不算「沒改」 */
  protected readonly leaving = computed(() =>
    this.list().filter((m) => m.blocked === 'LEAVES_BEFORE_OPENING'),
  );
  protected readonly picked = signal<ReadonlySet<string>>(new Set());
  protected readonly dueDates = signal<ReadonlyMap<string, Date>>(new Map());
  protected readonly saving = signal(false);
  protected readonly failure = signal<string | null>(null);
  /** 改完的那幾位；null＝還沒改 */
  protected readonly done = signal<readonly PeriodMove[] | null>(null);
  protected readonly donePartial = computed(() => (this.done() ?? []).filter((m) => m.partial));

  protected readonly monthDay = monthDay;
  protected readonly periodsTabUrl = PERIODS_TAB_URL;
  protected readonly blockedReason = blockedReason;
  protected readonly invoiceToOpen = invoiceToOpen;
  /** 改完之後還留在名單上的：沒勾的、要先處理別的事的 */
  protected readonly left = computed(() => {
    const moved = new Set((this.done() ?? []).map((m) => m.itemId));
    return [
      ...new Set(
        [...this.movable(), ...this.blocked()]
          .filter((m) => !moved.has(m.itemId))
          .map((m) => m.studentName),
      ),
    ];
  });

  constructor() {
    this.load();
  }

  protected load(): void {
    this.rows.set('loading');
    this.service
      .list(this.classId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          this.rows.set(data);
          // 已經少收過的不預先勾，由財務決定（反方席 12-27）
          this.picked.set(
            new Set(data.filter((m) => !m.blocked && m.waivedAmount === 0).map((m) => m.itemId)),
          );
          this.dueDates.set(
            new Map(
              data.flatMap((m) =>
                m.suggestedDueDate ? [[m.itemId, parseISO(m.suggestedDueDate)] as const] : [],
              ),
            ),
          );
        },
        error: () => this.rows.set('error'),
      });
  }

  protected toggle(itemId: string): void {
    this.picked.update((set) => {
      const next = new Set(set);
      if (!next.delete(itemId)) next.add(itemId);
      return next;
    });
  }

  /** 最早選今天；原期限已經過了的照樣顯示，不然日期框會把它清成空的 */
  protected minDue(m: PeriodMove): Date {
    const original = m.dueDate ? parseISO(m.dueDate) : this.today;
    return original < this.today ? original : this.today;
  }

  protected overdue(m: PeriodMove): boolean {
    const due = this.dueDates().get(m.itemId);
    return !!due && due < this.today;
  }

  protected setDueDate(itemId: string, date: Date | null): void {
    if (date) this.dueDates.update((map) => new Map(map).set(itemId, date));
  }

  protected submit(): void {
    const moves = this.movable().filter((m) => this.picked().has(m.itemId));
    if (moves.length === 0 || this.saving()) return;
    this.saving.set(true);
    this.failure.set(null);
    this.service
      .confirm(
        moves.map((m) => {
          const due = this.dueDates().get(m.itemId);
          const dueDate = due ? format(due, 'yyyy-MM-dd') : null;
          return {
            itemId: m.itemId,
            billingPeriodId: m.to!.billingPeriodId,
            periodMonth: m.to!.periodMonth,
            // 沒動期限的不送：混別班、早就逾期的照原本
            ...(dueDate && dueDate !== m.dueDate ? { dueDate } : {}),
          };
        }),
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.saving.set(false);
          this.done.set(moves);
        },
        error: (err: { status?: number; error?: { error?: string } }) => {
          this.saving.set(false);
          this.failure.set(err.error?.error ?? '沒有改成功，可能是連線問題，請再按一次');
          if (err.status === 409) this.load();
        },
      });
  }

  protected close(): void {
    this.ref.close(this.done() !== null);
  }
}
