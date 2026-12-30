import { Injectable } from '@angular/core';
import type { GradeLevel } from '@core/students.service';

/**
 * 離開學生列表時的篩選快照，導回後還原（#2396 L4：手機整頁學生表單存完回來不重設；
 * 點進學生詳情再回來也保留）。同 courses 的 CoursesFilterStateService
 */
@Injectable({ providedIn: 'root' })
export class StudentsFilterStateService {
  searchQuery = '';
  selectedGrade: GradeLevel | null = null;
  statusFilter: 'active' | 'inactive' | 'all' = 'active';
  schoolMismatch = false;
  cardFilter: 'without' | 'today' | null = null;
  /** 從分校設定點「N 位還沒有卡」（#3492）：下次進學生頁只篩這個，用過就清掉 */
  openWithoutCard = false;
}
