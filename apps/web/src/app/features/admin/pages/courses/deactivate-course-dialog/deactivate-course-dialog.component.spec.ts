import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, Subject, throwError, type Observable } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { AuthService } from '@core/auth.service';
import {
  CoursesService,
  type CourseDeactivateChoice,
  type CourseDeactivatePreview,
} from '@core/courses.service';
import { SystemClockService } from '@core/system-clock.service';
import {
  DeactivateCourseDialogComponent,
  type DeactivateCourseDialogData,
} from './deactivate-course-dialog.component';

/** #3463：停用課程時底下的班怎麼辦 */
describe('DeactivateCourseDialogComponent', () => {
  const openClasses: CourseDeactivatePreview['openClasses'] = [
    { classId: 'a', className: 'A 班', endDate: '2027-01-30', suggestedEndDate: null },
    { classId: 'b', className: 'B 班', endDate: null, suggestedEndDate: '2027-01-15' },
    { classId: 'c', className: 'C 班', endDate: null, suggestedEndDate: null },
  ];
  const cls = (classId: string, endDate: string, sessionCount: number, endingCount: number) => ({
    classId,
    className: `${classId.toUpperCase()} 班`,
    campusName: '本校',
    endDate,
    sessionCount,
    unscheduledCount: 0,
    missedDates: [],
    endingCount,
    trials: [],
    requestCount: 0,
    paidAfter: [],
    paidAfterCount: 0,
  });
  const preview = (over: Partial<CourseDeactivatePreview> = {}): CourseDeactivatePreview => ({
    endDate: '2027-01-10',
    classes: [],
    meals: [],
    todayMeals: [],
    elsewhereMeals: [],
    trialMeals: [],
    openClasses,
    ...over,
  });
  const endPreview = preview({
    classes: [
      cls('a', '2027-01-10', 4, 3),
      cls('b', '2027-01-10', 0, 1),
      cls('c', '2027-01-10', 0, 0),
    ],
  });
  const meal = (mealId: string) => ({
    mealId,
    name: '王子睿',
    date: '2027-01-20',
    campusName: '本校',
    campusNames: ['分校'],
  });

  function setup(
    over: Partial<DeactivateCourseDialogData> = {},
    keep: (choice: CourseDeactivateChoice) => Observable<{ data: CourseDeactivatePreview }> = (
      choice,
    ) =>
      of({
        data: preview({
          classes:
            choice.mode === 'keep_classes'
              ? choice.endDates.map((x) => cls(x.classId, x.endDate, x.classId === 'b' ? 4 : 0, 3))
              : [],
        }),
      }),
  ) {
    const close = vi.fn();
    const add = vi.fn();
    const deactivatePreview = vi.fn((_: string, choice: CourseDeactivateChoice) => keep(choice));
    const deactivate = vi.fn((..._: unknown[]): Observable<unknown> => of({ data: preview() }));
    const data = {
      course: { id: 'c1', name: '國中數學' },
      openClasses,
      end: { data: endPreview },
      ...over,
    };
    TestBed.configureTestingModule({
      imports: [DeactivateCourseDialogComponent],
      providers: [
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: DynamicDialogConfig, useValue: { data } },
        { provide: CoursesService, useValue: { deactivatePreview, deactivate } },
        { provide: AuthService, useValue: { hasPermission: () => true } },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2027-01-10' } },
        { provide: MessageService, useValue: { add } },
      ],
    });
    const fixture = TestBed.createComponent(DeactivateCourseDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const squash = (e: Element | null | undefined) => e?.textContent?.replace(/\s+/g, ' ').trim();
    const text = (id: string) => squash(el.querySelector(`[data-testid="${id}"]`));
    const button = () => el.querySelector<HTMLButtonElement>('[data-testid="deactivate-submit"]')!;
    const radio = (label: string) =>
      [...el.querySelectorAll('label')]
        .find((l) => squash(l) === label)
        ?.querySelector<HTMLInputElement>('input');
    const pick = (label: string) => {
      radio(label)!.click();
      fixture.detectChanges();
    };
    const fill = (classId: string, date: string) => {
      const input = el.querySelector<HTMLInputElement>(`#deactivate-end-${classId}`)!;
      input.value = date;
      input.dispatchEvent(new Event('change'));
      fixture.detectChanges();
    };
    const submit = () => {
      el.querySelector<HTMLFormElement>('#deactivate-course-form')!.requestSubmit();
      fixture.detectChanges();
    };
    const title = () => squash(el.querySelector('h2'));
    const lead = () => squash(el.querySelector('[data-part="dialog-lead"]'));
    const rows = () =>
      [...el.querySelectorAll('[data-testid="deactivate-keep-class"]')].map(squash);
    return {
      el,
      fixture,
      close,
      add,
      deactivate,
      deactivatePreview,
      text,
      button,
      radio,
      pick,
      fill,
      submit,
      title,
      lead,
      rows,
    };
  }

  it('沒有開班中的班：只確認，沒有二選一；送出不帶任何班', () => {
    const t = setup({ openClasses: [], end: { data: preview() } });
    expect(t.title()).toBe('停用「國中數學」');
    expect(t.lead()).toBe('停用後課程資料都留著，只是不能再開新班，家長也不能報名。');
    expect(t.radio('班也一起停用')).toBeUndefined();
    expect(t.text('deactivate-undo')).toBe('之後可以再啟用課程。');
    t.submit();
    expect(t.deactivate).toHaveBeenCalledWith('c1', { mode: 'keep_classes', endDates: [] }, []);
    expect(t.close).toHaveBeenCalledWith(true);
  });

  it('有班：預設班也一起停用，標題與按鈕寫幾個班，列總表；送出帶看到的那幾班', () => {
    const t = setup({ note: '「國中數學」底下還有班級，不能刪除，可以改成停用。' });
    expect(t.radio('班也一起停用')!.checked).toBe(true);
    expect(t.title()).toBe('停用「國中數學」和底下 3 個班');
    expect(t.lead()).toBe(
      '「國中數學」底下還有班級，不能刪除，可以改成停用。這門課還有 3 個班在開，停用後這些班怎麼辦？',
    );
    expect(t.text('deactivate-end-lead')).toBe(
      '這 3 個班今天 1/10（日）就結束，也不能再開新班。確認後一次處理下面幾件事，並通知其中 1 個班的家長（下面有標）；其他班沒有課要取消，有取消餐的才通知那位家長。',
    );
    expect(t.text('end-many-classes')).toContain('一共取消 4 堂課、結束 4 筆報名');
    expect(t.button().textContent!.trim()).toBe('停用課程和 3 個班');
    expect(t.text('deactivate-undo')).toBe(
      '之後可以再啟用課程，但班不會跟著恢復，取消的課、餐和結束的報名也不會自動回來。',
    );
    expect(t.button().previousElementSibling!.textContent!.trim()).toBe('先不停用');
    t.submit();
    expect(t.deactivate).toHaveBeenCalledWith(
      'c1',
      { mode: 'end_classes', classIds: ['a', 'b', 'c'] },
      [],
    );
    expect(t.add).toHaveBeenCalledWith(
      expect.objectContaining({ detail: '已停用「國中數學」和底下 3 個班' }),
    );
  });

  it('都沒有課要取消、只取消餐：一樣寫會通知那位家長；什麼都沒取消就不寫（#3549）', () => {
    const classes = [cls('b', '2027-01-10', 0, 1)];
    const meals = [{ studentId: 's1', name: '王子睿', count: 2 }];
    const t = setup({ end: { data: preview({ classes, meals }) } });
    expect(t.text('deactivate-end-lead')).toContain(
      '確認後一次處理下面幾件事，有取消餐的會通知那位家長。',
    );
    TestBed.resetTestingModule();
    const none = setup({ end: { data: preview({ classes }) } });
    expect(none.text('deactivate-end-lead')).toMatch(/確認後一次處理下面幾件事。$/);
  });

  it('沒處理的報名申請：停用後不能核准；班繼續上到結束日的，上到哪天之後才不能（#3549）', () => {
    const one = { ...cls('b', '2027-01-10', 4, 3), requestCount: 1 };
    const t = setup({ end: { data: preview({ classes: [one] }) } }, () =>
      of({
        data: preview({
          classes: [{ ...one, endDate: '2027-01-15' }],
          meals: [{ studentId: 's1', name: '王子睿', count: 2 }],
          openClasses: openClasses.slice(0, 2),
        }),
      }),
    );
    const line = '還有 1 筆報名申請沒處理，不用先處理也能停用。';
    const stay = '不能核准進這個班，申請會留在「公開申請」';
    expect(t.text('end-many-class')).toContain(`${line}停用後${stay}`);
    t.pick('班繼續上到結束日');
    expect(t.rows()[1]).toContain(`${line}1/15（五）之後${stay}`);
    // 班一個一個寫會不會通知；餐是整批的，寫在餐那段
    expect(t.text('end-many-meals')).toContain('訂了的餐取消，並通知那位家長。');
  });

  it('班繼續上到結束日：有結束日的不能改，沒有的帶入最後一堂；沒填完不能送並寫還差幾班', () => {
    const t = setup();
    t.pick('班繼續上到結束日');
    expect(t.title()).toBe('停用「國中數學」');
    expect(t.text('deactivate-keep')).toContain(
      '現有的班照常上課、排課，到各自的結束日為止；還沒有結束日的班要先填，那天以後的課會取消。',
    );
    expect(t.rows()[0]).toBe('A 班上到 2027/1/30（六）');
    expect(t.el.querySelector('#deactivate-end-a')).toBeNull();
    expect(t.el.querySelector<HTMLInputElement>('#deactivate-end-b')!.value).toBe('2027-01-15');
    expect(t.el.querySelector<HTMLInputElement>('#deactivate-end-b')!.min).toBe('2027-01-10');
    expect(t.rows()[1]).toContain(
      '上到 1/15（五），之後的 4 堂會取消；3 位學生的報名在 1/15（五）結束，會通知這班的家長',
    );
    expect(t.text('deactivate-missing')).toBe('還有 1 個班沒填結束日');
    // 日期還沒填完，先不下「沒有要取消的餐」這種結論
    expect(t.el.textContent).not.toContain('沒有要取消的餐');
    expect(t.button().disabled).toBe(true);
    t.submit();
    expect(t.deactivate).not.toHaveBeenCalled();

    t.fill('c', '2027-01-20');
    expect(t.text('deactivate-missing')).toBeUndefined();
    expect(t.rows()[2]).toContain('沒有要取消的課；3 位學生的報名在 1/20（三）結束');
    // 沒有課不上了的班不發通知，要自己聯絡（#3616）
    expect(t.rows()[2]).toContain('結束。不會通知這班的家長，需要的話請自己聯絡');
    expect(t.rows()[1]).not.toContain('不會通知');
    expect(t.text('deactivate-undo')).toBe(
      '之後可以再啟用課程，但取消的課、餐和結束的報名不會自動回來。',
    );
    expect(t.el.textContent).toContain('沒有要取消的餐');
    expect(t.button().disabled).toBe(false);
    t.submit();
    expect(t.deactivate).toHaveBeenCalledWith(
      'c1',
      {
        mode: 'keep_classes',
        endDates: [
          { classId: 'b', endDate: '2027-01-15' },
          { classId: 'c', endDate: '2027-01-20' },
        ],
      },
      [],
    );
    expect(t.add).toHaveBeenCalledWith(
      expect.objectContaining({ detail: '已停用「國中數學」，現有的班照常上到各自的結束日' }),
    );
  });

  it('日期格前面那句：系統帶的寫已先帶、可以改；改過的寫上到；空的請他選（#3576）', () => {
    const t = setup();
    t.pick('班繼續上到結束日');
    const hint = (id: string) => {
      const input = t.el.querySelector(`#deactivate-end-${id}`)!;
      return t.el.querySelector(`#${input.getAttribute('aria-describedby')}`)!.textContent;
    };
    const carried = '還沒有結束日，已先帶最後一堂課那天，可以改';
    expect(hint('b')).toBe(carried);
    expect(hint('c')).toBe('還沒有結束日，請選上到哪天');
    t.fill('b', '2027-01-20');
    t.fill('c', '2027-01-20');
    expect(hint('b')).toBe('還沒有結束日，上到');
    expect(hint('c')).toBe('還沒有結束日，上到');
    t.fill('b', '2027-01-15');
    expect(hint('b')).toBe(carried);
  });

  it('日期清空：影響拿掉、不能送', () => {
    const t = setup();
    t.pick('班繼續上到結束日');
    t.fill('b', '');
    expect(t.rows()[1]).not.toContain('會取消');
    expect(t.text('deactivate-missing')).toBe('還有 2 個班沒填結束日');
  });

  it('還沒算完又改日期：不同時送第二個，回來再算最後填的那天，中間算的不顯示', () => {
    const answers: Subject<{ data: CourseDeactivatePreview }>[] = [];
    const t = setup({}, () => {
      answers.push(new Subject());
      return answers.at(-1)!;
    });
    const reply = (endDate: string) => {
      const a = answers.at(-1)!;
      a.next({ data: preview({ classes: [cls('b', endDate, 4, 3)] }) });
      a.complete();
      t.fixture.detectChanges();
    };
    t.pick('班繼續上到結束日');
    t.fill('b', '2027-01-12');
    t.fill('b', '2027-01-13');
    expect(answers).toHaveLength(1);
    reply('2027-01-15');
    expect(answers).toHaveLength(2);
    expect(t.deactivatePreview.mock.calls.at(-1)![1]).toEqual({
      mode: 'keep_classes',
      endDates: [{ classId: 'b', endDate: '2027-01-13' }],
    });
    expect(t.rows()[1]).not.toContain('會取消');
    reply('2027-01-13');
    expect(answers).toHaveLength(2);
    expect(t.rows()[1]).toContain('上到 1/13（三），之後的 4 堂會取消');
  });

  it('改日期重算：取消勾選的餐留著不勾，新出現的預設勾', () => {
    let meals = [meal('m1'), meal('m2')];
    const t = setup({ openClasses: openClasses.slice(0, 2) }, () =>
      of({
        data: preview({
          openClasses: openClasses.slice(0, 2),
          classes: [cls('b', '2027-01-15', 4, 3)],
          elsewhereMeals: meals,
        }),
      }),
    );
    t.pick('班繼續上到結束日');
    const boxes = () => [...t.el.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
    expect(boxes().map((b) => b.checked)).toEqual([true, true]);
    boxes()[0]!.click();
    t.fixture.detectChanges();
    meals = [meal('m1'), meal('m2'), meal('m3')];
    t.fill('b', '2027-01-12');
    expect(boxes().map((b) => b.checked)).toEqual([false, true, true]);
    t.submit();
    expect(t.deactivate.mock.calls[0]![2]).toEqual(['m2', 'm3']);
  });

  it('來試聽的人的便當（#3765）：改日期重算，勾過、沒勾的都留著；今天的預設不勾', () => {
    const trial = (mealId: string, today = false) => ({ ...meal(mealId), today, billed: false });
    let trialMeals = [trial('m1', true), trial('m2')];
    const t = setup({ openClasses: openClasses.slice(0, 2) }, () =>
      of({
        data: preview({
          openClasses: openClasses.slice(0, 2),
          classes: [cls('b', '2027-01-15', 4, 3)],
          trialMeals,
        }),
      }),
    );
    t.pick('班繼續上到結束日');
    const boxes = () => [...t.el.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
    expect(boxes().map((b) => b.checked)).toEqual([false, true]);
    boxes()[0]!.click();
    boxes()[1]!.click();
    t.fixture.detectChanges();
    trialMeals = [...trialMeals, trial('m3')];
    t.fill('b', '2027-01-12');
    expect(boxes().map((b) => b.checked)).toEqual([true, false, true]);
    t.submit();
    expect(t.deactivate.mock.calls[0]![2]).toEqual(['m1', 'm3']);
  });

  it('超過 50 班：那個選項寫原因、不能送；改選班繼續上到結束日就可以', () => {
    const t = setup(
      {
        openClasses: openClasses.slice(0, 1),
        end: { error: '這門課有 51 個班在開，一次最多停 50 個，請先用批次處理停掉一部分' },
      },
      () => of({ data: preview({ openClasses: openClasses.slice(0, 1) }) }),
    );
    expect(t.text('deactivate-end-error')).toContain('一次最多停 50 個');
    expect(t.button().disabled).toBe(true);
    t.pick('班繼續上到結束日');
    expect(t.button().disabled).toBe(false);
  });

  it('算不出影響：寫原因、不能送，按再試一次會重算', () => {
    let fail = true;
    const t = setup({ openClasses: openClasses.slice(0, 2) }, () =>
      fail
        ? throwError(() => ({ error: { error: '有人正在處理這幾班，請稍後再試' } }))
        : of({ data: preview({ openClasses: openClasses.slice(0, 2) }) }),
    );
    t.pick('班繼續上到結束日');
    expect(t.text('deactivate-keep-error')).toContain('有人正在處理這幾班');
    expect(t.button().disabled).toBe(true);
    fail = false;
    t.el.querySelector<HTMLButtonElement>('[data-testid="deactivate-keep-error"] button')!.click();
    t.fixture.detectChanges();
    expect(t.text('deactivate-keep-error')).toBeUndefined();
    expect(t.button().disabled).toBe(false);
  });

  it('送出失敗：視窗不關、寫原因、能再按；剛好多了沒結束日的班就重抓名單', () => {
    const more = [
      ...openClasses.slice(0, 1),
      { classId: 'd', className: 'D 班', endDate: null, suggestedEndDate: null },
    ];
    const t = setup({ openClasses: openClasses.slice(0, 1) }, () =>
      of({ data: preview({ openClasses: more }) }),
    );
    t.deactivate.mockReturnValue(
      throwError(() => ({ error: { error: '有班級沒填結束日', code: 'END_DATE_REQUIRED' } })),
    );
    // 名單還沒重抓前（預設選項）先失敗一次
    t.submit();
    expect(t.text('deactivate-error')).toBe('沒有停用：有班級沒填結束日');
    expect(t.close).not.toHaveBeenCalled();
    expect(t.add).not.toHaveBeenCalled();
    t.pick('班繼續上到結束日');
    expect(t.rows()).toHaveLength(2);
    expect(t.text('deactivate-missing')).toBe('還有 1 個班沒填結束日');
  });
});
