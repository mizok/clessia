import { HttpErrorResponse } from '@angular/common/http';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { of, Subject, throwError } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OverlayContainerService } from '@core/overlay-container.service';
import { ParentsService } from '@core/parents.service';
import { StudentsService, type StudentDetail } from '@core/students.service';
import { LoginLinkDialogComponent } from '@shared/components/login-link-dialog/login-link-dialog.component';
import { StudentAccountFoldComponent } from './student-account-fold.component';

const base = {
  id: 's1',
  name: '王小明',
  isActive: true,
  email: 'ming@example.com',
  phone: '0912345678',
  account: null,
} as unknown as StudentDetail;

describe('StudentAccountFoldComponent（學生帳號 v1 ③）', () => {
  let fixture: ComponentFixture<StudentAccountFoldComponent>;
  const students = { createAccount: vi.fn(), setAccountActive: vi.fn() };
  const parents = { createLoginLink: vi.fn() };
  const dialogOpen = vi.fn();
  const toast = vi.fn();
  const emitted: unknown[] = [];

  const render = (student: Partial<StudentDetail> = {}) => {
    fixture = TestBed.createComponent(StudentAccountFoldComponent);
    fixture.componentRef.setInput('student', { ...base, ...student });
    fixture.componentInstance.changed.subscribe((a) => emitted.push(a));
    fixture.detectChanges();
  };
  const el = () => fixture.nativeElement as HTMLElement;
  const text = (sel: string) => el().querySelector(sel)?.textContent?.trim();
  const button = (label: string) =>
    [...el().querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
  const type = (id: string, value: string) => {
    const input = el().querySelector<HTMLInputElement>(`#${id}`)!;
    input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    input.value = value;
    input.dispatchEvent(new Event('input'));
  };
  const submit = () => {
    el().querySelector('form')!.dispatchEvent(new Event('submit'));
    fixture.detectChanges();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    emitted.length = 0;
    TestBed.configureTestingModule({
      imports: [StudentAccountFoldComponent],
      providers: [
        { provide: StudentsService, useValue: students },
        { provide: ParentsService, useValue: parents },
        { provide: MessageService, useValue: { add: toast } },
        { provide: OverlayContainerService, useValue: { getContainer: () => null } },
        { provide: DialogService, useValue: { open: dialogOpen } },
      ],
    });
  });

  describe('還沒有帳號', () => {
    it('摘要「還沒有」；表單一點就帶入學生資料上的 email 與手機', () => {
      render();
      expect(text('.coll__m')).toBe('還沒有');
      // #2924 S1：還沒點之前，欄位就以 placeholder 露出會帶入的值
      expect(el().querySelector<HTMLInputElement>('#student-account-phone')!.placeholder).toBe(
        '0912345678',
      );
      expect(el().querySelector<HTMLInputElement>('#student-account-email')!.placeholder).toBe(
        'ming@example.com',
      );
      el()
        .querySelector('#student-account-email')!
        .dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      fixture.detectChanges();
      expect(el().querySelector<HTMLInputElement>('#student-account-email')!.value).toBe(
        'ming@example.com',
      );
      expect(el().querySelector<HTMLInputElement>('#student-account-phone')!.value).toBe(
        '0912345678',
      );
    });

    it('建立：只送有填的那個；成功回帳號給頁面、當場開登入 QR', () => {
      students.createAccount.mockReturnValue(
        of({
          data: { userId: 'u1', email: null, phone: '0911', active: true },
          loginUrl: 'https://l',
        }),
      );
      render({ email: null, phone: null });
      type('student-account-phone', ' 0911 ');
      submit();
      expect(students.createAccount).toHaveBeenCalledWith('s1', { phone: '0911' });
      expect(emitted).toEqual([{ userId: 'u1', email: null, phone: '0911', active: true }]);
      expect(dialogOpen).toHaveBeenCalledWith(
        LoginLinkDialogComponent,
        // #2924 S2：標題講明是學生帳號
        expect.objectContaining({
          data: { loginUrl: 'https://l', personName: '王小明', title: '學生帳號已建立' },
        }),
      );
    });

    it('建好但登入連結沒產生：不開 QR，警告叫他按「重發登入連結」', () => {
      students.createAccount.mockReturnValue(
        of({ data: { userId: 'u1', email: 'a@b.c', phone: null, active: true }, loginUrl: null }),
      );
      render({ email: null, phone: null });
      type('student-account-email', 'a@b.c');
      submit();
      expect(emitted).toHaveLength(1);
      expect(dialogOpen).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith({
        severity: 'warn',
        summary: '帳號已建立',
        detail: '登入連結沒有產生，請按「重發登入連結」。',
      });
    });

    it('Email 被用過 → 照實說、叫他換或改填手機', () => {
      students.createAccount.mockReturnValue(
        throwError(
          () => new HttpErrorResponse({ status: 409, error: { code: 'DUPLICATE_EMAIL' } }),
        ),
      );
      render({ email: null, phone: null });
      type('student-account-email', 'taken@example.com');
      submit();
      expect(text('[data-testid="account-hint"]')).toBe(
        '這個 Email 已經有人在用，換一個或改填手機。',
      );
      expect(emitted).toEqual([]);
    });

    // #2924 S3：沒對到代碼的 4xx 照伺服器那句說，不是一律「建立失敗，請稍後再試」
    it('其他錯誤 → 顯示伺服器那句；沒權限講權限', () => {
      students.createAccount.mockReturnValue(
        throwError(
          () =>
            new HttpErrorResponse({
              status: 400,
              error: { error: '這位學生已停用，先啟用再建帳號', code: 'X' },
            }),
        ),
      );
      render({ email: null, phone: null });
      type('student-account-email', 'a@b.c');
      submit();
      expect(text('[data-testid="account-hint"]')).toBe('這位學生已停用，先啟用再建帳號');
      students.createAccount.mockReturnValue(
        throwError(() => new HttpErrorResponse({ status: 403, error: { error: 'Forbidden' } })),
      );
      submit();
      expect(text('[data-testid="account-hint"]')).toBe(
        '你沒有建立帳號的權限，請找有權限的管理員。',
      );
    });

    it('兩個都空 → 提示、不送', () => {
      render({ email: null, phone: null });
      submit();
      expect(students.createAccount).not.toHaveBeenCalled();
      expect(text('[data-testid="account-hint"]')).toBe('Email 或手機至少填一個，學生用它登入。');
    });

    it('手機被用過 → 照實說、叫他換，不是「稍後再試」', () => {
      students.createAccount.mockReturnValue(
        throwError(
          () => new HttpErrorResponse({ status: 409, error: { code: 'DUPLICATE_PHONE' } }),
        ),
      );
      render({ email: null });
      type('student-account-phone', '0912345678');
      submit();
      expect(text('[data-testid="account-hint"]')).toBe(
        '這支手機已經有人在用，換一支或改填 Email。',
      );
      expect(emitted).toEqual([]);
    });
  });

  describe('已有帳號', () => {
    const account = { userId: 'u1', email: null, phone: '0912345678', active: true };

    it('登入用與狀態；學生停用時寫「學生已停用，登不進來」', () => {
      render({ account });
      expect(text('[data-testid="account-login-with"]')).toBe('0912345678');
      expect(text('[data-testid="account-state"]')).toBe('可以登入');
      render({ account, isActive: false });
      expect(text('[data-testid="account-state"]')).toBe('學生已停用，登不進來');
    });

    it('重發登入連結：打 login-links、開 QR', () => {
      parents.createLoginLink.mockReturnValue(of({ url: 'https://again', expiresInSeconds: 1 }));
      render({ account });
      button('重發登入連結').click();
      expect(parents.createLoginLink).toHaveBeenCalledWith('u1');
      expect(dialogOpen).toHaveBeenCalledWith(
        LoginLinkDialogComponent,
        expect.objectContaining({
          data: { loginUrl: 'https://again', personName: '王小明', title: '學生帳號的登入連結' },
        }),
      );
    });

    it('停用要先確認；確認後停用、回傳 active=false', () => {
      const closed = new Subject<unknown>();
      dialogOpen.mockReturnValue({ onClose: closed });
      students.setAccountActive.mockReturnValue(of({ data: { active: false } }));
      render({ account });
      button('停用帳號').click();
      expect(students.setAccountActive).not.toHaveBeenCalled();
      closed.next(true);
      expect(students.setAccountActive).toHaveBeenCalledWith('s1', false);
      expect(emitted).toEqual([{ ...account, active: false }]);
    });

    it.each([
      ['按「取消」', false],
      ['點背景或 Esc 關掉', undefined],
    ])('停用確認%s → 不停用、狀態不變', (_how, answer) => {
      const closed = new Subject<unknown>();
      dialogOpen.mockReturnValue({ onClose: closed });
      render({ account });
      button('停用帳號').click();
      closed.next(answer);
      expect(students.setAccountActive).not.toHaveBeenCalled();
      expect(emitted).toEqual([]);
    });

    it('已停用：摘要「已停用」、不能重發連結；啟用不用確認', () => {
      students.setAccountActive.mockReturnValue(of({ data: { active: true } }));
      render({ account: { ...account, active: false } });
      expect(text('.coll__m')).toBe('已停用');
      expect(button('重發登入連結').disabled).toBe(true);
      button('啟用帳號').click();
      expect(dialogOpen).not.toHaveBeenCalled();
      expect(emitted).toEqual([{ ...account, active: true }]);
    });
  });
});
