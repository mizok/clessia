import { Component } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { TodoBannerComponent } from './todo-banner.component';

@Component({
  selector: 'app-todo-banner-host',
  imports: [TodoBannerComponent],
  template: `
    <app-todo-banner
      [count]="count"
      [active]="active"
      [icon]="icon"
      [tone]="tone"
      (action)="onAction()"
    >
      有 <strong>{{ count }}</strong> 筆待處理
    </app-todo-banner>
  `,
})
class HostComponent {
  count = 0;
  active = false;
  icon = 'pi-exclamation-circle';
  tone: 'high' | 'low' | 'warning' = 'high';
  actionCount = 0;
  onAction(): void {
    this.actionCount++;
  }
}

describe('TodoBannerComponent', () => {
  let fixture: ComponentFixture<HostComponent>;
  let host: HostComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [HostComponent] }).compileComponents();
    fixture = TestBed.createComponent(HostComponent);
    host = fixture.componentInstance;
  });

  it('count 為 0 時不渲染任何東西', () => {
    host.count = 0;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('button')).toBeNull();
  });

  it('count > 0 時渲染可點的橫幅，內容是投影進來的訊息', () => {
    host.count = 3;
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('button');
    expect(button).not.toBeNull();
    expect(button.textContent).toContain('3');
    expect(button.textContent).toContain('筆待處理');
  });

  // #1855：使用者選 C —— 淡橘底＋淡橘框、近黑字；不再是淡黃警示色，字也不能是深橘紅（#388）
  it('high 色調：accent-50 底、accent-200 框、zinc-900 字，沒有 warning 色票', () => {
    host.count = 3;
    fixture.detectChanges();
    const cls = (fixture.nativeElement.querySelector('button') as HTMLElement).className;
    expect(cls).toContain('bg-accent-50');
    expect(cls).toContain('border-accent-200');
    expect(cls).toContain('text-zinc-900');
    // 只看實際套上的 utility（`[&.todo-banner--warning]:…` 是 warning tone 才生效的變體）
    expect(cls).not.toMatch(/(^|\s)(bg|border|text)-warning-/);
    expect(fixture.nativeElement.querySelector('button').classList).not.toContain(
      'todo-banner--warning',
    );
    expect(cls).not.toMatch(/text-accent-(5|6|7)00/);
  });

  // 開帳入口搬家④：時間到了還沒做（「已進入繳費期間，還有帳單沒開」）→ 淡黃；預設不變
  it('warning 色調：掛 todo-banner--warning（淡黃那組變體生效），不是 low', () => {
    host.count = 1;
    host.tone = 'warning';
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('button') as HTMLElement;
    expect(button.classList).toContain('todo-banner--warning');
    expect(button.classList).not.toContain('todo-banner--low');
    expect(button.className).toContain('[&.todo-banner--warning]:bg-warning-50');
  });

  it('點擊會發出 action 事件', () => {
    host.count = 1;
    fixture.detectChanges();
    const button: HTMLButtonElement = fixture.nativeElement.querySelector('button');
    button.click();
    expect(host.actionCount).toBe(1);
  });

  it('active 為 true 時加上 active class 與 aria-pressed', () => {
    host.count = 1;
    host.active = true;
    fixture.detectChanges();
    const button: HTMLButtonElement = fixture.nativeElement.querySelector('button');
    expect(button.classList).toContain('todo-banner--active');
    expect(button.getAttribute('aria-pressed')).toBe('true');
  });

  it('active 未指定時預設 false，aria-pressed 是 false', () => {
    host.count = 1;
    fixture.detectChanges();
    const button: HTMLButtonElement = fixture.nativeElement.querySelector('button');
    expect(button.classList).not.toContain('todo-banner--active');
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });

  it('icon 未指定時用預設的驚嘆號圖示', () => {
    host.count = 1;
    fixture.detectChanges();
    const icon: HTMLElement = fixture.nativeElement.querySelector('.todo-banner__icon');
    expect(icon.className).toContain('pi-exclamation-circle');
  });

  it('icon 指定時覆蓋預設圖示', () => {
    host.count = 1;
    host.icon = 'pi-clock';
    fixture.detectChanges();
    const icon: HTMLElement = fixture.nativeElement.querySelector('.todo-banner__icon');
    expect(icon.className).toContain('pi-clock');
    expect(icon.className).not.toContain('pi-exclamation-circle');
  });
});
