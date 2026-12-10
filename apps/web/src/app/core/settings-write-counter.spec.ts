import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { Observable } from 'rxjs';
import { CampusesService } from './campuses.service';
import { SchoolsService } from './schools.service';
import { SubjectsService } from './subjects.service';

/**
 * 設定殼的標題與分頁筆數靠這三支服務的 `changed` 重抓（#2962 第 18 列）：
 * 新增、修改、刪除**成功**才 +1；失敗不算，讀取不算。
 */
describe('設定三支服務的寫入計數（changed）', () => {
  let http: HttpTestingController;
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const run = (svc: { changed: () => number }, call: () => Observable<unknown>, ok = true) => {
    const before = svc.changed();
    call().subscribe({ error: () => undefined });
    const req = http.match(() => true)[0]!;
    if (ok) req.flush({ data: {}, success: true });
    else req.flush({ error: 'x' }, { status: 500, statusText: 'x' });
    return svc.changed() - before;
  };

  it('分校：create／update／delete 成功各 +1；失敗與 list 不加', () => {
    const s = TestBed.inject(CampusesService);
    expect(run(s, () => s.create({ name: 'A' } as never))).toBe(1);
    expect(run(s, () => s.update('c1', { isActive: false }))).toBe(1);
    expect(run(s, () => s.delete('c1'))).toBe(1);
    expect(run(s, () => s.update('c1', { isActive: false }), false)).toBe(0);
    expect(run(s, () => s.list())).toBe(0);
  });

  it('學校：create／update／delete 成功各 +1', () => {
    const s = TestBed.inject(SchoolsService);
    expect(run(s, () => s.create({ name: 'A' } as never))).toBe(1);
    expect(run(s, () => s.update('s1', { isActive: false } as never))).toBe(1);
    expect(run(s, () => s.delete('s1'))).toBe(1);
    expect(run(s, () => s.delete('s1'), false)).toBe(0);
  });

  it('科目：create／update／delete 成功各 +1', () => {
    const s = TestBed.inject(SubjectsService);
    expect(run(s, () => s.create('數學'))).toBe(1);
    expect(run(s, () => s.update('j1', '英文'))).toBe(1);
    expect(run(s, () => s.delete('j1'))).toBe(1);
    expect(run(s, () => s.create('x'), false)).toBe(0);
  });
});
