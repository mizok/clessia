import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { DialogStepsComponent } from '@shared/components/dialog-steps/dialog-steps.component';
import { Component, OnInit, inject, signal, computed, DestroyRef, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Subject, debounceTime, distinctUntilChanged } from 'rxjs';
import { ButtonModule } from 'primeng/button';
import { InputTextModule } from 'primeng/inputtext';
import { SelectModule } from 'primeng/select';
import { SkeletonModule } from 'primeng/skeleton';
import { IconFieldModule } from 'primeng/iconfield';
import { InputIconModule } from 'primeng/inputicon';
import { DynamicDialogRef, DynamicDialogConfig } from 'primeng/dynamicdialog';
import {
  StudentsService,
  Student,
  GradeLevel,
  GRADE_LEVELS,
  GRADE_LEVEL_LABELS,
} from '@core/students.service';
import {
  EnrollmentsService,
  type BatchCreateResult,
  type BatchPlan,
  type ScheduleConflictWarning,
} from '@core/enrollments.service';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { personHue } from '@shared/utils/person-hue.util';
import { SystemClockService } from '@core/system-clock.service';
import { BatchPlanFieldsComponent } from '../../../enrollments/batch-plan-fields/batch-plan-fields.component';
import { batchInvoicedText } from '../../../enrollments/fee-template-options.util';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';

@Component({
  selector: 'app-student-picker-dialog',
  standalone: true,
  imports: [
    EmptyStateComponent,
    DialogFrameComponent,
    DialogStepsComponent,
    FormsModule,
    ButtonModule,
    InputTextModule,
    SelectModule,
    SkeletonModule,
    IconFieldModule,
    InputIconModule,
    InlineNoticeComponent,
    BatchPlanFieldsComponent,
  ],
  templateUrl: './student-picker-dialog.component.html',
})
export class StudentPickerDialogComponent implements OnInit {
  private readonly studentsService = inject(StudentsService);
  private readonly enrollmentsService = inject(EnrollmentsService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly config = inject(DynamicDialogConfig);
  private readonly destroyRef = inject(DestroyRef);
  private readonly searchSubject = new Subject<string>();

  protected readonly loading = signal(true);
  protected readonly confirming = signal(false);
  protected readonly confirmError = signal<string | null>(null);
  protected readonly conflictWarnings = signal<readonly ScheduleConflictWarning[]>([]);
  protected readonly students = signal<Student[]>([]);
  protected readonly total = signal(0);
  protected readonly currentPage = signal(1);
  // **刻意不用 LIST_PAGE_SIZE。** 這是對話框裡的挑選器，清單區被 max-height 綁在
  // 340–380px（約 7–8 列），受限的是強制高度不是視窗高度 —— 跟整頁列表是不同的情境。
  protected readonly PAGE_SIZE = 8;

  protected readonly searchQuery = signal('');

  // ── 計費：一律開單（擁有者 12-07 ②）──────────────────────────────────────
  // 整批一個方案（照方案價或整批不收費，#3592），同一個交易每人開第一張。
  protected readonly today = inject(SystemClockService).todayTaipei();
  protected readonly plan = signal<BatchPlan | null>(null);
  protected readonly invoicedText = batchInvoicedText;
  private readonly planFields = viewChild(BatchPlanFieldsComponent);
  protected readonly planMissing = computed(() => this.planFields()?.missing() ?? null);

  /** 這批真的加進去的人（已存在與失敗的不算） */
  protected readonly enrolledTargets = computed(() =>
    (this.enrolledResult()?.results ?? [])
      .filter((r) => r.status === 'enrolled' && r.enrollmentId)
      .map((r) => ({ studentId: r.studentId, enrollmentId: r.enrollmentId! })),
  );

  /** 開出去的帳單合計（每人第一張） */
  protected readonly invoicedTotal = computed(() =>
    (this.enrolledResult()?.results ?? []).reduce((sum, r) => sum + (r.invoice?.amount ?? 0), 0),
  );

  protected readonly alreadyExistsCount = computed(
    () =>
      (this.enrolledResult()?.results ?? []).filter((r) => r.status === 'already_exists').length,
  );

  protected readonly enrollErrorCount = computed(
    () => (this.enrolledResult()?.results ?? []).filter((r) => r.status === 'error').length,
  );

  private readonly enrolledResult = signal<BatchCreateResult | null>(null);
  protected selectedGrade: GradeLevel | null = null;
  protected selectedGender: string | null = null;

  // 兩步 wizard 狀態
  /**
   * `result` 這一步是 B3 第二片加的。原本批次送出就直接關閉，只留一個 toast 摘要
   * （「成功加入 30 人」）—— **誰已經在班上、誰失敗了，一個字都看不到**。
   *
   * 停在結果頁：逐筆結果（含每人開了多少的帳單）看得見。
   */
  protected readonly step = signal<'selecting' | 'reviewing' | 'result'>('selecting');
  /** 步驟標示（#2396 dialog-frame.md「操作量分級」L3）：手機內容區第一行 */
  protected readonly stepNo = computed(() =>
    this.step() === 'selecting' ? 1 : this.step() === 'reviewing' ? 2 : 3,
  );
  protected readonly stepLabel = computed(
    () => ({ selecting: '選學生', reviewing: '確認與計費', result: '完成' })[this.step()],
  );

  // 多選狀態：選中的 studentId set
  protected readonly selectedIds = signal<Set<string>>(new Set());

  // 從 class-detail 傳入的 config
  private readonly existingStudentIds = new Set<string>(this.config.data?.existingStudentIds ?? []);
  private readonly maxStudents: number = this.config.data?.maxStudents ?? 9999;
  private readonly currentActiveCount: number = this.config.data?.currentActiveCount ?? 0;
  protected readonly classId: string = this.config.data?.classId ?? '';
  /** 副標的班名（A6 class.html「加入學生」：`{班名} · …`） */
  protected readonly className: string = this.config.data?.className ?? '';
  protected readonly remainingSlots = this.maxStudents - this.currentActiveCount;

  protected readonly gradeOptions = [
    { label: '全部年級', value: null },
    ...GRADE_LEVELS.map((g) => ({ label: GRADE_LEVEL_LABELS[g], value: g })),
  ];
  protected readonly gradeLabelMap = GRADE_LEVEL_LABELS;
  protected readonly genderOptions = [
    { label: '全部性別', value: null },
    { label: '男', value: 'male' },
    { label: '女', value: 'female' },
    { label: '不提供', value: 'prefer_not_to_say' },
  ];
  // 過濾掉已在班的學生
  protected readonly filteredStudents = computed(() =>
    this.students().filter((s) => !this.existingStudentIds.has(s.id)),
  );

  // 選中的人數
  protected readonly selectedCount = computed(() => this.selectedIds().size);
  protected readonly selectedStudentIds = computed(() => [...this.selectedIds()]);

  // 選中的 Student 物件清單（Step 2 預覽用）
  protected readonly selectedStudents = computed(() =>
    this.students().filter((s) => this.selectedIds().has(s.id)),
  );
  protected readonly studentNameMap = computed(
    () => new Map(this.students().map((student) => [student.id, student.name])),
  );

  // 超額檢查（Step 2 用）
  protected readonly overQuotaCount = computed(() =>
    Math.max(0, this.selectedCount() - this.remainingSlots),
  );

  ngOnInit(): void {
    this.searchSubject
      .pipe(debounceTime(300), distinctUntilChanged(), takeUntilDestroyed(this.destroyRef))
      .subscribe((value) => {
        this.searchQuery.set(value);
        this.currentPage.set(1);
        this.load();
      });
    this.load();
  }

  protected load(): void {
    this.loading.set(true);
    this.studentsService
      .list({
        search: this.searchQuery() || undefined,
        grade: this.selectedGrade ?? undefined,
        isActive: true,
        page: this.currentPage(),
        pageSize: this.PAGE_SIZE,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.students.set(res.data);
          this.total.set(res.meta.total);
          this.loading.set(false);
        },
        error: () => this.loading.set(false),
      });
  }

  protected onSearchChange(value: string): void {
    this.searchSubject.next(value);
  }

  protected onFilterChange(): void {
    this.currentPage.set(1);
    this.load();
  }

  protected toggleSelection(student: Student): void {
    const ids = new Set(this.selectedIds());
    if (ids.has(student.id)) {
      ids.delete(student.id);
    } else {
      ids.add(student.id);
    }
    this.selectedIds.set(ids);
  }

  protected isSelected(studentId: string): boolean {
    return this.selectedIds().has(studentId);
  }

  protected goToReview(): void {
    this.step.set('reviewing');
  }

  protected goBack(): void {
    this.step.set('selecting');
  }

  protected removeFromReview(studentId: string): void {
    const ids = new Set(this.selectedIds());
    ids.delete(studentId);
    this.selectedIds.set(ids);
    if (ids.size === 0) this.step.set('selecting');
  }

  // 確認加入：dialog 自行呼叫 API，顯示 loading，完成後關閉並傳回結果
  protected confirm(force = false): void {
    const plan = this.plan();
    if (!plan) {
      this.confirmError.set(this.planMissing() ?? '先選費用方案');
      return;
    }

    this.confirming.set(true);
    this.confirmError.set(null);
    if (!force) {
      this.conflictWarnings.set([]);
    }

    this.enrollmentsService
      .batchCreate({
        classId: this.classId,
        studentIds: Array.from(this.selectedIds()),
        skipConflictCheck: force,
        effectiveFrom: this.today,
        ...plan,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.confirming.set(false);
          this.enrolledResult.set(res);
          this.step.set('result');
        },
        error: (err) => {
          this.confirming.set(false);
          const code = err?.error?.code;
          const warnings = err?.error?.warnings as ScheduleConflictWarning[] | undefined;

          if (code === 'SCHEDULE_CONFLICT' && warnings?.length) {
            this.conflictWarnings.set(warnings);
            return;
          }

          this.conflictWarnings.set([]);
          this.confirmError.set(
            code === 'OVER_QUOTA' || code === 'over_quota'
              ? '超過班級人數上限，請減少加入人數'
              : code === 'CLASS_ENDED' ||
                  code === 'CLASS_INACTIVE' ||
                  code === 'NO_BILLING_PERIOD' ||
                  code === 'NO_LESSONS_LEFT' ||
                  code === 'ZERO_AMOUNT_NOTE_REQUIRED' ||
                  code === 'FINANCE_REQUIRED' ||
                  code === 'INVALID_FEE_TEMPLATE'
                ? (err.error.error as string)
                : '加入失敗，請稍後再試',
          );
        },
      });
  }

  protected confirmForce(): void {
    this.confirm(true);
  }

  /** 結果頁的「完成」—— 報名已經成立，帳單開了幾張一起回報給呼叫端 */
  protected closeWithResult(): void {
    const res = this.enrolledResult();
    this.ref.close(res ?? undefined);
  }

  protected clearConflicts(): void {
    this.conflictWarnings.set([]);
  }

  /** 結果頁每一列的狀態 —— 誰進去了、誰本來就在、誰失敗了、誰已經有帳單 */
  protected resultLabel(studentId: string): string {
    const row = this.enrolledResult()?.results.find((r) => r.studentId === studentId);
    if (!row) return '';
    if (row.status === 'already_exists') return '已在班上，略過';
    if (row.status === 'error') return row.message ?? '加入失敗';
    return row.invoice ? `已加入 · 帳單 NT$${row.invoice.amount.toLocaleString()}` : '已加入';
  }

  protected studentName(studentId: string): string {
    return this.studentNameMap().get(studentId) ?? '未知學生';
  }

  protected weekdayLabel(weekday: number): string {
    return ['一', '二', '三', '四', '五', '六', '日'][weekday - 1] ?? `${weekday}`;
  }

  protected cancel(): void {
    this.ref.close();
  }

  /** 見 `personHue` —— 契約是「同一個人到哪一頁都同色」，所以只能有一份實作 */
  protected getStudentHue(studentId: string): number {
    return personHue(studentId);
  }
}
