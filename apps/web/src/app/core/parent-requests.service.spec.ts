import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { Observable } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ParentRequestsService } from './parent-requests.service';

const MEALS = { cancel: ['m1'], keep: ['m2'], restore: [], drop: [] };
const PICKED = { classId: 'c1', sessionIds: ['s1'] };

/** 預覽少了 `dryRun`，試聽就真的取消、真的開單；送出少了 `meals`，那天有便當的永遠 409（#3765） */
describe('ParentRequestsService：試聽取消、安排送出去的內容', () => {
  let service: ParentRequestsService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(ParentRequestsService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const bodyOf = (call: Observable<unknown>, method: string, path: string) => {
    call.subscribe();
    const req = http.expectOne((r) => r.method === method && r.url.endsWith(path));
    req.flush({});
    return req.request.body;
  };

  it('取消、退回待處理：預覽帶 dryRun；送出帶便當的選擇、不帶 dryRun', () => {
    const path = '/trial/t1';
    expect(bodyOf(service.previewTrialStatus('t1', 'cancelled'), 'PATCH', path)).toEqual({
      status: 'cancelled',
      dryRun: true,
    });
    expect(bodyOf(service.setTrialStatus('t1', 'pending', MEALS), 'PATCH', path)).toEqual({
      status: 'pending',
      meals: MEALS,
    });
  });

  it('安排、改安排：預覽帶 dryRun；送出照給的內容', () => {
    const path = '/trial/t1/schedule';
    expect(bodyOf(service.previewScheduleTrial('t1', PICKED), 'POST', path)).toEqual({
      ...PICKED,
      dryRun: true,
    });
    const body = { ...PICKED, fee: 300, meals: MEALS };
    expect(bodyOf(service.scheduleTrial('t1', body), 'POST', path)).toEqual(body);
  });
});
