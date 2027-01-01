import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, Subject, throwError, type Observable } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { AuthService } from '@core/auth.service';
import { ReferenceDataService } from '@core/reference-data.service';
import type { Session, SessionMealPlan } from '@core/sessions.service';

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

/** 小明訂了餐（#3479） */
const plan = (...ids: string[]): SessionMealPlan => ({
  cancellable: ids.map((mealId) => ({
    mealId,
    studentName: `學生${mealId}`,
    date: '2026-03-07',
    today: false,
    trialOnly: false,
    campusName: 'A 校',
    elsewhere: [],
  })),
  billed: [],
  restorable: [],
});
const CHANGED = {
  status: 409,
  error: { error: '訂餐剛剛有變動，請重新確認', code: 'MEALS_CHANGED' },
};

/** 批次處理的第三步（12-04）：動作在面板選過了，這裡只填參數、預覽、再列一次要處理的課 */
describe('MobileBatchDialogComponent', () => {
  function setup(ids = ['s1', 's2', 's3'], sessions = ids.map(ses), mode = 'cancel', extra = {}) {
    const close = vi.fn();
    const previewBatch = vi.fn((): Observable<unknown> =>
      of({
        updated: 0,
        skipped: 1,
        processableIds: ids.slice(1),
        conflicts: [],
        dryRun: true,
        ...extra,
      }),
    );
    const applyBatch = vi.fn((..._args: unknown[]): Observable<unknown> =>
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
        { provide: AuthService, useValue: { hasPermission: () => true } },
        { provide: ReferenceDataService, useValue: { campuses: () => [] } },
        { provide: SessionsActionsService, useValue: { previewBatch, applyBatch } },
        { provide: MessageService, useValue: { add: vi.fn() } },
      ],
    });
    const fixture = TestBed.createComponent(MobileBatchDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const foot = () =>
      [...el.querySelectorAll('.form-dialog__footer button')].map((b) => b.textContent?.trim());
    return { fixture, el, close, foot, previewBatch, applyBatch };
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

  describe('那幾天的餐（#3479）', () => {
    const run = (ui: ReturnType<typeof setup>, name: 'runPreview' | 'apply') => {
      (ui.fixture.componentInstance as unknown as Record<string, () => void>)[name]!();
      ui.fixture.detectChanges();
    };
    const type = (ui: ReturnType<typeof setup>) => {
      const input = ui.el.querySelector<HTMLInputElement>('input[type="time"]')!;
      input.value = '18:00';
      input.dispatchEvent(new Event('input'));
      ui.fixture.detectChanges();
    };

    it('按「預覽」後列出來，照勾的送', () => {
      const ui = setup(undefined, undefined, 'cancel', { meals: plan('m1') });
      expect(ui.el.textContent).not.toContain('學生m1');
      run(ui, 'runPreview');
      expect(ui.el.textContent).toContain('停課以後，要取消嗎？');
      run(ui, 'apply');
      expect(ui.applyBatch).toHaveBeenCalledWith(
        expect.objectContaining({ meals: { cancel: ['m1'], keep: [], restore: [], drop: [] } }),
      );
    });

    it('改到別天：標題寫調課，另外寫新日期要另外訂', () => {
      const ui = setup(undefined, undefined, 'move', { meals: plan('m1') });
      run(ui, 'runPreview');
      expect(ui.el.textContent).toContain('調課以後，要取消嗎？');
      expect(ui.el.textContent).toContain('改過去那天要吃便當的話');
    });

    it('預覽後又改時間：預覽與餐都清掉，要重新按「預覽」', () => {
      const ui = setup(undefined, undefined, 'move', { meals: plan('m1') });
      run(ui, 'runPreview');
      expect(ui.foot()).not.toContain('預覽');
      type(ui);
      expect(ui.foot()).toContain('預覽');
      expect(ui.el.textContent).not.toContain('學生m1');
    });

    it('預覽還在讀就改時間：晚到的舊結果不算數', () => {
      const ui = setup(undefined, undefined, 'move');
      const late = new Subject<unknown>();
      ui.previewBatch.mockReturnValue(late);
      run(ui, 'runPreview');
      type(ui);
      late.next({ updated: 0, skipped: 0, processableIds: ['s1'], conflicts: [], dryRun: true });
      ui.fixture.detectChanges();
      expect(ui.foot()).toEqual(['上一步', '預覽']);
      expect(
        ui.el.querySelector<HTMLButtonElement>('[data-testid="batch-preview"]')!.disabled,
      ).toBe(false);
    });

    it.each([
      ['cancel', '停'],
      ['move', '改'],
      ['uncancel', '恢復'],
    ] as const)('送出時名單變了（%s）：不關窗，重新預覽，寫課還沒有%s', (mode, verb) => {
      const ui = setup(undefined, undefined, mode, { meals: plan('m1') });
      run(ui, 'runPreview');
      ui.applyBatch.mockReturnValue(throwError(() => CHANGED));
      run(ui, 'apply');
      expect(ui.previewBatch).toHaveBeenCalledTimes(2);
      expect(ui.el.textContent).toContain(`剛剛有人改了便當，請您再看一次。課還沒有${verb}。`);
      expect(ui.close).not.toHaveBeenCalled();
    });
  });
});
