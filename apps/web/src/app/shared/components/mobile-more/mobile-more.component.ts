import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import type { MenuItem } from 'primeng/api';

import { PopupMenuComponent } from '../popup-menu/popup-menu.component';

/**
 * 手機（<640）工具列的「⋯」：手機減法折進來的動作都收在這裡（#3204，盤點表
 * `kb/wiki/specs/sitemap/_shared/mobile-subtraction.md`）。桌機不出現，桌機的入口由頁面自己留著。
 */
@Component({
  selector: 'app-mobile-more',
  imports: [PopupMenuComponent],
  template: `
    <button
      type="button"
      class="hover-pad inline-flex size-11 shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent text-zinc-700 hover:before:bg-zinc-100 hover:text-zinc-900"
      [attr.aria-label]="label()"
      (click)="menu.toggle($event)"
    >
      <i class="pi pi-ellipsis-h" aria-hidden="true"></i>
    </button>
    <app-popup-menu #menu [model]="model()" />
  `,
  host: { class: 'inline-flex min-[640.02px]:hidden' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MobileMoreComponent {
  readonly model = input.required<readonly MenuItem[]>();
  readonly label = input('更多動作');
}
