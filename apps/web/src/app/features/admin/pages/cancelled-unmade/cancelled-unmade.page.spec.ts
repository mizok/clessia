import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { AuthService } from '@core/auth.service';
import {
  CancelledUnmadeService,
  type UnmadeList,
  type UnmadeRow,
} from '@core/cancelled-unmade.service';
import { of } from 'rxjs';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { CancelledUnmadePage } from './cancelled-unmade.page';

// jsdom 沒有 showModal
beforeAll(() => {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  proto['showModal'] = function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  proto['close'] = function (this: HTMLDialogElement) {
    this.removeAttribute('open');
  };
});

const row = (p: Partial<UnmadeRow>): UnmadeRow => ({
  sessionId: 's1',
  classId: 'c1',
  className: '國二數學 B 班',
  sessionDate: '2026-12-03',
  date: '2026-12-03',
  startTime: '19:00',
  enrollmentId: 'e1',
  studentId: 'st1',
  studentName: '周子晴',
  billingMode: 'monthly',
  periodKey: '2026-12',
  periodLabel: '12 月',
  invoiceId: 'i1',
  source: 'cancel',
  ...p,
});

const LIST: UnmadeList = {
  data: [
    row({}),
    row({ enrollmentId: 'e2', studentId: 'st2', studentName: '曾柏宇', invoiceId: 'i2' }),
  ],
  money: [
    { invoiceId: 'i1', enrollmentId: 'e1', tuition: 4000, left: 4000, total: 4000, netPaid: 4000 },
    { invoiceId: 'i2', enrollmentId: 'e2', tuition: 4000, left: 4000, total: 4000, netPaid: 0 },
  ],
};

function setup(finance: boolean) {
  const decide = vi.fn(() => of({ left: 0 }));
  TestBed.configureTestingModule({
    imports: [CancelledUnmadePage],
    providers: [
      provideRouter([]),
      { provide: CancelledUnmadeService, useValue: { list: () => of(LIST), decide } },
      { provide: AuthService, useValue: { hasPermission: () => finance } },
    ],
  });
  const f = TestBed.createComponent(CancelledUnmadePage);
  f.detectChanges();
  const el = f.nativeElement as HTMLElement;
  const q = (sel: string) => el.querySelector<HTMLElement>(sel);
  const click = (target: HTMLElement | null | undefined) => {
    target!.click();
    f.detectChanges();
  };
  const button = (text: string) =>
    [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent!.trim().startsWith(text),
    );
  const type = (sel: string, v: string) => {
    const i = q(sel) as HTMLInputElement | HTMLTextAreaElement;
    i.value = v;
    i.dispatchEvent(new Event('input'));
    f.detectChanges();
  };
  /** 點清單那一列（只處理這一堂）→ 選處理方式 */
  const toChoose = () => click(q('[data-testid="unmade-list"] li button:not([role])'));
  return { f, q, click, button, type, decide, toChoose };
}

describe('CancelledUnmadePage（#3472）', () => {
  it('選處理方式：安排補課照樣列出但不能按，寫還沒開放', () => {
    const t = setup(true);
    t.toChoose();
    const makeup = t.q('[data-testid="choose-makeup"]') as HTMLButtonElement;
    expect(makeup.disabled).toBe(true);
    expect(makeup.textContent).toContain('還沒開放，請先到課表加開補課');
    expect(t.q('[data-testid="choose-refund"]')).not.toBeNull();
    expect(t.q('[data-testid="choose-keep"]')).not.toBeNull();
  });

  it('沒有財務權限：沒有退錢、不退，寫要財務的人來選', () => {
    const t = setup(false);
    t.toChoose();
    expect(t.q('[data-testid="choose-refund"]')).toBeNull();
    expect(t.q('[data-testid="choose-keep"]')).toBeNull();
    expect(t.q('[data-testid="unmade-choose"]')!.textContent).toContain(
      '退錢、不退要有財務管理權限的人來選。',
    );
  });

  it('不退：預設全勾，寫了原因才能存，送出每位的堂', () => {
    const t = setup(true);
    t.toChoose();
    t.click(t.q('[data-testid="choose-keep"]'));
    const save = t.q('[data-testid="keep-save"]') as HTMLButtonElement;
    expect(save.textContent).toContain('存好：2 位照收，不退');
    expect(save.disabled).toBe(true);
    t.type('#keep-reason', '家長同意看錄影');
    t.click(save);
    expect(t.decide).toHaveBeenCalledWith({
      choice: 'keep',
      reason: '家長同意看錄影',
      rows: [
        { enrollmentId: 'e1', sessionIds: ['s1'] },
        { enrollmentId: 'e2', sessionIds: ['s1'] },
      ],
    });
  });

  it('退錢：填金額寫給勾選的每一位，已繳寫退、沒繳寫少收，送出帶畫面上看到的應收已繳', () => {
    const t = setup(true);
    t.toChoose();
    t.click(t.q('[data-testid="choose-refund"]'));
    t.click(t.button('填金額'));
    t.type('#batch-amount', '500');
    t.click(t.button('確定'));
    const save = t.q('[data-testid="refund-save"]') as HTMLButtonElement;
    expect(save.textContent).toContain('存好：2 位，退 500 元、少收 500 元');
    t.type('#refund-reason', '颱風停課');
    t.click(save);
    expect(t.decide).toHaveBeenCalledWith({
      choice: 'refund',
      reason: '颱風停課',
      rows: [
        {
          enrollmentId: 'e1',
          invoiceId: 'i1',
          sessionIds: ['s1'],
          amount: 500,
          expected: { total: 4000, netPaid: 4000 },
        },
        {
          enrollmentId: 'e2',
          invoiceId: 'i2',
          sessionIds: ['s1'],
          amount: 500,
          expected: { total: 4000, netPaid: 0 },
        },
      ],
    });
  });

  it('退錢：超過剩下的學費一個都不寫', () => {
    const t = setup(true);
    t.toChoose();
    t.click(t.q('[data-testid="choose-refund"]'));
    t.click(t.button('填金額'));
    t.type('#batch-amount', '4001');
    t.click(t.button('確定'));
    expect(t.q('[data-testid="refund-batch"] [role="alert"]')).not.toBeNull();
    expect((t.q('[data-testid="refund-save"]') as HTMLButtonElement).textContent!.trim()).toBe(
      '存好',
    );
  });
});
