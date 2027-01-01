import { inject } from '@angular/core';

import { AuthService } from './auth.service';
import { anyPermission } from './permission.guard';
import { RoutesCatalog, type RouteObj } from './smart-enums/routes-catalog';

const ADMIN_PAGES = RoutesCatalog.values.filter((r) => r.absolutePath.startsWith('/admin/'));

/** 網址是哪一頁；`students/new` 這種寫死的排在 `students/:id` 前面 */
export function adminPageOf(url: string): RouteObj | undefined {
  const parts = url.split(/[?#]/)[0].split('/');
  return ADMIN_PAGES.map((page) => ({ page, want: page.absolutePath.split('/') }))
    .filter(
      ({ want }) =>
        want.length === parts.length && want.every((w, i) => w.startsWith(':') || w === parts[i]),
    )
    .sort(
      (a, b) =>
        a.want.filter((w) => w.startsWith(':')).length -
        b.want.filter((w) => w.startsWith(':')).length,
    )[0]?.page;
}

/**
 * 「這個網址我進得去嗎」（#3705）：進不去的頁不放連結、只留文字。跟選單、`permissionGuard` 看同一張路由目錄。
 * 目錄裡沒有的（別的角色、舊網址）不擋。要在注入環境裡呼叫。
 */
export function injectCanOpen(): (url: string) => boolean {
  const auth = inject(AuthService);
  return (url) => anyPermission(adminPageOf(url)?.permission, (p) => auth.hasPermission(p));
}
