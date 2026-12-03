import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';

import type { WorkbenchExpectedStudent } from '@core/workbench.service';
import { CheckinDeskComponent, type DeskRow } from './checkin-desk.component';

const student = (id: string, name: string, time = '14:00'): WorkbenchExpectedStudent => ({
  studentId: id,
  studentName: name,
  grade: null,
  campusId: 'c1',
  campusName: '本館',
  firstSession: { startTime: time, className: '數學班 A' },
  primaryParent: null,
  lastContact: null,
});

const row = (s: WorkbenchExpectedStudent, arrivedAt: string | null = null): DeskRow => ({
  student: s,
  arrivedAt,
  checkinId: arrivedAt ? `ck-${s.studentId}` : null,
});

describe('CheckinDeskComponent（櫃台代刷到班，D7）', () => {
  function setup(rows: DeskRow[], pendingId: string | null = null) {
    const fixture = TestBed.createComponent(CheckinDeskComponent);
    fixture.componentRef.setInput('rows', rows);
    fixture.componentRef.setInput('pendingId', pendingId);
    fixture.detectChanges();
    const checkIn = vi.fn();
    const undo = vi.fn();
    fixture.componentInstance.checkIn.subscribe(checkIn);
    fixture.componentInstance.undo.subscribe(undo);
    const el = fixture.nativeElement as HTMLElement;
    const all = (id: string) => [...el.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
    return { fixture, el, all, checkIn, undo };
  }

  it('依第一堂時間分組；一列一顆「櫃台代刷到班」，按了送出那一位', () => {
    const { el, all, checkIn } = setup([
      row(student('b', '王小華', '16:00')),
      row(student('a', '林小明', '14:00')),
    ]);
    const groups = [...el.querySelectorAll('section')].map((s) => s.getAttribute('aria-label'));
    expect(groups).toEqual(['14:00 開始的課', '16:00 開始的課']);
    const buttons = all('desk-checkin');
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(['櫃台代刷到班', '櫃台代刷到班']);
    expect(buttons[0]!.getAttribute('aria-label')).toBe('櫃台代刷到班：林小明');
    buttons[0]!.click();
    expect(checkIn).toHaveBeenCalledWith(expect.objectContaining({ studentId: 'a' }));
  });

  it('打字篩名字；沒有結果時說是哪個字', () => {
    const { fixture, el, all } = setup([row(student('a', '林小明')), row(student('b', '王小華'))]);
    const input = el.querySelector<HTMLInputElement>('[data-testid="desk-search"]')!;
    input.value = '小華';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(all('desk-row').map((r) => r.textContent)).toEqual([expect.stringContaining('王小華')]);

    input.value = '陳';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="desk-empty"]')?.textContent?.trim()).toBe(
      '今天還沒到的人裡沒有「陳」。',
    );
  });

  it('寫入中：那一列寫「登記中…」，所有鈕都不送（連點不會送第二支）', () => {
    const { all, checkIn } = setup([row(student('a', '林小明')), row(student('b', '王小華'))], 'a');
    expect(all('desk-checkin')[0]!.textContent?.trim()).toBe('登記中…');
    all('desk-checkin').forEach((b) => b.click());
    expect(checkIn).not.toHaveBeenCalled();
  });

  it('刷完：寫「HH:mm 到班」、原位置是「取消」；回應前（還有寫入在跑）按「取消」不送', () => {
    const { all, undo, fixture } = setup([row(student('a', '林小明'), '16:42')], 'a');
    expect(all('desk-arrived')[0]!.textContent?.trim()).toBe('16:42 到班');
    all('desk-undo')[0]!.click();
    expect(undo).not.toHaveBeenCalled();

    fixture.componentRef.setInput('pendingId', null);
    fixture.detectChanges();
    all('desk-undo')[0]!.click();
    expect(undo).toHaveBeenCalledWith(expect.objectContaining({ checkinId: 'ck-a' }));
  });

  it('寫入中讀屏知道鈕不能按：「櫃台代刷到班」與「取消」都標 aria-disabled，寫完解除（#2761 審核 8）', () => {
    const { all, fixture } = setup(
      [row(student('a', '林小明'), '16:42'), row(student('b', '王小華'))],
      'b',
    );
    const disabled = () =>
      [...all('desk-checkin'), ...all('desk-undo')].map((b) => b.getAttribute('aria-disabled'));
    expect(disabled()).toEqual(['true', 'true']);

    fixture.componentRef.setInput('pendingId', null);
    fixture.detectChanges();
    expect(disabled()).not.toContain('true');
  });

  it('列上的錯誤寫在那一列', () => {
    const { fixture, all } = setup([row(student('a', '林小明'))]);
    fixture.componentRef.setInput('errors', { a: '沒能登記到班，請再試一次。' });
    fixture.detectChanges();
    expect(all('desk-row')[0]!.textContent).toContain('沒能登記到班，請再試一次。');
  });
});
