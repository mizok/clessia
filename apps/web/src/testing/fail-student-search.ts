import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { StudentsService } from '@core/students.service';
import { throwError } from 'rxjs';
import { vi } from 'vitest';

import { typeSearch } from './type-search';

/** 在 `app-student-autocomplete` 打一個字、讓查詢回 500，回傳欄位下方寫的原因（#3734） */
export async function failStudentSearch(
  fixture: ComponentFixture<unknown>,
): Promise<string | undefined> {
  vi.spyOn(TestBed.inject(StudentsService), 'list').mockReturnValueOnce(
    throwError(() => ({ status: 500 })),
  );
  vi.useFakeTimers();
  try {
    await typeSearch(fixture, 'app-student-autocomplete input', '王');
  } finally {
    vi.useRealTimers();
  }
  return (fixture.nativeElement as HTMLElement)
    .querySelector('app-student-autocomplete [data-part="student-search-error"]')
    ?.textContent?.trim();
}

export const STUDENT_SEARCH_FAILED = '系統出了點問題，還不知道有沒有這位學生。請稍後再搜尋一次。';
