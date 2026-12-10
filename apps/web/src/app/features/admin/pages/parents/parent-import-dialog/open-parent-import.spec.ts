import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { of } from 'rxjs';
import { vi } from 'vitest';

import { OverlayContainerService } from '@core/overlay-container.service';
import { ParentsService } from '@core/parents.service';
import { LoginLinkDialogComponent } from '@shared/components/login-link-dialog/login-link-dialog.component';
import { injectOpenParentImport } from './open-parent-import';

/** 匯入結果頁的〔登入連結〕（學生頁、家長頁共用）：家長沒帳號就不產生，說為什麼 */
describe('injectOpenParentImport 的〔登入連結〕', () => {
  const dialog = { open: vi.fn() };
  const parents = { get: vi.fn(), createLoginLink: vi.fn() };
  const messages = { add: vi.fn() };

  const issueLoginLink = (parent: { userId: string | null }) => {
    TestBed.configureTestingModule({
      providers: [
        { provide: DialogService, useValue: dialog },
        { provide: OverlayContainerService, useValue: { getContainer: () => null } },
        { provide: ParentsService, useValue: parents },
        { provide: MessageService, useValue: messages },
      ],
    });
    parents.get.mockReturnValue(of({ data: { id: 'p1', name: '王媽媽', ...parent } }));
    parents.createLoginLink.mockReturnValue(of({ url: 'https://x/login' }));
    TestBed.runInInjectionContext(() => injectOpenParentImport())(() => {});
    const { data } = dialog.open.mock.calls.at(-1)![1] as {
      data: { issueLoginLink: (p: { id: string; name: string }) => void };
    };
    data.issueLoginLink({ id: 'p1', name: '王媽媽' });
  };

  beforeEach(() => vi.clearAllMocks());

  it('家長沒有帳號：警告「還沒有帳號」，不呼叫產生連結、不開連結窗', () => {
    issueLoginLink({ userId: null });
    expect(parents.createLoginLink).not.toHaveBeenCalled();
    expect(messages.add).toHaveBeenCalledWith(
      expect.objectContaining({ severity: 'warn', detail: '這位家長還沒有帳號，無法產生連結' }),
    );
    expect(dialog.open).toHaveBeenCalledTimes(1); // 只有匯入對話框本身
  });

  it('家長有帳號：用他的帳號產生連結，開連結窗', () => {
    issueLoginLink({ userId: 'u1' });
    expect(parents.createLoginLink).toHaveBeenCalledWith('u1');
    expect(dialog.open.mock.calls.at(-1)![0]).toBe(LoginLinkDialogComponent);
    expect(messages.add).not.toHaveBeenCalled();
  });
});
