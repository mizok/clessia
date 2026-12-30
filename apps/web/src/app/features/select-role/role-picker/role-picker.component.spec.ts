import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { AuthService, type UserRole } from '@core/auth.service';
import { RolePickerComponent } from './role-picker.component';

function stubAuth(roles: UserRole[], activeRole: UserRole | null = null) {
  return {
    roles: signal<UserRole[]>(roles),
    activeRole: signal<UserRole | null>(activeRole),
  };
}

async function setup(
  roles: UserRole[],
  activeRole: UserRole | null = null,
  data?: { failed: boolean },
) {
  const close = vi.fn();
  TestBed.configureTestingModule({
    imports: [RolePickerComponent],
    providers: [
      { provide: AuthService, useValue: stubAuth(roles, activeRole) },
      { provide: DynamicDialogRef, useValue: { close } },
      { provide: DynamicDialogConfig, useValue: { data } },
    ],
  });
  const fixture = TestBed.createComponent(RolePickerComponent);
  await fixture.whenStable();
  return { fixture, close };
}

describe('RolePickerComponent（彈窗內容）', () => {
  it('每個角色方塊有自己的圖（#2701）', async () => {
    const { fixture } = await setup(['admin', 'teacher', 'parent']);

    const srcs = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll(
        'img[data-testid="role-illustration"]',
      ),
    ).map((i) => i.getAttribute('src'));
    expect(srcs).toEqual([
      '/illustrations/roles/admin-256.png',
      '/illustrations/roles/teacher-256.png',
      '/illustrations/roles/parent-256.png',
    ]);
  });

  it('標題與彈窗名稱是「選擇身分」，只寫一次；問候留給選完的動畫（#3586）', async () => {
    const { fixture } = await setup(['admin', 'teacher']);
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('#role-picker-title')?.textContent?.trim()).toBe('選擇身分');
    expect(host.textContent!.split('選擇身分')).toHaveLength(2);
    expect(host.textContent).not.toContain('你好');
  });

  it('剛才選的沒有進去（#3562）：說清楚、請他再選；平常不出現', async () => {
    const again = await setup(['admin', 'teacher'], null, { failed: true });
    const alert = (again.fixture.nativeElement as HTMLElement).querySelector('[role="alert"]');
    expect(alert?.textContent?.trim()).toBe('沒有載入成功，請再選一次');

    TestBed.resetTestingModule();
    const first = await setup(['admin', 'teacher']);
    expect(first.fixture.nativeElement.textContent).not.toContain('沒有載入成功');
    expect(first.fixture.nativeElement.textContent).toContain('這個帳號有多個身分');
  });

  it('只列出這個帳號真的有的角色', async () => {
    const { fixture } = await setup(['teacher', 'parent']);

    expect(fixture.componentInstance.roleOptions().map((o) => o.role)).toEqual([
      'teacher',
      'parent',
    ]);
  });

  it('選了角色就把它交還給開窗方 —— 導向邏輯不寫在彈窗裡', async () => {
    const { fixture, close } = await setup(['admin', 'teacher']);

    fixture.componentInstance.selectRole('teacher');

    expect(close).toHaveBeenCalledWith('teacher');
  });

  /**
   * 沒選角色就沒有下一步，所以這個彈窗沒有「關閉」的出口。
   * 這條測試存在是為了擋住「順手加一顆 X 比較好看」的未來修改。
   */
  it('沒有任何關閉按鈕 —— 沒選角色就沒有下一步', async () => {
    const { fixture } = await setup(['admin', 'teacher']);
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('[aria-label="關閉"]')).toBeNull();
    expect(host.querySelectorAll('button').length).toBe(2); // 兩個角色，沒有第三顆
  });

  it('目前的角色標示出來，讓切換角色的人知道自己在哪', async () => {
    const { fixture } = await setup(['admin', 'teacher'], 'admin');
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('.role-picker__option--active')).toBeTruthy();
  });
});
