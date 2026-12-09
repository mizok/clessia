import { HttpErrorResponse } from '@angular/common/http';
import { operationErrorMessage } from '@shared/utils/api-error.util';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';

import { OverlayContainerService } from '@core/overlay-container.service';
import { ParentsService } from '@core/parents.service';
import {
  StudentsService,
  type StudentAccount,
  type StudentDetail,
} from '@core/students.service';
import {
  ConfirmDialogComponent,
  type ConfirmDialogData,
} from '@shared/components/confirm-dialog/confirm-dialog.component';
import { LoginLinkDialogComponent } from '@shared/components/login-link-dialog/login-link-dialog.component';
import { loginLinkErrorDetail } from '@shared/utils/login-link-error.util';
import { StudentFoldComponent } from '../student-fold/student-fold.component';

/**
 * 學生詳情的「學生帳號」摺疊列（學生帳號 v1 ③，kb/wiki/rules/student-account-rules.md）。
 * 建立（email 或手機，建完當場給登入 QR）、停用／啟用、重發登入連結。只給有 manage_students 的人。
 *
 * 帳號能不能登入＝學生在籍 **且** 帳號沒停用：學生停用時這裡照實寫「學生已停用，登不進來」。
 */
@Component({
  selector: 'app-student-account-fold',
  imports: [StudentFoldComponent],
  templateUrl: './student-account-fold.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
})
export class StudentAccountFoldComponent {
  private readonly students = inject(StudentsService);
  private readonly parents = inject(ParentsService);
  private readonly dialogService = inject(DialogService);
  private readonly messageService = inject(MessageService);
  private readonly overlayContainer = inject(OverlayContainerService);

  readonly student = input.required<StudentDetail>();
  /** 建立、停用、啟用之後的帳號：頁面就地換掉 */
  readonly changed = output<StudentAccount>();

  protected readonly email = signal('');
  protected readonly phone = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  /** 收著的時候讀得懂的那一句 */
  protected readonly meta = computed(() => {
    const s = this.student();
    if (!s.account) return '還沒有';
    if (!s.account.active) return '已停用';
    return s.isActive ? '可以登入' : '學生已停用，登不進來';
  });

  protected readonly loginWith = computed(() => {
    const a = this.student().account;
    return [a?.phone, a?.email].filter(Boolean).join('・');
  });

  /** 第一次開表單：帶入學生資料上的 email／手機（多數就是要用這個） */
  protected prefill(): void {
    if (this.email() || this.phone()) return;
    this.email.set(this.student().email ?? '');
    this.phone.set(this.student().phone ?? '');
  }

  protected create(): void {
    const email = this.email().trim();
    const phone = this.phone().trim();
    if (!email && !phone) {
      this.error.set('Email 或手機至少填一個，學生用它登入。');
      return;
    }
    this.error.set('');
    this.busy.set(true);
    const s = this.student();
    this.students
      .createAccount(s.id, { ...(email ? { email } : {}), ...(phone ? { phone } : {}) })
      .subscribe({
        next: (res) => {
          this.busy.set(false);
          this.changed.emit(res.data);
          if (res.loginUrl) this.openLink(res.loginUrl, '學生帳號已建立');
          else
            this.messageService.add({
              severity: 'warn',
              summary: '帳號已建立',
              detail: '登入連結沒有產生，請按「重發登入連結」。',
            });
        },
        error: (err: unknown) => {
          this.busy.set(false);
          this.error.set(createErrorText(err));
        },
      });
  }

  protected reissue(): void {
    const account = this.student().account;
    if (!account) return;
    this.parents.createLoginLink(account.userId).subscribe({
      next: (res) => this.openLink(res.url, '學生帳號的登入連結'),
      error: (err) =>
        this.messageService.add({
          severity: 'error',
          summary: '產生失敗',
          detail: loginLinkErrorDetail(err, '學生'),
        }),
    });
  }

  protected toggle(): void {
    const s = this.student();
    if (!s.account) return;
    if (!s.account.active) {
      this.setActive(true);
      return;
    }
    const ref = this.dialogService.open(ConfirmDialogComponent, {
      header: '停用學生帳號',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer.getContainer() || 'body',
      data: {
        message: `「${s.name}」停用後就登不進來；之後可以再啟用。`,
        acceptLabel: '停用帳號',
        acceptSeverity: 'danger',
      } satisfies ConfirmDialogData,
    });
    ref?.onClose.subscribe((ok?: unknown) => {
      if (ok) this.setActive(false);
    });
  }

  private setActive(active: boolean): void {
    this.busy.set(true);
    this.students.setAccountActive(this.student().id, active).subscribe({
      next: () => {
        this.busy.set(false);
        this.messageService.add({
          severity: 'success',
          summary: active ? '帳號已啟用' : '帳號已停用',
          life: 2000,
        });
        const account = this.student().account;
        if (account) this.changed.emit({ ...account, active });
      },
      error: () => {
        this.busy.set(false);
        this.messageService.add({ severity: 'error', summary: '更新失敗', detail: '請稍後再試' });
      },
    });
  }

  private openLink(loginUrl: string, title: string): void {
    this.dialogService.open(LoginLinkDialogComponent, {
      width: '480px',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer.getContainer() || 'body',
      data: { loginUrl, personName: this.student().name, title },
    });
  }
}

function createErrorText(err: unknown): string {
  const code =
    err instanceof HttpErrorResponse ? (err.error as { code?: string } | null)?.code : undefined;
  switch (code) {
    case 'DUPLICATE_EMAIL':
      return '這個 Email 已經有人在用，換一個或改填手機。';
    case 'DUPLICATE_PHONE':
      return '這支手機已經有人在用，換一支或改填 Email。';
    case 'ACCOUNT_EXISTS':
      return '這位學生已經有帳號了，重新整理看看。';
    default:
      // 其他 4xx 照伺服器那句說；連不上、沒權限各有固定句（#2924 S3）
      return operationErrorMessage(err, '建立帳號');
  }
}
