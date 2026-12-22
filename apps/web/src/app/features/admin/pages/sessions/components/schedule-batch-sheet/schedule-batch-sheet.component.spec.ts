import { TestBed } from '@angular/core/testing';
import { ScheduleBatchSheetComponent } from './schedule-batch-sheet.component';

/** 批次處理「要做什麼」面板（12-05 擁有者：勾課在課表上，面板只選動作） */
describe('ScheduleBatchSheetComponent', () => {
  const proto = HTMLDialogElement.prototype;
  const original = { showModal: proto.showModal, close: proto.close };
  beforeEach(() => {
    proto.showModal = function (this: HTMLDialogElement) {
      this.open = true;
    };
    proto.close = function (this: HTMLDialogElement) {
      if (!this.open) return;
      this.open = false;
      this.dispatchEvent(new Event('close'));
    };
  });
  afterEach(() => Object.assign(proto, original));

  function setup(selectedCount = 3) {
    const fixture = TestBed.createComponent(ScheduleBatchSheetComponent);
    fixture.componentRef.setInput('open', true);
    fixture.componentRef.setInput('selectedCount', selectedCount);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const text = (sel: string) => el.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim();
    return { fixture, el, c: fixture.componentInstance, text };
  }

  it('標題「要做什麼」、寫對勾著的幾堂；六件事依序、停課排最後', () => {
    const { el, text } = setup(3);
    expect(text('h2')).toBe('要做什麼');
    expect(text('[data-testid="batch-sheet-count"]')).toBe('對勾著的 3 堂：');
    const labels = [
      ...el.querySelectorAll('[data-testid="batch-actions"] [data-mode] span:first-child'),
    ].map((s) => s.textContent!.trim());
    expect(labels).toEqual([
      '改時間（同一天）',
      '改到別天',
      '換老師（代課）',
      '指派老師',
      '恢復上課',
      '停課',
    ]);
  });

  it('面板裡沒有勾課的東西（條件、清單、下一步都不在這）', () => {
    const { el } = setup();
    expect(el.querySelector('[data-field]')).toBeNull();
    expect(el.querySelector('input[type="checkbox"]')).toBeNull();
    expect(el.textContent).not.toContain('下一步');
    expect(el.textContent).not.toContain('換一件事');
  });

  it('點一件事 → 發 chooseAction', () => {
    const { el, c } = setup();
    const spy = vi.fn();
    c.chooseAction.subscribe(spy);
    el.querySelector<HTMLButtonElement>('[data-mode="cancel"]')!.click();
    expect(spy).toHaveBeenCalledWith('cancel');
  });

  it('✕ 只收起（發 closed）', () => {
    const { el, c } = setup();
    const closed = vi.fn();
    c.closed.subscribe(closed);
    el.querySelector<HTMLButtonElement>('button[aria-label="收起"]')!.click();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('#3175 外面收起先退場；退場中又打開 → 倒回、不關', () => {
    vi.useFakeTimers();
    try {
      const { fixture, el } = setup();
      const d = el.querySelector('dialog')!;
      Object.assign(d, { getAnimations: () => [{ finished: new Promise(() => undefined) }] });
      fixture.componentRef.setInput('open', false);
      fixture.detectChanges();
      expect(d.classList.contains('overlay-motion--leaving')).toBe(true);
      expect(d.open).toBe(true);
      fixture.componentRef.setInput('open', true);
      fixture.detectChanges();
      expect(d.classList.contains('overlay-motion--leaving')).toBe(false);
      vi.advanceTimersByTime(300);
      expect(d.open).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
