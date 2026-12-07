import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideAnimationsAsync } from '@angular/platform-browser/animations/async';
import { providePrimeNG } from 'primeng/config';
import { vi } from 'vitest';

import { ChildScopeService } from '@core/child-scope.service';
import { FamilyDueService } from '@core/family-due.service';
import { ChildSwitcherComponent } from './child-switcher.component';

const CHILDREN = [
  { id: 'c1', name: '王小明', grade: 'P4', school: '中山國小' },
  { id: 'c2', name: '王小美', grade: 'P6', school: '中山國小' },
];

function badge(fixture: { nativeElement: HTMLElement }): HTMLElement | null {
  return fixture.nativeElement.querySelector('.child-switcher');
}

function listItems(): HTMLButtonElement[] {
  return Array.from(document.body.querySelectorAll('.child-switcher__list-item'));
}

describe('ChildSwitcherComponent', () => {
  let fixture: ComponentFixture<ChildSwitcherComponent>;
  let setActiveChildSpy: ReturnType<typeof vi.fn>;

  async function createComponent(
    children: typeof CHILDREN,
    activeId: string | null,
    status: 'unloaded' | 'ready' | 'failed' = 'ready',
    dues: Array<{ id: string; totalDue: number }> = [],
    self = false,
  ) {
    const childrenSignal = signal(children);
    const activeIdSignal = signal(activeId);
    setActiveChildSpy = vi.fn((id: string) => activeIdSignal.set(id));

    const childScopeMock = {
      children: childrenSignal.asReadonly(),
      activeChildId: activeIdSignal.asReadonly(),
      activeChild: () => childrenSignal().find((c) => c.id === activeIdSignal()) ?? null,
      status: () => status,
      canSwitch: () => childrenSignal().length > 1,
      isSelf: () => self,
      bandName() {
        return this.activeChild()?.name ?? '';
      },
      setActiveChild: setActiveChildSpy,
    };

    TestBed.configureTestingModule({
      imports: [ChildSwitcherComponent],
      providers: [
        provideAnimationsAsync(),
        providePrimeNG({}),
        { provide: ChildScopeService, useValue: childScopeMock },
        { provide: FamilyDueService, useValue: { dues: () => dues } },
      ],
    });

    fixture = TestBed.createComponent(ChildSwitcherComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  afterEach(() => {
    document.body.querySelectorAll('.p-popover').forEach((n) => n.remove());
  });

  // #2441：孩子清單回來之前佔一顆同高的骨架，頁首標題不會在資料回來時被往下推
  it('孩子清單還在載：畫骨架（aria-hidden），不畫名字也不畫警示', async () => {
    await createComponent([], null, 'unloaded');
    const skeleton = fixture.nativeElement.querySelector('[data-testid="child-switcher-skeleton"]');
    expect(skeleton).not.toBeNull();
    expect(skeleton.getAttribute('aria-hidden')).toBe('true');
    expect(skeleton.classList).toContain('min-h-11');
    expect(fixture.nativeElement.textContent.trim()).toBe('');
  });

  it('沒有任何孩子時什麼都不渲染', async () => {
    await createComponent([], null);
    expect(fixture.nativeElement.textContent.trim()).toBe('');
  });

  /**
   * **「不給切換」和「不給顯示」是兩件事，只是碰巧共用一個元件。**
   *
   * 2026-09-06 有一版裁定寫「只有一個孩子時不渲染切換器」，依據是角色徽章
   * 「單角色不給切換」的先例。**那個先例遷移不過來**：角色徽章拿掉之後使用者仍然知道
   * 自己是誰（殼層別處有角色資訊），但孩子名字拿掉之後，**單孩子家長在出缺席／成績／繳費
   * 三頁上沒有任何東西告訴他在看誰**。裁定已改為「渲染成靜態徽章、不可互動」。
   *
   * 所以下面這支不是在測一個無關緊要的分支 —— 它守的是單孩子家長唯一的身分指示。
   */
  it('只有一個孩子時顯示姓名＋年級但不給互動——是靜態文字不是按鈕（A6 .kid）', async () => {
    await createComponent([CHILDREN[0]], 'c1');
    expect(badge(fixture)?.tagName).toBe('P');
    expect(fixture.nativeElement.querySelector('button')).toBeNull();
    expect(badge(fixture)?.querySelector('.child-switcher__name')?.textContent).toBe('王小明');
    expect(badge(fixture)?.querySelector('.child-switcher__grade')?.textContent).toBe('小四');
  });

  it('學生本人（學生帳號 v1）：靜態徽章「○○（本人）」＋年級，不是按鈕', async () => {
    await createComponent([CHILDREN[0]], CHILDREN[0].id, 'ready', [], true);
    const el = badge(fixture)!;
    expect(el.tagName).toBe('P');
    expect(el.querySelector('.child-switcher__name')?.textContent?.trim()).toBe(
      `${CHILDREN[0].name}（本人）`,
    );
  });

  it('學生本人讀不到資料：寫「讀不到我的資料」', async () => {
    await createComponent([], null, 'failed', [], true);
    expect(fixture.nativeElement.textContent).toContain('讀不到我的資料');
  });

  it('多個孩子時徽章是按鈕：名字＋年級，可及名稱「目前看的是 X，切換孩子」（A6 .kid--btn）', async () => {
    await createComponent(CHILDREN, 'c1');
    expect(badge(fixture)?.tagName).toBe('BUTTON');
    expect(badge(fixture)?.getAttribute('aria-label')).toBe('目前看的是 王小明，切換孩子');
    expect(badge(fixture)?.querySelector('.child-switcher__name')?.textContent).toBe('王小明');
    expect(badge(fixture)?.querySelector('.child-switcher__grade')?.textContent).toBe('小四');
  });

  it('不認得的年級值不畫（不把 enum 原文秀給家長）', async () => {
    await createComponent([{ ...CHILDREN[0], grade: 'X9' }], 'c1');
    expect(badge(fixture)?.querySelector('.child-switcher__grade')).toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain('X9');
  });

  it('點徽章開 popover，清單只列「其他」孩子（不含目前這個）', async () => {
    await createComponent(CHILDREN, 'c1');

    badge(fixture)?.click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(listItems().map((b) => b.textContent?.replace(/\s+/g, ''))).toEqual(['王小美小六']);
  });

  it('清單裡有待繳的孩子後面寫金額，沒欠的不寫（#2621 C-19）', async () => {
    await createComponent(CHILDREN, 'c1', 'ready', [{ id: 'c2', totalDue: 12000 }]);
    badge(fixture)?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(listItems()[0]?.textContent).toContain('待繳 12,000 元');
  });

  it('點清單裡的孩子會呼叫 setActiveChild', async () => {
    await createComponent(CHILDREN, 'c1');

    badge(fixture)?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    listItems()[0]?.click();

    expect(setActiveChildSpy).toHaveBeenCalledWith('c2');
  });
  it('孩子清單讀不到時講出來 —— 空清單跟讀不到不能都是「什麼都不顯示」', async () => {
    await createComponent([], null, 'failed');

    expect(fixture.nativeElement.textContent).toContain('讀不到孩子資料');
  });

  it('讀到了但真的沒有孩子：不出現失敗訊息，也不出現徽章', async () => {
    await createComponent([], null, 'ready');

    expect(fixture.nativeElement.textContent).not.toContain('讀不到孩子資料');
    expect(fixture.nativeElement.textContent.trim()).toBe('');
  });
});
