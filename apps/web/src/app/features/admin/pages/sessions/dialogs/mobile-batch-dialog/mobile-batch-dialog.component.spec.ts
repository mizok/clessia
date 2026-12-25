import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import type { Session } from '@core/sessions.service';

import { SessionsActionsService } from '../../services/sessions-actions.service';
import { MobileBatchDialogComponent } from './mobile-batch-dialog.component';

const ses = (id: string) =>
  ({
    id,
    className: '數學A',
    sessionDate: '2026-12-08',
    startTime: '17:00',
    endTime: '18:30',
    teacherName: '林老師',
  }) as Session;

/** 批次處理的第三步（12-04）：動作在面板選過了，這裡只填參數、預覽、再列一次要處理的課 */
describe('MobileBatchDialogComponent', () => {
  function setup(ids = ['s1', 's2', 's3'], sessions = ids.map(ses), mode = 'cancel', extra = {}) {
    const close = vi.fn();
    const previewBatch = vi.fn(() =>
      of({
        updated: 0,
        skipped: 1,
        processableIds: ids.slice(1),
        conflicts: [],
        dryRun: true,
        ...extra,
      }),
    );
    const applyBatch = vi.fn(() =>
      of({
        updated: 3,
        skipped: 0,
        processableIds: ids,
        conflicts: [],
        dryRun: false,
        attendanceBackfillFailed: 2,
      }),
    );
    TestBed.configureTestingModule({
      imports: [MobileBatchDialogComponent],
      providers: [
        {
          provide: DynamicDialogConfig,
          useValue: { data: { sessionIds: ids, sessions, teachers: [], mode } },
        },
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: SessionsActionsService, useValue: { previewBatch, applyBatch } },
        { provide: MessageService, useValue: { add: vi.fn() } },
      ],
    });
    const fixture = TestBed.createComponent(MobileBatchDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const foot = () =>
      [...el.querySelectorAll('.form-dialog__footer button')].map((b) => b.textContent?.trim());
    return { fixture, el, close, foot, previewBatch };
  }

  it('標題「停課 · 3 堂」；沒有選動作那一層；底部是上一步與預覽', () => {
    const { el, foot } = setup();
    expect(el.querySelector('h2')?.textContent?.trim()).toBe('停課 · 3 堂');
    expect(el.textContent).not.toContain('指派老師');
    expect(foot()).toEqual(['上一步', '預覽']);
  });

  it('送出前再列一次這幾堂', () => {
    const { el } = setup();
    expect(el.querySelector('[data-testid="batch-confirm-count"]')!.textContent!.trim()).toBe(
      '要處理的 3 堂',
    );
    const rows = [...el.querySelectorAll('[data-testid="batch-confirm-rows"] li')];
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent!.replace(/\s+/g, ' ').trim()).toBe(
      '數學A · 12/8 週二 17:00–18:30 · 林老師',
    );
  });

  it('超過 500 堂：只列前 500，寫清楚；預覽送出的是全部的 id', () => {
    const ids = Array.from({ length: 700 }, (_, i) => `s${i}`);
    const { el, fixture, previewBatch } = setup(ids);
    expect(
      el
        .querySelector('[data-testid="batch-confirm-count"]')!
        .textContent!.replace(/\s+/g, ' ')
        .trim(),
    ).toBe('要處理的 700 堂 ，下面列出前 500 堂');
    expect(el.querySelectorAll('[data-testid="batch-confirm-rows"] li')).toHaveLength(500);
    el.querySelector<HTMLButtonElement>('[data-testid="batch-preview"]')!.click();
    fixture.detectChanges();
    expect(previewBatch).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'cancel', sessionIds: ids }),
    );
    expect(el.textContent).toContain('699 堂可操作');
    expect(el.textContent).toContain('1 堂略過');
  });

  it('恢復上課：出席沒補到幾位帶回給課表頁（#3229）', () => {
    const { fixture, close } = setup(['s1'], [ses('s1')], 'uncancel');
    (fixture.componentInstance as unknown as { apply(): void }).apply();
    expect(close).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'applied', mode: 'uncancel', attendanceBackfillFailed: 2 }),
    );
  });

  it('上一步：帶 back 關窗（回批次面板）', () => {
    const { el, close } = setup();
    [...el.querySelectorAll<HTMLButtonElement>('.form-dialog__footer button')][0]!.click();
    expect(close).toHaveBeenCalledWith({ action: 'back' });
  });

  it('✕ 關窗不帶結果', () => {
    const { el, close } = setup();
    el.querySelector<HTMLButtonElement>('button[aria-label="關閉"]')!.click();
    expect(close).toHaveBeenCalledWith();
  });

  // #3238
  it.each([
    [2, true],
    [0, false],
  ])('預覽回 %i 堂已點名：會清掉的提醒出現＝%s', (attendanceClearedCount, shown) => {
    const { el, fixture } = setup(undefined, undefined, undefined, { attendanceClearedCount });
    el.querySelector<HTMLButtonElement>('[data-testid="batch-preview"]')!.click();
    fixture.detectChanges();
    expect(el.textContent!.includes('其中 2 堂已點名，改到別天會清掉點名紀錄。')).toBe(shown);
  });
});
