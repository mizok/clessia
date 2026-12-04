import { Component, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';

import { externalBrowserHref } from './join.util';

/**
 * 落點頁畫得出來只有兩種情況（一般瀏覽器在 `joinRedirectGuard` 就導走了）：
 * LINE 內建瀏覽器 → 「即將轉至系統瀏覽器」的卡（蓋在殼層上，不是一頁）；沒有 t → 連結不完整。見 `join.util.ts`。
 */
@Component({
  selector: 'app-join',
  templateUrl: './join.component.html',
  host: { class: 'u-centered-flex' },
})
export class JoinComponent {
  protected readonly hasToken = !!inject(ActivatedRoute).snapshot.queryParamMap.get('t');
  protected readonly externalHref = externalBrowserHref(window.location.href);
}
