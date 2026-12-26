import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import { LeaveService, brokenStreaksNotice } from './leave.service';

describe('LeaveService.list —— 課程／開課班（#1100 #31）', () => {
  let service: LeaveService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(LeaveService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('帶 classId、courseId', () => {
    service.list({ classId: 'class-1', courseId: 'course-1' }).subscribe();
    const req = http.expectOne((r) => /\/api\/leaves$/.test(r.url));
    expect(req.request.params.get('classId')).toBe('class-1');
    expect(req.request.params.get('courseId')).toBe('course-1');
    req.flush({ data: [], meta: { total: 0, page: 1, pageSize: 20, totalPages: 0 } });
  });

  it('沒選就不帶', () => {
    service.list({}).subscribe();
    const req = http.expectOne((r) => /\/api\/leaves$/.test(r.url));
    expect(req.request.params.has('classId')).toBe(false);
    expect(req.request.params.has('courseId')).toBe(false);
    req.flush({ data: [], meta: { total: 0, page: 1, pageSize: 20, totalPages: 0 } });
  });
});

describe('brokenStreaksNotice（R11：刪假或改短拆掉了已處理的連續請假段）', () => {
  it('沒有被拆掉的段（或 API 沒回，例如沒有財務權限）：不提示', () => {
    expect(brokenStreaksNotice({ brokenStreaks: [] })).toBeNull();
    expect(brokenStreaksNotice({})).toBeNull();
    expect(brokenStreaksNotice(null)).toBeNull();
  });

  it('有：warn，寫出日期與要回頭看費用；文案不寫「財務」角色', () => {
    const n = brokenStreaksNotice({
      brokenStreaks: [
        { firstDay: '2026-12-28', lastDay: '2026-12-30' },
        { firstDay: '2027-01-04', lastDay: '2027-01-06' },
      ],
    })!;
    expect(n.severity).toBe('warn');
    expect(n.summary).toBe('連續請假不成立了');
    expect(n.detail).toBe(
      '12/28–12/30、1/4–1/6標過已處理，先前調過的費用可能要改回。到學生的帳單看明細。',
    );
    expect(`${n.summary}${n.detail}`).not.toContain('財務');
  });
});
