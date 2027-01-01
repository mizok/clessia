import { TestBed } from '@angular/core/testing';

import { AuthService } from './auth.service';
import { adminPageOf, injectCanOpen } from './page-access';
import { RoutesCatalog } from './smart-enums/routes-catalog';

function canOpen(permissions: string[]): (url: string) => boolean {
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthService,
        useValue: { hasPermission: (p: string) => permissions.includes(p) },
      },
    ],
  });
  return TestBed.runInInjectionContext(injectCanOpen);
}

describe('page-access：這個網址進得去嗎', () => {
  it('寫死的網址先於帶編號的：新增學生不會被當成學生詳情；問號後面不影響', () => {
    expect(adminPageOf('/admin/students/new')).toBe(RoutesCatalog.ADMIN_STUDENT_NEW);
    expect(adminPageOf('/admin/students/s1?tab=x')).toBe(RoutesCatalog.ADMIN_STUDENT_DETAIL);
  });

  it('目錄裡沒有的網址不擋', () => {
    expect(canOpen([])('/teacher/schedule')).toBe(true);
  });
});
