import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import {
  SelectFieldComponent,
  type SelectFieldOption,
} from '@shared/components/select-field/select-field.component';
import { RadioButtonModule } from 'primeng/radiobutton';
import { InputTextModule } from 'primeng/inputtext';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { SchoolsService } from '@core/schools.service';
import type { School, SchoolLevel } from '@core/schools.service';

export interface SchoolFormResult {
  mode: 'create' | 'update';
  school: School | null;
}

export interface SchoolFormDialogData {
  editing: School | null;
}

@Component({
  selector: 'app-school-form-dialog',
  standalone: true,
  imports: [
    DialogFrameComponent,
    FormsModule,
    InputTextModule,
    RadioButtonModule,
    SelectFieldComponent,
  ],
  templateUrl: './school-form-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SchoolFormDialogComponent {
  private readonly schoolsService = inject(SchoolsService);
  private readonly messageService = inject(MessageService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly config = inject(DynamicDialogConfig<SchoolFormDialogData>);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly name = signal('');
  protected readonly shortName = signal('');
  protected readonly isActive = signal(true);
  /** 新增預設國中（A6）；既有學校 null＝未分類，選單照實顯示，不替它猜 */
  protected readonly level = signal<SchoolLevel | null>('junior');
  protected readonly levelOptions: SelectFieldOption<SchoolLevel | null>[] = [
    { label: '國小', value: 'elementary' },
    { label: '國中', value: 'junior' },
    { label: '高中', value: 'senior' },
    { label: '未分類', value: null },
  ];
  protected readonly submitting = signal(false);

  protected readonly editing = computed(() => this.config.data?.editing ?? null);
  protected readonly mode = computed(() => (this.editing() ? 'update' : 'create'));
  protected readonly title = computed(() => {
    const s = this.editing();
    return s ? `編輯學校：${s.shortName || s.name}` : '新增學校';
  });
  /** A6 `.fdlg__why`：送出鈕不鎖死，左邊寫還差什麼 */
  protected readonly missingHint = computed(() => (this.name().trim() ? null : '還沒填：學校全名'));
  protected readonly canSubmit = computed(
    () => this.name().trim().length > 0 && !this.submitting(),
  );

  constructor() {
    const school = this.editing();
    if (school) {
      this.name.set(school.name);
      this.shortName.set(school.shortName ?? '');
      this.isActive.set(school.isActive);
      this.level.set(school.level);
    }
  }

  protected submit(): void {
    if (!this.canSubmit()) return;

    this.submitting.set(true);
    const payload = {
      name: this.name().trim(),
      shortName: this.shortName().trim() || null,
      level: this.level(),
      isActive: this.isActive(),
    };
    const existing = this.editing();
    if (existing) {
      this.schoolsService
        .update(existing.id, payload)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => this.handleSuccess('update', { ...existing, ...payload }),
          error: (error: unknown) => this.handleError(error),
        });
      return;
    }

    this.schoolsService
      .create(payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.handleSuccess('create', res.data),
        error: (error: unknown) => this.handleError(error),
      });
  }

  protected close(): void {
    this.ref.close();
  }

  private handleSuccess(mode: SchoolFormResult['mode'], school: School): void {
    this.submitting.set(false);
    this.ref.close({ mode, school } satisfies SchoolFormResult);
  }

  private handleError(error: unknown): void {
    this.submitting.set(false);
    const apiError = error as { error?: { code?: string; error?: string } };
    const detail =
      apiError?.error?.code === 'DUPLICATE' ? '學校名稱已存在' : (apiError?.error?.error ?? '');
    this.messageService.add({ severity: 'error', summary: '儲存失敗', detail });
  }
}
