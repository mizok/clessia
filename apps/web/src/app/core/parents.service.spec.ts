import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import { ParentsService, type BatchImportRow } from './parents.service';

/** #2849：匯入家長選了班 → body 帶 `enroll`；沒選就不帶這個 key（後端照舊只建人） */
describe('ParentsService.batchImport', () => {
  const ROW: BatchImportRow = {
    parentName: '李大華',
    parentPhone: '0987654321',
    studentName: '李小華',
    studentGrade: 'J2',
    studentSchool: '示範國中',
  };

  function setup() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    return { service: TestBed.inject(ParentsService), http: TestBed.inject(HttpTestingController) };
  }

  it('選了班：body 帶 rows 與 enroll', () => {
    const { service, http } = setup();
    const enroll = {
      classId: 'class-1',
      billingMode: 'monthly' as const,
      feeTemplateId: 'fee-1',
    };
    service.batchImport([ROW], enroll).subscribe();
    const req = http.expectOne((r) => r.url.endsWith('/api/parents/batch-import'));
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({ rows: [ROW], enroll });
    http.verify();
  });

  it('沒選班：body 只有 rows', () => {
    const { service, http } = setup();
    service.batchImport([ROW]).subscribe();
    const req = http.expectOne((r) => r.url.endsWith('/api/parents/batch-import'));
    expect(req.request.body).toEqual({ rows: [ROW] });
    http.verify();
  });
});
