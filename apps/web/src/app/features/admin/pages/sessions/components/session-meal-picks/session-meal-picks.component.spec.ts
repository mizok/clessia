import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NEVER, of, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { AuthService } from '@core/auth.service';
import { ReferenceDataService } from '@core/reference-data.service';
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
  ...p,
});
const lost = (mealId: string, name: string, p: Partial<Meal> = {}, elsewhere: string[] = []) => ({
  ...meal(mealId, name, p),
  elsewhere,
});
const back = (mealId: string, name: string, p: Partial<Meal> = {}, onLeave = false) => ({
  ...meal(mealId, name, p),
  onLeave,
});
const EMPTY: SessionMealPlan = { cancellable: [], billed: [], restorable: [] };

/** 操作的人：管不管餐費、管得到哪幾校 */
const as = { finance: true, campuses: ['A 校', 'B 校', 'C 校'] };

function render(
  plan: Partial<SessionMealPlan>,
  inputs: Record<string, unknown> = {},
  who: Partial<typeof as> = {},
) {
  const { finance, campuses } = { ...as, ...who };
  const toCampuses = (names: string[]) => names.map((name) => ({ id: name, name }));
  const loaded = signal(toCampuses(campuses));
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthService,
        useValue: { hasPermission: (p: string) => finance && p === 'manage_finance' },
      },
      {
        provide: ReferenceDataService,
        useValue: { campuses: loaded },
      },
    ],
  });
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
    loadCampuses: (names: string[]) => {
      loaded.set(toCampuses(names));
      fixture.detectChanges();
    },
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
    expect(ui.text()).toContain('1/27 有 2 位學生訂了便當。停課以後，要取消嗎？');
    expect(ui.text()).toContain('打勾的會取消，不收錢。沒有打勾的照樣訂、照樣收錢。');
    expect(ui.text()).not.toContain('今天的便當');
    expect(ui.rowText('小明')).toBe('小明 會取消');
    expect(ui.rowText('小美')).toBe(
      '小美 他 1/27 在B 校還有課。還要吃的話，請取消這份，再到「餐費管理」幫他在B 校訂一份。會取消',
    );
    ui.click('小美');
    expect(ui.rowText('小美')).toBe(
      '小美 他 1/27 在B 校還有課。還要吃的話，請取消這份，再到「餐費管理」幫他在B 校訂一份。照訂、照收費',
    );
    expect(ui.meals.choice()).toEqual({ cancel: ['a'], keep: ['b'], restore: [], drop: [] });
  });

  it('停今天的課：先提醒，預設都不勾', () => {
    const ui = render({ cancellable: [lost('a', '小明', { today: true })] });
    expect(ui.text()).toContain('今天的便當可能已經訂出去了');
    expect(ui.box('小明').checked).toBe(false);
    expect(ui.meals.choice()).toEqual({ cancel: [], keep: ['a'], restore: [], drop: [] });
  });

  it('調課的標題寫調課；試聽的請行政自己通知', () => {
    const ui = render(
      { cancellable: [lost('a', '小試', { trialOnly: true })] },
      { action: '調課' },
    );
    expect(ui.text()).toContain('調課以後，要取消嗎？');
    expect(ui.rowText('小試')).toContain(
      '他是來試聽的，系統不會通知他的家長，請您打個電話說一聲。',
    );
  });

  it('已開進帳單的只列名字、不能勾：今天照收，之後的到帳單退', () => {
    const today = { date: '2027-01-26', today: true };
    const ui = render({
      billed: [meal('a', '小安', today), meal('c', '小安'), meal('d', '小華')],
    });
    const lines = [...ui.host.querySelectorAll('[data-testid="session-meals-billed"]')].map((p) =>
      p.textContent!.trim(),
    );
    expect(lines).toEqual([
      '小安今天的便當已經算在帳單裡，照樣收錢。',
      '小安、小華 1/27 的便當已經算在帳單裡，這裡不會取消。要退錢的話，請到帳單按「退費」。',
    ]);
    // 功能名稱粗體（擁有者 12-31）
    expect([...ui.host.querySelectorAll('strong')].map((b) => b.textContent).join('')).toBe('退費');
    expect(ui.host.querySelectorAll('input')).toHaveLength(0);
    expect(ui.meals.choice()).toBeUndefined();
  });

  it('恢復上課：預設都訂回，那天請假的不勾、送「不要」', () => {
    const ui = render({ restorable: [back('a', '小明'), back('b', '小華', {}, true)] });
    expect(ui.text()).toContain('1/27 有 2 位學生的便當之前取消了，要訂回來嗎？');
    expect(ui.text()).toContain('打勾的會訂回來，照原本的價錢收。');
    expect(ui.rowText('小華')).toBe('小華 那天請假不訂');
    expect(ui.meals.choice()).toEqual({ cancel: [], keep: [], restore: ['a'], drop: ['b'] });
  });

  it('恢復今天的課：提醒先確認，預設照樣勾', () => {
    const ui = render({ restorable: [back('a', '小明', { today: true })] });
    expect(ui.text()).toContain('今天的便當請先確認還訂得到');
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
    [{ finance: false }, ['B 校'], '請B 校幫他訂一份。'],
    [{ campuses: ['A 校'] }, ['B 校'], '請B 校幫他訂一份。'],
    [{ campuses: ['A 校', 'C 校'] }, ['B 校', 'C 校'], '到「餐費管理」幫他在C 校訂一份。'],
    [{}, ['B 校', 'C 校'], '到「餐費管理」幫他在B 校或C 校訂一份。'],
  ])('人在別校、操作的人 %o：寫他做得到的那一步', (who, elsewhere, step) => {
    const ui = render({ cancellable: [lost('a', '小美', {}, elsewhere)] }, {}, who);
    expect(ui.rowText('小美')).toContain(
      `他 1/27 在${elsewhere.join('、')}還有課。還要吃的話，請取消這份，再${step}`,
    );
  });

  it.each([
    [8, false],
    [9, true],
  ])('沒有提醒的 %i 位時收起來＝%s；收起來寫裡面會取消、照訂各幾位', (n, folded) => {
    const ui = render({
      cancellable: Array.from({ length: n }, (_, i) => lost(`m${i}`, `學生${i}`)),
    });
    const details = () => ui.host.querySelector('details');
    expect(!!details()).toBe(folded);
    if (!folded) return;
    expect(details()!.open).toBe(false);
    expect(details()!.querySelector('summary')!.textContent!.trim()).toBe('會取消 9 位，看名單');
    ui.click('學生0');
    expect(details()!.querySelector('summary')!.textContent!.trim()).toBe(
      '會取消 8 位，照訂、照收費 1 位，看名單',
    );
  });

  it('12 位、2 位有提醒：不打開名單就看得到那 2 位與提醒字，其他 10 位收著、照樣送', () => {
    const ui = render({
      cancellable: [
        lost('x', '小文', { trialOnly: true }),
        ...Array.from({ length: 10 }, (_, i) => lost(`m${i}`, `學生${i}`)),
        lost('y', '小美', {}, ['B 校']),
      ],
    });
    const details = ui.host.querySelector('details')!;
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')!.textContent!.trim()).toBe(
      '其他人：會取消 10 位，看名單',
    );
    expect(details.querySelectorAll('label')).toHaveLength(10);
    const outside = [...ui.host.querySelectorAll('label')].filter((l) => !details.contains(l));
    expect(outside.map((l) => l.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
      '全部取消',
      '小文 他是來試聽的，系統不會通知他的家長，請您打個電話說一聲。會取消',
      '小美 他 1/27 在B 校還有課。還要吃的話，請取消這份，再到「餐費管理」幫他在B 校訂一份。會取消',
    ]);
    expect(ui.meals.choice()!.cancel).toHaveLength(12);
  });

  it('批次：每天各自收，哪天有提醒那天就列在外面', () => {
    const many = (date: string) =>
      Array.from({ length: 9 }, (_, i) => lost(`${date}${i}`, `學生${i}`, { date }));
    const ui = render({
      cancellable: [
        ...many('2027-01-27'),
        ...many('2027-01-28'),
        lost('x', '小文', { date: '2027-01-28', trialOnly: true }),
      ],
    });
    const [first, second] = [...ui.host.querySelectorAll('fieldset')];
    expect(first!.querySelector('summary')!.textContent!.trim()).toBe('會取消 9 位，看名單');
    expect(second!.querySelector('summary')!.textContent!.trim()).toBe(
      '其他人：會取消 9 位，看名單',
    );
    expect(second!.querySelector('details')!.textContent).not.toContain('小文');
    expect(second!.textContent).toContain(
      '他是來試聽的，系統不會通知他的家長，請您打個電話說一聲。',
    );
  });

  it('分校清單晚到：先寫請那校重訂，載到後換成去餐費管理', () => {
    const ui = render({ cancellable: [lost('a', '小美', {}, ['B 校'])] }, {}, { campuses: [] });
    expect(ui.rowText('小美')).toContain('再請B 校幫他訂一份。');
    ui.loadCampuses(['A 校', 'B 校']);
    expect(ui.rowText('小美')).toContain('再到「餐費管理」幫他在B 校訂一份。');
    expect(ui.rowText('小美')).not.toContain('請B 校');
  });

  it.each([
    ['有要取消的', { cancellable: [lost('a', '小明')] }],
    ['只有開進帳單的', { billed: [meal('a', '小安')] }],
  ])('另外訂那句寫去哪裡訂；沒有財務管理權限的寫請誰（%s）', (_, plan) => {
    const reorder = { reorder: '2/3 ' };
    const lineOf = (who: Partial<typeof as>) =>
      render(plan, reorder, who).host.querySelector('[data-testid="session-meals-reorder"]')!;
    const mine = lineOf({});
    expect(mine.textContent!.trim()).toBe('2/3 要吃便當的話，請到「餐費管理」另外訂。');
    expect(mine.querySelector('strong')!.textContent).toBe('餐費管理');
    expect(lineOf({ finance: false }).textContent!.trim()).toBe(
      '2/3 要吃便當的話，請有財務管理權限的人另外訂。',
    );
  });

  it('調課：有人那天的餐受影響才寫新日期要另外訂', () => {
    const reorder = { reorder: '2/3 ' };
    expect(render({ cancellable: [lost('a', '小明')] }, reorder).text()).toContain(
      '2/3 要吃便當的話',
    );
    expect(render({ billed: [meal('a', '小安')] }, reorder).text()).toContain('2/3 要吃便當的話');
    expect(render({ restorable: [back('a', '小明')] }, reorder).text()).not.toContain('另外訂');
    // 標題下面、名單上面，不會被底部的鈕切掉；兩天也只寫一次
    const two = render(
      { cancellable: [lost('a', '小明'), lost('b', '小明', { date: '2027-01-28' })] },
      reorder,
    );
    const lines = two.host.querySelectorAll('[data-testid="session-meals-reorder"]');
    expect(lines).toHaveLength(1);
    expect(lines[0]!.previousElementSibling!.tagName).toBe('LEGEND');
  });

  it('試聽（#3765）：標題寫一次名字和哪幾天，每列寫日期，打電話那句整個視窗只寫一次', () => {
    const trial = (date: string, today = false) => ({ trialOnly: true, date, today });
    const ui = render(
      {
        cancellable: [
          lost('a', '小美', trial('2027-01-04', true)),
          lost('b', '小美', trial('2027-01-08'), ['B 校']),
        ],
        restorable: [back('c', '小美', trial('2027-01-11'), true)],
      },
      { trial: '改安排' },
    );
    expect([...ui.host.querySelectorAll('legend')].map((l) => l.textContent)).toEqual([
      '小美 1/4、1/8 訂了便當。試聽改安排以後，便當也要取消嗎？',
      '小美 1/11 的便當之前取消了，要訂回來嗎？',
    ]);
    expect(ui.rowText('1/4（一）')).toContain('今天的便當可能已經訂出去了');
    expect(ui.rowText('1/8（五）')).toContain('他 1/8 在B 校還有課');
    expect(ui.rowText('1/8（五）')).not.toContain('今天');
    expect(ui.rowText('1/11（一）')).toContain('那天請假');
    expect(
      [...ui.host.querySelectorAll('label')].some((l) => l.textContent!.includes('小美')),
    ).toBe(false);
    expect(ui.text().split('他是來試聽的，系統不會通知他的家長').length - 1).toBe(1);
    const call = ui.host.querySelector('[data-testid="session-meals-call"]')!;
    expect(call.previousElementSibling!.tagName).toBe('FIELDSET');
    expect(call.nextElementSibling?.tagName).not.toBe('FIELDSET');
    expect(ui.meals.choice()).toEqual({ cancel: ['b'], keep: ['a'], restore: [], drop: ['c'] });
    ui.meals.changed.set(true);
    ui.fixture.detectChanges();
    expect(ui.text()).toContain('請您再看一次。試聽還沒有改安排。');
  });

  it('已經開進帳單的：能退費的人去帳單按，不能退的找人幫忙', () => {
    const said = (finance: boolean) =>
      render({ billed: [meal('a', '小安')] }, {}, { finance })
        .host.querySelector('[data-testid="session-meals-billed"]')!
        .textContent!.trim();
    expect(said(true)).toMatch(/要退錢的話，請到帳單按「退費」。$/);
    expect(said(false)).toMatch(/要退錢的話，請找有高級權限的人幫忙。$/);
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
    expect(ui.text()).toContain('正在看那天的便當…');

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
