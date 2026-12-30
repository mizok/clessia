import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import {
  combineLatest,
  filter,
  forkJoin,
  Subject,
  startWith,
  switchMap,
  catchError,
  of,
} from 'rxjs';

import { CampusContextService } from '@core/campus-context.service';
import {
  ClassSettlementsService,
  needsWork,
  type ClassSettleRow,
  type SettledRow,
} from '@core/class-settlements.service';
import { EnrollmentsService, type EnrollmentRemoval } from '@core/enrollments.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { RoutesCatalog, type RouteObj } from '@core/smart-enums/routes-catalog';
import { SystemClockService } from '@core/system-clock.service';
import {
  ConfirmDialogComponent,
  type ConfirmDialogData,
} from '@shared/components/confirm-dialog/confirm-dialog.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { extractErrorMessage } from '@shared/utils/api-error.util';

import { removalMessage, todayMealQuestion } from '../courses/class-detail/removal-message.util';
import {
  byClass,
  invoiceLine,
  mealGroups,
  monthDay,
  nextDay,
  settledText,
  unbilledTitle,
} from './class-settle.model';
import { ClassSettleDialogComponent } from './settle-dialog.component';

/**
 * 班結束後要處理（R49，#3404）：課沒上完、堂數沒用完、一直沒繳的人，財務在這裡決定少收或照收；
 * 還訂著的餐、只差繳費的連到帳單。從收費頁待辦、通知、班級頁進來。
 */
@Component({
  selector: 'app-class-settle-page',
  imports: [LoadFailedComponent, RouterLink],
  templateUrl: './class-settle.page.html',
  providers: [DialogService],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-h-full bg-zinc-100' },
})
export class ClassSettlePage {
  readonly page = input.required<RouteObj>();
  /** 網址 `?classId=`：只看這一班（通知、班級頁進來的），不看頂欄分校 */
  readonly classId = input<string>();

  private readonly api = inject(ClassSettlementsService);
  private readonly enrollments = inject(EnrollmentsService);
  private readonly dialogs = inject(DialogService);
  private readonly messages = inject(MessageService);
  private readonly refData = inject(ReferenceDataService);
  private readonly campus = inject(CampusContextService).use();
  private readonly today = inject(SystemClockService).todayTaipei;

  private readonly reload$ = new Subject<void>();
  protected readonly rows = signal<readonly ClassSettleRow[] | null>(null);
  protected readonly settled = signal<readonly SettledRow[]>([]);
  protected readonly failed = signal(false);

  protected readonly groups = computed(() =>
    byClass(this.rows() ?? []).map((g) => ({
      ...g,
      rows: g.rows.map((r) => {
        const over = r.endDate < this.today();
        return {
          row: r,
          when: over
            ? `${monthDay(r.endDate)} 上完`
            : `${monthDay(r.endDate)} 上完，${monthDay(nextDay(r.endDate))} 起在這裡決定`,
          lines: [
            ...(r.pending
              ? [
                  r.unbilled.length === 0
                    ? '報名後一直沒繳，沒來上過課的可以取消報名'
                    : '報名後一直沒繳',
                ]
              : []),
            ...r.invoices.map(invoiceLine),
            // 堂數包看不出在哪張帳單的，名單上也要看得到剩幾堂
            ...(r.packLeft && !r.invoices.some((i) => i.packLeft > 0)
              ? [`還剩 ${r.packLeft} 堂`]
              : []),
            ...r.unbilled.map((u) => `${unbilledTitle(u)}上過課，還沒開帳`),
          ],
          meals: mealGroups(r.meals),
          canDecide: r.needsDecision && !r.otherCampus,
          /** 沒開帳的都是上過課的，上過課不能取消 */
          canCancel: r.pending && r.unbilled.length === 0,
          /** 只差繳費：連到那張帳單 */
          owing: r.needsDecision ? null : (r.invoices.find((i) => i.total > i.netPaid)?.id ?? null),
        };
      }),
    })),
  );
  /** 標題的人數：只差繳費的不算（跟收費頁待辦同一個算法） */
  protected readonly count = computed(() => (this.rows() ?? []).filter(needsWork).length);

  protected readonly settledText = settledText;
  protected readonly monthDay = monthDay;
  protected readonly paymentsPath = RoutesCatalog.ADMIN_PAYMENTS.absolutePath;
  protected readonly pagePath = RoutesCatalog.ADMIN_CLASS_SETTLE.absolutePath;
  protected readonly mainButton =
    'inline-flex min-h-11 cursor-pointer items-center justify-center rounded-md border-0 bg-(--accent-vivid) px-5 text-base font-bold text-zinc-900 hover:bg-(--accent-vivid-2) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-400';
  protected readonly plainButton =
    'inline-flex min-h-11 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-base font-semibold text-zinc-900 no-underline hover:bg-zinc-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-400';

  constructor() {
    combineLatest([
      // 分校清單到了才讀（同收費頁）：不然會先讀一次全機構、再讀一次這間
      toObservable(
        computed(() =>
          this.classId()
            ? { classId: this.classId()! }
            : this.refData.campusesLoaded()
              ? { campusId: this.campus.id() ?? undefined }
              : null,
        ),
      ).pipe(filter((f) => f !== null)),
      this.reload$.pipe(startWith(undefined)),
    ])
      .pipe(
        switchMap(([f]) =>
          forkJoin([this.api.list(f), this.api.settled(f)]).pipe(catchError(() => of(null))),
        ),
        takeUntilDestroyed(),
      )
      .subscribe((got) => {
        this.failed.set(got === null);
        if (!got) return;
        this.rows.set(got[0]);
        this.settled.set(got[1]);
      });
  }

  protected retry(): void {
    this.failed.set(false);
    this.reload$.next();
  }

  protected decide(enrollmentId: string): void {
    this.dialogs
      .open(ClassSettleDialogComponent, {
        width: 'var(--dlg-w-md)',
        showHeader: false,
        modal: true,
        appendTo: 'body',
        data: { enrollmentId },
      })
      ?.onClose.subscribe((detail: string | undefined) => {
        if (detail) this.messages.add({ severity: 'success', summary: '存好了', detail });
        // 沒存成也重讀：視窗開著時可能別人先處理了
        this.reload$.next();
      });
  }

  /** 一直沒繳的人（R49）：先問會動到哪些帳單、今天的餐，再確認（同移除報名 #3280、#3494） */
  protected cancel(row: ClassSettleRow): void {
    this.enrollments.removal(row.enrollmentId).subscribe({
      next: ({ data }) => this.confirmCancel(row, data),
      error: () =>
        this.messages.add({
          severity: 'error',
          summary: '沒有讀到這筆報名的帳單',
          detail: '可能是連線問題，請再按一次取消報名',
        }),
    });
  }

  private confirmCancel(row: ClassSettleRow, removal: EnrollmentRemoval): void {
    const question = todayMealQuestion(removal.meals);
    const data: ConfirmDialogData = removal.blocked
      ? {
          message: `${removal.blocked.message}\n這位請改按「決定」，填少收或照收。`,
          acceptLabel: '知道了',
          rejectVisible: false,
        }
      : {
          message: removalMessage(
            row.studentName,
            removal,
            `確定要取消「${row.studentName}」在${row.className}的報名？取消後無法復原（操作紀錄會保留）。`,
          ),
          ...(question && {
            choice: {
              label: question,
              required: true,
              options: [
                { value: 'cancel', label: '取消這餐', hint: '不送也不收錢' },
                { value: 'keep', label: '照送照收', hint: '餐留著，錢照收' },
              ],
            },
          }),
          acceptLabel: '取消報名',
          rejectLabel: '返回',
        };
    this.dialogs
      .open(ConfirmDialogComponent, {
        header: removal.blocked ? '不能取消報名' : '取消報名',
        width: 'var(--dlg-w-md)',
        showHeader: false,
        modal: true,
        appendTo: 'body',
        data,
      })
      ?.onClose.subscribe((result: true | { choice?: string } | undefined) => {
        if (!result || removal.blocked) return;
        const choice = typeof result === 'object' ? result.choice : undefined;
        this.api
          .cancel(row.enrollmentId, choice ? { cancelTodayMeal: choice === 'cancel' } : {})
          .subscribe({
            next: () => {
              this.messages.add({
                severity: 'success',
                summary: '已取消報名',
                detail: `${row.studentName}・${row.className}`,
              });
              this.reload$.next();
            },
            error: (e: unknown) => {
              this.messages.add({
                severity: 'error',
                summary: '沒有取消成',
                detail: extractErrorMessage(e, '可能是連線問題，請再試一次'),
              });
              this.reload$.next();
            },
          });
      });
  }
}
