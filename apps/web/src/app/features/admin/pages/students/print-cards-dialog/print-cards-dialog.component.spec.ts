import { TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { vi } from 'vitest';

import type { Student } from '@core/students.service';
import { PrintCardsDialogComponent } from './print-cards-dialog.component';

/** #2621 C-10：發到班卡的範圍是符合篩選的全部；抓齊之前就能取消 */
describe('PrintCardsDialogComponent', () => {
  const students = (withCard: number, without: number) =>
    [
      ...Array.from({ length: withCard }, (_, i) => ({ id: `h${i}`, hasActiveCard: true })),
      ...Array.from({ length: without }, (_, i) => ({ id: `n${i}`, hasActiveCard: false })),
    ] as unknown as Student[];

  function mount(canIssue = true) {
    let resolve!: (list: readonly Student[]) => void;
    let reject!: () => void;
    const load = vi.fn(
      () =>
        new Promise<readonly Student[]>((res, rej) => {
          resolve = res;
          reject = rej;
        }),
    );
    const close = vi.fn();
    TestBed.configureTestingModule({
      imports: [PrintCardsDialogComponent],
      providers: [
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: DynamicDialogConfig, useValue: { data: { load, canIssue } } },
      ],
    });
    const fixture = TestBed.createComponent(PrintCardsDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const settle = async () => {
      await Promise.resolve();
      fixture.detectChanges();
    };
    return {
      el,
      close,
      load,
      text: () => el.querySelector('[data-testid="print-cards-message"]')!.textContent!.trim(),
      accept: () => el.querySelector<HTMLButtonElement>('[data-testid="print-cards-accept"]')!,
      cancel: () => el.querySelector<HTMLButtonElement>('[data-testid="print-cards-cancel"]')!,
      resolve: async (list: readonly Student[]) => {
        resolve(list);
        await settle();
      },
      reject: async () => {
        reject();
        await settle();
      },
    };
  }

  it('一開就抓名單、顯示「正在整理名單…」；這時就能取消，主鈕按了不印', () => {
    const d = mount();
    expect(d.load).toHaveBeenCalledTimes(1);
    expect(d.text()).toBe('正在整理名單…');
    d.accept().click();
    expect(d.close).not.toHaveBeenCalled();
    d.cancel().click();
    expect(d.close).toHaveBeenCalledWith();
  });

  it('抓齊後寫幾位發新卡、幾位重印，主鈕回傳全部', async () => {
    const d = mount();
    const list = students(22, 3);
    await d.resolve(list);
    expect(d.text()).toBe('符合篩選的 25 位：3 位發新卡、22 位重印原本那張。');
    expect(d.accept().textContent!.trim()).toBe('發卡並列印（25 張）');
    d.accept().click();
    expect(d.close).toHaveBeenCalledWith(list);
  });

  it('都有卡：只寫重印，主鈕是「列印」', async () => {
    const d = mount();
    await d.resolve(students(4, 0));
    expect(d.text()).toBe('符合篩選的 4 位，都重印原本那張。');
    expect(d.accept().textContent!.trim()).toBe('列印（4 張）');
  });

  it('超過 200 張：建議先用篩選縮小', async () => {
    const d = mount();
    await d.resolve(students(201, 0));
    expect(d.text()).toContain('會印 201 張，建議先用篩選縮小。');
  });

  it('沒有發卡權限：只印有卡的，說明略過幾位', async () => {
    const d = mount(false);
    const list = students(2, 1);
    await d.resolve(list);
    expect(d.text()).toContain('會印 2 位的到班卡');
    expect(d.text()).toContain(
      '有 1 位學生還沒有到班卡，這次先不印。第一次發卡，請找有高級權限的人來印。',
    );
    d.accept().click();
    expect(d.close).toHaveBeenCalledWith(list.slice(0, 2));
  });

  // #3241：上課分校全是隨堂點名的學生不發卡
  const perSession = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `p${i}`,
      hasActiveCard: false,
      cardBlockedReason: 'PER_SESSION_ONLY',
    })) as unknown as Student[];

  it('純隨堂學生：略過、寫明幾位與原因，張數與回傳都不含他們', async () => {
    const d = mount();
    const list = students(1, 2);
    await d.resolve([...perSession(3), ...list]);
    expect(d.text()).toBe(
      '符合篩選的 6 位：2 位發新卡、1 位重印原本那張。\n略過 3 位：這間分校採隨堂點名，不用到班卡。',
    );
    expect(d.accept().textContent!.trim()).toBe('發卡並列印（3 張）');
    d.accept().click();
    expect(d.close).toHaveBeenCalledWith(list);
  });

  it('試聽生與純隨堂各寫一行略過幾位（#3230）', async () => {
    const d = mount();
    const trial = { id: 't0', hasActiveCard: false, cardBlockedReason: 'TRIAL_ONLY' };
    await d.resolve([trial as unknown as Student, ...perSession(2), ...students(1, 0)]);
    expect(d.text()).toContain('略過 1 位：試聽生不發卡，報名後再發。');
    expect(d.text()).toContain('略過 2 位：這間分校採隨堂點名，不用到班卡。');
    expect(d.accept().textContent!.trim()).toBe('列印（1 張）');
  });

  it('其他人都有卡：主鈕是「列印」，不說全部都重印', async () => {
    const d = mount();
    await d.resolve([...perSession(1), ...students(2, 0)]);
    expect(d.text()).toContain('符合篩選的 3 位：2 位重印原本那張。');
    expect(d.accept().textContent!.trim()).toBe('列印（2 張）');
  });

  it('全是純隨堂：說都不用發卡，主鈕按了不印', async () => {
    const d = mount();
    await d.resolve(perSession(2));
    expect(d.text()).toContain('符合篩選的 2 位都不用發卡。');
    d.accept().click();
    expect(d.close).not.toHaveBeenCalled();
  });

  it('抓失敗：說沒讀到並可再試一次', async () => {
    const d = mount();
    await d.reject();
    expect(d.text()).toContain('沒有讀到名單');
    const retry = [...d.el.querySelectorAll('button')].find((b) =>
      b.textContent!.includes('再試一次'),
    )!;
    retry.click();
    expect(d.load).toHaveBeenCalledTimes(2);
  });
});
