import { TestBed } from '@angular/core/testing';

import { SessionBatchComponent } from './session-batch.component';

/** 批次處理的底部固定列（12-05）：在批次模式、面板收起時才浮出 */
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

  it('日檢視：寫已勾幾堂，「取消」與〔要做什麼〕，沒有全勾；0 堂時要做什麼不能按', () => {
    const { text, buttons, el, fixture } = setup({ active: true, selectedCount: 2 });
    expect(text()).toContain('已勾 2 堂');
    expect(text()).not.toContain('篩選中');
    expect(buttons()).toEqual(['取消', '要做什麼']);
    fixture.componentRef.setInput('selectedCount', 0);
    fixture.detectChanges();
    expect([...el.querySelectorAll('button')][1].disabled).toBe(true);
  });

  it('週與篩選結果：多一顆「全勾」，全勾了就不能再按', () => {
    const { buttons, el, fixture, c } = setup({
      active: true,
      selectedCount: 0,
      showSelectAll: true,
    });
    expect(buttons()).toEqual(['取消', '全勾', '要做什麼']);
    const all = vi.fn();
    c.selectAll.subscribe(all);
    [...el.querySelectorAll('button')][1].click();
    expect(all).toHaveBeenCalled();
    fixture.componentRef.setInput('allSelected', true);
    fixture.detectChanges();
    expect([...el.querySelectorAll('button')][1].disabled).toBe(true);
  });

  it('篩選結果：寫「篩選中 M 堂」；清單只列前 500 時說要縮短日期', () => {
    const { text } = setup({
      active: true,
      selectedCount: 3,
      filterTotal: 820,
      listLimit: 500,
    });
    expect(text()).toContain('已勾 3 堂 · 篩選中 820 堂');
    expect(text()).toContain('只列前 500 堂，縮短日期再做');
  });

  it('取消發 exitBatch、要做什麼發 openActions', () => {
    const { el, c } = setup({ active: true, selectedCount: 1 });
    const cancel = vi.fn();
    const open = vi.fn();
    c.exitBatch.subscribe(cancel);
    c.openActions.subscribe(open);
    const [b0, b1] = [...el.querySelectorAll('button')];
    b0.click();
    b1.click();
    expect(cancel).toHaveBeenCalled();
    expect(open).toHaveBeenCalled();
  });
});
