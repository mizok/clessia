import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { AuthService, type UserRole } from '@core/auth.service';
import { SettingSourceComponent, type SettingSourceKey } from './setting-source.component';

@Component({
  imports: [SettingSourceComponent],
  template: `<app-setting-source [value]="value" [setting]="setting" />`,
})
class HostComponent {
  value = '行政點名';
  setting: SettingSourceKey = 'attendance-responsible';
}

function render(role: UserRole, permissions: string[], setting?: SettingSourceKey) {
  TestBed.configureTestingModule({
    imports: [HostComponent],
    providers: [
      provideRouter([]),
      {
        provide: AuthService,
        useValue: {
          activeRole: signal(role),
          hasPermission: (p: string) => permissions.includes(p) || permissions.includes('*'),
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(HostComponent);
  if (setting) fixture.componentInstance.setting = setting;
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  return {
    text: el.textContent!.replace(/\s+/g, ' ').trim(),
    link: el.querySelector('a'),
  };
}

describe('SettingSourceComponent（易用性第 5 線，#2991）', () => {
  it('有 manage_org_settings 的管理員：「依設定：行政點名 · 改設定」，連到一般分頁的「誰負責點名」段', () => {
    const { text, link } = render('admin', ['manage_org_settings']);
    expect(text).toBe('依設定：行政點名 · 改設定');
    expect(link?.getAttribute('href')).toBe('/admin/settings/general#attendance-responsible');
  });

  it('點名方式連到分校分頁（每間分校各自設）', () => {
    const { link } = render('admin', ['*'], 'attendance-mode');
    expect(link?.getAttribute('href')).toBe('/admin/settings/campuses');
  });

  it('沒有權限的管理員：只有「依設定：…」，沒有連結', () => {
    const { text, link } = render('admin', ['manage_finance']);
    expect(text).toBe('依設定：行政點名');
    expect(link).toBeNull();
  });

  it.each<UserRole>(['teacher', 'parent'])('%s：只有文字（就算帳號也有管理權限）', (role) => {
    const { text, link } = render(role, ['*']);
    expect(text).toBe('依設定：行政點名');
    expect(link).toBeNull();
  });
});
