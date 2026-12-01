import { ComponentFixture, TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';

import { EmptyStateComponent } from './empty-state.component';

describe('EmptyStateComponent 標題層級', () => {
  function render(level?: 2 | 3): HTMLElement {
    const fixture: ComponentFixture<EmptyStateComponent> =
      TestBed.createComponent(EmptyStateComponent);
    fixture.componentRef.setInput('title', '目前沒有資料');
    if (level) {
      fixture.componentRef.setInput('headingLevel', level);
    }
    fixture.detectChanges();
    return fixture.nativeElement;
  }

  it('預設是 h3', () => {
    const el = render();
    expect(el.querySelector('h3')?.textContent).toContain('目前沒有資料');
    expect(el.querySelector('h2')).toBeNull();
  });

  it('headingLevel=2 時是 h2、沒有 h3', () => {
    const el = render(2);
    expect(el.querySelector('h2')?.textContent).toContain('目前沒有資料');
    expect(el.querySelector('h3')).toBeNull();
  });
});
