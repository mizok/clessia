import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';

import { SelectedIndicatorDirective, type IndicatorKind } from './selected-indicator.directive';

@Component({
  imports: [SelectedIndicatorDirective],
  template: `
    <nav
      [appSelectedIndicator]="tab()"
      [indicatorKind]="kind()"
      [indicatorAcrossRoutes]="routes()"
      indicatorFor="[aria-current]"
    >
      @for (t of ['a', 'b']; track t) {
        <button type="button" [id]="t" [attr.aria-current]="tab() === t ? 'page' : null">x</button>
      }
    </nav>
  `,
})
class HostComponent {
  readonly tab = signal('a');
  readonly kind = signal<IndicatorKind>('tab');
  readonly routes = signal(false);
}

const READY = 'selected-indicator--ready';

/** jsdom 不排版：每顆的位置自己給 */
function setup(kind: IndicatorKind = 'tab') {
  let resized = () => {};
  const observed = new Set<Element>();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: () => void) {
        resized = cb;
      }
      observe(el: Element) {
        observed.add(el);
      }
      disconnect() {}
    },
  );
  const box: Record<string, [x: number, y: number, w: number, h: number]> = {
    a: [0, 0, 60, 44],
    b: [76, 0, 80, 44],
  };
  const proto = HTMLElement.prototype;
  (['offsetLeft', 'offsetTop', 'offsetWidth', 'offsetHeight'] as const).forEach((key, i) =>
    vi.spyOn(proto, key, 'get').mockImplementation(function (this: HTMLElement) {
      return box[this.id]?.[i] ?? 0;
    }),
  );
  vi.spyOn(proto, 'offsetParent', 'get').mockImplementation(function (this: HTMLElement) {
    return this.parentElement;
  });
  const fixture = TestBed.createComponent(HostComponent);
  fixture.componentInstance.kind.set(kind);
  const nav = (fixture.nativeElement as HTMLElement).querySelector('nav')!;
  /** 位置每改一次，記下當時會不會滑 */
  const moves: [x: string, slides: boolean][] = [];
  const set = nav.style.setProperty.bind(nav.style);
  vi.spyOn(nav.style, 'setProperty').mockImplementation((name, value) => {
    if (name === '--indicator-x') moves.push([value!, nav.classList.contains(READY)]);
    set(name, value);
  });
  const at = () => ['x', 'y', 'w', 'h'].map((k) => nav.style.getPropertyValue(`--indicator-${k}`));
  fixture.detectChanges();
  return { fixture, nav, box, moves, at, observed, resize: () => resized() };
}

describe('SelectedIndicatorDirective（#1641、#3773）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('第一次進頁直接到位、不滑；換選中才滑，長度跟著那顆的字寬', () => {
    const t = setup();
    expect(t.at()).toEqual(['0px', '0px', '60px', '44px']);
    expect(t.moves).toEqual([['0px', false]]);

    t.fixture.componentInstance.tab.set('b');
    t.fixture.detectChanges();
    expect(t.at()).toEqual(['76px', '0px', '80px', '44px']);
    expect(t.moves.at(-1)).toEqual(['76px', true]);
  });

  it('數字後來才到：自己變寬、或前面那顆變寬把它推開，都重量而且直接到位', () => {
    const t = setup();
    expect([...t.observed].map((e) => e.id)).toEqual(['', 'a', 'b']); // 沒選中的也看
    t.fixture.componentInstance.tab.set('b');
    t.fixture.detectChanges();

    t.box['b'] = [76, 0, 104, 44];
    t.resize();
    expect(t.at()[2]).toBe('104px');
    t.box['b'] = [100, 0, 104, 44];
    t.resize();
    expect(t.at()[0]).toBe('100px');
    expect(t.moves.slice(-2)).toEqual([
      ['76px', false],
      ['100px', false],
    ]);
    expect(t.nav.classList).toContain(READY); // 下一次換選中照樣會滑
  });

  it('滑到一半尺寸通知又來、位置沒變：不截掉正在滑的', () => {
    const t = setup();
    t.fixture.componentInstance.tab.set('b');
    t.fixture.detectChanges();
    const count = t.moves.length;
    t.resize();
    expect(t.moves).toHaveLength(count);
    expect(t.nav.classList).toContain(READY);
  });

  it('換行：跟著選中那顆的上緣', () => {
    const t = setup();
    t.box['b'] = [0, 52, 80, 44];
    t.fixture.componentInstance.tab.set('b');
    t.fixture.detectChanges();
    expect(t.at()).toEqual(['0px', '52px', '80px', '44px']);
  });

  it('手機兩個字的分頁：按鈕撐到 44 寬，底線只跟字一樣寬、從字的左緣開始；膠囊照整顆', () => {
    const rect = (left: number, width: number) => ({ left, width }) as DOMRect;
    const proto = Range.prototype as { getBoundingClientRect?: () => DOMRect };
    const original = proto.getBoundingClientRect;
    proto.getBoundingClientRect = () => rect(208, 28);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect(200, 44));
    try {
      const t = setup();
      t.box['b'] = [76, 0, 44, 44];
      t.fixture.componentInstance.tab.set('b');
      t.fixture.detectChanges();
      expect(t.at()).toEqual(['84px', '0px', '28px', '44px']);

      const fill = setup('fill');
      expect(fill.at()).toEqual(['0px', '0px', '60px', '44px']);
    } finally {
      if (original) proto.getBoundingClientRect = original;
      else delete proto.getBoundingClientRect;
    }
  });

  it('課表日期列（line）不變：沒有分頁的樣子，也不從內容區的淡入淡出裡拆出來', () => {
    const { nav } = setup('line');
    expect([...nav.classList].sort()).toEqual(['selected-indicator', READY]);
    expect(nav.style.getPropertyValue('view-transition-name')).toBe('');
  });

  it('分頁、膠囊：留在原地的記號；會換路由的另外標', () => {
    const t = setup('fill');
    expect(t.nav.classList).toContain('selected-indicator--fill');
    expect(t.nav.classList).toContain('vt-still');
    expect(t.nav.classList).not.toContain('vt-still--route');
    t.fixture.componentInstance.routes.set(true);
    t.fixture.componentInstance.kind.set('tab');
    t.fixture.detectChanges();
    expect(t.nav.classList).toContain('selected-indicator--tab');
    expect(t.nav.classList).toContain('vt-still--route');
  });
});
