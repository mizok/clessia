import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import type { Course } from '@core/courses.service';
import type { Staff } from '@core/staff.service';
import type { Student } from '@core/students.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import {
  EMPTY_CONDITIONS,
  SessionConditionsComponent,
  type SessionConditionClass,
  type SessionConditionField,
  type SessionConditions,
} from '@shared/components/session-conditions/session-conditions.component';

export interface SessionAdvancedFiltersDialogData {
  /** 頂欄分校（`[]`＝全部） */
  readonly campusIds: readonly string[];
  readonly courses: readonly Course[];
  readonly classes: readonly SessionConditionClass[];
  readonly students: readonly Student[];
  readonly teachers: readonly Staff[];
  readonly value: SessionConditions;
  /** 從儀表板「未點名」帶來的條件：有帶才列那一格（#3598） */
  readonly pendingOnly?: boolean;
  /** 現在有篩選條件（日期不算）：才放「清除篩選」 */
  readonly canClear?: boolean;
}

export interface SessionAdvancedFiltersDialogResult {
  /** 日期區間（`yyyy-MM-dd`）；有＝看這段日期的篩選結果，`null`＝看目前那天／那週 */
  readonly from: string | null;
  readonly to: string | null;
  readonly courseIds: string[];
  readonly classIds: string[];
  readonly studentIds: string[];
  readonly teacherIds: string[];
  readonly statuses: string[];
  readonly pendingOnly: boolean;
}

/** 按了「清除篩選」：條件清掉、日期不動（#3598） */
export const CLEAR_SESSION_FILTERS = 'clear';

/**
 * 課表頁的「篩選」（12-04 擁有者：只留一個入口，桌機手機同一支）。欄位是共用條件元件，按「套用」才寫回。
 * 最上面的日期區間：選了就列這段日期的課（篩選結果），不選就看目前那天（課表）／那週（週總覽）（12-05 擁有者）。
 * 分校不在這裡：頂欄已有分校切換（單一來源，#1607）。
 */
@Component({
  selector: 'app-session-advanced-filters-dialog',
  imports: [DialogFrameComponent, SessionConditionsComponent],
  templateUrl: './session-advanced-filters-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionAdvancedFiltersDialogComponent {
  private readonly ref = inject(DynamicDialogRef);
  protected readonly data = inject(DynamicDialogConfig<SessionAdvancedFiltersDialogData>)
    .data as SessionAdvancedFiltersDialogData;

  protected readonly fields: SessionConditionField[] = [
    'date',
    'class',
    'teacher',
    'course',
    'student',
    'status',
  ];
  protected readonly value = signal<SessionConditions>(this.data?.value ?? EMPTY_CONDITIONS);

  protected readonly pendingOnly = signal(!!this.data?.pendingOnly);

  protected close(): void {
    this.ref.close();
  }

  protected clearFilters(): void {
    this.ref.close(CLEAR_SESSION_FILTERS);
  }

  protected apply(): void {
    const v = this.value();
    this.ref.close({
      from: v.from,
      to: v.from ? (v.to ?? v.from) : null,
      courseIds: [...v.courseIds],
      classIds: [...v.classIds],
      studentIds: [...v.studentIds],
      teacherIds: [...v.teacherIds],
      statuses: [...v.statuses],
      pendingOnly: this.pendingOnly(),
    } satisfies SessionAdvancedFiltersDialogResult);
  }
}
