import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { Subject } from 'rxjs';
import { vi } from 'vitest';

import { ParentRenewalService, type ParentRenewalItem } from '@core/parent-renewal.service';
import { RenewalRequestDialogComponent } from './renewal-request-dialog.component';

/**
 * #1122 申請異動表單的行為：送出中不讓關（Esc／背景／取消都擋）、連按只送一次。
 * dialog 先真的開起來（正控），「沒關」的斷言才分得出有沒有修。
 */

const item = (
  enrollmentId: string,
  nextClassName: string,
  over: Partial<ParentRenewalItem> = {},
): ParentRenewalItem => ({
  enrollmentId,
  courseName: null,
  currentClassName: nextClassName,
  nextClassName,
  upgraded: false,
  schedules: [],
  teacherNames: [],
  estimatedAmount: null,
  estimateSource: null,
  period: { name: '2027 上學期', startDate: '2027-02-01', endDate: '2027-07-31' },
  billed: false,
  pendingPayment: false,
  ...over,
});

async function setup(items = [item('e1', '國二數學 A')]) {
  // 無條件換掉：環境自帶的 showModal 不一定設 open（#2473 CI）
  (HTMLDialogElement.prototype as any).showModal = function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  (HTMLDialogElement.prototype as any).close = function (this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
  const pending = new Subject<unknown>();
  const createRequest = vi.fn(() => pending);
  const add = vi.fn();
  TestBed.configureTestingModule({
    imports: [RenewalRequestDialogComponent],
    providers: [
      { provide: ParentRenewalService, useValue: { createRequest } },
      { provide: MessageService, useValue: { add } },
    ],
  });
  const fixture = TestBed.createComponent(RenewalRequestDialogComponent);
  const cmp = fixture.componentInstance as any;
  const closed = vi.fn();
  cmp.closed.subscribe(closed);
  // 只有一門課 → 預選；再填「想怎麼改」就能送
  cmp.open({ id: 'kid-1', name: '林子晴' }, items);
  fixture.detectChanges();
  await fixture.whenStable(); // showModal 在 afterNextRender 裡
  cmp.detail.set('下期改週六');
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const dialog = el.querySelector('dialog')!;
  return { fixture, cmp, el, dialog, pending, createRequest, closed, add };
}

describe('RenewalRequestDialogComponent（#1122）', () => {
  it('送出中按 Esc／點背景／按取消、✕ 都不關；回來後照樣關窗並回報送出成功', async () => {
    const { fixture, cmp, el, dialog, pending, createRequest, closed } = await setup();
    expect(dialog.hasAttribute('open')).toBe(true); // 正控
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    expect(createRequest).toHaveBeenCalledTimes(1);

    const esc = new Event('cancel', { cancelable: true });
    dialog.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    dialog.dispatchEvent(new MouseEvent('click', { bubbles: true })); // 點背景（target 是 dialog 本身）
    cmp.close(); // ✕ 與取消都走這裡
    fixture.detectChanges();
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(closed).not.toHaveBeenCalled();

    pending.next({});
    expect(dialog.hasAttribute('open')).toBe(false);
    expect(closed).toHaveBeenCalledWith(true);
  });

  it('連按送出兩次只打一次 API（送出鈕指回 form、不綁 click；送出中擋重送）', async () => {
    const { el, cmp, dialog, createRequest } = await setup();
    expect(dialog.hasAttribute('open')).toBe(true);
    const submit = el.querySelector<HTMLButtonElement>('[data-testid="renewal-submit"]')!;
    // 按一下只走 form 的 submit 一條路：鈕另外綁 click 的話 save 會被叫兩次（API 被守門擋成一次，看不出來）
    const save = vi.spyOn(cmp, 'save');
    submit.click();
    expect(save).toHaveBeenCalledTimes(1);
    submit.click();
    expect(createRequest).toHaveBeenCalledTimes(1);
  });

  it('升班寫「舊班 → 新班」；那一期已經開單的，送出後不說開單暫停（#3528）', async () => {
    const up = { currentClassName: '國二英文', upgraded: true };
    const { cmp, pending, add } = await setup([item('e1', '國三英文', up)]);
    expect(cmp.courseOptions()).toEqual([{ value: 'e1', label: '國二英文 → 國三英文' }]);
    cmp.save();
    pending.next({});
    expect(add.mock.calls[0][0]).toMatchObject({
      summary: '已送出 國二英文 → 國三英文 的異動申請',
      detail: '處理完之前，林子晴所有期繳的課都先不開新帳單。',
    });

    TestBed.resetTestingModule();
    const done = await setup([item('e1', '國二數學 A', { billed: true })]);
    done.cmp.save();
    done.pending.next({});
    expect(done.add.mock.calls[0][0]).toMatchObject({
      summary: '已送出 國二數學 A 的異動申請',
      detail: '請等補習班處理。',
    });
  });

  it('送出前就寫會暫停開帳（#3583）：選了還沒開單的課才寫，跟送出後同一句；已開單、還沒選課不寫', async () => {
    const hint = (el: HTMLElement) =>
      el.querySelector('[data-testid="renewal-paused-hint"]')?.textContent?.trim() ?? null;
    const { el, cmp, fixture } = await setup([
      item('e1', '國二數學 A'),
      item('e2', '國二英文 B', { billed: true }),
    ]);
    expect(hint(el)).toBeNull();
    cmp.enrollmentId.set('e1');
    fixture.detectChanges();
    expect(hint(el)).toBe('送出後，處理完之前，林子晴所有期繳的課都先不開新帳單。');
    cmp.enrollmentId.set('e2');
    fixture.detectChanges();
    expect(hint(el)).toBeNull();
  });

  it('可選的課不同期：選了才寫哪天起（#3528）', async () => {
    const sprint = { name: '衝刺', startDate: '2027-01-15', endDate: '2027-02-28' };
    const { cmp } = await setup([
      item('e1', '國二數學 A'),
      item('e2', '衝刺班', { period: sprint }),
    ]);
    expect(cmp.context()).toBe('林子晴');
    cmp.enrollmentId.set('e2');
    expect(cmp.context()).toBe('林子晴 · 下期 1/15 起');
  });
});
