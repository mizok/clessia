import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { ScrollHintComponent } from './scroll-hint.component';

type Report = (visible: boolean) => void;
let report: Report;
let options: IntersectionObserverInit | undefined;
let observed: Element | null;
const disconnect = vi.fn();

class FakeIntersectionObserver {
  constructor(cb: IntersectionObserverCallback, init?: IntersectionObserverInit) {
    options = init;
    report = (visible) =>
      cb([{ isIntersecting: visible } as IntersectionObserverEntry], this as never);
  }
  observe(el: Element) {
    observed = el;
  }
  disconnect = disconnect;
}

@Component({
  imports: [ScrollHintComponent],
  template: `<div #box data-testid="box"><p>內容</p></div>
    <app-scroll-hint [of]="box" [paused]="paused()" />`,
})
class Host {
  readonly paused = signal(false);
}

describe('還能往下捲的箭頭（#3552）', () => {
  beforeEach(() => {
    observed = null;
    disconnect.mockClear();
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  });
  afterEach(() => vi.unstubAllGlobals());

  async function setup() {
    const fixture = TestBed.createComponent(Host);
    const el = fixture.nativeElement as HTMLElement;
    const settle = async () => {
      fixture.detectChanges();
      await fixture.whenStable();
    };
    await settle();
    const see = async (visible: boolean) => {
      report(visible);
      await settle();
    };
    const arrow = () => el.querySelector('.scroll-hint__arrow');
    return { fixture, el, settle, see, arrow };
  }

  it('記號放在捲動區最後，看的是那個捲動區；離底 24px 就算到底', async () => {
    const { el } = await setup();
    const box = el.querySelector('[data-testid="box"]')!;
    expect(box.lastElementChild).toBe(observed);
    expect(options).toEqual({ root: box, rootMargin: '0px 0px 24px 0px' });
  });

  it('還沒量到之前不出現；最後那格沒露出來才出現，捲到底、內容變短就消失，變長又出現', async () => {
    const { arrow, see } = await setup();
    expect(arrow()).toBeNull();
    await see(false);
    expect(arrow()).not.toBeNull();
    await see(true);
    expect(arrow()).toBeNull();
    await see(false);
    expect(arrow()).not.toBeNull();
  });

  it('暫停時不出現，恢復後照當下的狀況', async () => {
    const { fixture, arrow, see, settle } = await setup();
    await see(false);
    fixture.componentInstance.paused.set(true);
    await settle();
    expect(arrow()).toBeNull();
    fixture.componentInstance.paused.set(false);
    await settle();
    expect(arrow()).not.toBeNull();
  });

  it('報讀軟體不念；拆掉時記號一起收走', async () => {
    const { fixture, el } = await setup();
    expect(el.querySelector('app-scroll-hint')!.getAttribute('aria-hidden')).toBe('true');
    const mark = observed!;
    fixture.destroy();
    expect(disconnect).toHaveBeenCalled();
    expect(mark.isConnected).toBe(false);
  });

  it('沒有 IntersectionObserver 的環境：不出現、不報錯', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    await fixture.whenStable();
    expect((fixture.nativeElement as HTMLElement).querySelector('.scroll-hint__arrow')).toBeNull();
  });
});
