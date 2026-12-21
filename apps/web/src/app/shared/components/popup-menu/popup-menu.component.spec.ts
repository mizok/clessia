import { Component, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { MenuItem } from 'primeng/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PopupMenuComponent } from './popup-menu.component';

@Component({
  standalone: true,
  imports: [PopupMenuComponent],
  template: `
    <button #trigger type="button" (click)="onTriggerClick($event)">open</button>
    <app-popup-menu #menu [model]="items" />
  `,
})
class HostComponent {
  readonly menu = viewChild.required<PopupMenuComponent>('menu');
  items: MenuItem[] = [];

  onTriggerClick(event: Event): void {
    this.menu().toggle(event);
  }
}

describe('PopupMenuComponent', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [HostComponent],
    }).compileComponents();
  });

  afterEach(() => {
    // 清掉殘留的 overlay container，避免測試互相污染
    document.querySelectorAll('.cdk-overlay-container').forEach((el) => el.remove());
  });

  function querySelectorAllItems(): NodeListOf<HTMLElement> {
    return document.querySelectorAll<HTMLElement>('.popup-menu__item');
  }

  it('show 時會把 menu 內容 portal 到 body', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.items = [
      { label: '檢視', icon: 'pi pi-eye' },
      { label: '刪除', icon: 'pi pi-trash' },
    ];
    fixture.detectChanges();

    const trigger = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    trigger.click();
    fixture.detectChanges();

    const items = querySelectorAllItems();
    expect(items.length).toBe(2);
    expect(items[0].textContent).toContain('檢視');
    expect(items[1].textContent).toContain('刪除');
  });

  it('toggle 連續呼叫會切換開關狀態', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.items = [{ label: 'Only' }];
    fixture.detectChanges();

    const trigger = fixture.nativeElement.querySelector('button') as HTMLButtonElement;

    trigger.click();
    fixture.detectChanges();
    expect(querySelectorAllItems().length).toBe(1);

    trigger.click();
    fixture.detectChanges();
    expect(querySelectorAllItems().length).toBe(0);
  });

  // #3156：觸發鈕在對話框裡時，Esc 冒泡到 app-dialog-frame 會把整個對話框關掉 —— 開著的選單要先吃掉
  it('選單開著按 Esc：只關選單，外層（對話框）收不到這個 Esc；關了之後 Esc 照常往外送', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.items = [{ label: '作廢帳單' }];
    fixture.detectChanges();
    const trigger = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    const outer = vi.fn();
    fixture.nativeElement.addEventListener('keydown', outer);
    const esc = () => {
      const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      trigger.dispatchEvent(e);
      return e;
    };

    trigger.click();
    fixture.detectChanges();
    expect(querySelectorAllItems().length).toBe(1);
    expect(esc().defaultPrevented).toBe(true);
    expect(querySelectorAllItems().length).toBe(0);
    expect(outer).not.toHaveBeenCalled();

    expect(esc().defaultPrevented).toBe(false);
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it('點擊項目會執行 command 並關閉 overlay', () => {
    const command = vi.fn();
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.items = [{ label: '執行', command }];
    fixture.detectChanges();

    (fixture.nativeElement.querySelector('button') as HTMLButtonElement).click();
    fixture.detectChanges();

    const item = querySelectorAllItems()[0];
    item.click();
    fixture.detectChanges();

    expect(command).toHaveBeenCalledTimes(1);
    expect(querySelectorAllItems().length).toBe(0);
  });

  it('disabled 項目不會觸發 command', () => {
    const command = vi.fn();
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.items = [{ label: '禁用', disabled: true, command }];
    fixture.detectChanges();

    (fixture.nativeElement.querySelector('button') as HTMLButtonElement).click();
    fixture.detectChanges();

    const item = querySelectorAllItems()[0];
    expect(item.hasAttribute('disabled')).toBe(true);
    item.click();
    fixture.detectChanges();

    expect(command).not.toHaveBeenCalled();
  });

  it('danger 項目掛危險色 modifier；不能按的不掛（那一列是說明文字）', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.items = [
      { label: '編輯' },
      { label: '刪除', danger: true },
      { label: '還有班級，無法刪除', danger: true, disabled: true },
    ];
    fixture.detectChanges();

    (fixture.nativeElement.querySelector('button') as HTMLButtonElement).click();
    fixture.detectChanges();

    const danger = [...querySelectorAllItems()].map((el) =>
      el.classList.contains('popup-menu__item--danger'),
    );
    expect(danger).toEqual([false, true, false]);
  });

  it('separator 會渲染為 role="separator" 而非 button', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.items = [{ label: 'A' }, { separator: true }, { label: 'B' }];
    fixture.detectChanges();

    (fixture.nativeElement.querySelector('button') as HTMLButtonElement).click();
    fixture.detectChanges();

    const separators = document.querySelectorAll('.popup-menu__separator');
    expect(separators.length).toBe(1);
    expect(querySelectorAllItems().length).toBe(2);
  });

  // #3110 a11y 掃描：role=menu 的直接子層只能是 menuitem／separator／none，li 夾在中間會被讀成 listitem
  it('角色成套：menu 底下的 li 是 role=none 或 separator，menuitem 在 li 裡', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.items = [{ label: 'A' }, { separator: true }, { label: 'B' }];
    fixture.detectChanges();

    (fixture.nativeElement.querySelector('button') as HTMLButtonElement).click();
    fixture.detectChanges();

    const menu = document.querySelector('[role="menu"]')!;
    const roles = [...menu.children].map((li) => li.getAttribute('role'));
    expect(roles).toEqual(['none', 'separator', 'none']);
    const items = [...menu.querySelectorAll('[role="menuitem"]')];
    expect(items.map((b) => b.parentElement!.getAttribute('role'))).toEqual(['none', 'none']);
  });

  it('component destroy 時會釋放 overlay', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.items = [{ label: 'x' }];
    fixture.detectChanges();

    (fixture.nativeElement.querySelector('button') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(querySelectorAllItems().length).toBe(1);

    fixture.destroy();
    expect(querySelectorAllItems().length).toBe(0);
  });
});
