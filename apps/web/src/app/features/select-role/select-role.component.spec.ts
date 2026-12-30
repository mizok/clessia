import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { provideAnimationsAsync } from '@angular/platform-browser/animations/async';
import { providePrimeNG } from 'primeng/config';
import { DialogService } from 'primeng/dynamicdialog';

import { AuthService, type UserRole } from '@core/auth.service';
import { SelectRoleComponent } from './select-role.component';

/**
 * 這頁是「路由骨架 + 彈窗長相」：`/select-role` 仍是唯一入口（LINE callbackURL、
 * guest.guard、role.guard、shell 的切換角色都指向它，#34 修好的無限重導向不回歸），
 * 但使用者看到的是彈窗。
 *
 * PrimeNG 的 dialog 依賴樹是**動態 import** 的 —— 那是初始 bundle 維持 575 kB 的
 * 唯一理由，所以「彈窗真的開得起來」必須有測試守著，不能只靠人工點。
 *
 * 沒有「離開」測試了：彈窗不可略過（沒選角色就沒有下一步），這是刻意的設計改變。
 * 角色清單本身的行為在 role-picker.component.spec.ts。
 */
function stubAuth(roles: UserRole[]) {
  return {
    roles: signal<UserRole[]>(roles),
    activeRole: signal<UserRole | null>(null),
    profile: signal({ id: 'u1', display_name: '王主任', branch_id: null }),
    user: signal({ id: 'u1', email: 'a@example.com' }),
    // 預設還在路上：回 undefined 會被當成沒有進去、重開彈窗（#3562）
    navigateToRoleShell: vi.fn(() => new Promise<boolean>(() => undefined)),
  };
}

/** 不等彈窗 —— 用在「不該開窗」的情況（等它出現會固定等到 timeout） */
async function setupNoPicker(roles: UserRole[], query: [string, string][] = []) {
  const auth = stubAuth(roles);
  TestBed.configureTestingModule({
    imports: [SelectRoleComponent],
    providers: [
      provideRouter([]),
      provideAnimationsAsync(),
      providePrimeNG({}),
      { provide: AuthService, useValue: auth },
      { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: new Map(query) } } },
    ],
  });
  const fixture = TestBed.createComponent(SelectRoleComponent);
  fixture.detectChanges();
  // 給動態 import 足夠時間 —— 如果它會開窗，這段時間內就會開
  await new Promise((r) => setTimeout(r, 300));
  fixture.detectChanges();
  return { fixture, auth };
}

async function setup(roles: UserRole[] = ['admin', 'teacher']) {
  const auth = stubAuth(roles);
  TestBed.configureTestingModule({
    imports: [SelectRoleComponent],
    providers: [
      provideRouter([]),
      provideAnimationsAsync(),
      providePrimeNG({}),
      { provide: AuthService, useValue: auth },
    ],
  });
  const fixture = TestBed.createComponent(SelectRoleComponent);
  fixture.detectChanges();
  // 真的去載模組，不是 mock —— 等到彈窗出現為止，這正是這組測試要守的東西
  await waitFor(() => !!pickerEl());
  fixture.detectChanges();
  return { fixture, auth };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000) {
  const start = Date.now();
  while (!predicate() && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

function pickerEl(): HTMLElement | null {
  return document.body.querySelector('.role-picker');
}

// 手機的動畫在 role-launch.spec.ts；這裡一律當桌機（jsdom 沒有 matchMedia）
beforeEach(() => vi.stubGlobal('matchMedia', () => ({ matches: false })));
afterEach(() => vi.unstubAllGlobals());

describe('SelectRoleComponent（薄殼 + 動態載入的彈窗）', () => {
  afterEach(() => {
    document.body.querySelectorAll('.p-dialog-mask, .p-dialog').forEach((n) => n.remove());
  });

  it('進場就把角色彈窗開起來 —— 動態 import 的路徑是活的', async () => {
    await setup();

    expect(pickerEl()).toBeTruthy();
  });

  // 擁有者 12-04 iPhone：一開彈窗第一個身分就亮一圈框，看起來像預選了
  // 審核席 #2790：拿掉這兩項，上面那條不一定紅（jsdom 沒有進場動畫，PrimeNG 搶焦點的時機跟實機不同）—— 直接守開窗設定
  describe('開窗設定（擁有者 12-04 iPhone）', () => {
    afterEach(() => vi.restoreAllMocks());

    async function openConfig() {
      const open = vi.spyOn(DialogService.prototype, 'open');
      await setup();
      expect(open).toHaveBeenCalledTimes(1);
      return open.mock.calls[0][1];
    }

    it('PrimeNG 不自己把焦點放到第一個身分（那就是「第一顆鈕亮框」）', async () => {
      expect((await openConfig()).focusOnShow).toBe(false);
    });

    it('掛延後進場：停在起點、畫面順了才起跑（沒有它就直接跳出來）', async () => {
      expect((await openConfig()).styleClass?.split(' ')).toContain('overlay-motion--deferred');
    });
  });

  it('開窗後焦點在彈窗本身，不在第一個身分', async () => {
    await setup();
    // PrimeNG 的 focusOnShow 在進場結束才搶焦點：等過進場再看
    await new Promise((r) => setTimeout(r, 300));

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(document.activeElement).toBe(dialog);
    expect(document.activeElement?.textContent?.trim()).not.toBe(
      dialog?.querySelector('button')?.textContent?.trim(),
    );
  });

  /**
   * 沒選角色就沒有下一步。Esc 若能關掉，使用者會落在一個只剩品牌底、
   * 什麼都不能做的空白頁上。
   */
  it('Esc 關不掉彈窗', async () => {
    await setup();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));

    expect(pickerEl()).toBeTruthy();
  });

  it('點 backdrop 關不掉彈窗', async () => {
    await setup();

    (document.body.querySelector('.p-dialog-mask') as HTMLElement | null)?.click();
    await new Promise((r) => setTimeout(r, 0));

    expect(pickerEl()).toBeTruthy();
  });

  it('彈窗回傳角色後，導向交給 AuthService —— 邏輯只有一份', async () => {
    const { fixture, auth } = await setup();

    void fixture.componentInstance.onRoleChosen('teacher');

    expect(auth.navigateToRoleShell).toHaveBeenCalledWith('teacher', null);
  });

  /**
   * 2026-09 實測發現的矛盾：單一角色的帳號直接打 `/select-role`，
   * 會看到「這個帳號有**多個**身分，請選擇要進入的介面」但**只有一個選項**，
   * 而彈窗刻意關不掉 —— 一個沒有選擇的選擇畫面。
   *
   * 修法不是改文案而是**讓這個畫面對他不存在**：一個角色就直接進去。
   * 這也是 AGENTS.md 早就寫的規則（單一角色直接導向對應 shell），
   * 只是 `/select-role` 這條直接進來的路徑沒有實作它。
   */
  it('只有一個角色 → 不開窗，直接導向那個 shell', async () => {
    const { auth } = await setupNoPicker(['teacher']);

    expect(pickerEl()).toBeNull();
    expect(auth.navigateToRoleShell).toHaveBeenCalledWith('teacher', null);
  });

  it('兩個角色才開窗（文案說「多個」時就真的是多個）', async () => {
    const { auth } = await setup(['admin', 'teacher']);

    expect(pickerEl()).toBeTruthy();
    expect(auth.navigateToRoleShell).not.toHaveBeenCalled();
  });

  /**
   * 零角色是更糟的死路：空的、關不掉的彈窗。不開它 ——
   * 也不能亂導向（沒有 shell 可去），所以留在這一頁，由頁面自己說明。
   */
  it('零角色 → 不開空彈窗，也不亂導向', async () => {
    const { auth } = await setupNoPicker([]);

    expect(pickerEl()).toBeNull();
    expect(auth.navigateToRoleShell).not.toHaveBeenCalled();
  });

  /**
   * 不開彈窗之後這一頁只剩字標 —— 那跟「卡在載入中」長得一模一樣。
   * 死路要說出自己是死路。
   */
  it('零角色時頁面自己講清楚，不是空白', async () => {
    const { fixture } = await setupNoPicker([]);

    expect(fixture.nativeElement.textContent).toContain('沒有可用的身分');
  });

  it('有身分時不顯示那句話', async () => {
    const { fixture } = await setup(['admin', 'teacher']);

    expect(fixture.nativeElement.textContent).not.toContain('沒有可用的身分');
  });
});

// #2735 H：OAuth 回來帶著 returnUrl —— 選定角色後交給 AuthService 判斷要不要回原頁（判斷只有一份）
describe('SelectRoleComponent × returnUrl（#2735 H）', () => {
  it('單一角色：直接導向時把 returnUrl 一起交出去', async () => {
    const { auth } = await setupNoPicker(['parent'], [['returnUrl', '/parent/payments']]);

    expect(auth.navigateToRoleShell).toHaveBeenCalledWith('parent', '/parent/payments');
  });
});
