import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { format, parseISO } from 'date-fns';
import { ButtonModule } from 'primeng/button';
import { DatePickerModule } from 'primeng/datepicker';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { StudentsService, type Student } from '@core/students.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { StudentAutocompleteComponent } from '@shared/components/student-autocomplete/student-autocomplete.component';

export interface MealRangeFilter {
  dateFrom: string;
  dateTo: string;
  student: Student | null;
}

/**
 * 區間查詢條件：起迄日（區間模式月曆）＋學生自動完成；〔查詢〕關窗帶回條件、〔清除〕回預設（本月 1 日～今天、全部學生）。
 * 只有選好起訖兩端才能查（月曆區間點第一下時迄日是空的）。
 */
@Component({
  selector: 'app-meal-range-dialog',
  standalone: true,
  imports: [
    DialogFrameComponent,
    DatePickerModule,
    FormsModule,
    ButtonModule,
    StudentAutocompleteComponent,
  ],
  template: `
    <app-dialog-frame title="查詢條件" (closed)="cancel()">
      <div class="flex flex-col gap-4">
        <div class="flex" data-testid="range-calendar">
          <p-datepicker
            class="block w-full"
            styleClass="w-full"
            selectionMode="range"
            [inline]="true"
            [ngModel]="range()"
            (ngModelChange)="range.set($event)"
          />
        </div>
        <div class="flex flex-col gap-1.5">
          <span class="text-sm font-medium text-zinc-900">學生</span>
          <app-student-autocomplete
            [value]="student()"
            (valueChange)="student.set($event)"
            [suggestions]="suggestions()"
            (queryChange)="onQuery($event)"
            placeholder="輸入學生姓名篩選（不填＝全部學生）"
            ariaLabel="篩選學生"
          />
        </div>
      </div>
      <ng-container dialogFoot>
        <button
          type="button"
          class="mr-auto inline-flex min-h-11 cursor-pointer items-center border-0 bg-transparent p-0 text-md font-semibold text-zinc-900 underline underline-offset-[3px] wide:min-h-0"
          data-testid="range-clear"
          (click)="clear()"
        >
          清除
        </button>
        <p-button label="查詢" data-testid="range-go" [disabled]="!ready()" (onClick)="go()" />
      </ng-container>
    </app-dialog-frame>
  `,
})
export class MealRangeDialogComponent {
  private readonly ref = inject(DynamicDialogRef);
  private readonly studentsService = inject(StudentsService);
  private readonly data = inject(DynamicDialogConfig).data as {
    dateFrom: string;
    dateTo: string;
    student: Student | null;
    defaults: { dateFrom: string; dateTo: string };
  };

  protected readonly range = signal<(Date | null)[] | null>([
    parseISO(this.data.dateFrom),
    parseISO(this.data.dateTo),
  ]);
  protected readonly student = signal<Student | string | null>(this.data.student);
  protected readonly suggestions = signal<Student[]>([]);

  /** 起訖兩端都選了才能查（迄日沒選＝只點了第一下） */
  protected ready(): boolean {
    const r = this.range();
    return !!r && !!r[0] && !!r[1];
  }

  protected onQuery(query: string): void {
    if (!query.trim()) {
      this.suggestions.set([]);
      return;
    }
    this.studentsService
      .list({ search: query, searchScope: 'student_name', pageSize: 20 })
      .subscribe({
        next: (res) => this.suggestions.set(res.data),
        error: () => this.suggestions.set([]),
      });
  }

  protected go(): void {
    const r = this.range();
    if (!r?.[0] || !r[1]) return;
    const value = this.student();
    this.ref.close({
      dateFrom: format(r[0], 'yyyy-MM-dd'),
      dateTo: format(r[1], 'yyyy-MM-dd'),
      student: typeof value === 'string' ? null : value,
    } satisfies MealRangeFilter);
  }

  /** 回預設並直接查（清除＝回到沒有條件的樣子，不用再按查詢） */
  protected clear(): void {
    const d = this.data.defaults;
    this.ref.close({
      dateFrom: d.dateFrom,
      dateTo: d.dateTo,
      student: null,
    } satisfies MealRangeFilter);
  }

  protected cancel(): void {
    this.ref.close();
  }
}
