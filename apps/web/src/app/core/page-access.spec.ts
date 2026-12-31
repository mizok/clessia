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

/** 普通管理員進得去的頁，手寫：跟路由目錄對，誰改了分級都要來這裡改一次（#3705） */
const BASIC_PAGES = [
  '/admin/dashboard',
  '/admin/sessions',
  '/admin/sessions/week',
  '/admin/changes',
  '/admin/attendance',
  '/admin/students',
  '/admin/students/:id',
  '/admin/leave',
  '/admin/contact-book',
  '/admin/checkin',
  '/admin/grades',
  '/admin/grades/exams',
  '/admin/grades/exams/:type/:id/scores',
  '/admin/grades/overview',
  '/admin/grades/overview/student',
  '/admin/grades/overview/class',
  '/admin/grades/overview/exam',
  '/admin/notifications',
  '/admin/me',
];

describe('page-access：這個網址進得去嗎', () => {
  it('普通管理員進得去的就是這幾頁，不多不少', () => {
    const open = canOpen(['basic_operations']);
    const pages = RoutesCatalog.values
      .map((r) => r.absolutePath)
      .filter((path) => path.startsWith('/admin/'));
    expect(pages.filter(open).sort()).toEqual([...BASIC_PAGES].sort());
  });

  it('寫死的網址先於帶編號的：新增學生不會被當成學生詳情；問號後面不影響', () => {
    expect(adminPageOf('/admin/students/new')).toBe(RoutesCatalog.ADMIN_STUDENT_NEW);
    expect(adminPageOf('/admin/students/s1?tab=x')).toBe(RoutesCatalog.ADMIN_STUDENT_DETAIL);
  });

  it('目錄裡沒有的網址不擋', () => {
    expect(canOpen([])('/teacher/schedule')).toBe(true);
  });
});
