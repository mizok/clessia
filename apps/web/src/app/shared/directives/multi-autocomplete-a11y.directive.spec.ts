import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AutoCompleteModule } from 'primeng/autocomplete';
import { FormsModule } from '@angular/forms';
import { MultiAutocompleteA11yDirective } from './multi-autocomplete-a11y.directive';

@Component({
  imports: [AutoCompleteModule, FormsModule, MultiAutocompleteA11yDirective],
  template: `<p-autocomplete
    appMultiAutocompleteA11y
    [multiple]="true"
    [(ngModel)]="value"
    [suggestions]="[]"
    optionLabel="name"
    ariaLabel="關聯學生"
  />`,
})
class HostComponent {
  value: { name: string }[] = [];
}

describe('MultiAutocompleteA11yDirective', () => {
  it('外層 listbox／option 改 role=none，輸入框仍是有名字的 combobox（axe aria-input-field-name、nested-interactive）', async () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.p-autocomplete-input-multiple')?.getAttribute('role')).toBe('none');
    expect(el.querySelector('.p-autocomplete-input-chip')?.getAttribute('role')).toBe('none');
    expect(
      el.querySelector('.p-autocomplete-input-multiple')?.hasAttribute('aria-orientation'),
    ).toBe(false);
    const input = el.querySelector('input[role="combobox"]');
    expect(input?.getAttribute('aria-label')).toBe('關聯學生');
  });

  it('已選的 chip 與重畫之後（再選一筆）仍是 role=none，沒有孤兒 option（axe aria-required-parent）', async () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.value = [{ name: '甲' }];
    fixture.detectChanges();
    await fixture.whenStable(); // ngModel 的 writeValue 是 microtask
    fixture.detectChanges();
    await fixture.whenStable();
    const el: HTMLElement = fixture.nativeElement;
    const roles = () =>
      [...el.querySelectorAll('.p-autocomplete-chip-item, .p-autocomplete-input-multiple')].map(
        (n) => n.getAttribute('role'),
      );
    expect(el.querySelectorAll('.p-autocomplete-chip-item').length).toBe(1);
    expect(roles().every((r) => r === 'none')).toBe(true);

    fixture.componentInstance.value = [{ name: '甲' }, { name: '乙' }];
    fixture.changeDetectorRef.markForCheck();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r)); // MutationObserver 的 microtask
    expect(el.querySelectorAll('.p-autocomplete-chip-item').length).toBe(2);
    expect(roles().every((r) => r === 'none')).toBe(true);
    expect(el.querySelector('[role="option"]')).toBeNull();
  });
});
