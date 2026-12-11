import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { environment } from '@env/environment';
import { SetupProgressService } from './setup-progress.service';

/**
 * `complete` 是「開始使用」列不列（NavigationService）與兩支 guard「完成過就不再問」的唯一來源：
 * get／setSkipped 成功都要寫它，失敗不動它。
 */
describe('SetupProgressService.complete', () => {
  const url = `${environment.apiUrl}/api/setup-progress`;
  let svc: SetupProgressService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    svc = TestBed.inject(SetupProgressService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  it('還沒讀過是 null', () => {
    expect(svc.complete()).toBeNull();
  });

  it('get 回未完成 → false；再 get 回完成 → true', () => {
    svc.get().subscribe();
    http.expectOne(url).flush({ steps: [], complete: false });
    expect(svc.complete()).toBe(false);
    svc.get().subscribe();
    http.expectOne(url).flush({ steps: [], complete: true });
    expect(svc.complete()).toBe(true);
  });

  it('setSkipped 的回應也寫進去（略過最後一步＝完成）', () => {
    svc.setSkipped('staff', true).subscribe();
    const req = http.expectOne(`${url}/skipped`);
    expect(req.request.method).toBe('PUT');
    expect(req.request.body).toEqual({ key: 'staff', skipped: true });
    req.flush({ steps: [], complete: true });
    expect(svc.complete()).toBe(true);
  });

  it('讀失敗不動它（保持 null，選單不列、guard 下次再問）', () => {
    svc.get().subscribe({ error: () => undefined });
    http.expectOne(url).flush('x', { status: 500, statusText: 'err' });
    expect(svc.complete()).toBeNull();
  });
});
