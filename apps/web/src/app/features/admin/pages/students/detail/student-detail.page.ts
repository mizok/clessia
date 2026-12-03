import { ReloadVeilComponent } from '@shared/components/reload-veil/reload-veil.component';
import { injectViewTransition } from '@shared/utils/view-transition.util';
import { Component, OnInit, inject, signal, computed, DestroyRef, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { RouterLink } from '@angular/router';
import { dialogStepsActive } from '@shared/components/dialog-steps/dialog-steps.component';
import { ButtonModule } from 'primeng/button';
import { SkeletonModule } from 'primeng/skeleton';
import { DialogService } from 'primeng/dynamicdialog';

import {
  StudentsService,
  StudentDetail,
  GradeLevel,
  GRADE_LEVEL_LABELS,
  type StudentAttendanceDays,
} from '@core/students.service';
import { ScoresService, type StudentSummary, type SubjectAverage } from '@core/scores.service';
import { LeaveService, type LeaveRequest } from '@core/leave.service';
import { SystemClockService } from '@core/system-clock.service';
import type { MenuItem } from 'primeng/api';
import {
  EnrollmentsService,
  Enrollment,
  ENROLLMENT_STATUS_LABELS,
  ScheduleConflictWarning,
  type EnrollmentStatus,
} from '@core/enrollments.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { AuthService } from '@core/auth.service';
import { CheckinCardsService, type StudentCheckinCard } from '@core/checkin-cards.service';
import { OrgSettingsService } from '@core/org-settings.service';
import {
  ConfirmDialogComponent,
  type ConfirmDialogData,
} from '@shared/components/confirm-dialog/confirm-dialog.component';
import { firstValueFrom } from 'rxjs';
import { printCheckinCards } from '../checkin-cards';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { StudentBillingChapterComponent } from './student-billing-chapter/student-billing-chapter.component';
import { StudentFoldComponent } from './student-fold/student-fold.component';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import {
  PageActionsComponent,
  type PageAction,
} from '@shared/components/page-actions/page-actions.component';
import {
  LEAVE_DIALOG_CONTENT_STYLE,
  LeaveFormDialogComponent,
} from '@shared/components/leave-form-dialog/leave-form-dialog.component';
import {
  ATTENDANCE_CELL_LABELS,
  ATTENDANCE_STATE_LABELS,
  absentLine,
  absentTitle,
  attendanceMonths,
  attendanceRange,
  buildLog,
  classesLabel,
  dateWithWeekday,
  examUnitText,
  hhmm,
  scoreSummaryText,
  shortDate,
  situationLine,
  subjectScoreText,
} from './student-detail.util';
import { ClassPickerDialogComponent } from '@shared/components/class-picker-dialog/class-picker-dialog.component';
import {
  InlineNoticeComponent,
  type InlineNoticeSeverity,
} from '@shared/components/inline-notice/inline-notice.component';
import { StudentFormDialogComponent } from '../student-form-dialog.component';
import type { Class } from '@core/classes.service';
import { DataChipComponent } from '@shared/components/status/data-chip/data-chip.component';
import {
  StatusDotComponent,
  type StatusTone,
} from '@shared/components/status/status-dot/status-dot.component';
import { personHue } from '@shared/utils/person-hue.util';
import { EnrollmentBillingDialogComponent } from '../../courses/class-detail/enrollment-billing-dialog/enrollment-billing-dialog.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';

interface InlineNoticeState {
  readonly severity: InlineNoticeSeverity;
  readonly summary: string;
  readonly detail: string;
}

interface ConflictPrompt {
  readonly cls: Class;
  readonly warnings: readonly ScheduleConflictWarning[];
}

@Component({
  selector: 'app-student-detail',
  standalone: true,
  imports: [
    LoadFailedComponent,
    SkeletonComponent,
    ReloadVeilComponent,
    StatusDotComponent,
    DataChipComponent,
    CommonModule,
    RouterLink,
    ButtonModule,
    SkeletonModule,
    EmptyStateComponent,
    PageOpenComponent,
    InlineNoticeComponent,
    StudentBillingChapterComponent,
    StudentFoldComponent,
    PopupMenuComponent,
    PageActionsComponent,
  ],
  providers: [DialogService],
  templateUrl: './student-detail.page.html',
})
export class StudentDetailPage implements OnInit {
  private readonly studentsService = inject(StudentsService);
  private readonly enrollmentsService = inject(EnrollmentsService);
  private readonly dialogService = inject(DialogService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  private readonly viewTransition = injectViewTransition();
  private readonly scoresService = inject(ScoresService);
  private readonly leaveService = inject(LeaveService);
  private readonly clock = inject(SystemClockService);
  private readonly checkinCards = inject(CheckinCardsService);
  private readonly orgSettings = inject(OrgSettingsService);
  /** 補發、作廢到班卡＝發放／收回身分憑證（#1100 #42，計畫席 10-28） */
  private readonly auth = inject(AuthService);
  protected readonly canManageCards = this.auth.hasPermission('manage_students');
  /** 到班卡現況（計畫席 10-28：櫃台補發前要看得到）。API 只給後 4 碼，完整碼只在印卡時出現 */
  protected readonly canSeeCard =
    this.canManageCards || this.auth.hasPermission('basic_operations');
  protected readonly card = signal<StudentCheckinCard | 'failed' | null>(null);
  protected readonly cardActive = computed(() => {
    const c = this.card();
    return typeof c === 'object' && !!c?.active;
  });
  protected readonly cardText = computed(() => {
    const c = this.card();
    if (c === null) return '載入中';
    if (c === 'failed') return '讀不到到班卡資料';
    if (c.active) {
      return `末四碼 ${c.active.last4} · ${c.active.issuedAt.slice(0, 10).replaceAll('-', '/')} 發卡`;
    }
    // 印過新卡、現在沒有有效卡＝被作廢了；從沒印過＝尚未發卡（舊版卡已停用，#2053）
    return c.hasAnyCard ? '已作廢，尚未補發' : '尚未發卡';
  });

  /** 帳單章持有帳單與待收金額；工具列的「收款」與紀錄時間軸讀它，不重打 API */
  protected readonly billing = viewChild(StudentBillingChapterComponent);

  protected get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  readonly student = signal<StudentDetail | null>(null);

  protected readonly studentsLink = RoutesCatalog.ADMIN_STUDENTS.absolutePath;

  /** 色面上那一行聯絡人：標了主要聯絡人的那位，沒標就第一位 */
  protected readonly primaryParent = computed(() => {
    const parents = this.student()?.parents ?? [];
    return parents.find((p) => p.isPrimary) ?? parents[0] ?? null;
  });

  protected readonly ATTENDANCE_CELL_LABELS = ATTENDANCE_CELL_LABELS;
  protected readonly attendance = signal<StudentAttendanceDays | null>(null);
  protected readonly attendanceFailed = signal(false);
  protected readonly subjects = signal<SubjectAverage[]>([]);
  /** 最近一場有分數的校內考（hero 的「最近一次考試」與成績摘要列）；沒有 → null */
  protected readonly latestExam = signal<StudentSummary['latestAcademy']>(null);
  protected readonly examUnitText = examUnitText;
  protected readonly leaves = signal<LeaveRequest[]>([]);
  /** 紀錄時間軸要「報名過的所有班」，不只在學中的 */
  private readonly allEnrollments = signal<Enrollment[]>([]);
  private readonly today = this.clock.todayTaipei;

  protected readonly situation = computed(() => situationLine(this.attendance()));
  protected readonly absentSummary = computed(() => {
    const att = this.attendance();
    return att ? absentLine(att, this.today()) : '';
  });
  protected readonly absentTitleText = computed(() => {
    const att = this.attendance();
    return att ? absentTitle(att, this.today()) : null;
  });
  protected readonly outstandingTotal = computed(() => this.billing()?.totalOutstanding() ?? 0);

  protected readonly subLine = computed(() => {
    const s = this.student();
    if (!s) return '';
    // A6 副行只留年級、學校（簡稱優先）、班級（多班寫「班A 等 N 班」）
    const parts = [
      this.getGradeLabel(s.grade),
      s.school?.shortName ?? s.school?.name ?? '學校未填寫',
      classesLabel(this.enrollments().map((e) => e.className)),
    ].filter(Boolean);
    if (!s.isActive) parts.push('已停用');
    return parts.join(' · ');
  });

  /** 有待收款：次要「登記請假」＋主要「收款 NT$ N」；沒有待收：「登記請假」自己當主要 */
  protected readonly leaveAction: PageAction = { label: '登記請假', icon: 'pi pi-calendar-minus' };
  protected readonly primaryAction = computed<PageAction>(() =>
    this.outstandingTotal() > 0
      ? { label: `收款 NT$ ${this.outstandingTotal().toLocaleString('en-US')}` }
      : this.leaveAction,
  );
  protected readonly secondaryAction = computed<PageAction | null>(() =>
    this.outstandingTotal() > 0 ? this.leaveAction : null,
  );

  protected readonly menuItems = computed<MenuItem[]>(() => [
    { label: '編輯資料', icon: 'pi pi-pencil', command: () => this.openEditDialog() },
    ...(this.student()?.isActive
      ? [{ label: '報名新班', icon: 'pi pi-plus', command: () => this.openClassPicker() }]
      : []),
    ...(this.canManageCards
      ? [
          { separator: true },
          { label: '補發到班卡', icon: 'pi pi-qrcode', command: () => this.reissueCard() },
          { label: '作廢到班卡', icon: 'pi pi-ban', command: () => this.revokeCard() },
        ]
      : []),
  ]);

  protected readonly scoreMeta = computed(() =>
    scoreSummaryText(this.subjects(), this.latestExam()),
  );
  protected subjectScoreText = subjectScoreText;

  protected readonly logEntries = computed(() =>
    buildLog({
      today: this.today(),
      createdAt: this.student()?.createdAt ?? '1970-01-01T00:00:00Z',
      enrollments: this.allEnrollments().map((e) => ({
        createdAt: e.createdAt,
        className: e.className,
        statusLabel: ENROLLMENT_STATUS_LABELS[e.status],
      })),
      attendance: this.attendance(),
      invoices: this.billing()?.invoices() ?? [],
      leaves: this.leaves(),
    }),
  );

  protected parentMeta = computed(() => {
    const parents = this.student()?.parents ?? [];
    const p = parents.find((x) => x.isPrimary) ?? parents[0];
    if (!p) return '尚未關聯家長';
    const base = p.relation ? `${p.name}（${p.relation}）` : p.name;
    return parents.length > 1 ? `${base} 等 ${parents.length} 位` : base;
  });
  protected basicMeta = computed(() => {
    const s = this.student();
    if (!s) return '';
    return [this.getGradeLabel(s.grade), s.birthday?.replaceAll('-', '/')]
      .filter(Boolean)
      .join(' · ');
  });

  /** 一列課的「週六 15:00–16:30 · 簡志明 老師」 */
  protected scheduleText(e: Enrollment): string {
    const slots = e.classSchedule
      .map((t) => `週${this.weekdayLabel(t.weekday)} ${hhmm(t.startTime)}–${hhmm(t.endTime)}`)
      .join('、');
    return [slots, e.teacherName ? `${e.teacherName} 老師` : ''].filter(Boolean).join(' · ');
  }
  protected cellTitle(d: StudentAttendanceDays['days'][number]): string {
    return `${dateWithWeekday(d.date)} ${ATTENDANCE_STATE_LABELS[d.state]}`;
  }
  protected readonly cellLabels = ATTENDANCE_CELL_LABELS;
  /** 到 黑格白字／沒到 紅框紅字／請假 細框／停課 虛線／未來 灰格（沒到、停課仍靠字不靠色） */
  protected readonly cellClass = {
    came: 'bg-zinc-900 text-white',
    absent: 'bg-white text-error-700 shadow-[inset_0_0_0_1.5px_var(--error-600)]',
    on_leave: 'bg-white text-zinc-700 shadow-[inset_0_0_0_1px_var(--zinc-400)]',
    cancelled: 'border-[1.5px] border-dashed border-zinc-300 text-zinc-600',
    future: 'bg-zinc-100 font-medium text-zinc-700',
  } as const;
  protected readonly attendanceMonths = computed(() =>
    attendanceMonths(this.attendance()?.days ?? [], this.today()),
  );
  /** 使用者點開的舊月份；不記住（重整回預設，計畫席 12-03） */
  protected readonly openMonths = signal<ReadonlySet<string>>(new Set());
  protected toggleMonth(key: string): void {
    const next = new Set(this.openMonths());
    if (!next.delete(key)) next.add(key);
    this.openMonths.set(next);
  }
  protected shortDate(date: string): string {
    return shortDate(date, this.today());
  }
  protected readonly dateWithWeekday = dateWithWeekday;
  readonly loading = signal(true);
  protected readonly enrollments = signal<Enrollment[]>([]);
  /**
   * 初始是 true：`app-reload-veil` 把「第一次 loading 變 false」當成載入過一次，
   * 初始若是 false，第一次進頁就會跳過骨架、直接顯示空的「載入中」（#1641 5b）
   */
  protected readonly enrollmentsLoading = signal(true);
  protected readonly notice = signal<InlineNoticeState | null>(null);
  protected readonly conflictPrompt = signal<ConflictPrompt | null>(null);
  protected readonly enrollingClassId = signal<string | null>(null);
  protected readonly ENROLLMENT_STATUS_LABELS = ENROLLMENT_STATUS_LABELS;

  ngOnInit(): void {
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      const id = params.get('id');
      if (!id) {
        this.student.set(null);
        this.enrollments.set([]);
        this.allEnrollments.set([]);
        this.loading.set(false);
        this.enrollmentsLoading.set(false);
        return;
      }

      this.loadStudent(id);
      this.loadCard(id);
      this.loadEnrollments(id);
      this.loadSubjects(id);
      this.loadLeaves(id);
    });
  }

  protected getGradeLabel(grade: GradeLevel): string {
    return GRADE_LEVEL_LABELS[grade] ?? grade;
  }

  /** 見 `personHue` —— 契約是「同一個人到哪一頁都同色」，所以只能有一份實作 */
  protected getPersonHue(id: string): number {
    return personHue(id);
  }

  protected getGenderLabel(gender: string | null): string {
    if (!gender) return '未填寫';
    const map: Record<string, string> = {
      male: '男',
      female: '女',
      prefer_not_to_say: '不提供',
    };
    return map[gender] ?? gender;
  }

  protected goBack(): void {
    this.router.navigate([RoutesCatalog.ADMIN_STUDENTS.absolutePath]);
  }

  protected openEditDialog(): void {
    const s = this.student();
    if (!s) return;
    // 手機整頁（#2396 L4）：「已更新」改由頁面發 toast（回來時本頁重建，頁內 notice 會消失）
    if (dialogStepsActive()) {
      void this.router.navigate(['/admin/students', s.id, 'edit']);
      return;
    }
    const ref = this.dialogService.open(StudentFormDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { student: s },
    });
    if (ref) {
      ref.onClose.subscribe((updated) => {
        if (updated) {
          const id = this.route.snapshot.paramMap.get('id');
          if (id) this.loadStudent(id);
          this.notice.set({
            severity: 'success',
            summary: '更新成功',
            detail: `「${updated.name}」已更新`,
          });
        }
      });
    }
  }

  private loadCard(id: string): void {
    if (!this.canSeeCard) return;
    this.card.set(null);
    this.checkinCards.get(id).subscribe({
      next: (c) => this.card.set(c),
      error: () => this.card.set('failed'),
    });
  }

  /** 填理由的確認框；按下確定才呼叫 `onAccept(理由)` —— 在那個點擊的同一個 tick（補發要開列印視窗） */
  private askCardReason(header: string, message: string, onAccept: (reason: string) => void): void {
    const ref = this.dialogService.open(ConfirmDialogComponent, {
      header,
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: {
        message,
        acceptLabel: header,
        acceptSeverity: 'danger',
        requireNotes: true,
        notesPlaceholder: '理由（例如：遺失、卡片損壞、退班）',
      } satisfies ConfirmDialogData,
    });
    ref?.onClose.subscribe((result?: { notes: string } | false) => {
      if (result) onAccept(result.notes);
    });
  }

  /** 補發：舊卡立即作廢＋開新卡，接著直接印新卡 */
  protected reissueCard(): void {
    const s = this.student();
    if (!s) return;
    if (this.orgSettings.status() === 'unloaded') this.orgSettings.load();
    this.askCardReason('補發到班卡', `「${s.name}」的舊卡會立即失效，並印一張新卡。`, (reason) => {
      const load = async () => {
        const card = await firstValueFrom(this.checkinCards.reissue(s.id, reason));
        return [{ name: card.studentName, code: card.code }];
      };
      printCheckinCards(load, this.orgSettings.settings()?.name ?? '').then(
        (opened) => {
          if (opened) this.loadCard(s.id);
          this.notice.set(
            opened
              ? { severity: 'success', summary: '已補發', detail: '舊卡已失效，新卡已送去列印' }
              : {
                  severity: 'warning',
                  summary: '無法開啟列印視窗',
                  detail: '瀏覽器擋掉了彈出視窗，卡還沒補發。請允許本站的彈出視窗後再試',
                },
          );
        },
        () => this.notice.set({ severity: 'error', summary: '補發失敗', detail: '請稍後再試' }),
      );
    });
  }

  /** 只作廢、不補發（遺失但不再上課、退班） */
  protected revokeCard(): void {
    const s = this.student();
    if (!s) return;
    this.askCardReason('作廢到班卡', `「${s.name}」的到班卡會立即失效，不補發新卡。`, (reason) =>
      this.checkinCards.revoke(s.id, reason).subscribe({
        next: () => {
          this.loadCard(s.id);
          this.notice.set({ severity: 'success', summary: '已作廢', detail: '這張卡不能再打卡了' });
        },
        error: (err: { status?: number }) =>
          this.notice.set(
            err.status === 409
              ? {
                  severity: 'info',
                  summary: '沒有可作廢的卡',
                  detail: '這位學生目前沒有有效的到班卡',
                }
              : { severity: 'error', summary: '作廢失敗', detail: '請稍後再試' },
          ),
      }),
    );
  }

  private loadStudent(id: string): void {
    this.loading.set(true);
    this.studentsService.get(id).subscribe({
      next: (res) => {
        this.student.set(res.data);
        this.loading.set(false);
      },
      error: (err) => {
        console.error('Failed to load student', err);
        this.notice.set({
          severity: 'error',
          summary: '載入失敗',
          detail: '無法載入學生資料',
        });
        this.loading.set(false);
      },
    });
  }

  protected navigateToClass(courseId: string, classId: string): void {
    this.router.navigate(['/admin/courses', courseId, 'classes', classId]);
  }

  protected openClassPicker(): void {
    const s = this.student();
    if (!s) return;
    const existingClassIds = this.enrollments().map((e) => e.classId);
    const ref = this.dialogService.open(ClassPickerDialogComponent, {
      header: '選擇班級',
      width: '520px',
      modal: true,
      showHeader: false, // 標題由共用殼讀 header 畫（#2290）
      appendTo: this.overlayContainer || 'body',
      data: { existingClassIds, studentGrade: s.grade },
    });
    ref?.onClose.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((cls: Class | undefined) => {
      if (cls) this.addToClass(cls);
    });
  }

  /**
   * **「沒有計費模式」才是問題，「還沒開帳」不是。**（#638 裁定，billing-api 堅持）
   *
   * `enrollment-rules` 6.2 明寫管理員「決定是否立即開帳」—— **不開帳是合法的**。
   * 所以這裡只看 `billingMode === null`，**不看有沒有帳單**。
   *
   * 條件抓寬的代價很具體：行政每建一筆正常的延後開帳報名都會看到警告，
   * 而**每天早上紅一次的東西，一週內就會被學會忽略** —— 那時真正該看的那筆
   * 也一起被忽略了。
   *
   * **`session_pack` 不要標成異常**：它永遠不進月結 run（買包時才開帳），
   * 看起來很像「不會被收錢」，**但它是有模式的**。
   * 用 `billingMode === null` 這個條件天然排除它 —— 寫在這裡是因為
   * 下一個人很可能想「補一個 session_pack 的特判」，而那會是錯的。
   */
  protected needsBillingSetup(enrollment: Enrollment): boolean {
    return enrollment.billingMode === null;
  }

  /** 補設定計費 —— 重用班級頁那支對話框，它吃 `{ enrollment }` */
  protected openBillingSetup(event: Event, enrollment: Enrollment): void {
    // 整列是 role="button"（點了會導到班級），這顆在它裡面，要擋住冒泡
    event.stopPropagation();
    const ref = this.dialogService.open(EnrollmentBillingDialogComponent, {
      header: '計費設定',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { enrollment },
    });
    // **對話框關閉時回的是更新後的 `Enrollment`，不是字串** —— 取消時回
    // `undefined`。所以判斷「有沒有存」看的是有沒有值，不是比對某個字面值
    // （我一開始寫成 `=== 'saved'`，開檔看了才發現契約不是那樣）。
    ref?.onClose
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((updated: Enrollment | undefined) => {
        if (!updated) return;
        const id = this.route.snapshot.paramMap.get('id');
        if (id) this.loadEnrollments(id, { rows: true });
      });
  }

  protected dismissNotice(): void {
    this.notice.set(null);
  }

  protected confirmConflictEnroll(): void {
    const prompt = this.conflictPrompt();
    if (!prompt) {
      return;
    }

    this.addToClass(prompt.cls, true);
  }

  protected cancelConflictPrompt(): void {
    this.enrollingClassId.set(null);
    this.conflictPrompt.set(null);
  }

  protected weekdayLabel(weekday: number): string {
    return ['一', '二', '三', '四', '五', '六', '日'][weekday - 1] ?? `${weekday}`;
  }

  private addToClass(cls: Class, force = false): void {
    const s = this.student();
    if (!s) return;
    this.enrollingClassId.set(cls.id);
    this.enrollmentsService
      .create({ classId: cls.id, studentId: s.id, skipConflictCheck: force })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.enrollingClassId.set(null);
          this.conflictPrompt.set(null);
          // **這條入口不問計費**（班級頁那條會問）—— 所以「沒有計費設定」是它的
          // 常態結果，不是意外。用 `info` 不用 `warn`：**每次都出現的東西花不起
          // 警示色**，否則行政一週內就學會略過它。真正要人動手的訊號放在下面
          // 那一列的「未設定計費」標記上（那個只在真的缺模式時出現）。
          this.notice.set({
            severity: 'info',
            summary: '已加入班級',
            detail: `「${s.name}」已加入「${cls.name}」。這筆還沒有計費設定 —— 在下方該筆報名上點「設定計費」補上，否則不會產生帳單。`,
          });
          const id = this.route.snapshot.paramMap.get('id');
          if (id) this.loadEnrollments(id, { rows: true });
        },
        error: (err) => {
          this.enrollingClassId.set(null);
          const code = err?.error?.code;
          const warnings = err?.error?.warnings as ScheduleConflictWarning[] | undefined;

          if (code === 'SCHEDULE_CONFLICT' && warnings?.length) {
            this.conflictPrompt.set({ cls, warnings });
            this.notice.set(null);
            return;
          }

          this.conflictPrompt.set(null);

          if (code === 'OVER_QUOTA') {
            this.notice.set({
              severity: 'error',
              summary: '班級人數已達上限',
              detail: '無法將學生加入班級，請調整人數上限或改選其他班級',
            });
            return;
          }

          if (code === 'ALREADY_ENROLLED') {
            this.notice.set({
              severity: 'warning',
              summary: '已經在此班',
              detail: `「${s.name}」已經是「${cls.name}」的成員`,
            });
            return;
          }

          this.notice.set({
            severity: 'error',
            summary: '加入失敗',
            detail: '無法將學生加入班級，請稍後再試',
          });
        },
      });
  }

  /** `rows`：加入班級／改報名／請假造成的重抓，那一列淡入、淡出或就地更新（#1641 5b） */
  private loadEnrollments(studentId: string, { rows = false }: { rows?: boolean } = {}): void {
    this.enrollmentsLoading.set(true);
    this.enrollmentsService
      .list({ studentId, pageSize: 50 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const current = res.data.filter((e) => ['active', 'pending_payment'].includes(e.status));
          this.viewTransition(
            () => {
              this.allEnrollments.set(res.data);
              this.enrollments.set(current);
              this.enrollmentsLoading.set(false);
            },
            { rows },
          );
          this.loadAttendance(
            studentId,
            current.map((e) => e.effectiveFrom),
          );
        },
        error: () => this.enrollmentsLoading.set(false),
      });
  }
  private lastAttendanceArgs: [string, readonly string[]] | null = null;

  /** 到班資料讀失敗時，只重打這一支（C-29） */
  protected retryAttendance(): void {
    if (this.lastAttendanceArgs) this.loadAttendance(...this.lastAttendanceArgs);
  }

  /** 到班格：區間見 `attendanceRange`。沒有報名就不打，章顯示「還沒有他的課」 */
  private loadAttendance(studentId: string, effectiveFroms: readonly string[]): void {
    this.lastAttendanceArgs = [studentId, effectiveFroms];
    const range = attendanceRange(effectiveFroms, this.today());
    this.attendanceFailed.set(false);
    if (!range) {
      this.attendance.set(null);
      return;
    }
    this.studentsService
      .attendanceDays(studentId, range.from, range.to)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.attendance.set(res),
        error: () => {
          this.attendance.set(null);
          this.attendanceFailed.set(true);
        },
      });
  }

  private loadSubjects(studentId: string): void {
    this.scoresService
      .getStudentSummary(studentId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.subjects.set(res.data.subjects);
          this.latestExam.set(res.data.latestAcademy);
        },
        error: () => {
          this.subjects.set([]);
          this.latestExam.set(null);
        },
      });
  }

  private loadLeaves(studentId: string): void {
    this.leaveService
      .list({ studentId, pageSize: 50 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.leaves.set(res.data),
        error: () => this.leaves.set([]),
      });
  }

  /** 登記請假：開既有的請假對話框、預帶這位學生；存完重抓到班格與請假紀錄 */
  protected openLeaveDialog(): void {
    const s = this.student();
    if (!s) return;
    const ref = this.dialogService.open(LeaveFormDialogComponent, {
      header: '登記請假',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false, // 標題由請假表單裡的共用殼畫（#2290）
      appendTo: this.overlayContainer || 'body',
      data: { student: { id: s.id, name: s.name }, pickSessions: true },
      contentStyle: LEAVE_DIALOG_CONTENT_STYLE,
    });
    ref?.onClose
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((leave: LeaveRequest | null) => {
        if (!leave) return;
        this.notice.set({
          severity: 'success',
          summary: '已登記請假',
          detail: `${s.name} 的請假已送出`,
        });
        this.loadLeaves(s.id);
        this.loadEnrollments(s.id, { rows: true });
      });
  }

  protected collect(): void {
    this.billing()?.collect();
  }

  protected onPrimary(): void {
    if (this.outstandingTotal() > 0) this.collect();
    else this.openLeaveDialog();
  }

  /**
   * 在學 = 還在用；退班 / 作廢 = 不在等任何事了；待繳費 / 暫停 = 還在等某件事發生。
   *
   * **待繳費沒有 overdue**：這一頁拿不到帳單的 `due_date`，而「逾期」的定義是
   * 過了 due_date 未繳清（billing-rules 規則 7）。沒有那個日期就沒有依據判逾期 ——
   * 金流頁才是講欠繳的地方。
   */
  protected enrollmentTone(status: EnrollmentStatus): StatusTone {
    if (status === 'active') return 'done';
    if (status === 'withdrawal' || status === 'void') return 'inactive';
    return 'pending';
  }
}
