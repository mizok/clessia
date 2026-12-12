import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { StatusPillComponent } from './status-pill.component';

@Component({
  imports: [StatusPillComponent],
  template: `<app-status-pill [active]="active()" />`,
})
class HostComponent {
  readonly active = signal(true);
}

describe('StatusPillComponent', () => {
  async function render(active: boolean) {
    await TestBed.configureTestingModule({ imports: [HostComponent] }).compileComponents();
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.active.set(active);
    await fixture.whenStable();
    return fixture.nativeElement.querySelector('.status-pill') as HTMLElement;
  }

  it('啟用：寫「啟用」、active tone', async () => {
    const pill = await render(true);

    expect(pill.textContent?.trim()).toBe('啟用');
    expect(pill.classList).toContain('status-pill--active');
  });

  it('停用：寫「停用」、inactive tone', async () => {
    const pill = await render(false);

    expect(pill.textContent?.trim()).toBe('停用');
    expect(pill.classList).toContain('status-pill--inactive');
  });
});
