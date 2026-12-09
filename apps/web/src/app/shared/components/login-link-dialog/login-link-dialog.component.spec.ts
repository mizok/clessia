import { MessageService } from 'primeng/api';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { vi } from 'vitest';

import { LoginLinkDialogComponent } from './login-link-dialog.component';

/**
 * #666 之二：**這支對話框是為家長流程設計的，後來被人員流程重用了。**
 *
 * 檔頭註解逐字寫著「櫃檯當場掃是綁定成功率最高的時刻 —— **家長本人在場**、
 * 有真人可以帶著操作」，而建完一個坐辦公室的職員之後跳的也是這一個，
 * 措辭要求「請對方用自己的手機掃描」。
 *
 * 使用者裁定：**同一個能力、兩套措辭**。家長版**一字不動**，職員版換一句。
 * 所以 `audience` 預設就是 `'parent'` —— **不傳的呼叫端行為完全不變**。
 */
describe('LoginLinkDialogComponent 的對象措辭（#666）', () => {
  const PARENT_COPY = '請對方用自己的手機掃描下方 QR，登入後綁定 LINE。';
  const STAFF_COPY = '請同仁用手機掃描綁定，或複製連結傳給他';

  async function render(data: Record<string, unknown>): Promise<ComponentFixture<unknown>> {
    await TestBed.configureTestingModule({
      imports: [LoginLinkDialogComponent],
      providers: [
        MessageService,
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
        {
          provide: DynamicDialogConfig,
          useValue: { data: { loginUrl: 'https://example.test/x', personName: '王小明', ...data } },
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(LoginLinkDialogComponent);
    fixture.detectChanges();
    return fixture;
  }

  const noticeText = (f: ComponentFixture<unknown>) =>
    (f.nativeElement.querySelector('app-inline-notice')?.textContent ?? '').replace(/\s+/g, ' ');

  // 擁有者 12-04：複製的連結不一定用 LINE 傳（簡訊、Email 都行），不寫死 LINE
  it.each(['staff', 'parent'])(
    '%s 版複製鍵寫「掃不到？複製連結傳給對方」，不提 LINE',
    async (audience) => {
      const f = await render({ audience });
      const copy = (
        f.nativeElement.querySelector('.login-link__copy-btn')?.textContent ?? ''
      ).trim();
      expect(copy).toBe('掃不到？複製連結傳給對方');
    },
  );

  it('職員版換成「請同仁用手機掃描綁定，或複製連結傳給他」', async () => {
    const f = await render({ audience: 'staff' });

    expect(noticeText(f)).toContain(STAFF_COPY);
    expect(noticeText(f)).not.toContain('請對方用自己的手機');
  });

  // #1127：機台是平板，不叫「同仁」也不叫人綁 LINE
  it('機台版請人用門口平板掃，不提綁 LINE', async () => {
    const f = await render({ audience: 'kiosk' });

    expect(noticeText(f)).toContain('門口平板');
    expect(noticeText(f)).not.toContain('LINE');
    expect(noticeText(f)).toContain('只能使用一次');
  });

  /**
   * **反向對照 1**：家長版一字不動。
   * 裁定明講那條路是刻意設計的，**不要為了人員流程把它改壞**。
   */
  it('家長版一字不動', async () => {
    const f = await render({ audience: 'parent' });

    expect(noticeText(f)).toContain(PARENT_COPY);
  });

  /**
   * **反向對照 2**：**不傳 `audience` 就是家長版。**
   *
   * 這一條守的是「別把預設改成職員版」，也守著呼叫端 ——
   * `parents.page.ts:415` 沒有傳 `audience`，如果預設變了它會靜靜換掉文案。
   */
  it('沒有傳 audience 時是家長版 —— parents.page 就是這樣開的', async () => {
    const f = await render({});

    expect(noticeText(f)).toContain(PARENT_COPY);
  });

  /**
   * **反向對照 3**：兩個版本都要保留「連結會過期、只能用一次」。
   *
   * 那不是措辭是**事實** —— 拿掉它，職員不會知道這條連結 24 小時後就沒用了。
   */
  // #2924 S2：呼叫端可講明是誰的帳號；沒傳維持「帳號已建立」
  const h2 = async (data: Record<string, unknown>) =>
    ((await render(data)).nativeElement as HTMLElement).querySelector('h2')!.textContent!.trim();
  it('標題：沒傳是「帳號已建立」', async () => {
    expect(await h2({})).toBe('帳號已建立');
  });
  it('標題：傳了用呼叫端的（學生帳號）', async () => {
    expect(await h2({ title: '學生帳號已建立' })).toBe('學生帳號已建立');
  });

  it('家長版保留「24 小時 / 只能使用一次」', async () => {
    const f = await render({ audience: 'parent' });

    expect(noticeText(f)).toContain('24 小時');
    expect(noticeText(f)).toContain('只能使用一次');
  });

  it('職員版也要保留「24 小時 / 只能使用一次」', async () => {
    const f = await render({ audience: 'staff' });

    expect(noticeText(f)).toContain('24 小時');
    expect(noticeText(f)).toContain('只能使用一次');
  });
});
