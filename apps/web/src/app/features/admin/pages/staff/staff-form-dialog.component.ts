import {
  Component,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { MultiSelectModule } from 'primeng/multiselect';
import { CheckboxModule } from 'primeng/checkbox';
import { MessageService } from 'primeng/api';
import { DynamicDialogRef, DynamicDialogConfig, DialogService } from 'primeng/dynamicdialog';
import { OverlayContainerService } from '@core/overlay-container.service';
import {
  LEVEL_PERMISSIONS,
  levelOf,
  WILDCARD_PERMISSION,
  StaffService,
  Staff,
  StaffRole,
  Permission,
  CreateStaffInput,
  UpdateStaffInput,
} from '@core/staff.service';
import { Campus } from '@core/campuses.service';
import { Subject } from '@core/subjects.service';
import { SubjectManagerComponent } from '@shared/components/subject-manager/subject-manager.component';
import { IdentityChipComponent } from '../identity-chip/identity-chip.component';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { AuthService } from '@core/auth.service';
import { LEVEL_OPTIONS } from './permission-rules';

const ROLE_OPTIONS: { value: StaffRole; label: string }[] = [
  { value: 'admin', label: '管理員' },
  { value: 'teacher', label: '老師' },
];

const samePermissions = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((p) => b.includes(p));

@Component({
  selector: 'app-staff-form-dialog',
  standalone: true,
  imports: [
    CommonModule,
    DialogFrameComponent,
    IdentityChipComponent,
    FormsModule,
    ButtonModule,
    MultiSelectModule,
    CheckboxModule,
  ],
  templateUrl: './staff-form-dialog.component.html',
})
export class StaffFormDialogComponent {
  private readonly staffService = inject(StaffService);
  private readonly messageService = inject(MessageService);
  private readonly dialogService = inject(DialogService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly config = inject(DynamicDialogConfig);
  private readonly auth = inject(AuthService);

  protected get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  protected readonly roleOptions = ROLE_OPTIONS;
  protected readonly levelOptions = LEVEL_OPTIONS;
  /** 指定管理員、選級別、選看哪幾間分校，只有機構擁有者能做（#3705） */
  protected readonly iAmOwner = this.auth.hasPermission(WILDCARD_PERMISSION);

  protected readonly loading = signal(false);
  protected readonly staff = signal<Staff | null>(this.config.data?.staff ?? null);
  protected readonly campuses = signal<Campus[]>(this.config.data?.campuses ?? []);
  protected readonly subjects = signal<Subject[]>(this.config.data?.subjects ?? []);

  protected readonly formData = signal({
    displayName: this.staff()?.displayName ?? '',
    nickname: this.staff()?.nickname ?? '',
    email: this.staff()?.email ?? '',
    phone: this.staff()?.phone ?? '',
    // 原生 <input type="date">（稿 `type: 'date'`）：值就是 YYYY-MM-DD，跟 API 同格式
    birthday: this.staff()?.birthday ?? '',
    notes: this.staff()?.notes ?? '',
    subjectIds: this.staff()?.subjectIds ?? [],
    campusIds: this.staff()?.campusIds ?? [],
    // #666：**不預選任何角色。** 原本預設 `['teacher']`，於是每一個純行政都被
    // 靜默地記成老師 —— 建立者只是沒去取消一個預先勾好的框，而那個人會出現在
    // 排課、代課、鐘點費的候選名單裡。省一次點擊，換一筆要人工才發現的髒資料。
    // 不是擁有者只開得了老師（#3705），角色那格不出現，直接就是老師。
    roles: this.staff()?.roles ?? ((this.iAmOwner ? [] : ['teacher']) as StaffRole[]),
    /** 管理員的級別；null＝還沒選，存檔會擋 */
    level: levelOf(this.staff()?.permissions ?? []),
    /** 管理員看全部分校。老師在哪幾間上課另外看 `campusIds`，兩件事不綁在一起（#3772） */
    allCampuses: this.staff()?.permissions.includes('all_campuses') ?? false,
  });

  protected readonly isEditing = computed(() => this.staff() !== null);
  protected readonly isAdminRole = computed(() => this.formData().roles.includes('admin'));
  protected readonly isTeacherRole = computed(() => this.formData().roles.includes('teacher'));
  /** 選級別與分校範圍：對象是管理員、又不是擁有者自己 */
  protected readonly picksLevel = computed(
    () => this.iAmOwner && this.isAdminRole() && !this.staff()?.isOwner,
  );
  protected readonly isOwner = this.staff()?.isOwner ?? false;
  private readonly savedCampusIds = this.staff()?.campusIds ?? [];
  /** 分校那一塊有動過才送 `campusIds`（#3772） */
  private campusesTouched = false;

  protected readonly showsAllRow = computed(() => this.isOwner || this.picksLevel());
  protected readonly seesAll = computed(
    () => this.isOwner || (this.picksLevel() && this.formData().allCampuses),
  );
  /** 看全部、又不是老師：下面每間跟著打勾，存的是空的（#3651，名單才會寫「全部分校」） */
  protected readonly followsAll = computed(() => this.seesAll() && !this.isTeacherRole());

  /** 停用的分校不列；原本就掛在那裡的照列 */
  protected readonly campusRows = computed(() =>
    this.campuses().filter((c) => c.isActive || this.savedCampusIds.includes(c.id)),
  );
  protected readonly activeCampusIds = computed(() =>
    this.campuses()
      .filter((c) => c.isActive)
      .map((c) => c.id),
  );
  protected readonly allPicked = computed(() => {
    const picked = this.formData().campusIds;
    return this.activeCampusIds().every((id) => picked.includes(id));
  });

  protected readonly campusTitle = computed(() =>
    this.isAdminRole() ? '看哪幾間分校' : this.isTeacherRole() ? '在哪幾間分校上課' : '服務分校',
  );

  protected readonly campusNote = computed(() => {
    if (!this.showsAllRow() || this.seesAll()) return '';
    if (this.isTeacherRole()) return '看得到的資料，也是這幾間。';
    const count = this.activeCampusIds().length;
    return count > 0 && this.allPicked()
      ? `現在的 ${count} 間都看得到。以後新開的分校不會自動加進來。`
      : '';
  });

  /** 至少一間。本來就沒有分校的擁有者兼老師，改別的欄位照樣存得了（API 同） */
  private readonly campusMissing = computed(
    () =>
      this.formData().campusIds.length === 0 &&
      !this.followsAll() &&
      !(
        this.isOwner &&
        this.savedCampusIds.length === 0 &&
        this.staff()!.roles.includes('teacher')
      ),
  );
  /** 機構擁有者的管理員角色誰都不能拿掉，包括他自己；老師角色他可以自己加減（計畫席 12-05） */
  protected roleBlock(role: StaffRole): string | null {
    return role === 'admin' && this.staff()?.isOwner ? '機構擁有者一定是管理員，不能拿掉' : null;
  }

  protected readonly roleNote = computed(() => this.roleBlock('admin'));

  protected readonly subjectOptions = computed(() =>
    this.subjects().map((s) => ({ label: s.name, value: s.id })),
  );

  /**
   * 驗證失敗的欄位 → 訊息。**畫面上的主體訊號是這個，不是 toast。**
   *
   * #663：可用性測試席按下「建立」之後**什麼都沒發生**。實際上 toast 有出現，
   * 但它在畫面**對角**、而且壽命短於「把視線從右下的按鈕移到右上」所需的時間
   * （量測：等 1 秒看得到、等 4 秒什麼都沒有）。而欄位**從頭到尾沒有紅框**。
   *
   * **兩個本該互為備援的管道同時失效，結果不是「提示不夠明顯」，
   * 是「驗證失敗這件事在畫面上不存在」。**
   *
   * 所以錯誤存在**持久的**狀態裡，跟著欄位顯示，直到那個欄位被改動為止。
   * toast 留著當輔助（有人可能正看著右上），**但它不再是唯一的訊號**。
   */
  protected readonly errors = signal<Record<string, string>>({});

  /** A6 `.fdlg__why`：動作列左邊「還沒填：姓名、Email」；都填了是 null（規則同 validate） */
  protected readonly missingHint = computed(() => {
    const f = this.formData();
    const missing = [
      !f.displayName.trim() && '姓名',
      !this.isEditing() && !f.email.trim() && 'Email',
      !this.isEditing() && !f.phone.trim() && '電話',
      f.roles.length === 0 && '角色',
      this.picksLevel() && !f.level && '權限',
      this.campusMissing() && '分校',
      f.roles.includes('teacher') && f.subjectIds.length === 0 && '教學科目',
    ].filter(Boolean);
    return missing.length ? `還沒填：${missing.join('、')}` : null;
  });

  private readonly nameInput = viewChild.required<ElementRef<HTMLInputElement>>('nameInput');

  constructor() {
    // 稿：桌機聚焦第一個欄位（姓名）、手機不聚焦（不要一開就彈鍵盤）
    afterNextRender(() => {
      if (globalThis.matchMedia?.('(min-width: 861px)').matches) {
        this.nameInput().nativeElement.focus();
      }
    });
  }

  /**
   * 回傳第一個錯誤的欄位 key，全部通過回 `null`。
   *
   * **一次收集全部**而不是遇到第一個就 return —— 使用者一次看到所有要補的東西，
   * 不用「修一個、再按一次、再發現下一個」。
   */
  private validate(): string | null {
    const form = this.formData();
    const found: Record<string, string> = {};

    if (!form.displayName.trim()) found['displayName'] = '請填寫姓名';
    if (!this.isEditing() && !form.email.trim()) found['email'] = '請填寫 Email';
    // A6 staff.html：電話必填（`req: true`）—— 只在新增時。既有人員多半沒填（建立流程原本選填，
    // seed 99／99 位都沒有），編輯時也擋的話，改個名字就存不了；編輯時改成欄位下的提示
    if (!this.isEditing() && !form.phone.trim()) found['phone'] = '請填寫電話';
    if (this.campusMissing()) found['campusIds'] = '請至少選一間分校';
    if (form.roles.length === 0) found['roles'] = '請選擇角色';
    if (this.picksLevel() && !form.level) found['level'] = '請選普通或高級';
    // **這個條件本來就跟角色綁**（#663 的 ② 查證後不是「沒有綁」）——
    // 不教書的人根本看不到這個欄位，因為整個區塊在 `@if (isTeacherRole())` 裡。
    if (form.roles.includes('teacher') && form.subjectIds.length === 0) {
      found['subjectIds'] = '請選擇教學科目';
    }

    this.errors.set(found);
    return Object.keys(found)[0] ?? null;
  }

  /**
   * **這顆按鈕刻意不 disable。**（#663 實測時發現的第二個成因）
   *
   * 原本是 `[disabled]="!displayName.trim() || roles.length === 0"` ——
   * 於是姓名空白時**按下去真的什麼都不會發生**：`save()` 根本沒被呼叫，
   * 沒有 toast、沒有欄位標記、沒有任何解釋。
   * **那才是「按建立沒反應」最徹底的版本**，而它比 toast 太短更難查，
   * 因為連一閃而過的訊號都沒有。
   *
   * charter 的判準：**`disabled` 是把「為什麼不行」藏起來，而那正是使用者
   * 最需要知道的。按不下去的按鈕不會解釋原因，按得下去的才會。**
   * 例外是「按下去會產生後果」的按鈕 —— 這一顆不是：驗證沒過就不會送出，
   * 誤觸的代價是看到一則錯誤訊息，而那正是我們要他看到的東西。
   */
  protected save(): void {
    // 鈕是 aria-disabled（不鎖死），送出中按 Enter 也會走到這裡 —— 這裡擋
    if (this.loading()) return;
    const form = this.formData();
    const firstError = this.validate();
    // 錯誤留在欄位上（紅框＋欄位下的字），動作列左邊也寫還差什麼（A6 `.fdlg__why`）——
    // 兩個都在按鈕旁邊的視線範圍內，不再靠右上的 toast
    if (firstError) return;

    this.loading.set(true);

    const permissions: Permission[] | null =
      this.picksLevel() && form.level
        ? [
            ...LEVEL_PERMISSIONS[form.level],
            ...(form.allCampuses ? (['all_campuses'] as const) : []),
          ]
        : null;
    const commonInput = {
      displayName: form.displayName.trim(),
      // 空字串＝清掉；API 端同一條 NicknameSchema 也會 trim
      nickname: form.nickname.trim() || null,
      phone: form.phone.trim() || null,
      birthday: form.birthday || null,
      notes: form.notes.trim() || null,
      subjectIds: form.subjectIds,
      campusIds: this.followsAll() ? [] : form.campusIds,
    };

    if (this.isEditing()) {
      // 角色、權限沒變就不帶：帶了 API 會當成在指定角色，不是擁有者的人就改不了老師的電話
      const before = this.staff()!.roles;
      const rolesChanged =
        before.length !== form.roles.length || form.roles.some((r) => !before.includes(r));
      // 分校沒動過不送；擁有者沒選也不送（API 不動，#3651）
      const { campusIds, ...rest } = commonInput;
      const input: UpdateStaffInput = {
        ...rest,
        ...(this.campusesTouched && (campusIds.length > 0 || !this.isOwner) ? { campusIds } : {}),
        ...(rolesChanged && { roles: form.roles }),
        ...(permissions && !samePermissions(permissions, this.staff()!.permissions)
          ? { permissions }
          : {}),
      };

      this.staffService.update(this.staff()!.id, input).subscribe({
        next: (res) => {
          this.messageService.add({
            severity: 'success',
            summary: '更新成功',
            detail: `「${form.displayName}」已更新`,
          });
          this.ref.close(res.data);
        },
        error: (err) => {
          this.messageService.add({
            severity: 'error',
            summary: '更新失敗',
            detail: err.error?.error || '請稍後再試',
          });
          this.loading.set(false);
        },
      });
    } else {
      const input: CreateStaffInput = {
        ...commonInput,
        roles: form.roles,
        ...(permissions && { permissions }),
        email: form.email.trim(),
      };

      this.staffService.create(input).subscribe({
        next: (res) => {
          this.messageService.add({
            severity: 'success',
            summary: '新增成功',
            detail: `「${form.displayName}」已建立`,
          });
          // loginUrl 一定要往上傳 —— 這個系統沒有密碼，那條連結是對方唯一的進門方式
          this.ref.close({ data: res.data, loginUrl: res.loginUrl });
        },
        error: (err) => {
          this.messageService.add({
            severity: 'error',
            summary: '新增失敗',
            detail: err.error?.error || '請稍後再試',
          });
          this.loading.set(false);
        },
      });
    }
  }

  protected cancel(): void {
    this.ref.close();
  }

  /** 改動一個欄位就清掉它的錯誤 —— 錯誤是「上次送出時的狀態」，不是永久標籤 */
  private clearError(field: string): void {
    if (!this.errors()[field]) return;
    this.errors.update((e) => {
      const next = { ...e };
      delete next[field];
      return next;
    });
  }

  protected updateForm(field: keyof ReturnType<typeof this.formData>, value: any): void {
    this.formData.update((f) => ({ ...f, [field]: value }));
    this.clearError(field as string);
  }

  protected toggleAllCampuses(checked: boolean): void {
    this.campusesTouched = true;
    this.updateForm('allCampuses', checked);
    this.clearError('campusIds');
  }

  /** 看全部時取消其中一間：「全部分校」跟著取消，留下其他幾間 */
  protected toggleCampus(id: string, checked: boolean): void {
    this.campusesTouched = true;
    const followsAll = this.followsAll();
    const others = (
      followsAll ? this.campusRows().map((c) => c.id) : this.formData().campusIds
    ).filter((other) => other !== id);
    if (followsAll) this.updateForm('allCampuses', false);
    this.updateForm('campusIds', checked ? [...others, id] : others);
  }

  /** 只勾現有的分校，不動「全部分校」；停用的那幾間也不動 */
  protected togglePickAll(): void {
    this.campusesTouched = true;
    const active = this.activeCampusIds();
    const rest = this.formData().campusIds.filter((id) => !active.includes(id));
    this.updateForm('campusIds', this.allPicked() ? rest : [...rest, ...active]);
  }

  protected toggleRole(role: StaffRole, checked: boolean): void {
    const followedAll = this.followsAll();
    this.clearError('roles');
    this.clearError('campusIds');
    // 取消老師角色時，「請選擇教學科目」就不再適用 —— 留著會變成一個
    // **指向一個已經不存在的欄位**的錯誤訊息
    this.clearError('subjectIds');
    this.formData.update((f) => {
      let newRoles: StaffRole[];
      if (checked) {
        newRoles = f.roles.includes(role) ? f.roles : [...f.roles, role];
      } else {
        newRoles = f.roles.filter((r) => r !== role);
      }
      return { ...f, roles: newRoles };
    });
    // 看全部的管理員加上老師，或不當管理員了：「全部」不等於在每一間上課，回到原本存的那幾間（#3772）
    if (followedAll && !this.followsAll()) {
      this.campusesTouched = false;
      this.formData.update((f) => ({ ...f, campusIds: this.savedCampusIds }));
    } else if (!followedAll && this.followsAll()) {
      // 看全部、不當老師了：畫面每間都打勾，存的要跟著清空，名單才會寫「全部分校」
      this.campusesTouched = true;
    }
  }

  protected openSubjectManager(): void {
    const dialogRef = this.dialogService.open(SubjectManagerComponent, {
      width: 'var(--dlg-w-sm)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer ?? 'body',
    });

    if (dialogRef) {
      dialogRef.onClose.subscribe((updatedSubjects: Subject[]) => {
        if (updatedSubjects) {
          this.subjects.set(updatedSubjects);
        }
      });
    }
  }
}
