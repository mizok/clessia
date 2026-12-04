import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import type { Session } from '@core/sessions.service';
import {
  EMPTY_CONDITIONS,
  SessionConditionsComponent,
} from '@shared/components/session-conditions/session-conditions.component';
import { ScheduleBatchSheetComponent, type BatchRow } from './schedule-batch-sheet.component';

const ses = (id: string, over: Partial<Session> = {}) =>
  ({
    id,
    className: '數學A',
    sessionDate: '2026-12-08',
    startTime: '17:00',
    endTime: '18:30',
    teacherName: '林老師',
    ...over,
  }) as Session;

/** 批次處理面板（12-04 擁有者：從目的開始） */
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

  function setup(inputs: Record<string, unknown> = {}) {
    const fixture = TestBed.createComponent(ScheduleBatchSheetComponent);
    const all: Record<string, unknown> = {
      open: true,
      conditions: { ...EMPTY_CONDITIONS, from: '2026-12-08', to: '2026-12-08' },
      rows: [] as BatchRow[],
      selectedIds: new Set<string>(),
      ...inputs,
    };
    for (const [k, v] of Object.entries(all)) fixture.componentRef.setInput(k, v);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const c = fixture.componentInstance;
    const text = (sel: string) => el.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim();
    const btn = (label: string) =>
      [...el.querySelectorAll('button')].find((b) => b.textContent!.trim() === label);
    return { fixture, el, c, text, btn };
  }

  it('步驟 1：標題「批次處理」，六件事依序、停課排最後', () => {
    const { el, text } = setup();
    expect(text('h2')).toBe('批次處理');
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
    // 還沒選事情，沒有「下一步」
    expect(el.querySelector('[data-testid="batch-next"]')).toBeNull();
  });

  it('點一件事 → 發 chooseAction', () => {
    const { el, c } = setup();
    const spy = vi.fn();
    c.chooseAction.subscribe(spy);
    el.querySelector<HTMLButtonElement>('[data-mode="cancel"]')!.click();
    expect(spy).toHaveBeenCalledWith('cancel');
  });

  it('步驟 2：標題「停課 · 選課堂」、有條件欄、「‹ 換一件事」發 null', () => {
    const { el, c, text, btn } = setup({ action: 'cancel', matchTotal: 0 });
    expect(text('h2')).toBe('停課 · 選課堂');
    expect(
      [...el.querySelectorAll('[data-field]')].map((f) => f.getAttribute('data-field')),
    ).toEqual(['date', 'teacher', 'class', 'time']);
    const spy = vi.fn();
    c.chooseAction.subscribe(spy);
    btn('換一件事')!.click();
    expect(spy).toHaveBeenCalledWith(null);
  });

  it('條件下拉掛在面板自己的 dialog 上（掛 body 會被 top layer 蓋住、點了看不到）', () => {
    const { fixture, el } = setup({ action: 'cancel', matchTotal: 0 });
    const cond = fixture.debugElement.query(By.directive(SessionConditionsComponent))
      .componentInstance as SessionConditionsComponent;
    expect(cond.appendTo()).toBe(el.querySelector('dialog'));
  });

  it('符合 N 堂、每堂一列（日期、時段、班、老師），勾著的有勾', () => {
    const rows: BatchRow[] = [
      { session: ses('a'), manual: false },
      { session: ses('b', { teacherName: null }), manual: false },
    ];
    const { el, text } = setup({
      action: 'cancel',
      matchTotal: 2,
      rows,
      selectedIds: new Set(['a', 'b']),
    });
    expect(text('[data-testid="batch-match"]')).toBe('符合 2 堂');
    const items = [...el.querySelectorAll('[data-testid="batch-rows"] li')];
    // 班名一行、日期時段老師一行
    const line = (li: Element) =>
      [...li.querySelectorAll('label > span > span')]
        .map((x) => x.textContent!.replace(/\s+/g, ' ').trim())
        .join('｜');
    expect(items.map(line)).toEqual([
      '數學A｜12/8 週二 · 17:00–18:30 · 林老師',
      '數學A｜12/8 週二 · 17:00–18:30 · 未指派',
    ]);
    expect(
      [...el.querySelectorAll<HTMLInputElement>('[data-testid="batch-rows"] input')].map(
        (i) => i.checked,
      ),
    ).toEqual([true, true]);
    expect(text('footer p')).toBe('已勾 2 堂');
  });

  it('取消一列 → 發 toggle；已勾 0 堂時「下一步」不能按', () => {
    const { el, c, fixture } = setup({
      action: 'cancel',
      matchTotal: 1,
      rows: [{ session: ses('a'), manual: false }],
      selectedIds: new Set(['a']),
    });
    const spy = vi.fn();
    c.toggleRow.subscribe(spy);
    el.querySelector<HTMLInputElement>('[data-testid="batch-rows"] input')!.click();
    expect(spy).toHaveBeenCalledWith('a');
    expect(el.querySelector<HTMLButtonElement>('[data-testid="batch-next"]')!.disabled).toBe(false);
    fixture.componentRef.setInput('selectedIds', new Set());
    fixture.detectChanges();
    expect(el.querySelector<HTMLButtonElement>('[data-testid="batch-next"]')!.disabled).toBe(true);
  });

  it('課表上勾的那堂標「課表上勾的」', () => {
    const { el } = setup({
      action: 'time',
      matchTotal: 0,
      rows: [{ session: ses('m'), manual: true }],
      selectedIds: new Set(['m']),
    });
    expect(el.querySelector('[data-testid="batch-rows"] li')!.textContent).toContain('課表上勾的');
  });

  it('超過 500 堂：只畫前 500 列，寫清楚其他的也會一起處理', () => {
    const rows = Array.from({ length: 620 }, (_, i) => ({ session: ses(`s${i}`), manual: false }));
    const { el, text } = setup({
      action: 'cancel',
      matchTotal: 620,
      rows,
      selectedIds: new Set(rows.map((r) => r.session.id)),
    });
    expect(el.querySelectorAll('[data-testid="batch-rows"] li')).toHaveLength(500);
    expect(text('[data-testid="batch-match"]')).toBe(
      '符合 620 堂 ，只列出前 500 堂（其他的也會一起處理）',
    );
    expect(text('footer p')).toBe('已勾 620 堂');
  });

  it('超過 1000 堂（批次上限）：請縮短條件、下一步不能按', () => {
    const { el, text } = setup({
      action: 'cancel',
      matchTotal: 1200,
      rows: [{ session: ses('a'), manual: false }],
      selectedIds: new Set(['a']),
    });
    expect(text('[data-testid="batch-match"]')).toBe(
      '符合 1200 堂，一次最多 1000 堂，請縮短日期或加條件',
    );
    expect(el.querySelector<HTMLButtonElement>('[data-testid="batch-next"]')!.disabled).toBe(true);
  });

  it('上限邊界：剛好 1000 堂可以下一步，1001 堂不行', () => {
    const rows = [{ session: ses('a'), manual: false }];
    const next = (el: HTMLElement) =>
      el.querySelector<HTMLButtonElement>('[data-testid="batch-next"]')!;
    const at = setup({ action: 'cancel', matchTotal: 1000, rows, selectedIds: new Set(['a']) });
    expect(next(at.el).disabled).toBe(false);
    expect(at.text('[data-testid="batch-match"]')).not.toContain('一次最多');
    at.fixture.componentRef.setInput('matchTotal', 1001);
    at.fixture.detectChanges();
    expect(next(at.el).disabled).toBe(true);
    expect(at.text('[data-testid="batch-match"]')).toContain('一次最多 1000 堂');
  });

  it('還沒下日期寫「先選日期」', () => {
    const { text } = setup({ action: 'cancel', matchTotal: null });
    expect(text('[data-testid="batch-match"]')).toBe('先選日期');
  });

  it('「取消」發 cancel；✕ 與「到課表上勾」只收起（發 closed，不發 cancel）', () => {
    const { c, btn, el, fixture } = setup({ action: 'cancel', matchTotal: 0 });
    const cancel = vi.fn();
    const closed = vi.fn();
    c.exitBatch.subscribe(cancel);
    c.closed.subscribe(closed);
    btn('到課表上勾')!.click();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
    fixture.componentRef.setInput('open', false);
    fixture.detectChanges();
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();
    el.querySelector<HTMLButtonElement>('button[aria-label="收起"]')!.click();
    expect(closed).toHaveBeenCalledTimes(2);
    btn('取消')!.click();
    expect(cancel).toHaveBeenCalled();
  });
});
