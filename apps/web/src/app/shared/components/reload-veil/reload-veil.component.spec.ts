import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { ReloadVeilComponent } from './reload-veil.component';

@Component({
  imports: [ReloadVeilComponent],
  template: `
    <app-reload-veil [loading]="loading()">
      <div reloadSkeleton data-testid="skeleton">骨架</div>
      <p data-testid="content">{{ data() }}</p>
    </app-reload-veil>
  `,
})
class HostComponent {
  readonly loading = signal(true);
  readonly data = signal('舊資料');
}

describe('ReloadVeilComponent', () => {
  function setup() {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    const q = (sel: string) => fixture.nativeElement.querySelector(sel) as HTMLElement | null;
    const step = (loading: boolean) => {
      fixture.componentInstance.loading.set(loading);
      fixture.detectChanges();
      fixture.detectChanges();
    };
    return { fixture, q, step };
  }

  it('第一次載入：只有骨架', () => {
    const { q } = setup();
    expect(q('[data-testid="skeleton"]')).not.toBeNull();
    expect(q('[data-testid="content"]')).toBeNull();
  });

  it('載入完成：內容出現、沒有變淡', () => {
    const { q, step } = setup();
    step(false);
    expect(q('[data-testid="skeleton"]')).toBeNull();
    expect(q('[data-testid="content"]')?.textContent).toBe('舊資料');
    expect(q('.reload-veil--stale')).toBeNull();
    expect(q('[role="status"]')).toBeNull();
  });

  it('重抓：舊內容留著並變淡、標 aria-busy、頂端寫「載入中」，不回到骨架', () => {
    const { q, step } = setup();
    step(false);
    step(true);
    expect(q('[data-testid="skeleton"]')).toBeNull();
    expect(q('[data-testid="content"]')?.textContent).toBe('舊資料');
    expect(q('.reload-veil--stale')?.getAttribute('aria-busy')).toBe('true');
    expect(q('[role="status"]')?.textContent).toContain('載入中');
  });

  // 藥丸邊框離文字太近（擁有者 12-05）：內距要跟全站 chip／pill 一致（px-4 py-2，圖示與字 gap-2）
  it('重抓：「載入中」藥丸的內距是 px-4 py-2、圖示與字 gap-2', () => {
    const { q, step } = setup();
    step(false);
    step(true);
    const pill = q('[role="status"]')!;
    for (const c of ['px-4', 'py-2', 'gap-2']) expect(pill.classList).toContain(c);
  });

  // #2447：人在清單底部翻頁，膠囊在頂端的話看不到 —— 改成 sticky 零高軌道（jsdom 沒有版面，釘 class）
  it('重抓：「載入中」掛在 sticky、高度 0 的軌道上（貼可視頂端、不推版面）', () => {
    const { q, step } = setup();
    step(false);
    step(true);
    const rail = q('[role="status"]')?.parentElement;
    expect(rail?.classList).toContain('sticky');
    expect(rail?.classList).toContain('h-0');
  });

  // 審核席 #1648：「變淡、不能操作」是這個元件的核心，要有 spec 釘住
  it('重抓：舊內容變淡（40%）而且 inert；完成後兩者都拿掉', () => {
    const { q, step } = setup();
    step(false);
    const body = () => q('.reload-veil__body')!;
    expect(body().inert).toBe(false);
    step(true);
    expect(body().className).toContain('[.reload-veil--stale>&]:opacity-40');
    expect(q('.reload-veil--stale > .reload-veil__body')).not.toBeNull();
    expect(body().inert).toBe(true);
    step(false);
    expect(body().inert).toBe(false);
    expect(q('.reload-veil--stale')).toBeNull();
  });

  it('重抓完成：變淡拿掉', () => {
    const { q, step } = setup();
    step(false);
    step(true);
    step(false);
    expect(q('.reload-veil--stale')).toBeNull();
    expect(q('.reload-veil')?.hasAttribute('aria-busy')).toBe(false);
  });

  // 減少動態時不能有過程（設計稿 motion.md 共通規則）：每一條 transition 都要掛 motion-safe。
  // 變淡那條是任意變體，比 motion-reduce:transition-none 更具體，曾經蓋過它（#1641 5b）。
  it('變淡與回來的 transition 都只在 motion-safe 時生效', () => {
    const { q, step } = setup();
    step(false);
    const tokens = (q('.reload-veil__body')?.getAttribute('class') ?? '').split(/\s+/);
    const transitions = tokens.filter((t) => t.includes('transition'));
    expect(transitions.length).toBeGreaterThan(0);
    expect(transitions.filter((t) => !t.startsWith('motion-safe:'))).toEqual([]);
  });
});
