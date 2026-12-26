import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { AuthService } from '@core/auth.service';

import { AuditLogButtonComponent } from './audit-log-button.component';

@Component({
  imports: [AuditLogButtonComponent],
  template: `<app-audit-log-button (opened)="opened = opened + 1" />`,
})
class HostComponent {
  opened = 0;
}

describe('AuditLogButtonComponent（#2006）', () => {
  let permissions: string[];
  beforeEach(() => {
    permissions = ['view_reports'];
    TestBed.configureTestingModule({
      providers: [
        {
          provide: AuthService,
          useValue: { hasPermission: (p: string) => permissions.includes(p) },
        },
      ],
    });
  });

  it('沒有權限看操作紀錄（API 要 view_reports）就不渲染鈕（#3394）', () => {
    permissions = ['basic_operations'];
    const f = TestBed.createComponent(HostComponent);
    f.detectChanges();
    expect((f.nativeElement as HTMLElement).querySelector('button')).toBeNull();
  });

  it('時鐘圖示鈕，名稱是「操作紀錄」；點了送出 opened', () => {
    const f = TestBed.createComponent(HostComponent);
    f.detectChanges();
    const btn = (f.nativeElement as HTMLElement).querySelector('button')!;
    expect(btn.getAttribute('aria-label')).toBe('操作紀錄');
    expect(btn.getAttribute('title')).toBe('操作紀錄');
    expect(btn.querySelector('.pi-clock')).not.toBeNull();
    // #2651 H10：不再只有圖示 —— 看得見的字說它是什麼。桌機全名、手機短字（390 寬帶全名會擠爆同列搜尋框），
    // 兩段各自只在自己的寬度出現
    const labels = [...btn.querySelectorAll('span')].map((s) => ({
      text: s.textContent?.trim(),
      cls: [...s.classList],
    }));
    expect(labels).toEqual([
      { text: '紀錄', cls: ['wide:hidden'] },
      { text: '操作紀錄', cls: ['max-wide:hidden'] },
    ]);
    btn.click();
    expect(f.componentInstance.opened).toBe(1);
  });
});
