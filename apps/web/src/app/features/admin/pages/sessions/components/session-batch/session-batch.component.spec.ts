import { TestBed } from '@angular/core/testing';

import { SessionBatchComponent } from './session-batch.component';

/** 批次處理的底部固定列（12-04）：在批次模式、面板收起時才浮出 */
describe('SessionBatchComponent', () => {
  function setup(inputs: Record<string, unknown>) {
    const fixture = TestBed.createComponent(SessionBatchComponent);
    for (const [k, v] of Object.entries(inputs)) fixture.componentRef.setInput(k, v);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const text = () => el.textContent!.replace(/\s+/g, ' ').trim();
    const buttons = () => [...el.querySelectorAll('button')].map((b) => b.textContent!.trim());
    return { fixture, el, text, buttons, c: fixture.componentInstance };
  }

  it('不在批次模式就不畫', () => {
    const { el } = setup({ active: false, selectedCount: 3 });
    expect(el.querySelector('[data-testid="batch-bar"]')).toBeNull();
  });

  it('還沒選動作：只寫已勾幾堂，給「選要做的事」與「取消」，沒有下一步', () => {
    const { text, buttons } = setup({ active: true, selectedCount: 2 });
    expect(text()).toContain('已勾 2 堂');
    expect(buttons()).toEqual(['取消', '選要做的事']);
  });

  it('選了動作：寫「停課 · 已勾 N 堂」，有看清單與下一步；0 堂時下一步不能按', () => {
    const { text, buttons, el, fixture, c } = setup({
      active: true,
      action: 'cancel',
      selectedCount: 5,
    });
    expect(text()).toContain('停課 · 已勾 5 堂');
    expect(buttons()).toEqual(['取消', '看清單', '下一步']);
    const next = vi.fn();
    c.next.subscribe(next);
    [...el.querySelectorAll('button')][2].click();
    expect(next).toHaveBeenCalled();

    fixture.componentRef.setInput('selectedCount', 0);
    fixture.detectChanges();
    expect([...el.querySelectorAll('button')][2].disabled).toBe(true);
  });

  it('取消發 cancel、看清單發 openSheet', () => {
    const { el, c } = setup({ active: true, action: 'time', selectedCount: 1 });
    const cancel = vi.fn();
    const open = vi.fn();
    c.exitBatch.subscribe(cancel);
    c.openSheet.subscribe(open);
    const [b0, b1] = [...el.querySelectorAll('button')];
    b0.click();
    b1.click();
    expect(cancel).toHaveBeenCalled();
    expect(open).toHaveBeenCalled();
  });
});
