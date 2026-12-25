import {
  Component,
  DestroyRef,
  ElementRef,
  OnInit,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { MultiSelectModule } from 'primeng/multiselect';
import { TextareaModule } from 'primeng/textarea';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { SelectFieldComponent } from '@shared/components/select-field/select-field.component';
import { dialogStepsActive } from '@shared/components/dialog-steps/dialog-steps.component';
import { forkJoin } from 'rxjs';

import {
  AcademyExamsService,
  type AcademyExamDetail,
  type AcademyExamType,
  type CreateAcademyExamInput,
  type UpdateAcademyExamInput,
} from '@core/academy-exams.service';
import { ClassesService, type Class } from '@core/classes.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { SystemClockService } from '@core/system-clock.service';

export interface AcademyExamFormDialogData {
  readonly mode: 'create' | 'edit';
  readonly examId?: string;
}

export interface AcademyExamFormDialogResult {
  readonly id: string;
}

const ACADEMY_EXAM_TYPE_OPTIONS: Array<{ label: string; value: AcademyExamType }> = [
  { label: '小考', value: 'quiz' },
  { label: '模擬考', value: 'mock_exam' },
  { label: '分班考', value: 'placement_test' },
];

interface FormData {
  name: string;
  examType: AcademyExamType;
  subjectId: string | null;
  campusId: string | null;
  /** 原生 `type=date` 的值：`yyyy-MM-dd`，沒填是空字串 */
  examDate: string;
  /** 文字框只收數字（smallint）；清空是 null */
  totalScore: number | null;
  passScore: number | null;
  scopeNote: string;
  classIds: string[];
}

@Component({
  selector: 'app-academy-exam-form-dialog',
  standalone: true,
  imports: [
    DialogFrameComponent,
    SelectFieldComponent,
    FormsModule,
    MultiSelectModule,
    TextareaModule,
  ],
  templateUrl: './academy-exam-form-dialog.component.html',
})
export class AcademyExamFormDialogComponent implements OnInit {
  private readonly destroyRef = inject(DestroyRef);
  private readonly academyExamsService = inject(AcademyExamsService);
  private readonly classesService = inject(ClassesService);
  private readonly refData = inject(ReferenceDataService);
  private readonly messageService = inject(MessageService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly config = inject(DynamicDialogConfig<AcademyExamFormDialogData>);

  protected readonly examTypeOptions = ACADEMY_EXAM_TYPE_OPTIONS;

  protected readonly loading = signal(false);
  protected readonly saving = signal(false);
  protected readonly exam = signal<AcademyExamDetail | null>(null);
  protected readonly classes = signal<Class[]>([]);

  protected readonly subjects = computed(() => this.refData.subjects());
  protected readonly campuses = computed(() => this.refData.campuses());

  protected readonly subjectOptions = computed(() =>
    this.subjects().map((s) => ({ label: s.name, value: s.id })),
  );
  protected readonly campusOptions = computed(() => [
    { label: '全體分校', value: null as string | null },
    ...this.campuses().map((c) => ({ label: c.name, value: c.id as string | null })),
  ]);
  protected readonly classOptions = computed(() => {
    const campusFilter = this.formData().campusId;
    const subjectFilter = this.formData().subjectId;
    const rows = this.classes().filter(
      (c) =>
        c.isActive &&
        (!campusFilter || c.campusId === campusFilter) &&
        (!subjectFilter || c.subjectId === subjectFilter),
    );
    return rows.map((c) => ({
      label: `${c.campusName ?? ''} ${c.courseName ?? ''} / ${c.name}`.trim(),
      value: c.id,
    }));
  });

  protected readonly formData = signal<FormData>({
    name: '',
    examType: 'quiz',
    subjectId: null,
    campusId: null,
    // 稿：考試日期預設今天（exams.html examFields `x.date || T`）
    examDate: inject(SystemClockService).todayTaipei(),
    totalScore: 100,
    passScore: null,
    scopeNote: '',
    classIds: [],
  });

  protected readonly mode = computed(() => this.config.data?.mode ?? 'create');
  protected readonly isEditing = computed(() => this.mode() === 'edit');
  protected readonly hasScores = computed(() => (this.exam()?.summary.recordedCount ?? 0) > 0);
  protected readonly isClosed = computed(() => this.exam()?.status === 'closed');

  // Metadata lock rules
  protected readonly lockExamType = computed(() => this.isEditing());
  protected readonly lockSubject = computed(() => this.isEditing());
  protected readonly lockTotalScore = computed(() => this.isEditing());
  // 及格線不像滿分——改變它不會讓既有分數的意義跑掉，只影響「及格與否」的判讀，
  // 所以只在考試結束（isClosed）才鎖，不因為已經編輯過或已有分數就鎖住。
  protected readonly lockPassScore = computed(() => this.isClosed());
  protected readonly lockCampus = computed(() => this.isEditing());
  protected readonly lockClasses = computed(() => this.hasScores() || this.isClosed());
  protected readonly lockName = computed(() => this.isClosed());
  protected readonly lockExamDate = computed(() => this.isClosed());
  protected readonly lockScopeNote = computed(() => this.isClosed());

  protected readonly canSave = computed(() => {
    if (this.isClosed()) return false;
    // 新增時表單不等班級清單就先畫出來：清單到之前不能送（選的班還沒驗證過是不是啟用中）
    if (this.loading()) return false;
    const f = this.formData();
    return (
      f.name.trim().length > 0 &&
      !!f.subjectId &&
      !!f.examDate &&
      f.totalScore !== null &&
      f.totalScore > 0 &&
      (f.passScore === null || (f.passScore >= 0 && f.passScore <= f.totalScore)) &&
      f.classIds.length > 0
    );
  });

  /**
   * 手機 L2（#2396，dialog-frame.md「操作量分級」）：滿分、及格分數、範圍說明收進「更多設定」。
   * 手機預設收合；桌機一律展開（summary 只在手機出現，版面同原本）；編輯時這三欄有值（不是預設）就展開。
   * ponytail: 只在開窗那一刻看寬度；開著視窗從手機拉寬到桌機、而且是收著的，要點一下才看得到（罕見，不追 resize）
   */
  protected readonly moreOpen = signal(!dialogStepsActive());

  private readonly nameInput = viewChild<ElementRef<HTMLInputElement>>('nameInput');

  constructor() {
    // 稿：桌機聚焦第一個欄位（考試名稱）、手機不聚焦（不要一開就彈鍵盤）；編輯時資料還在載入就不聚焦
    afterNextRender(() => {
      if (globalThis.matchMedia?.('(min-width: 861px)').matches) {
        this.nameInput()?.nativeElement.focus();
      }
    });
  }

  /** A6 `.fdlg__why`：動作列左邊「還沒填：考試名稱、關聯班級」；規則同 canSave，都填了是 null */
  protected readonly missingHint = computed(() => {
    if (this.isClosed()) return null;
    if (this.loading()) return '班級清單載入中…';
    const f = this.formData();
    const missing = [
      !f.name.trim() && '考試名稱',
      !f.subjectId && '科目',
      !f.examDate && '考試日期',
      f.classIds.length === 0 && '參加的開課班',
    ].filter(Boolean);
    if (missing.length) return `還沒填：${missing.join('、')}`;
    if (f.totalScore === null || !(f.totalScore > 0)) return '滿分要大於 0';
    if (f.passScore !== null && f.passScore > f.totalScore) {
      return '及格分數要在 0 到滿分之間';
    }
    return null;
  });

  ngOnInit(): void {
    this.refData.loadCampuses();
    this.refData.loadSubjects();
    this.loadInitialData();
  }

  private loadInitialData(): void {
    this.loading.set(true);
    const examId = this.config.data?.examId;
    const classes$ = this.classesService.list({ isActive: true, pageSize: 0 });

    if (this.isEditing() && examId) {
      forkJoin({
        detail: this.academyExamsService.get(examId),
        classes: classes$,
      })
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: ({ detail, classes }) => {
            this.classes.set(classes.data);
            this.exam.set(detail.data);
            const d = detail.data;
            this.formData.set({
              name: d.name,
              examType: d.examType,
              subjectId: d.subjectId,
              campusId: d.campusId,
              examDate: d.examDate?.slice(0, 10) ?? '',
              totalScore: d.totalScore,
              passScore: d.passScore,
              scopeNote: d.scopeNote ?? '',
              classIds: d.classes.map((c) => c.classId),
            });
            if (d.totalScore !== 100 || d.passScore !== null || d.scopeNote)
              this.moreOpen.set(true);
            this.loading.set(false);
          },
          error: () => {
            this.messageService.add({
              severity: 'error',
              summary: '載入失敗',
              detail: '無法載入考試資料',
            });
            this.loading.set(false);
            this.ref.close();
          },
        });
      return;
    }

    classes$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        this.classes.set(res.data);
        this.loading.set(false);
      },
      error: () => {
        this.messageService.add({
          severity: 'error',
          summary: '載入失敗',
          detail: '無法載入班級清單',
        });
        this.loading.set(false);
      },
    });
  }

  protected updateField<K extends keyof FormData>(field: K, value: FormData[K]): void {
    this.formData.update((f) => ({ ...f, [field]: value }));
  }

  protected onCampusChange(value: string | null): void {
    this.formData.update((f) => ({
      ...f,
      campusId: value,
      // 清掉不屬於該校區的 class
      classIds: f.classIds.filter((id) => {
        const cls = this.classes().find((c) => c.id === id);
        return !value || cls?.campusId === value;
      }),
    }));
  }

  protected onSubjectChange(value: string | null): void {
    this.formData.update((f) => ({
      ...f,
      subjectId: value,
      classIds: f.classIds.filter((id) => {
        const cls = this.classes().find((c) => c.id === id);
        return !value || cls?.subjectId === value;
      }),
    }));
  }

  protected save(): void {
    // 卡在收起來的欄位（滿分、及格分數）時打開「更多設定」，不讓人對著看不到的欄位找原因
    const hint = this.missingHint();
    if (hint?.startsWith('滿分') || hint?.startsWith('及格')) this.moreOpen.set(true);
    if (!this.canSave() || this.saving()) return;
    const f = this.formData();
    const examDate = f.examDate;
    const totalScore = f.totalScore;
    if (!examDate || totalScore === null) return;

    this.saving.set(true);

    if (this.isEditing()) {
      const input: UpdateAcademyExamInput = {};
      if (!this.lockName()) input.name = f.name.trim();
      if (!this.lockExamType()) input.examType = f.examType;
      if (!this.lockSubject()) input.subjectId = f.subjectId;
      if (!this.lockExamDate()) input.examDate = examDate;
      if (!this.lockTotalScore()) input.totalScore = totalScore;
      if (!this.lockPassScore()) input.passScore = f.passScore;
      if (!this.lockScopeNote()) input.scopeNote = f.scopeNote.trim() || null;
      if (!this.lockClasses()) input.classIds = f.classIds;
      if (!this.lockCampus()) input.campusId = f.campusId;

      const examId = this.config.data?.examId;
      if (!examId) {
        this.saving.set(false);
        return;
      }

      this.academyExamsService
        .update(examId, input)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.messageService.add({
              severity: 'success',
              summary: '更新成功',
              detail: `「${f.name}」已更新`,
            });
            this.ref.close({ id: examId } satisfies AcademyExamFormDialogResult);
          },
          error: (err) => {
            this.messageService.add({
              severity: 'error',
              summary: '更新失敗',
              detail: err?.error?.error || '請稍後再試',
            });
            this.saving.set(false);
          },
        });
      return;
    }

    const input: CreateAcademyExamInput = {
      name: f.name.trim(),
      examType: f.examType,
      subjectId: f.subjectId,
      campusId: f.campusId,
      examDate,
      totalScore,
      passScore: f.passScore,
      scopeNote: f.scopeNote.trim() || null,
      classIds: f.classIds,
    };

    this.academyExamsService
      .create(input)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.messageService.add({
            severity: 'success',
            summary: '建立成功',
            detail: `「${f.name}」已建立`,
          });
          this.ref.close({ id: res.data.id } satisfies AcademyExamFormDialogResult);
        },
        error: (err) => {
          this.messageService.add({
            severity: 'error',
            summary: '建立失敗',
            detail: err?.error?.error || '請稍後再試',
          });
          this.saving.set(false);
        },
      });
  }

  protected cancel(): void {
    this.ref.close();
  }

  /**
   * 分數文字框：A6 `money` 欄（`inputmode=numeric`），非數字字元直接拿掉；清空＝null。
   * 輸入框也寫回整理後的值 —— 打「8a」時 model 還是 8、沒變，ngModel 不會回寫，畫面會留著「8a」（#2120 二讀）
   */
  protected onScoreInput(field: 'totalScore' | 'passScore', el: HTMLInputElement): void {
    const digits = el.value.replace(/\D/g, '');
    if (el.value !== digits) el.value = digits;
    this.updateField(field, digits ? Number(digits) : null);
  }
}
