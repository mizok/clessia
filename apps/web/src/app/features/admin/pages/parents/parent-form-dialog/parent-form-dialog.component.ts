import { MultiAutocompleteA11yDirective } from '@shared/directives/multi-autocomplete-a11y.directive';
import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { AutoCompleteModule } from 'primeng/autocomplete';
import { DynamicDialogRef, DynamicDialogConfig } from 'primeng/dynamicdialog';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { MessageService } from 'primeng/api';
import {
  SameNameConfirmComponent,
  sameNameListOf,
} from '@shared/components/same-name-confirm/same-name-confirm.component';
import type { SameNameChoice, SameNameList } from '@core/students.service';
import {
  ParentsService,
  ParentDetail,
  CreateParentInput,
  UpdateParentInput,
  PARENT_RELATIONS,
  type ParentRelation,
} from '@core/parents.service';
import {
  GRADE_LEVEL_LABELS,
  StudentsService,
  type GradeLevel,
  type Student,
} from '@core/students.service';
import { injectPersonSearch } from '@shared/utils/person-search.util';
import { whoTexts, type WhoFields } from '@shared/utils/student-identity.util';
import { tap } from 'rxjs';
import { AuthService } from '@core/auth.service';
import type { BatchPlan } from '@core/enrollments.service';
import { SchoolsService, type School } from '@core/schools.service';
import { SelectFieldComponent } from '@shared/components/select-field/select-field.component';
import { SystemClockService } from '@core/system-clock.service';
import { BatchPlanFieldsComponent } from '../../enrollments/batch-plan-fields/batch-plan-fields.component';

/**
 * 編輯存檔時 Email 或電話改不了（#3705）：伺服器只回通用的一句，這裡講清楚為什麼、找誰。
 * 擋下時什麼都沒存，填的內容留在畫面上，所以也講剩下的怎麼存。
 */
const EDIT_BLOCKED: Record<string, string> = {
  OUT_OF_SCOPE:
    '這位家長也有別的分校的資料，Email 要請看得到所有相關分校的管理員來改。你改的其他資料還在，把 Email 改回原本的就可以存。',
  FORBIDDEN:
    '這位家長也是管理員，他的 Email 和電話要請機構擁有者來改。你改的其他資料還在，把這兩格改回原本的就可以存。',
  EXCEEDS_OWN:
    '這位家長也是管理員，權限比你多，Email 要請機構擁有者來改。你改的其他資料還在，把 Email 改回原本的就可以存。',
  OWNER_SELF_ONLY:
    '這位家長就是機構擁有者，Email 和電話只有他本人能改。你改的其他資料還在，把這兩格改回原本的就可以存。',
};

/**
 * 新增模式的預填（#1245：從公開申請建立家長；#2899 一鍵轉入）。**不是 `parent`** —— 有 `parent` 就是編輯模式。
 */
export interface ParentFormPrefill {
  name?: string;
  email?: string | null;
  phone?: string | null;
  notes?: string;
  relation?: ParentRelation;
  /** 申請表上的孩子：學校是自由文字，用名字比對學校清單，比不到留空 */
  newStudent?: { name: string; grade: string; schoolName?: string | null };
  /** 報名類申請：申請指到的班，轉入時同時報名＋開第一張（方案必選） */
  enroll?: { classId: string; label: string; isWaitlist: boolean };
  /** 試聽類申請：建一筆待處理的試聽申請，建完接著安排試聽 */
  trial?: {
    courseId: string;
    classId: string | null;
    label: string;
    preferredTimes: string | null;
    note: string | null;
  };
}
const whoFields = (s: Student): WhoFields => ({
  ...s,
  school: s.school?.shortName || s.school?.name,
});

@Component({
  selector: 'app-parent-form-dialog',
  standalone: true,
  imports: [
    FormsModule,
    AutoCompleteModule,
    MultiAutocompleteA11yDirective,
    DialogFrameComponent,
    SelectFieldComponent,
    BatchPlanFieldsComponent,
    SameNameConfirmComponent,
  ],
  templateUrl: './parent-form-dialog.component.html',
})
export class ParentFormDialogComponent {
  private readonly parentsService = inject(ParentsService);
  private readonly messages = inject(MessageService);
  /** #3762：新學生跟系統裡的同名（後端 409），等人認；認了的選擇之後每次重送都帶（含設為家長那次） */
  protected readonly sameName = signal<SameNameList | null>(null);
  private readonly sameNameChoice = signal<SameNameChoice | null>(null);
  private readonly ref = inject(DynamicDialogRef);
  private readonly config = inject(DynamicDialogConfig);
  private readonly studentsService = inject(StudentsService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly auth = inject(AuthService);

  protected readonly loading = signal(false);
  protected readonly errorMessage = signal<string | null>(null);
  /**
   * #1844：Email／手機是本機構教職員的帳號（409 `STAFF_ACCOUNT_EXISTS`）。確認後帶 `userId` 再送一次，
   * 後端會重新判斷。改了 Email／手機就作廢 —— 那是另一個人了。
   */
  protected readonly linkCandidate = signal<{ userId: string; staffName: string } | null>(null);

  protected readonly parent = signal<ParentDetail | null>(this.config.data?.parent ?? null);
  protected readonly isEditMode = computed(() => this.parent() !== null);

  /**
   * 受分校限制的管理員建家長一定要掛孩子（#2801）：家長的分校＝孩子報名的分校，沒掛孩子就不在他的範圍，
   * 建完自己找不回來。判準同後端 `resolveCampusScope`（沒有 `all_campuses` 的 admin 受限）；後端 400 再守一次
   */
  private readonly prefill: ParentFormPrefill = this.config.data?.prefill ?? {};

  /**
   * #2899：報名類轉入時新學生報名到範圍內的班，家長就在受限者的範圍內，不用另掛孩子（後端試跑驗班的範圍）。
   * 新學生沒報名（一般新建、試聽類）不算 —— 剛建的學生不屬於任何分校
   */
  protected readonly enrollTarget = this.prefill.enroll ?? null;
  protected readonly trialTarget = this.prefill.trial ?? null;
  protected readonly kidsRequired = computed(
    () => !this.isEditMode() && !this.enrollTarget && !this.auth.hasPermission('all_campuses'),
  );

  // ── 新建學生（#2899）：申請轉入時預填並打開；一般新增家長可以自己打開 ──
  protected readonly newStudentOpen = signal(!!this.prefill.newStudent || !!this.enrollTarget);
  protected readonly newStudent = signal({
    name: this.prefill.newStudent?.name ?? '',
    grade: (this.prefill.newStudent?.grade ?? null) as string | null,
    schoolId: null as string | null,
  });
  protected readonly relation = signal<ParentRelation | null>(this.prefill.relation ?? null);
  protected readonly relationOptions = PARENT_RELATIONS.map((value) => ({ label: value, value }));
  protected readonly gradeOptions = (Object.keys(GRADE_LEVEL_LABELS) as GradeLevel[]).map(
    (value) => ({ label: GRADE_LEVEL_LABELS[value], value: value as string }),
  );
  private readonly schools = signal<readonly School[]>([]);
  protected readonly schoolOptions = computed(() =>
    this.schools().map((s) => ({ label: s.name, value: s.id })),
  );
  /** 報名類轉入的方案（批次方案欄填齊才有值） */
  protected readonly plan = signal<BatchPlan | null>(null);
  protected readonly today = inject(SystemClockService).todayTaipei();

  protected readonly formData = signal({
    name: this.config.data?.parent?.name ?? this.prefill.name ?? '',
    email: this.config.data?.parent?.email ?? this.prefill.email ?? '',
    phone: this.config.data?.parent?.phone ?? this.prefill.phone ?? '',
    notes: this.config.data?.parent?.notes ?? this.prefill.notes ?? '',
  });

  /** A6 `.fdlg__why`：「還沒填：姓名」／「Email 和手機至少填一個」；都填了是 null */
  protected readonly missingHint = computed(() => {
    const f = this.formData();
    if (!f.name.trim()) return '還沒填：姓名';
    if (!f.email.trim() && !f.phone.trim()) return 'Email 和手機至少填一個';
    if (this.newStudentOpen()) {
      const n = this.newStudent();
      if (!n.name.trim()) return '還沒填：學生姓名';
      if (!n.grade) return '還沒選：學生年級';
    }
    if (this.enrollTarget && !this.plan()) return '還沒填好報名方案';
    if (this.kidsRequired() && this.selectedStudents().length === 0) {
      return this.newStudentOpen()
        ? '新學生報名後才算你的分校：還要選一位在你分校有報名的孩子'
        : '還沒選：關聯學生';
    }
    return null;
  });

  private readonly nameInput = viewChild.required<ElementRef<HTMLInputElement>>('nameInput');
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  constructor() {
    if (!this.isEditMode()) {
      // 申請表的學校是自由文字：全名或簡稱對得上就選好，對不到留空讓行政選
      const want = this.prefill.newStudent?.schoolName?.trim();
      inject(SchoolsService)
        .list({ isActive: true })
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (res) => {
            this.schools.set(res.data);
            const hit = want && res.data.find((s) => s.name === want || s.shortName === want);
            if (hit && !this.newStudent().schoolId) {
              this.newStudent.update((n) => ({ ...n, schoolId: hit.id }));
            }
          },
          error: () => undefined,
        });
    }
    // 稿：桌機聚焦第一個欄位（姓名）、手機不聚焦（不要一開就彈鍵盤）
    afterNextRender(() => {
      if (globalThis.matchMedia?.('(min-width: 861px)').matches) {
        this.nameInput().nativeElement.focus();
      }
    });
  }

  protected readonly selectedStudents = signal<Student[]>([]);
  /** 搜尋既有學生：已經在名單上的不再列 */
  protected readonly studentSearch = injectPersonSearch(
    '學生',
    (search) => {
      // 上一次的「別的分校也有」不能留到這次（搜尋失敗時會一直掛著，reviewer3）
      this.studentElsewhere.set(false);
      return this.studentsService.list({ search, pageSize: 10 }).pipe(
        tap((res) => {
          this.studentElsewhere.set(!!res.meta?.elsewhere);
          this.rememberMeta(res.data);
        }),
      );
    },
    (student) => this.selectedStudents().some((s) => s.id === student.id),
  );
  /** 打的字跟別的分校某位學生全名一樣（#3762）：寫一句請總管理者確認，不說是誰 */
  protected readonly studentElsewhere = signal(false);

  /**
   * 搜尋結果、確認句、選好的那顆寫出是誰：「國二 · 景美國中 · 家長 王國峰 · 生日 2012/3/4」；
   * 同名兩位到生日還分不開再加編號（`whoTexts`，跟匯入同一套，reviewer3）。
   * 在搜尋回來時跟同一批結果一起算好、記住，選好之後換別的字搜尋，那顆的字也不會變。
   */
  private readonly metaById = signal<Record<string, string>>({});
  protected studentMeta(student: Student): string {
    return this.metaById()[student.id] ?? whoTexts([whoFields(student)])[0];
  }
  private rememberMeta(students: readonly Student[]): void {
    const texts = whoTexts(students.map(whoFields));
    this.metaById.update((m) => ({
      ...m,
      ...Object.fromEntries(students.map((s, i) => [s.id, texts[i]])),
    }));
  }

  protected updateNewStudent(patch: Partial<ReturnType<typeof this.newStudent>>): void {
    this.newStudent.update((n) => ({ ...n, ...patch }));
    this.errorMessage.set(null);
    if (patch.name !== undefined) this.resetSameName();
  }

  private resetSameName(): void {
    this.sameName.set(null);
    this.sameNameChoice.set(null);
  }

  /** 「回去改資料」（#3762）：收起同名的問題、打開原本填好的表單，焦點回學生姓名 */
  protected backToForm(): void {
    this.resetSameName();
    afterNextRender(
      () => this.host.nativeElement.querySelector<HTMLElement>('#new-student-name')?.focus(),
      { injector: this.injector },
    );
  }

  /** 同名名單上的選擇：記下來、同一份表單再送一次 */
  protected chooseSameName(choice: SameNameChoice): void {
    this.sameNameChoice.set(choice);
    this.sameName.set(null);
    this.save();
  }

  protected updateForm<K extends keyof ReturnType<typeof this.formData>>(
    field: K,
    value: ReturnType<typeof this.formData>[K],
  ): void {
    this.formData.update((f) => ({ ...f, [field]: value }));
    this.errorMessage.set(null);
    if (field === 'email' || field === 'phone') this.linkCandidate.set(null);
  }

  /** 確認框的「設為家長」：同一份表單再送一次，帶上要設的那個帳號 */
  protected confirmLink(): void {
    const candidate = this.linkCandidate();
    if (candidate) this.save(candidate.userId);
  }

  protected save(linkExistingUserId?: string): void {
    const f = this.formData();

    // 送出鈕不鎖死（A6 `.fdlg`）：沒填完就停在這裡，動作列左邊那行寫還差什麼
    if (this.missingHint()) return;

    this.errorMessage.set(null);
    this.loading.set(true);

    if (this.isEditMode()) {
      const input: UpdateParentInput = {
        name: f.name.trim(),
        email: f.email.trim() || null,
        phone: f.phone.trim() || null,
        notes: f.notes.trim() || null,
      };

      this.parentsService.update(this.parent()!.id, input).subscribe({
        next: (res) => this.ref.close({ type: 'updated', data: res.data }),
        error: (err) => this.handleError(err),
      });
    } else {
      const input: CreateParentInput = {
        name: f.name.trim(),
        email: f.email.trim() || undefined,
        phone: f.phone.trim() || undefined,
        notes: f.notes.trim() || undefined,
        studentIds: this.selectedStudents().length
          ? this.selectedStudents().map((s) => s.id)
          : undefined,
        ...(linkExistingUserId ? { linkExistingUserId } : {}),
        ...this.newStudentInput(),
      };

      this.parentsService.create(input).subscribe({
        next: (res) => {
          if (res.alreadyEnrolled)
            this.messages.add({
              severity: 'info',
              summary: '他已經在這個班了',
              detail: '這次沒有重複報名，也沒有開帳單。',
            });
          this.ref.close({
            type: 'created',
            data: res.data,
            loginUrl: res.loginUrl,
            // 設為家長：對方已經有帳號，不發登入連結（loginUrl 是 null）
            linkedStaff: !!linkExistingUserId,
            newStudentId: res.newStudentId,
            invoice: res.invoice,
            trialRequestId: res.trialRequestId,
          });
        },
        error: (err) => this.handleError(err),
      });
    }
  }

  /** #2899：關係、新學生、報名或試聽 —— 沒開新學生就只帶關係 */
  private newStudentInput(): Partial<CreateParentInput> {
    const relation = this.relation() ?? undefined;
    if (!this.newStudentOpen()) return relation ? { relation } : {};
    const n = this.newStudent();
    const plan = this.plan();
    const t = this.trialTarget;
    return {
      ...(relation ? { relation } : {}),
      newStudent: { name: n.name.trim(), grade: n.grade!, schoolId: n.schoolId },
      ...(this.sameNameChoice() ? { sameName: this.sameNameChoice()! } : {}),
      ...(this.enrollTarget && plan
        ? { enroll: { classId: this.enrollTarget.classId, ...plan } }
        : {}),
      ...(t
        ? {
            trial: {
              courseId: t.courseId,
              classId: t.classId,
              preferredTimes: t.preferredTimes,
              note: t.note,
            },
          }
        : {}),
    };
  }

  protected cancel(): void {
    this.ref.close();
  }

  private handleError(err: {
    error?: { error?: string; code?: string; details?: Record<string, unknown> };
  }): void {
    const { code, details } = err.error ?? {};
    this.loading.set(false);

    const list = sameNameListOf(err);
    if (list) {
      this.errorMessage.set(null);
      this.sameName.set(list);
      return;
    }

    if (code === 'STAFF_ACCOUNT_EXISTS' && typeof details?.['userId'] === 'string') {
      this.errorMessage.set(null);
      this.linkCandidate.set({
        userId: details['userId'],
        staffName: String(details['staffName'] ?? ''),
      });
      return;
    }
    this.linkCandidate.set(null);

    let message = '請稍後再試';
    if (code === 'DUPLICATE_EMAIL') message = '此 Email 已被使用';
    else if (code === 'DUPLICATE_PHONE') message = '此手機號碼已被使用';
    else if (this.isEditMode() && code && EDIT_BLOCKED[code]) message = EDIT_BLOCKED[code];
    else if (code === 'CREATE_PARENT_FAILED') message = '建立帳號失敗，請稍後再試';
    // 其餘（PARENT_ALREADY_EXISTS、STAFF_NOT_ACTIVE、SELF_LINK_FORBIDDEN…）後端的訊息就是給人看的
    else if (err.error?.error) message = err.error.error;

    this.errorMessage.set(message);
  }
}
