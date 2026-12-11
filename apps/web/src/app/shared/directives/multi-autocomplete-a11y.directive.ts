import { DestroyRef, Directive, ElementRef, afterNextRender, inject } from '@angular/core';

/**
 * 掛在 `<p-autocomplete [multiple]="true">` 上：PrimeNG 多選把輸入框包在 `ul[role=listbox] > li[role=option]` 裡，
 * 而真正有名字、能操作的是裡面那個 `input[role=combobox]`。外層沒名字（axe aria-input-field-name）、
 * option 裡又有可互動的 input（axe nested-interactive）。外層兩層對輔助科技沒有意義，改成 `role=none`；
 * 已選的 chip（`.p-autocomplete-chip-item`，原本 `role=option`）父層不再是 listbox，一併改 `role=none`（axe aria-required-parent）。
 * 輸入框的名字照舊由 `ariaLabel`／`label for` 給。
 *
 * PrimeNG 增減選取時會重畫那兩層，所以用 MutationObserver 補。
 */
@Directive({ selector: 'p-autocomplete[appMultiAutocompleteA11y]' })
export class MultiAutocompleteA11yDirective {
  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const fix = () => {
      for (const el of host.querySelectorAll<HTMLElement>(
        '.p-autocomplete-input-multiple, .p-autocomplete-input-chip, .p-autocomplete-chip-item',
      ))
        if (el.getAttribute('role') !== 'none') {
          el.setAttribute('role', 'none');
          el.removeAttribute('aria-orientation'); // role=none 不允許（axe aria-allowed-attr）
        }
    };
    const observer = new MutationObserver(fix);
    afterNextRender(() => {
      fix();
      observer.observe(host, { childList: true, subtree: true });
    });
    inject(DestroyRef).onDestroy(() => observer.disconnect());
  }
}
