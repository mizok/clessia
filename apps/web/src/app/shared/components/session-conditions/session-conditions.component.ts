import { ChangeDetectionStrategy, Component, computed, input, model } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { format, parseISO } from 'date-fns';
import { DatePickerModule } from 'primeng/datepicker';
import { MultiSelectModule } from 'primeng/multiselect';
import type { Course } from '@core/courses.service';
import type { Staff } from '@core/staff.service';
import type { Student } from '@core/students.service';
import { ImeFilterInputComponent } from '@shared/components/ime-filter-input/ime-filter-input.component';
import { SESSION_STATUS_OPTIONS } from '@shared/utils/session-status';

/** 課堂條件（課表頁的「篩選」與「批次處理」共用，12-04 擁有者） */
export interface SessionConditions {
  /** `yyyy-MM-dd` */
  readonly from: string | null;
  readonly to: string | null;
  readonly teacherIds: readonly string[];
  readonly classIds: readonly string[];
  readonly courseIds: readonly string[];
  readonly studentIds: readonly string[];
  readonly statuses: readonly string[];
  /** `HH:mm–HH:mm` */
  readonly times: readonly string[];
}

export type SessionConditionField =
  'date' | 'teacher' | 'class' | 'course' | 'student' | 'status' | 'time';

export interface SessionConditionClass {
  readonly id: string;
  readonly name: string;
  readonly courseId: string;
  readonly campusId: string;
}

/** 老師條件裡的「未指派」（頁面轉成 assignmentStatus） */
export const UNASSIGNED_TEACHER = '__unassigned__';

export const EMPTY_CONDITIONS: SessionConditions = {
  from: null,
  to: null,
  teacherIds: [],
  classIds: [],
  courseIds: [],
  studentIds: [],
  statuses: [],
  times: [],
};

const GRADE: Record<string, string> = {
  P1: '小一',
  P2: '小二',
  P3: '小三',
  P4: '小四',
  P5: '小五',
  P6: '小六',
  J1: '國一',
  J2: '國二',
  J3: '國三',
  S1: '高一',
  S2: '高二',
  S3: '高三',
};

/**
 * 課堂條件欄位。下拉一律直接勾、**沒有搜尋框**（選項就幾個班幾位老師，一打開就彈鍵盤是 12-04 主訴）；
 * 只有學生（可能上百人）留搜尋，但打開不自動聚焦——點進搜尋框才彈鍵盤。
 * ⚠️ PrimeNG multiselect 只要有 `#filter` 模板就會畫它、不看 `[filter]`（primeng-multiselect.mjs header），
 * 所以要關搜尋就**不能放 `#filter` 模板**。
 */
@Component({
  selector: 'app-session-conditions',
  imports: [FormsModule, DatePickerModule, MultiSelectModule, ImeFilterInputComponent],
  templateUrl: './session-conditions.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionConditionsComponent {
  /** 顯示哪幾欄、照這個順序 */
  readonly fields = input.required<readonly SessionConditionField[]>();
  /** 頂欄分校（`[]`＝全部）：課程、班級、老師的選項限在這裡 */
  readonly campusIds = input<readonly string[]>([]);
  readonly teachers = input<readonly Staff[]>([]);
  readonly classes = input<readonly SessionConditionClass[]>([]);
  readonly courses = input<readonly Course[]>([]);
  readonly students = input<readonly Student[]>([]);
  readonly timeOptions = input<readonly string[]>([]);
  /**
   * 下拉面板掛在哪。放在原生 `<dialog>`（top layer）裡時要掛在那個 dialog 上，
   * 掛 body 會被 dialog 蓋住、點了看不到
   */
  readonly appendTo = input<HTMLElement | 'body'>('body');
  /** 老師選項最前面放「未指派」 */
  readonly unassignedOption = input(false);
  readonly value = model.required<SessionConditions>();

  protected readonly statusOptions = SESSION_STATUS_OPTIONS;

  protected readonly courseOptions = computed(() => {
    const scope = this.campusIds();
    return this.courses().filter((c) => scope.length === 0 || scope.includes(c.campusId));
  });

  protected readonly classOptions = computed(() => {
    const scope = this.campusIds();
    const courseIds = this.value().courseIds;
    return this.classes().filter(
      (c) =>
        (scope.length === 0 || scope.includes(c.campusId)) &&
        (courseIds.length === 0 || courseIds.includes(c.courseId)),
    );
  });

  protected readonly teacherOptions = computed(() => {
    const scope = this.campusIds();
    const courseIds = this.value().courseIds;
    const subjects = new Set(
      this.courses()
        .filter((c) => courseIds.includes(c.id))
        .map((c) => c.subjectId),
    );
    const list = this.teachers()
      .filter((t) => scope.length === 0 || t.campusIds.some((id) => scope.includes(id)))
      .filter((t) => subjects.size === 0 || t.subjectIds.some((id) => subjects.has(id)))
      .map((t) => ({ id: t.id, label: t.displayName }));
    return this.unassignedOption() ? [{ id: UNASSIGNED_TEACHER, label: '未指派' }, ...list] : list;
  });

  /** PrimeNG 的 `[options]` 收可變陣列（TS4104） */
  protected readonly studentOptions = computed(() => [...this.students()]);

  protected readonly timeOptionList = computed(() => this.timeOptions().map((t) => ({ t })));

  protected readonly dateRange = computed(() => {
    const { from, to } = this.value();
    return from ? [parseISO(from), ...(to ? [parseISO(to)] : [])] : null;
  });

  protected set<K extends keyof SessionConditions>(key: K, v: SessionConditions[K] | null): void {
    this.value.update((cur) => ({ ...cur, [key]: v ?? (Array.isArray(cur[key]) ? [] : null) }));
  }

  /** 換課程時，不屬於那些課程的班拿掉 */
  protected setCourses(ids: string[] | null): void {
    const courseIds = ids ?? [];
    const keep = new Set(
      this.classes()
        .filter((c) => courseIds.length === 0 || courseIds.includes(c.courseId))
        .map((c) => c.id),
    );
    this.value.update((cur) => ({
      ...cur,
      courseIds,
      classIds: cur.classIds.filter((id) => keep.has(id)),
    }));
  }

  /** 區間只選了起日時，迄日先等於起日（一天） */
  protected setRange(range: (Date | null)[] | null): void {
    const [a, b] = range ?? [];
    this.value.update((cur) => ({
      ...cur,
      from: a ? format(a, 'yyyy-MM-dd') : null,
      to: b ? format(b, 'yyyy-MM-dd') : a ? format(a, 'yyyy-MM-dd') : null,
    }));
  }

  protected studentMeta(s: Student): string {
    return [s.school?.name, GRADE[s.grade]].filter(Boolean).join(' · ');
  }

  protected filterEvent(query: string): Event {
    return { target: { value: query } } as unknown as Event;
  }
}
