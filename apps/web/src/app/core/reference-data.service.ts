import { Injectable, inject, signal } from '@angular/core';
import { CampusesService, type Campus } from './campuses.service';
import { StaffService, type Staff } from './staff.service';
import { SubjectsService, type Subject } from './subjects.service';

type CacheKey = 'campuses' | 'subjects' | 'teachers';

/**
 * App-level reference data cache.
 * Lazily loads campuses, subjects, and teachers on first request;
 * subsequent calls within the same session reuse the cached signal values.
 * Call invalidate() after mutations to force a fresh fetch on the next access.
 */
@Injectable({ providedIn: 'root' })
export class ReferenceDataService {
  private readonly campusesApi = inject(CampusesService);
  private readonly subjectsApi = inject(SubjectsService);
  private readonly staffApi = inject(StaffService);

  readonly campuses = signal<Campus[]>([]);
  /**
   * 分校清單的第一次讀取有結果了沒（成功或失敗）。`campuses()` 是 `[]` 時分不出「還沒載到」與
   * 「這個機構沒有分校」—— 帳務頁要等它，才不會先不帶分校打一輪、再被換分校重打（#2735 C2a）
   */
  readonly campusesLoaded = signal(false);
  readonly subjects = signal<Subject[]>([]);
  readonly teachers = signal<Staff[]>([]);
  /**
   * 最近一次讀取失敗了（成功或重新讀取時清掉）。`[]` 分不出「讀不到」與「真的沒有」——
   * 課程管理頁要把「沒有讀到分校清單」與「你沒有可以管理的分校」分開寫（G4／V5）
   */
  readonly campusesFailed = signal(false);
  readonly subjectsFailed = signal(false);
  readonly teachersFailed = signal(false);

  private readonly loaded: Record<CacheKey, boolean> = {
    campuses: false,
    subjects: false,
    teachers: false,
  };

  loadCampuses(): void {
    if (this.loaded['campuses']) return;
    this.loaded['campuses'] = true;
    this.campusesApi.list({ isActive: true, pageSize: 0 }).subscribe({
      next: (res) => {
        this.campuses.set(res.data);
        this.campusesFailed.set(false);
        this.campusesLoaded.set(true);
      },
      // 讀不到也要放行：等它的頁不能永遠停在骨架（頂欄自己會再試）
      error: () => {
        this.loaded['campuses'] = false;
        this.campusesFailed.set(true);
        this.campusesLoaded.set(true);
      },
    });
  }

  loadSubjects(): void {
    if (this.loaded['subjects']) return;
    this.loaded['subjects'] = true;
    this.subjectsApi.list().subscribe({
      next: (res) => {
        this.subjects.set(res.data);
        this.subjectsFailed.set(false);
      },
      error: () => {
        this.loaded['subjects'] = false;
        this.subjectsFailed.set(true);
      },
    });
  }

  loadTeachers(): void {
    if (this.loaded['teachers']) return;
    this.loaded['teachers'] = true;
    this.staffApi.list({ status: 'active', role: 'teacher', pageSize: 0 }).subscribe({
      next: (res) => {
        this.teachers.set(res.data);
        this.teachersFailed.set(false);
      },
      error: () => {
        this.loaded['teachers'] = false;
        this.teachersFailed.set(true);
      },
    });
  }

  invalidate(key: CacheKey): void {
    this.loaded[key] = false;
  }

  invalidateAll(): void {
    this.loaded['campuses'] = false;
    this.loaded['subjects'] = false;
    this.loaded['teachers'] = false;
  }
}
