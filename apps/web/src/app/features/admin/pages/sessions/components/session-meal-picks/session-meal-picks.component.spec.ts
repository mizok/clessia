import { TestBed } from '@angular/core/testing';
import { NEVER, of, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import type { SessionMealPlan } from '@core/sessions.service';
import { SessionMealPicksComponent } from './session-meal-picks.component';
import { SessionMealsState } from './session-meals-state';

type Meal = SessionMealPlan['billed'][number];
const meal = (mealId: string, studentName: string, p: Partial<Meal> = {}): Meal => ({
  mealId,
  studentName,
  date: '2027-01-27',
  today: false,
  trialOnly: false,
  campusName: 'A 校',
  classCampusName: 'A 校',
  ...p,
});
const lost = (mealId: string, name: string, p: Partial<Meal> = {}, elsewhere: string[] = []) => ({
  ...meal(mealId, name, p),
  elsewhere,
});
const back = (mealId: string, name: string, p: Partial<Meal> = {}, onLeave = false) => ({
  ...meal(mealId, name, p),
  onLeave,
  restoreCampusName: 'A 校',
});
const EMPTY: SessionMealPlan = { cancellable: [], billed: [], restorable: [] };

function render(plan: Partial<SessionMealPlan>, inputs: Record<string, unknown> = {}) {
  const meals = new SessionMealsState();
  meals.show({ ...EMPTY, ...plan });
  const fixture = TestBed.createComponent(SessionMealPicksComponent);
  fixture.componentRef.setInput('meals', meals);
  for (const [k, v] of Object.entries(inputs)) fixture.componentRef.setInput(k, v);
  fixture.detectChanges();
  const host = fixture.nativeElement as HTMLElement;
  const row = (label: string) =>
    [...host.querySelectorAll('label')].find((l) => l.textContent!.trim().startsWith(label))!;
  return {
    fixture,
    host,
    meals,
    text: () => host.textContent!.replace(/\s+/g, ' '),
    rowText: (label: string) => row(label).textContent!.replace(/\s+/g, ' ').trim(),
    box: (label: string) => row(label).querySelector('input')!,
    click: (label: string) => {
      row(label).querySelector('input')!.click();
      fixture.detectChanges();
    },
  };
}

describe('SessionMealPicksComponent（#3479）', () => {
  it('停之後的課：標題問要不要取消，預設都勾，每位後面寫會怎樣；拿掉一位就照收', () => {
    const ui = render({ cancellable: [lost('a', '小明'), lost('b', '小美', {}, ['B 校'])] });
    expect(ui.text()).toContain('1/27 有 2 位訂餐，停課後要取消嗎？');
    expect(ui.text()).toContain('勾著的會取消，不收費。沒勾的照訂、照收費。');
    expect(ui.text()).not.toContain('今天的餐');
    expect(ui.rowText('小明')).toBe('小明 會取消');
    expect(ui.rowText('小美')).toBe('小美 便當訂在A 校。那天B 校還有課，要吃請在B 校重訂會取消');
    ui.click('小美');
    expect(ui.rowText('小美')).toBe(
      '小美 便當訂在A 校。那天B 校還有課，要吃請在B 校重訂照訂、照收費',
    );
    expect(ui.meals.choice()).toEqual({ cancel: ['a'], keep: ['b'], restore: [], drop: [] });
  });

  it('停今天的課：先提醒，預設都不勾', () => {
    const ui = render({ cancellable: [lost('a', '小明', { today: true })] });
    expect(ui.text()).toContain('今天的餐可能已經訂出去了');
    expect(ui.box('小明').checked).toBe(false);
    expect(ui.meals.choice()).toEqual({ cancel: [], keep: ['a'], restore: [], drop: [] });
  });

  it('調課的標題寫調課；試聽的請行政自己通知', () => {
    const ui = render(
      { cancellable: [lost('a', '小試', { trialOnly: true })] },
      { action: '調課' },
    );
    expect(ui.text()).toContain('調課後要取消嗎？');
    expect(ui.rowText('小試')).toContain('試聽，請自己通知家長');
  });

  it('餐訂在別校：取消要告訴那校；同校的不寫', () => {
    const ui = render({
      cancellable: [lost('a', '小文', { campusName: 'B 校' }), lost('b', '小明')],
    });
    expect(ui.rowText('小文')).toBe('小文 便當訂在B 校，取消後請告訴B 校會取消');
    expect(ui.rowText('小明')).toBe('小明 會取消');
  });

  it('訂回會換校：寫原本那校與會改訂的那校；同校的不寫', () => {
    const ui = render({
      restorable: [back('a', '小文', { campusName: 'B 校' }), back('b', '小明')],
    });
    expect(ui.rowText('小文')).toBe('小文 原本訂在B 校，會改訂在A 校會訂回');
    expect(ui.rowText('小明')).toBe('小明 會訂回');
  });

  it('已開進帳單的只列名字、不能勾：今天照收，之後的本校到帳單退、別校請那校處理', () => {
    const other = { campusName: 'B 校' };
    const today = { date: '2027-01-26', today: true };
    const ui = render({
      billed: [
        meal('a', '小安', today),
        meal('b', '小文', { ...today, ...other }),
        meal('c', '小安'),
        meal('d', '小華'),
        meal('e', '小文', other),
      ],
    });
    const lines = [...ui.host.querySelectorAll('[data-testid="session-meals-billed"]')].map((p) =>
      p.textContent!.trim(),
    );
    expect(lines).toEqual([
      '小安今天的餐已經開進帳單，照收。',
      '小文今天的餐已經開進B 校帳單，照收。',
      '小安、小華 1/27 的餐已經開進帳單，要退，到帳單按「退費」。',
      '小文 1/27 的餐已經開進帳單，請B 校處理。',
    ]);
    // 功能名稱粗體（擁有者 12-31）
    expect([...ui.host.querySelectorAll('strong')].map((b) => b.textContent).join('')).toBe('退費');
    expect(ui.host.querySelectorAll('input')).toHaveLength(0);
    expect(ui.meals.choice()).toBeUndefined();
  });

  it('恢復上課：預設都訂回，那天請假的不勾、送「不要」', () => {
    const ui = render({ restorable: [back('a', '小明'), back('b', '小華', {}, true)] });
    expect(ui.text()).toContain('1/27 有 2 位的餐之前取消了，要訂回嗎？');
    expect(ui.text()).toContain('勾著的會訂回，照原本收費。');
    expect(ui.rowText('小華')).toBe('小華 那天請假不訂');
    expect(ui.meals.choice()).toEqual({ cancel: [], keep: [], restore: ['a'], drop: ['b'] });
  });

  it('恢復今天的課：提醒先確認，預設照樣勾', () => {
    const ui = render({ restorable: [back('a', '小明', { today: true })] });
    expect(ui.text()).toContain('今天的餐請先確認還訂得到');
    expect(ui.box('小明').checked).toBe(true);
  });

  it('批次：一天一組，整組勾或不勾只動那一天', () => {
    const ui = render({
      cancellable: [
        lost('a', '小明'),
        lost('b', '小美'),
        lost('c', '小明', { date: '2027-01-28' }),
      ],
    });
    expect(ui.host.querySelectorAll('fieldset')).toHaveLength(2);
    ui.click('小美');
    expect(ui.box('全部取消').indeterminate).toBe(true);
    ui.click('全部取消');
    expect(ui.meals.choice()!.cancel).toEqual(['a', 'b', 'c']);
    ui.click('全部取消');
    expect(ui.meals.choice()).toMatchObject({ cancel: ['c'], keep: ['a', 'b'] });
  });

  it.each([
    [8, true],
    [9, false],
  ])('%i 位時名單展開＝%s；收起來也寫會取消幾位、照收幾位', (n, open) => {
    const ui = render({
      cancellable: Array.from({ length: n }, (_, i) => lost(`m${i}`, `學生${i}`)),
    });
    const summary = () => ui.host.querySelector('summary')!.textContent!.trim();
    expect(ui.host.querySelector('details')!.open).toBe(open);
    expect(summary()).toBe(`會取消 ${n} 位，看名單`);
    ui.click('學生0');
    expect(summary()).toBe(`會取消 ${n - 1} 位，照訂、照收費 1 位，看名單`);
  });

  it('收起來時寫有幾位要打開看，不會漏掉要告訴別校的', () => {
    const ui = render({
      cancellable: [
        ...Array.from({ length: 8 }, (_, i) => lost(`m${i}`, `學生${i}`)),
        lost('x', '小文', { campusName: 'B 校' }),
      ],
    });
    expect(ui.host.querySelector('summary')!.textContent!.trim()).toBe(
      '會取消 9 位，看名單（1 位有提醒）',
    );
  });

  it('調課：有人那天的餐受影響才寫新日期要另外訂', () => {
    const reorder = { reorder: '2/3 的餐要另外訂' };
    expect(render({ cancellable: [lost('a', '小明')] }, reorder).text()).toContain(
      '2/3 的餐要另外訂',
    );
    expect(render({ billed: [meal('a', '小安')] }, reorder).text()).toContain('2/3 的餐要另外訂');
    expect(render({ restorable: [back('a', '小明')] }, reorder).text()).not.toContain('另外訂');
  });

  it('沒有餐：整塊不出現，也不帶選擇', () => {
    const ui = render({});
    expect(ui.text().trim()).toBe('');
    expect(ui.meals.choice()).toBeUndefined();
  });

  it('還在查、查不到都不能送；查不到寫原因，按「再試一次」', () => {
    const ui = render({ cancellable: [lost('a', '小明')] });
    ui.meals.load(NEVER);
    ui.fixture.detectChanges();
    expect(ui.meals.ready()).toBe(false);
    expect(ui.text()).toContain('正在看那天的餐…');

    ui.meals.load(throwError(() => ({ status: 409, error: { error: '老師那時段有課' } })));
    ui.fixture.detectChanges();
    expect(ui.meals.ready()).toBe(false);
    expect(ui.text()).toContain('老師那時段有課');
    const retry = vi.fn();
    ui.fixture.componentInstance.retry.subscribe(retry);
    ui.host.querySelector('button')!.click();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('重查：還在名單上的照剛才勾的，新來的照預設', () => {
    const ui = render({ cancellable: [lost('a', '小明'), lost('b', '小美')] });
    ui.click('小明');
    ui.meals.load(of({ meals: { ...EMPTY, cancellable: [lost('a', '小明'), lost('c', '小華')] } }));
    expect(ui.meals.choice()).toEqual({ cancel: ['c'], keep: ['a'], restore: [], drop: [] });
  });
});
