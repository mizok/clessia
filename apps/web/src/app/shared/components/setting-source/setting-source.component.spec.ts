import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { DynamicDialogRef } from 'primeng/dynamicdialog';
import { AuthService, type UserRole } from '@core/auth.service';
import {
  SettingSourceComponent,
  prorationSourceValue,
  type SettingSourceKey,
} from './setting-source.component';

@Component({
  imports: [SettingSourceComponent],
  template: `<app-setting-source [value]="value" [setting]="setting" />`,
})
class HostComponent {
  value = '行政點名';
  setting: SettingSourceKey = 'attendance-responsible';
}

function render(
  role: UserRole,
  permissions: string[],
  setting?: SettingSourceKey,
  dialogRef?: { close: () => void },
) {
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
      ...(dialogRef ? [{ provide: DynamicDialogRef, useValue: dialogRef }] : []),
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

  it('收款帳戶連到分校分頁（每間分校各自填）', () => {
    const { link } = render('admin', ['*'], 'payment-info');
    expect(link?.getAttribute('href')).toBe('/admin/settings/campuses');
  });

  // 手動開一張、帳單詳情是 PrimeNG 動態對話框：換頁不會帶走它，會蓋在設定頁上
  it('在動態對話框裡：點「改設定」先關掉對話框', () => {
    const close = vi.fn();
    const { link } = render('admin', ['*'], 'finance', { close });
    // 真的導覽是非同步的，測試拆掉後才 reject（NG0205）——這裡只驗關對話框
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    link!.click();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  // #3001 退件：門檻對齊 API 的寫入檢查，不給點了才發現改不了的連結
  describe('改設定的門檻依設定而定', () => {
    it('帳務（finance）：只有 manage_org_settings、沒有 manage_finance → 只有文字', () => {
      const { text, link } = render('admin', ['manage_org_settings'], 'finance');
      expect(text).toBe('依設定：行政點名');
      expect(link).toBeNull();
    });

    it('帳務（finance）：兩個都有 → 有連結', () => {
      const { link } = render('admin', ['manage_org_settings', 'manage_finance'], 'finance');
      expect(link?.getAttribute('href')).toBe('/admin/settings/general#finance');
    });

    it('收款帳戶（payment-info）：manage_finance 就有連結；只有 manage_org_settings 只有文字', () => {
      expect(render('admin', ['manage_finance'], 'payment-info').link).not.toBeNull();
      TestBed.resetTestingModule();
      expect(render('admin', ['manage_org_settings'], 'payment-info').link).toBeNull();
    });

    it('出勤兩個照舊只看 manage_org_settings', () => {
      expect(render('admin', ['manage_org_settings'], 'attendance-mode').link).not.toBeNull();
    });
  });

  // F7：讀不到折算設定（沒有財務權限，API 不給 key）寫設定名，不猜「按天數」
  it('折算依據：sessions／days／讀不到 各自的字', () => {
    expect(prorationSourceValue('sessions')).toBe('按堂數折算（算不出堂數時按天數）');
    expect(prorationSourceValue('days')).toBe('按天數折算');
    expect(prorationSourceValue(undefined)).toBe('插班退班怎麼折算');
  });
});
