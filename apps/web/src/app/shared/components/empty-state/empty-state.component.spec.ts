import { ComponentFixture, TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';

import { EmptyStateComponent } from './empty-state.component';

describe('EmptyStateComponent 插圖（#2701）', () => {
  function render(illustration?: string): HTMLElement {
    const fixture = TestBed.createComponent(EmptyStateComponent);
    fixture.componentRef.setInput('title', '目前沒有資料');
    if (illustration) fixture.componentRef.setInput('illustration', illustration);
    fixture.detectChanges();
    return fixture.nativeElement;
  }

  it('有給插圖：畫圖（256 為 src、512 為 2x、alt 空），不畫圖示圓底', () => {
    const el = render('no-scores');
    const img = el.querySelector('img[data-testid="empty-state-illustration"]')!;
    expect(img.getAttribute('src')).toBe('/illustrations/empty/no-scores-256.png');
    expect(img.getAttribute('srcset')).toBe('/illustrations/empty/no-scores-512.png 2x');
    expect(img.getAttribute('alt')).toBe('');
    expect(img.getAttribute('decoding')).toBe('async');
    expect(el.querySelector('.empty-state__icon')).toBeNull();
  });

  it('頁面上寬版放大到 96；small（對話框、抽屜）固定 72（#3074）', () => {
    const page = render('no-scores').querySelector('img')!;
    expect(page.classList).toContain('size-18');
    expect(page.classList).toContain('wide:size-24');

    const fixture = TestBed.createComponent(EmptyStateComponent);
    fixture.componentRef.setInput('title', '目前沒有資料');
    fixture.componentRef.setInput('illustration', 'no-scores');
    fixture.componentRef.setInput('small', true);
    fixture.detectChanges();
    const small = (fixture.nativeElement as HTMLElement).querySelector('img')!;
    expect(small.classList).toContain('size-18');
    expect(small.classList).not.toContain('wide:size-24');
  });

  it('沒給插圖：照現況畫圖示圓底、沒有 img', () => {
    const el = render();
    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('.empty-state__icon')).not.toBeNull();
  });
});

describe('EmptyStateComponent 標題層級', () => {
  function render(level?: 2 | 3): HTMLElement {
    const fixture: ComponentFixture<EmptyStateComponent> =
      TestBed.createComponent(EmptyStateComponent);
    fixture.componentRef.setInput('title', '目前沒有資料');
    if (level) {
      fixture.componentRef.setInput('headingLevel', level);
    }
    fixture.detectChanges();
    return fixture.nativeElement;
  }

  it('預設是 h3', () => {
    const el = render();
    expect(el.querySelector('h3')?.textContent).toContain('目前沒有資料');
    expect(el.querySelector('h2')).toBeNull();
  });

  it('headingLevel=2 時是 h2、沒有 h3', () => {
    const el = render(2);
    expect(el.querySelector('h2')?.textContent).toContain('目前沒有資料');
    expect(el.querySelector('h3')).toBeNull();
  });
});
