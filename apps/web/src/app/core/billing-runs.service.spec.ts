import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { environment } from '@env/environment';

import { BillingRunsService } from './billing-runs.service';

const url = `${environment.apiUrl}/api/billing-runs/preview`;

function setup() {
  TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
  return {
    service: TestBed.inject(BillingRunsService),
    http: TestBed.inject(HttpTestingController),
  };
}

// 開帳入口搬家③：色面「預計約」、儀表板提醒跟頂欄分校走 —— 分校要真的送到後端
describe('BillingRunsService.preview', () => {
  it('帶分校：?campusId= 真的送出，body 是開帳條件', () => {
    const { service, http } = setup();
    service.preview({ periodMonth: '2026-12' }, 'campus-a').subscribe();
    const req = http.expectOne((r) => r.url === url);
    expect(req.request.method).toBe('POST');
    expect(req.request.params.get('campusId')).toBe('campus-a');
    expect(req.request.body).toEqual({ periodMonth: '2026-12' });
    http.verify();
  });

  it('不帶分校（全部分校／工具列）：不送 campusId', () => {
    const { service, http } = setup();
    service.preview({ periodMonth: '2026-12' }).subscribe();
    const req = http.expectOne((r) => r.url === url);
    expect(req.request.params.has('campusId')).toBe(false);
    http.verify();
  });
});

// #2924 A2：整批開帳只開頂欄那間 —— 開帳打的就是這支，分校要真的送到後端
describe('BillingRunsService.run', () => {
  const runUrl = `${environment.apiUrl}/api/billing-runs`;

  it('帶分校：POST ?campusId= 真的送出，body 是開帳條件', () => {
    const { service, http } = setup();
    service.run({ periodMonth: '2026-12' }, 'c-1').subscribe();
    const req = http.expectOne((r) => r.url === runUrl);
    expect(req.request.method).toBe('POST');
    expect(req.request.params.get('campusId')).toBe('c-1');
    expect(req.request.body).toEqual({ periodMonth: '2026-12' });
    http.verify();
  });

  it('不帶分校（機構沒有分校）：不送 campusId', () => {
    const { service, http } = setup();
    service.run({ periodMonth: '2026-12' }).subscribe();
    const req = http.expectOne((r) => r.url === runUrl);
    expect(req.request.params.has('campusId')).toBe(false);
    http.verify();
  });
});
