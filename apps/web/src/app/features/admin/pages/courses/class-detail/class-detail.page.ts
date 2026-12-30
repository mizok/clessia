import { ReloadVeilComponent } from '@shared/components/reload-veil/reload-veil.component';
import { injectOptimisticRemove } from '@shared/utils/optimistic-remove.util';
import { injectViewTransition } from '@shared/utils/view-transition.util';
import {
  Component,
  OnInit,
  inject,
  signal,
  computed,
  DestroyRef,
  input,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { MessageService } from 'primeng/api';
import type { MenuItem } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { forkJoin } from 'rxjs';
import { LIST_RETURN } from '@core/list-return.service';
import { CoursesService } from '@core/courses.service';
import { dialogStepsActive } from '@shared/components/dialog-steps/dialog-steps.component';
import { ReferenceDataService } from '@core/reference-data.service';
import {
  ClassesService,
  Class,
  type ClassEndTarget,
  type ClassEndingNotice,
  type Schedule,
} from '@core/classes.service';
import { SystemClockService, addDaysToDateString } from '@core/system-clock.service';
import { isEnded } from '../courses.util';
import { effectiveRangeLabel } from '@shared/utils/schedule-effective.util';
import { GRADE_LEVEL_LABELS } from '@core/students.service';
import {
  EnrollmentsService,
  Enrollment,
  EnrollmentStatus,
  ENROLLMENT_STATUS_LABELS,
} from '@core/enrollments.service';
import type { EnrollmentRemoval, TodayMealChoice } from '@core/enrollments.service';
import { removalMessage, todayMealQuestion, withdrawInstead } from './removal-message.util';
import { AuthService } from '@core/auth.service';
import { InvoicesService, type Invoice } from '@core/invoices.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { scheduledText } from '../../enrollments/enrollment-event.util';
import type { RouteObj } from '@core/smart-enums/routes-catalog';
import {
  ConfirmDialogComponent,
  type ConfirmDialogData,
} from '@shared/components/confirm-dialog/confirm-dialog.component';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { StudentPickerDialogComponent } from './student-picker-dialog/student-picker-dialog.component';
import { CopyRosterDialogComponent } from './copy-roster-dialog/copy-roster-dialog.component';
import { RosterImportDialogComponent } from './roster-import-dialog/roster-import-dialog.component';
import { EnrollmentBillingDialogComponent } from './enrollment-billing-dialog/enrollment-billing-dialog.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { ClassFormDialogComponent } from '../class-form-dialog/class-form-dialog.component';
import { GenerateSessionsDialogComponent } from '../generate-sessions-dialog/generate-sessions-dialog.component';
import { openClassEnd } from '../class-end-dialog/open-class-end';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { HeightFollowDirective } from '@shared/directives/height-follow.directive';
import { PaymentFormDialogComponent } from '../../payments/payment-form-dialog/payment-form-dialog.component';
import { PeriodMoveDialogComponent } from '../../payments/period-move-dialog/period-move-dialog.component';
import { canCollect, invoicePeriodLabel, outstanding } from '../../payments/payments.util';
import {
  SuspendDialogComponent,
  type SuspendResult,
} from '../../enrollments/suspend-dialog/suspend-dialog.component';
import { openWithdrawal } from '../../enrollments/withdraw-dialog/open-withdrawal';

@Component({
  selector: 'app-class-detail',
  standalone: true,
  imports: [
    HeightFollowDirective,
    EmptyStateComponent,
    SkeletonComponent,
    ReloadVeilComponent,
    PageOpenComponent,
    RouterLink,
    PopupMenuComponent,
    LoadFailedComponent,
  ],
  providers: [DialogService],
  templateUrl: './class-detail.page.html',
})
export class ClassDetailPage implements OnInit {
  protected readonly listReturn = LIST_RETURN;
  private readonly classesService = inject(ClassesService);
  private readonly coursesService = inject(CoursesService);
  private readonly refData = inject(ReferenceDataService);
  private readonly enrollmentsService = inject(EnrollmentsService);
  private readonly invoicesService = inject(InvoicesService);
  private readonly auth = inject(AuthService);
  private readonly messageService = inject(MessageService);
  private readonly dialogService = inject(DialogService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  /** 重抓的名冊平滑換上；增刪造成的重抓帶 rows，那一列淡入或淡出（#1641 5b） */
  private readonly viewTransition = injectViewTransition();
  private readonly optimisticRemove = injectOptimisticRemove();

  readonly page = input<RouteObj | undefined>();
  readonly courseId = input<string | undefined>();
  readonly classId = input<string | undefined>();

  private readonly resolvedCourseId = computed(
    () => this.courseId() ?? this.route.snapshot.paramMap.get('courseId') ?? '',
  );
  private readonly resolvedClassId = computed(
    () => this.classId() ?? this.route.snapshot.paramMap.get('classId') ?? '',
  );

  protected get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  protected readonly cls = signal<Class | null>(null);

  protected readonly enrollments = signal<Enrollment[]>([]);
  /**
   * 在籍人數（#3311）：在籍＋待繳費，跟班級列表的人數同一個口徑。名單另外還列停權的人（帶標籤），
   * 所以不能直接用名單長度
   */
  protected readonly enrolledCount = computed(
    () => this.enrollments().filter((e) => ['active', 'pending_payment'].includes(e.status)).length,
  );
  /**
   * 已結束的班（#3367，擁有者 R30）：不能再加學生，回結束日的 `M/D`；還沒結束回 null。
   * API 也擋（400 CLASS_ENDED），這裡只是不給按不了的鈕
   */
  protected readonly endedOn = computed(() => {
    const cls = this.cls();
    if (!cls?.endDate || !isEnded(cls, this.today())) return null;
    const [, month, day] = cls.endDate.slice(0, 10).split('-').map(Number);
    return `${month}/${day}`;
  });
  /**
   * 班級快結束的提示（#3362，R26）：結束日在今天～今天＋14 天內才去拿（在班人數、通知過家長沒）。
   * 延長結束日走既有的編輯班級對話框，改完 `loadClass` 會重算；轉班鈕等 #3299 的視窗
   */
  protected readonly endingNotice = signal<ClassEndingNotice | null>(null);
  protected readonly notifyingParents = signal(false);
  protected monthDay(date: string): string {
    const [, month, day] = date.slice(0, 10).split('-').map(Number);
    return `${month}/${day}`;
  }
  protected readonly loading = signal(true);
  /** #998：取數失敗要有自己的畫面（同課程列表 #795）—— toast 幾秒就消失，之後只剩麵包屑 */
  protected readonly loadFailed = signal(false);
  protected readonly enrollmentsLoading = signal(true);

  protected readonly statusLabels = ENROLLMENT_STATUS_LABELS;
  protected readonly scheduledText = scheduledText;
  /** 學生名單｜課表（A6 灰工具列上的兩個分頁） */
  protected readonly tab = signal<'roster' | 'schedule'>('roster');

  protected readonly actionMenu = viewChild.required<PopupMenuComponent>('actionMenu');
  protected readonly selectedEnrollment = signal<Enrollment | null>(null);
  protected readonly actionMenuItems = computed<MenuItem[]>(() => {
    const e = this.selectedEnrollment();
    if (!e) return [];
    const items: MenuItem[] = [];

    // 停權、恢復、退班都要財務管理，沒有的看不到（R23、R47）
    const canManageMoney = this.auth.hasPermission('manage_finance');
    if (e.status === 'active' && canManageMoney) {
      items.push({ label: '停權', icon: 'pi pi-lock', command: () => this.confirmSuspend(e) });
    }
    if (e.status === 'suspended' && canManageMoney) {
      items.push({
        label: '恢復在學',
        icon: 'pi pi-unlock',
        command: () => this.resume(e),
      });
    }
    if (e.status === 'pending_payment') {
      // 收到第一筆（含定金）才變正式（R19，#3295）；沒有財務管理權限的看得到、按不了，寫明原因
      const canCollectMoney = this.auth.hasPermission('manage_finance');
      items.push({
        label: canCollectMoney ? '收款' : '收款（需要財務管理權限）',
        icon: 'pi pi-dollar',
        disabled: !canCollectMoney,
        command: () => this.collect(e),
      });
    }

    if (!['withdrawal', 'void'].includes(e.status)) {
      // 計費模式是**報名層級**的選擇（billing-rules 規則 1），所以它的家在單筆名單上，
      // 不在班級設定裡 —— 同一班可以同時有月繳生與期繳生
      // 沒有財務管理的看不到（R36，#3373）
      if (this.auth.hasPermission('manage_finance')) {
        items.push({
          label: '計費設定',
          icon: 'pi pi-wallet',
          command: () => this.openBillingDialog(e),
        });
      }
      items.push({ separator: true });
      // 兩個都給（#3280）：能不能移除要看收過錢、轉帳回報、來上過課，按了由伺服器回答
      // 移除不用財務管理
      if (canManageMoney) {
        items.push({
          label: '退班',
          icon: 'pi pi-sign-out',
          command: () => this.withdraw(e),
        });
      }
      items.push({
        label: '移除',
        icon: 'pi pi-trash',
        danger: true,
        command: () => this.confirmRemove(e),
      });
    }

    return items;
  });

  ngOnInit(): void {
    this.loadClass();
    this.loadEnrollments();
  }

  /**
   * A6 工具列的「⋮」（class.html `#kacts`）：編輯班級、停用／恢復開班、課堂管理。
   * 三個動作本來在課程列表的班級 ⋮ 裡，這裡開的是同一支對話框（換位置，不換行為）。
   */
  protected readonly classMenuItems = computed<MenuItem[]>(() => {
    const c = this.cls();
    if (!c) return [];
    return [
      { label: '編輯班級', icon: 'pi pi-pencil', command: () => this.openEditClass() },
      {
        label: c.isActive ? '停用班級' : '恢復開班',
        icon: c.isActive ? 'pi pi-ban' : 'pi pi-check-circle',
        command: () => this.toggleActive(),
      },
      { label: '課堂管理', icon: 'pi pi-list', command: () => this.openSessions() },
    ];
  });

  protected readonly canManageFinance = this.auth.hasPermission('manage_finance');

  /** 班延期後學費改期（#3529）；改完重讀，人數跟著變 */
  protected openPeriodMoves(classId: string): void {
    this.dialogService
      .open(PeriodMoveDialogComponent, {
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        appendTo: this.overlayContainer || 'body',
        data: { classId },
      })
      ?.onClose.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((moved) => {
        if (moved) this.loadClass();
      });
  }

  /** 編輯班級：表單要課程、老師、分校、其他班（下一階班級）—— 點了才抓，不拖慢進頁 */
  protected openEditClass(): void {
    const cls = this.cls();
    if (!cls) return;
    // 手機整頁（#2396 L4）：回來時本頁重建、重抓
    if (dialogStepsActive()) {
      void this.router.navigate(['/admin/courses', cls.courseId, 'classes', cls.id, 'edit']);
      return;
    }
    this.refData.loadCampuses();
    this.refData.loadTeachers();
    forkJoin([this.coursesService.get(cls.courseId), this.classesService.list({ pageSize: 0 })])
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ([course, classes]) => {
          const ref = this.dialogService.open(ClassFormDialogComponent, {
            // 同課程列表：A6 `.cdlg` 760、表單自己聚焦班名
            width: 'var(--dlg-w-lg)',
            modal: true,
            showHeader: false,
            focusOnShow: false,
            appendTo: this.overlayContainer || 'body',
            data: {
              cls,
              course: course.data,
              staff: this.refData.teachers(),
              campuses: this.refData.campuses(),
              classes: classes.data,
            },
          });
          ref?.onClose.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((result) => {
            if (result) this.loadClass();
          });
        },
        error: () =>
          this.messageService.add({
            severity: 'error',
            summary: '打不開編輯',
            detail: '讀不到課程資料，請稍後再試',
          }),
      });
  }

  /** 產生課堂（A6 工具列）：班級沒在開時鈕是 aria-disabled，按了說明原因（同稿） */
  protected openGenerate(): void {
    const cls = this.cls();
    if (!cls) return;
    if (!cls.isActive) {
      this.messageService.add({
        severity: 'warn',
        summary: '無法產生課堂',
        detail: '班級沒有在開，先「恢復開班」',
      });
      return;
    }
    const ref = this.dialogService.open(GenerateSessionsDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { cls },
    });
    ref?.onClose.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((result) => {
      if (result?.action === 'navigate-sessions') {
        this.router.navigate(['/admin/sessions'], {
          queryParams: {
            classId: result.classId,
            campusId: result.campusId,
            courseId: result.courseId,
            from: result.from,
            to: result.to,
          },
        });
      }
    });
  }

  private toggleActive(): void {
    const cls = this.cls();
    if (!cls) return;
    if (cls.isActive) {
      // 停用＝今天結束（R29，計畫席 12-25 拿掉「僅停用、課照常」）：先看預覽，一次處理課、報名、餐
      this.endClass({ deactivate: true });
      return;
    }
    this.openConfirmDialog(
      '確認恢復開班',
      {
        message: `確定要恢復「${cls.name}」嗎？`,
        acceptLabel: '恢復開班',
        rejectLabel: '取消',
        acceptSeverity: 'success',
      },
      () =>
        this.classesService.toggleActive(cls.id).subscribe({
          next: () => {
            this.loadClass();
            this.messageService.add({
              severity: 'success',
              summary: '已恢復開班',
              detail: `「${cls.name}」恢復開班`,
            });
          },
          error: (err) =>
            this.messageService.add({
              severity: 'error',
              summary: '恢復失敗',
              detail: err.error?.error || '請稍後再試',
            }),
        }),
    );
  }

  private endClass(target: ClassEndTarget): void {
    const cls = this.cls();
    if (!cls) return;
    openClassEnd(
      {
        dialogService: this.dialogService,
        classesService: this.classesService,
        appendTo: this.overlayContainer || 'body',
      },
      cls.id,
      target,
    )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (ended) => {
          if (ended) this.loadClass();
        },
        error: (err) =>
          this.messageService.add({
            severity: 'error',
            summary: '打不開',
            detail: err.error?.error || '讀不到要處理的課與報名，請稍後再試',
          }),
      });
  }

  private loadEndingNotice(cls: Class): void {
    const today = this.today();
    const end = cls.endDate?.slice(0, 10);
    if (!end || end < today || end > addDaysToDateString(today, 14)) {
      this.endingNotice.set(null);
      return;
    }
    this.classesService
      .getEndingNotice(cls.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      // 提示是附帶的：拿不到就不出，不擋整頁
      .subscribe({ next: (res) => this.endingNotice.set(res.data), error: () => {} });
  }

  /** 通知在班學生的家長（同一個結束日只發一次）；發過了伺服器回 409 帶日期，照樣改成「已於 M/D 通知家長」 */
  protected notifyEndingParents(): void {
    const cls = this.cls();
    const notice = this.endingNotice();
    if (!cls || !notice || this.notifyingParents()) return;
    this.openConfirmDialog(
      '通知家長',
      {
        message: `要通知「${cls.name}」在班學生的家長：這班 ${this.monthDay(notice.endDate)} 結束？同一個結束日只會發一次。`,
        acceptLabel: '通知家長',
        rejectLabel: '取消',
      },
      () => {
        this.notifyingParents.set(true);
        this.classesService
          .notifyEndingParents(cls.id)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: (res) => {
              this.notifyingParents.set(false);
              this.endingNotice.set({ ...notice, parentsNotifiedOn: this.today() });
              this.messageService.add({
                severity: 'success',
                summary: '已通知家長',
                detail: `通知了 ${res.data.parents} 位家長`,
              });
            },
            error: (err: { error?: { error?: string; code?: string; notifiedOn?: string } }) => {
              this.notifyingParents.set(false);
              if (err.error?.code === 'ALREADY_SENT' && err.error.notifiedOn) {
                this.endingNotice.set({ ...notice, parentsNotifiedOn: err.error.notifiedOn });
                return;
              }
              this.messageService.add({
                severity: 'error',
                summary: '沒有通知出去',
                detail: err.error?.error || '請稍後再試',
              });
            },
          });
      },
    );
  }

  private openSessions(): void {
    const cls = this.cls();
    if (!cls) return;
    this.router.navigate(['/admin/sessions'], {
      queryParams: { classId: cls.id, campusId: cls.campusId, courseId: cls.courseId },
    });
  }

  protected loadClass(): void {
    const classId = this.resolvedClassId();
    if (!classId) {
      this.loading.set(false);
      return;
    }

    this.loading.set(true);
    this.loadFailed.set(false);
    this.classesService
      .get(classId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.cls.set(res.data);
          this.loading.set(false);
          this.loadEndingNotice(res.data);
        },
        error: (e: { status?: number }) => {
          this.loading.set(false);
          // 404＝網址那個班不存在（或不在你的分校）：畫「找不到」，不是載入失敗（#3074，同學生檔案 #2924 A22）
          if (e?.status === 404) {
            this.cls.set(null);
            return;
          }
          this.messageService.add({
            severity: 'error',
            summary: '載入失敗',
            detail: '無法載入班級資料',
          });
          this.loadFailed.set(true);
        },
      });
  }

  /**
   * `quiet`：移除成功後的背景重抓 —— 畫面已經是「移掉了」，不再變淡（#1641 5b 第 1 點）。
   * `rows`：加入／複製／匯入／退班造成的重抓，回應套上時那一列淡入或淡出。
   */
  protected loadEnrollments({
    quiet = false,
    rows = false,
  }: { quiet?: boolean; rows?: boolean } = {}): void {
    const classId = this.resolvedClassId();
    if (!classId) {
      this.enrollmentsLoading.set(false);
      return;
    }

    if (!quiet) this.enrollmentsLoading.set(true);
    this.enrollmentsService
      // 報名到期不改 status：已經結束的由後端照今天濾掉（#3311），名單才跟班級列表同一批人
      .list({ classId, pageSize: 100, current: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.viewTransition(
            () => {
              this.enrollments.set(
                res.data.filter((e) => e.status !== 'withdrawal' && e.status !== 'void'),
              );
              this.enrollmentsLoading.set(false);
            },
            { rows },
          );
        },
        error: () => this.enrollmentsLoading.set(false),
      });
  }

  protected openActionMenu(event: MouseEvent, enrollment: Enrollment): void {
    this.selectedEnrollment.set(enrollment);
    this.actionMenu().toggle(event);
  }

  protected openBillingDialog(enrollment: Enrollment): void {
    const ref = this.dialogService.open(EnrollmentBillingDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { enrollment },
    });
    ref?.onClose.subscribe((saved) => {
      if (saved) this.loadEnrollments({ rows: true });
    });
  }

  protected openStudentPicker(): void {
    const existingStudentIds = this.enrollments()
      .filter((e) => !['withdrawal', 'void'].includes(e.status))
      .map((e) => e.studentId);

    const currentActiveCount = this.enrolledCount();

    const ref = this.dialogService.open(StudentPickerDialogComponent, {
      header: '加入學生',
      width: 'var(--dlg-w-md)',
      showHeader: false,
      modal: true,
      appendTo: this.overlayContainer || 'body',
      data: {
        existingStudentIds,
        maxStudents: this.cls()?.maxStudents ?? 9999,
        currentActiveCount,
        classId: this.resolvedClassId(),
        className: this.cls()?.name ?? '',
      },
    });

    ref?.onClose
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((res?: { results: { studentId: string; status: string }[] }) => {
        if (!res?.results?.length) return;
        const enrolled = res.results.filter((r) => r.status === 'enrolled').length;
        const alreadyExists = res.results.filter((r) => r.status === 'already_exists').length;
        const errors = res.results.filter((r) => r.status === 'error').length;

        const parts: string[] = [];
        if (enrolled > 0) parts.push(`成功加入 ${enrolled} 人`);
        if (alreadyExists > 0) parts.push(`${alreadyExists} 人已在班（略過）`);
        if (errors > 0) parts.push(`${errors} 人失敗`);

        this.messageService.add({
          severity: errors > 0 ? 'warn' : 'success',
          summary: '加入完成',
          detail: parts.join('，'),
        });
        this.loadEnrollments({ rows: true });
      });
  }

  protected openCopyRoster(): void {
    const cls = this.cls();
    if (!cls) return;

    const ref = this.dialogService.open(CopyRosterDialogComponent, {
      header: '從既有班級複製名單',
      width: 'var(--dlg-w-md)',
      showHeader: false,
      modal: true,
      appendTo: this.overlayContainer || 'body',
      data: { classId: cls.id, campusId: cls.campusId, campusName: cls.campusName },
    });

    ref?.onClose.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((result) => {
      if (result === 'copied') this.loadEnrollments({ rows: true });
    });
  }

  protected openRosterImport(): void {
    const cls = this.cls();
    if (!cls) return;

    const ref = this.dialogService.open(RosterImportDialogComponent, {
      header: 'Excel 匯入名冊',
      width: 'var(--dlg-w-md)',
      showHeader: false,
      modal: true,
      appendTo: this.overlayContainer || 'body',
      data: { classId: cls.id, className: cls.name, endDate: cls.endDate },
    });

    ref?.onClose.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((result) => {
      if (result === 'imported') this.loadEnrollments({ rows: true });
    });
  }

  /**
   * 恢復停權（#3377，擁有者 12-25）：停權不佔名額，恢復時班已滿就先問一聲，由行政決定、不擋死。
   * 人數＝頁上的在籍人數（正式＋待繳費），跟列表與後端的提醒同一個口徑
   */
  private resume(enrollment: Enrollment): void {
    const quota = this.cls()?.maxStudents;
    const taken = this.enrolledCount();
    if (!quota || taken < quota) {
      this.changeStatus(enrollment, 'active');
      return;
    }
    this.openConfirmDialog(
      '班已滿',
      {
        message: `這班已滿 ${taken}／${quota}，仍要恢復「${enrollment.studentName}」？`,
        acceptLabel: '仍要恢復',
        rejectLabel: '取消',
      },
      () => this.changeStatus(enrollment, 'active'),
    );
  }

  protected changeStatus(enrollment: Enrollment, status: EnrollmentStatus, notes?: string): void {
    this.enrollmentsService
      .updateStatus(enrollment.id, status, notes)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.messageService.add({
            severity: 'success',
            summary: '狀態已更新',
            detail: ENROLLMENT_STATUS_LABELS[status],
          });
          this.loadEnrollments({ rows: true });
        },
        error: () => {
          this.messageService.add({
            severity: 'error',
            summary: '更新失敗',
            detail: '請稍後再試',
          });
        },
      });
  }

  /** 停權視窗（#3403）：原因、之後的餐一起處理 */
  private confirmSuspend(enrollment: Enrollment): void {
    this.dialogService
      .open(SuspendDialogComponent, {
        header: '停權',
        width: 'var(--dlg-w-md)',
        showHeader: false,
        modal: true,
        appendTo: this.overlayContainer || 'body',
        data: { enrollment },
      })
      ?.onClose.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((result: SuspendResult | undefined) => {
        if (!result) return;
        this.messageService.add({
          severity: 'success',
          summary: '已停權',
          detail:
            enrollment.studentName +
            (result.mealsCancelled > 0 ? `。取消了 ${result.mealsCancelled} 天的餐` : ''),
        });
        this.loadEnrollments({ rows: true });
      });
  }

  /** 收這筆報名還沒繳清的帳單（#3295）：一張直接開收款框，好幾張先選 */
  private collect(enrollment: Enrollment): void {
    this.invoicesService
      .forStudent(enrollment.studentId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          const open = data.filter(
            (inv) => canCollect(inv) && inv.items.some((i) => i.enrollmentId === enrollment.id),
          );
          if (open.length > 1) this.pickInvoice(open);
          else if (open.length === 1) this.openPayment(open[0]);
          else {
            this.messageService.add({
              severity: 'warn',
              summary: '沒有可以收款的帳單',
              detail: `「${enrollment.studentName}」在這班沒有還沒繳清的帳單，請到「帳單」頁看看`,
            });
          }
        },
        error: () =>
          this.messageService.add({
            severity: 'error',
            summary: '沒有讀到帳單',
            detail: '可能是連線問題，請再按一次收款',
          }),
      });
  }

  private pickInvoice(invoices: readonly Invoice[]): void {
    this.openConfirmDialog(
      '收哪一張',
      {
        message: `這筆報名有 ${invoices.length} 張帳單還沒繳清。`,
        acceptLabel: '下一步',
        rejectLabel: '取消',
        choice: {
          label: '這次收的是',
          options: invoices.map((inv) => ({
            value: inv.id,
            label: invoicePeriodLabel(inv),
            hint: `${inv.invoiceNo ?? '沒有編號'} · 尚欠 ${outstanding(inv).toLocaleString('zh-TW')} 元`,
          })),
        },
      },
      (_notes, id) => this.openPayment(invoices.find((inv) => inv.id === id)!),
    );
  }

  private openPayment(invoice: Invoice): void {
    const ref = this.dialogService.open(PaymentFormDialogComponent, {
      header: '記錄收款',
      width: 'var(--dlg-w-md)',
      showHeader: false,
      modal: true,
      appendTo: this.overlayContainer || 'body',
      data: { invoice, kind: 'payment' },
    });
    ref?.onClose.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((updated) => {
      if (updated) this.loadEnrollments({ rows: true });
    });
  }

  private withdraw(enrollment: Enrollment): void {
    openWithdrawal(
      {
        dialogs: this.dialogService,
        container: this.overlayContainer,
      },
      enrollment,
    )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((message) => {
        this.messageService.add(message);
        this.loadEnrollments({ rows: true });
      });
  }

  /** 先問伺服器能不能移除、會動到哪些帳單，再開確認框（#3280） */
  private confirmRemove(enrollment: Enrollment): void {
    this.enrollmentsService
      .removal(enrollment.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => this.openRemoval(enrollment, data),
        error: () =>
          this.messageService.add({
            severity: 'error',
            summary: '沒有讀到這筆報名的帳單',
            detail: '可能是連線問題，請再按一次移除',
          }),
      });
  }

  private openRemoval(enrollment: Enrollment, removal: EnrollmentRemoval): void {
    if (removal.blocked) {
      const instead =
        this.auth.hasPermission('manage_finance') && withdrawInstead(removal.blocked.code);
      if (instead) {
        this.openConfirmDialog(
          '不能移除',
          { message: instead, acceptLabel: '改辦退班', rejectLabel: '取消' },
          () => this.withdraw(enrollment),
        );
        return;
      }
      this.openConfirmDialog(
        '不能移除',
        { message: removal.blocked.message, acceptLabel: '知道了', rejectVisible: false },
        () => undefined,
      );
      return;
    }
    const mealQuestion = todayMealQuestion(removal.meals);
    this.openConfirmDialog(
      '移除學生',
      {
        // #999：原本寫「此操作不留紀錄」—— 刪除報名在後端會寫 audit_logs（#851），那半句是錯的
        message: removalMessage(enrollment.studentName, removal),
        ...(mealQuestion && {
          choice: {
            label: mealQuestion,
            required: true,
            options: [
              { value: 'cancel', label: '取消這餐', hint: '不送也不收錢' },
              { value: 'keep', label: '照送照收', hint: '餐留著，錢照收' },
            ],
          },
        }),
        acceptLabel: '移除',
        rejectLabel: '取消',
        acceptSeverity: 'danger',
      },
      // 樂觀移除（#1641 5b 第 1 點）：開窗前剛問過能不能移除，這時被擋的情況少見；失敗放回並說明
      (_notes, todayMeal) =>
        this.optimisticRemove(
          this.enrollments,
          (e) => e.id === enrollment.id,
          this.enrollmentsService
            .delete(enrollment.id, todayMeal as TodayMealChoice | undefined)
            .pipe(takeUntilDestroyed(this.destroyRef)),
          {
            next: () => {
              this.messageService.add({
                severity: 'success',
                summary: '已移除',
                detail: `「${enrollment.studentName}」已從班級移除`,
              });
              this.loadEnrollments({ quiet: true, rows: true });
            },
            error: (err: any) => {
              const detail = err.error?.message ?? '請稍後再試';
              this.messageService.add({ severity: 'error', summary: '移除失敗', detail });
            },
          },
        ),
    );
  }

  private openConfirmDialog(
    header: string,
    data: ConfirmDialogData,
    onAccept: (notes?: string, choice?: string) => void,
  ): void {
    const ref = this.dialogService.open(ConfirmDialogComponent, {
      header,
      width: 'var(--dlg-w-md)',
      showHeader: false,
      modal: true,
      appendTo: this.overlayContainer || 'body',
      data,
    });
    ref?.onClose.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((result) => {
      if (!result) return;
      if (typeof result === 'object') onAccept(result.notes, result.choice);
      else onAccept();
    });
  }

  protected getStatusSeverity(
    status: EnrollmentStatus,
  ): 'success' | 'warn' | 'secondary' | 'danger' {
    if (status === 'active') return 'success';
    if (status === 'pending_payment') return 'warn';
    if (status === 'suspended') return 'secondary';
    return 'danger';
  }

  protected getGradeLabel(grade: string): string {
    return GRADE_LEVEL_LABELS[grade as keyof typeof GRADE_LEVEL_LABELS] ?? grade;
  }

  private readonly today = inject(SystemClockService).todayTaipei;
  /** 色面「N 個上課時段」算今天有效的（#1100 #22：舊段與新段前後接續，不能兩個都算） */
  protected readonly activeScheduleCount = computed(
    () =>
      (this.cls()?.schedules ?? []).filter(
        (s) =>
          s.effectiveFrom <= this.today() &&
          (s.effectiveTo === null || s.effectiveTo >= this.today()),
      ).length,
  );
  /** 時段列標區間；已結束的段整列淡掉 */
  protected scheduleRange(s: Schedule): string {
    return effectiveRangeLabel(s.effectiveFrom, s.effectiveTo, this.today());
  }
  protected isScheduleEnded(s: Schedule): boolean {
    return s.effectiveTo !== null && s.effectiveTo < this.today();
  }

  protected getWeekdayLabel(weekday: number): string {
    return ['', '週一', '週二', '週三', '週四', '週五', '週六', '週日'][weekday] ?? '';
  }

  protected navigateToStudent(studentId: string): void {
    this.router.navigate(['/admin/students', studentId]);
  }
}
