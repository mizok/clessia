import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';

import { AuditLogButtonComponent } from './audit-log-button.component';

@Component({
  imports: [AuditLogButtonComponent],
  template: `<app-audit-log-button (opened)="opened = opened + 1" />`,
})
class HostComponent {
  opened = 0;
}

describe('AuditLogButtonComponent（#2006）', () => {
  it('時鐘圖示鈕，名稱是「操作紀錄」；點了送出 opened', () => {
    const f = TestBed.createComponent(HostComponent);
    f.detectChanges();
    const btn = (f.nativeElement as HTMLElement).querySelector('button')!;
    expect(btn.getAttribute('aria-label')).toBe('操作紀錄');
    expect(btn.getAttribute('title')).toBe('操作紀錄');
    expect(btn.querySelector('.pi-clock')).not.toBeNull();
    // #2651 H10：不再只有圖示 —— 看得見的字說它是什麼（手機用短字，見模板）
    expect(btn.textContent).toContain('紀錄');
    btn.click();
    expect(f.componentInstance.opened).toBe(1);
  });
});
