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
    ariaLabel="關聯學生"
  />`,
})
class HostComponent {
  value: string[] = [];
}

describe('MultiAutocompleteA11yDirective', () => {
  it('外層 listbox／option 改 role=none，輸入框仍是有名字的 combobox（axe aria-input-field-name、nested-interactive）', async () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.p-autocomplete-input-multiple')?.getAttribute('role')).toBe('none');
    expect(el.querySelector('.p-autocomplete-input-chip')?.getAttribute('role')).toBe('none');
    expect(el.querySelector('.p-autocomplete-input-multiple')?.hasAttribute('aria-orientation')).toBe(false);
    const input = el.querySelector('input[role="combobox"]');
    expect(input?.getAttribute('aria-label')).toBe('關聯學生');
  });
});
