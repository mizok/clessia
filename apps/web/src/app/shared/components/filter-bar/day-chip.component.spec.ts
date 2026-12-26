import { TestBed, type ComponentFixture } from '@angular/core/testing';

import { DayChipComponent } from './day-chip.component';

describe('DayChipComponent（#3081）', () => {
  let fixture: ComponentFixture<DayChipComponent>;
  let picked: string[];
  const q = (id: string) =>
    fixture.nativeElement.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement;
  const set = (inputs: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(inputs)) fixture.componentRef.setInput(k, v);
    fixture.detectChanges();
  };

  beforeEach(() => {
    fixture = TestBed.createComponent(DayChipComponent);
    picked = [];
    fixture.componentInstance.valueChange.subscribe((d) => picked.push(d));
    set({ value: '2026-12-16', label: '缺漏名單的日期', today: '2026-12-17', max: '2026-12-17' });
  });

  afterEach(() => fixture.destroy());

  it('寫短日期加星期；昨天、今天加前綴', () => {
    expect(q('day-chip-day').textContent!.trim()).toBe('昨天 12/16（三）');
    set({ value: '2026-12-17' });
    expect(q('day-chip-day').textContent!.trim()).toBe('今天 12/17（四）');
    set({ value: '2026-12-01' });
    expect(q('day-chip-day').textContent!.trim()).toBe('12/1（二）');
  });

  it('‹ › 發前一天／後一天（跨月也對）', () => {
    set({ value: '2026-12-01' });
    q('day-chip-prev').click();
    q('day-chip-next').click();
    expect(picked).toEqual(['2026-11-30', '2026-12-02']);
  });

  it('到了最晚那天「後一天」不能按', () => {
    expect(q('day-chip-next').disabled).toBe(false);
    set({ value: '2026-12-17' });
    expect(q('day-chip-next').disabled).toBe(true);
  });

  it('點日期開日曆，挑一天就發那天', async () => {
    q('day-chip-day').click();
    fixture.detectChanges();
    await fixture.whenStable();
    const cells = [...document.body.querySelectorAll<HTMLElement>('.p-datepicker-day')];
    const ten = cells.find(
      (c) => c.textContent!.trim() === '10' && !c.closest('.p-datepicker-other-month'),
    );
    expect(ten).toBeTruthy();
    ten!.click();
    expect(picked).toEqual(['2026-12-10']);
  });
});
