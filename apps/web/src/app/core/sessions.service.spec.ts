import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { Observable } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SessionsService } from './sessions.service';

const MEALS = { cancel: ['m1'], keep: ['m2'], restore: [], drop: [] };

/** 預覽少了 `dryRun`，一打開視窗課就真的停掉；送出少了 `meals`，有人訂餐那天永遠 409（#3479） */
describe('SessionsService：單堂停課、調課送出去的內容', () => {
  let service: SessionsService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(SessionsService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const bodyOf = (call: Observable<unknown>, path: string) => {
    call.subscribe();
    const req = http.expectOne((r) => r.method === 'POST' && r.url.endsWith(path));
    req.flush({ success: true });
    return req.request.body;
  };

  it('停課預覽：只帶 dryRun', () => {
    expect(bodyOf(service.previewCancel('s1'), '/api/sessions/s1/cancel')).toEqual({
      dryRun: true,
    });
  });

  it('停課送出：帶原因與餐的選擇，不帶 dryRun', () => {
    const body = bodyOf(service.cancel('s1', '颱風假', MEALS), '/api/sessions/s1/cancel');
    expect(body).toEqual({ reason: '颱風假', meals: MEALS });
  });

  it('調課預覽：帶新日期、時間與 dryRun', () => {
    const call = service.previewReschedule('s1', '2027-02-03', '18:00', '20:00');
    expect(bodyOf(call, '/api/sessions/s1/reschedule')).toEqual({
      newSessionDate: '2027-02-03',
      newStartTime: '18:00',
      newEndTime: '20:00',
      dryRun: true,
    });
  });

  it('調課送出：帶新日期、時間、原因與餐的選擇，不帶 dryRun', () => {
    const call = service.reschedule('s1', '2027-02-03', '18:00', '20:00', '老師請假', MEALS);
    expect(bodyOf(call, '/api/sessions/s1/reschedule')).toEqual({
      newSessionDate: '2027-02-03',
      newStartTime: '18:00',
      newEndTime: '20:00',
      reason: '老師請假',
      meals: MEALS,
    });
  });
});
