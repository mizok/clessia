import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthService } from '@core/auth.service';
import { ClassesService } from '@core/classes.service';
import { ParentRequestsService, type ParentRequest } from '@core/parent-requests.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { SessionsService, type SessionMealPlan } from '@core/sessions.service';
import { SystemClockService } from '@core/system-clock.service';
import { TrialScheduleDialogComponent } from './trial-schedule-dialog.component';

const req = (extra: Partial<ParentRequest> = {}): ParentRequest => ({
  id: 't1',
  kind: 'trial',
  status: 'pending',
  createdAt: '2026-12-01T01:00:00Z',
  student: { id: 'stu-1', name: '林小華' },
  parent: { name: '林媽媽', phone: '0912000111' },
  target: { name: '國一數學', campusName: '大安校' },
  preferredStartDate: null,
  preferredTimes: '平日晚上',
  note: null,
  rejectReason: null,
  classId: null,
  billingMode: null,
  classEndDate: null,
  defaultFeeTemplateId: null,
  courseId: 'co-1',
  trial: null,
  renewalKind: null,
  detail: null,
  resolutionNote: null,
  ...extra,
});

const ses = (id: string, sessionDate: string) => ({
  id,
  sessionDate,
  startTime: '17:00',
  endTime: '19:00',
  status: 'scheduled',
});

async function setup(
  request: ParentRequest = req(),
  opts: { classes?: object[]; permissions?: string[]; meals?: Partial<SessionMealPlan> } = {},
) {
  const plan = { cancellable: [], billed: [], restorable: [], ...opts.meals };
  const parents = {
    previewScheduleTrial: vi.fn().mockReturnValue(of({ data: { meals: plan } })),
    scheduleTrial: vi.fn().mockReturnValue(
      of({
        data: {
          className: 'A 班',
          sessions: [],
          invoiceId: 'i1',
          invoiceNo: 'INV-1',
          amount: 0,
          dueDate: '2026-12-22',
        },
      }),
    ),
  };
  const classes = {
    list: vi.fn().mockReturnValue(of({ data: opts.classes ?? [{ id: 'cls-a', name: 'A 班' }] })),
  };
  // 刻意亂序：對話框自己排
  const sessions = {
    list: vi.fn().mockReturnValue(
      of({
        data: [ses('s3', '2026-12-14'), ses('s1', '2026-12-09'), ses('s2', '2026-12-11')],
      }),
    ),
  };
  const permissions = opts.permissions ?? [];
  await TestBed.configureTestingModule({
    imports: [TrialScheduleDialogComponent],
    providers: [
      { provide: ParentRequestsService, useValue: parents },
      { provide: ClassesService, useValue: classes },
      { provide: SessionsService, useValue: sessions },
      { provide: ReferenceDataService, useValue: { campuses: signal([]) } },
      { provide: SystemClockService, useValue: { todayTaipei: signal('2026-12-08') } },
      { provide: AuthService, useValue: { hasPermission: (p: string) => permissions.includes(p) } },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(TrialScheduleDialogComponent);
  fixture.componentRef.setInput('request', request);
  const closed = vi.fn();
  fixture.componentInstance.closed.subscribe(closed);
  fixture.detectChanges();
  await fixture.whenStable();
  const settle = () => {
    fixture.detectChanges();
    vi.advanceTimersByTime(300);
    fixture.detectChanges();
  };
  settle();
  const el = fixture.nativeElement as HTMLElement;
  const box = (id: string) => el.querySelector<HTMLInputElement>(`[data-testid="session-${id}"]`)!;
  const submit = () => {
    settle();
    el.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit'));
    fixture.detectChanges();
  };
  return { fixture, el, parents, classes, sessions, closed, box, submit, settle };
}

describe('TrialScheduleDialogComponent', () => {
  // 便當的查詢等勾完才送（rxjs timer 用 setInterval）
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] }));
  afterEach(() => void vi.useRealTimers());

  it('只有一班：直接選它；列今天起的堂（排序）、預設勾第一堂；查的是這門課、這班', async () => {
    const { el, classes, sessions, box } = await setup();
    expect(classes.list).toHaveBeenCalledWith(
      expect.objectContaining({ courseId: 'co-1', isActive: true }),
    );
    expect(sessions.list).toHaveBeenCalledWith(
      expect.objectContaining({ classId: 'cls-a', from: '2026-12-08', statuses: ['scheduled'] }),
    );
    const labels = [...el.querySelectorAll('[data-testid="trial-sessions"] li')].map((li) =>
      li.textContent!.trim(),
    );
    expect(labels).toEqual([
      '12/9（三） 17:00–19:00',
      '12/11（五） 17:00–19:00',
      '12/14（一） 17:00–19:00',
    ]);
    expect([box('s1').checked, box('s2').checked, box('s3').checked]).toEqual([true, false, false]);
    expect(el.querySelector('[data-testid="summary"]')!.textContent).toContain(
      '試聽 1 堂 · A 班 · 12/9',
    );
  });

  it('快選 2 堂 → 送出帶班、那兩堂、不帶試聽費；成功帶回結果', async () => {
    const { fixture, el, parents, closed, submit } = await setup();
    el.querySelector<HTMLButtonElement>('[data-testid="quick-2"]')!.click();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="summary"]')!.textContent).toContain(
      '試聽 2 堂 · A 班 · 12/9、12/11」，0 元，自動繳清',
    );
    submit();
    expect(parents.scheduleTrial).toHaveBeenCalledWith('t1', {
      classId: 'cls-a',
      sessionIds: ['s1', 's2'],
    });
    expect(closed).toHaveBeenCalledWith(expect.objectContaining({ invoiceNo: 'INV-1' }));
  });

  it('全部取消勾：不送，提示「還沒勾」', async () => {
    const { fixture, el, parents, closed, box, submit } = await setup();
    box('s1').click();
    fixture.detectChanges();
    submit();
    expect(parents.scheduleTrial).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
    expect(el.querySelector('[data-testid="hint"]')!.textContent).toContain('還沒勾試聽哪幾堂');
  });

  it('沒有財務權限：試聽費鎖在 0；有權限可填，送出帶 fee', async () => {
    const locked = await setup();
    expect(locked.el.querySelector('[data-testid="fee-locked"]')).not.toBeNull();
    expect(locked.el.querySelector('#trial-fee')).toBeNull();

    TestBed.resetTestingModule();
    const { fixture, el, parents, submit } = await setup(req(), {
      permissions: ['manage_finance'],
    });
    const fee = el.querySelector<HTMLInputElement>('#trial-fee')!;
    fee.value = '300';
    fee.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="summary"]')!.textContent).toContain('NT$300');
    submit();
    expect(parents.scheduleTrial.mock.calls[0]![1]).toMatchObject({ fee: 300 });
  });

  it('伺服器拒絕：照它的話寫在表單、不關、勾的不清', async () => {
    const { el, parents, closed, box, submit } = await setup();
    parents.scheduleTrial.mockReturnValueOnce(
      throwError(() => ({
        status: 400,
        error: { error: '有堂不在這個班、已經取消或已經過了，請重新勾選' },
      })),
    );
    submit();
    expect(closed).not.toHaveBeenCalled();
    expect(el.querySelector('[data-testid="hint"]')!.textContent).toContain('請重新勾選');
    expect(box('s1').checked).toBe(true);
  });

  // 擁有者 12-08：試聽選班 —— 還沒安排時預選家長申請時選的班（有好幾班也一樣）
  it('待處理：預選家長申請時選的班，抓那班的堂', async () => {
    const { fixture, sessions } = await setup(req({ classId: 'cls-b' }), {
      classes: [
        { id: 'cls-a', name: 'A 班' },
        { id: 'cls-b', name: 'B 班' },
      ],
    });
    expect((fixture.componentInstance as any).classId()).toBe('cls-b');
    expect(sessions.list).toHaveBeenCalledWith(expect.objectContaining({ classId: 'cls-b' }));
  });

  it('改安排：預選原本的班與還在清單上的堂；鈕寫「改安排並重開試聽單」、提醒舊單作廢', async () => {
    const { el, box } = await setup(
      req({
        status: 'scheduled',
        trial: {
          classId: 'cls-b',
          className: 'B 班',
          invoiceId: 'i0',
          sessions: [
            {
              id: 's2',
              date: '2026-12-11',
              startTime: '17:00',
              endTime: '19:00',
              cancelled: false,
            },
            {
              id: 's3',
              date: '2026-12-14',
              startTime: '17:00',
              endTime: '19:00',
              cancelled: false,
            },
          ],
        },
      }),
      {
        classes: [
          { id: 'cls-a', name: 'A 班' },
          { id: 'cls-b', name: 'B 班' },
        ],
      },
    );
    expect([box('s1').checked, box('s2').checked, box('s3').checked]).toEqual([false, true, true]);
    expect(el.querySelector('[data-testid="submit"]')!.textContent).toContain('改安排並重開試聽單');
    expect(el.querySelector('[data-testid="summary"]')!.textContent).toContain('舊的試聽單會作廢');
  });

  it('好幾班：不自動選，提示「還沒選班」；這門課沒開班：說出來', async () => {
    const many = await setup(req(), {
      classes: [
        { id: 'cls-a', name: 'A 班' },
        { id: 'cls-b', name: 'B 班' },
      ],
    });
    expect(many.sessions.list).not.toHaveBeenCalled();
    expect(many.el.querySelector('[data-testid="hint"]')!.textContent).toContain('還沒選班');

    TestBed.resetTestingModule();
    const none = await setup(req(), { classes: [] });
    expect(none.el.querySelector('[data-testid="no-classes"]')).not.toBeNull();
  });

  // ── 那幾天的便當（#3765）──────────
  const moved = () =>
    req({
      status: 'scheduled',
      trial: {
        classId: 'cls-a',
        className: 'A 班',
        invoiceId: 'i0',
        sessions: [
          { id: 's0', date: '2026-12-08', startTime: '17:00', endTime: '19:00', cancelled: false },
        ],
      },
    });
  const lunch = {
    mealId: 'm1',
    studentName: '林小華',
    date: '2026-12-08',
    today: false,
    trialOnly: true,
    campusName: '大安校',
  };

  it('改安排：查選的那班那幾堂；那天的便當要問，預設取消，送出帶選擇', async () => {
    const { el, parents, submit } = await setup(moved(), {
      permissions: ['manage_finance'],
      meals: { cancellable: [{ ...lunch, elsewhere: [] }] },
    });
    expect(parents.previewScheduleTrial).toHaveBeenCalledTimes(1);
    expect(parents.previewScheduleTrial).toHaveBeenCalledWith('t1', {
      classId: 'cls-a',
      sessionIds: ['s1'],
    });
    expect([...el.querySelectorAll('button')].map((b) => b.textContent!.trim())).toContain(
      '先不改',
    );
    const asked = el.querySelector('[data-testid="session-meals"]')!.textContent!;
    expect(asked).toContain('林小華 12/8 訂了便當。試聽改安排以後，便當也要取消嗎？');
    expect(asked).toContain('12/9 要吃便當的話，請到「餐費管理」另外訂。');
    submit();
    expect(parents.scheduleTrial.mock.calls[0]![1]).toMatchObject({
      sessionIds: ['s1'],
      meals: { cancel: ['m1'], keep: [], restore: [], drop: [] },
    });
  });

  it('新的那天會問要不要訂回：不再叫人另外訂', async () => {
    const { el } = await setup(moved(), {
      permissions: ['manage_finance'],
      meals: {
        cancellable: [{ ...lunch, elsewhere: [] }],
        restorable: [{ ...lunch, mealId: 'm2', date: '2026-12-09', onLeave: false }],
      },
    });
    expect(el.textContent).toContain('林小華 12/9 的便當之前取消了，要訂回來嗎？');
    expect(el.textContent).not.toContain('另外訂');
  });

  it('換了堂就重查；還沒查完不能送；沒有堂就不查', async () => {
    const { fixture, parents, box, settle, el } = await setup();
    box('s2').click();
    fixture.detectChanges();
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    expect(parents.scheduleTrial).not.toHaveBeenCalled();
    settle();
    expect(parents.previewScheduleTrial).toHaveBeenLastCalledWith('t1', {
      classId: 'cls-a',
      sessionIds: ['s1', 's2'],
    });
    const before = parents.previewScheduleTrial.mock.calls.length;
    box('s1').click();
    box('s2').click();
    settle();
    expect(parents.previewScheduleTrial).toHaveBeenCalledTimes(before);
  });

  it('送出時便當變了：不關，說試聽還沒有動，重查後再送', async () => {
    const { el, parents, closed, submit, settle } = await setup();
    parents.scheduleTrial.mockReturnValueOnce(
      throwError(() => ({ status: 409, error: { code: 'MEALS_CHANGED' } })),
    );
    parents.previewScheduleTrial.mockReturnValue(
      of({
        data: {
          meals: { cancellable: [], billed: [], restorable: [{ ...lunch, onLeave: false }] },
        },
      }),
    );
    submit();
    settle();
    expect(closed).not.toHaveBeenCalled();
    expect(el.textContent).toContain('試聽還沒有安排');
    submit();
    expect(parents.scheduleTrial.mock.calls[1]![1]).toMatchObject({ meals: { restore: ['m1'] } });
    expect(closed).toHaveBeenCalled();
  });
});
