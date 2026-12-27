import { Component, ElementRef, afterNextRender, computed, inject } from '@angular/core';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { AuthService, type UserRole } from '@core/auth.service';
import { enterOverlay } from '@shared/utils/overlay-enter.util';

interface RoleOption {
  role: UserRole;
  label: string;
  description: string;
}

const ROLE_OPTIONS: RoleOption[] = [
  {
    role: 'admin',
    label: '管理員',
    description: '跨分校管理、系統設定、日常營運',
  },
  { role: 'teacher', label: '任課老師', description: '課表、點名、學生學習紀錄' },
  { role: 'parent', label: '家長', description: '出缺席、學習進度、繳費' },
  { role: 'student', label: '學生', description: '自己的課表、成績、聯絡簿' },
];

/**
 * 角色彈窗的內容。**只負責挑，不負責去哪** —— 選完把角色 `close()` 回給開窗的薄殼，
 * 導向邏輯留在 `AuthService.navigateToRoleShell` 一份。
 *
 * 這支元件連同整棵 PrimeNG dialog 依賴樹都是被動態 import 進來的，
 * 不在初始 bundle 裡（見 `kb/wiki/architecture/login-experience.md`）。
 *
 * 沒有關閉按鈕是刻意的：沒選角色就沒有下一步。
 */
@Component({
  selector: 'app-role-picker',
  imports: [],
  templateUrl: './role-picker.component.html',
})
export class RolePickerComponent {
  private readonly auth = inject(AuthService);
  private readonly ref = inject(DynamicDialogRef);
  /** 剛才選的沒有進去，這個彈窗是重開的（#3562） */
  protected readonly failed =
    inject<DynamicDialogConfig<{ failed?: boolean }>>(DynamicDialogConfig, { optional: true })?.data
      ?.failed ?? false;

  protected readonly displayName = computed(
    () => this.auth.profile()?.display_name || this.auth.user()?.email || '',
  );
  readonly roleOptions = computed(() =>
    ROLE_OPTIONS.filter((opt) => this.auth.roles().includes(opt.role)),
  );
  protected readonly activeRole = this.auth.activeRole;

  constructor() {
    // 彈窗的可及名稱＝「{名}，你好」。PrimeNG 只在有 header 時自己掛 aria-labelledby，
    // 這個彈窗刻意沒有 header（showHeader: false），所以由內容補上（#1636）
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    afterNextRender(() => {
      const dialog = host.closest<HTMLElement>('[role="dialog"]');
      if (!dialog) return;
      dialog.setAttribute('aria-labelledby', 'role-picker-title');
      enterOverlay(dialog);
    });
  }

  selectRole(role: UserRole) {
    this.ref.close(role);
  }
}
