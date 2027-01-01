import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, RouterOutlet, provideRouter, type Routes } from '@angular/router';

import { AuthService } from '@core/auth.service';
import { injectCanOpen } from '@core/page-access';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { LEVEL_PERMISSIONS } from '@core/staff.service';
import { ADMIN_ROUTES } from '@features/admin/admin.routes';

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

describe('連結要不要放：普通管理員', () => {
  it('普通管理員進得去的就是這幾頁，不多不少', () => {
    const open = canOpen(['basic_operations']);
    const pages = RoutesCatalog.values
      .map((r) => r.absolutePath)
      .filter((path) => path.startsWith('/admin/'));
    expect(pages.filter(open).sort()).toEqual([...BASIC_PAGES].sort());
  });
});

@Component({ template: '<router-outlet />', imports: [RouterOutlet] })
class BlankPage {}

/** 真的那張路由表，頁面換成空白、只留看權限的守衛（建置進度、離開確認跟級別無關） */
function blank(routes: Routes): Routes {
  return routes.map(({ loadComponent, component, canActivate, canDeactivate, ...route }) => ({
    ...route,
    ...(loadComponent || component ? { component: BlankPage } : {}),
    canActivate: canActivate?.filter((guard) => Object.hasOwn(guard as object, 'permission')),
    ...(route.children ? { children: blank(route.children) } : {}),
  }));
}

/** 進去後會換到別的網址的三頁 */
const LANDS_ON: Record<string, string> = {
  '/admin/attendance': '/admin/sessions',
  '/admin/grades': '/admin/grades/exams',
  '/admin/settings': '/admin/settings/general',
};

const ADMIN_PATHS = RoutesCatalog.values
  .map((r) => r.absolutePath)
  .filter((path) => path.startsWith('/admin/'));

async function landing(permissions: readonly string[], path: string): Promise<string> {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: 'admin', children: blank(ADMIN_ROUTES) }]),
      {
        provide: AuthService,
        useValue: {
          hasPermission: (p: string) => permissions.includes(p),
          isAuthenticatedWhenReady: async () => true,
          activeRole: () => 'admin',
        },
      },
    ],
  });
  TestBed.createComponent(BlankPage);
  const router = TestBed.inject(Router);
  await router.navigateByUrl(path.replace(':type', 'academy').replace(/:\w+/g, 'x1'));
  return router.url;
}

describe('直接打網址：每一頁都真的走一次（#3705）', () => {
  const at = (path: string) =>
    LANDS_ON[path] ?? path.replace(':type', 'academy').replace(/:\w+/g, 'x1');

  it.each(ADMIN_PATHS)('普通 %s：進得去就留在那頁，進不去回儀表板', async (path) => {
    expect(await landing(LEVEL_PERMISSIONS.basic, path)).toBe(
      BASIC_PAGES.includes(path) ? at(path) : '/admin/dashboard',
    );
  });

  it.each(ADMIN_PATHS)('高級 %s：進得去', async (path) => {
    expect(await landing(LEVEL_PERMISSIONS.advanced, path)).toBe(at(path));
  });
});
