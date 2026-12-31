import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef, type DialogService } from 'primeng/dynamicdialog';
import { firstValueFrom, of, Subject, throwError, type Observable } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { ClassesService, type ClassReopenPreview } from '@core/classes.service';
import { SystemClockService } from '@core/system-clock.service';
import {
  ClassReopenDialogComponent,
  type ClassReopenDialogData,
} from './class-reopen-dialog.component';
import { openClassReopen } from './open-class-reopen';

type Student = ClassReopenPreview['students'][number];
type Lesson = ClassReopenPreview['sessions'][number];

const kid = (name: string, o: Partial<Student> = {}): Student => ({
  enrollmentId: `e-${name}`,
  name,
  status: 'active',
  selectable: true,
  selected: true,
  note: null,
  until: '2027-02-28',
  waived: null,
  packLeft: null,
  ...o,
});
const lesson = (date: string, o: Partial<Lesson> = {}): Lesson => ({
  sessionId: `s-${date}`,
  date,
  startTime: '18:00',
  endTime: '20:00',
  unscheduled: false,
  blocked: null,
  teacherGone: false,
  listed: false,
  ...o,
});
const preview = (o: Partial<ClassReopenPreview> = {}): ClassReopenPreview => ({
  className: '國三英文 A 班',
  stage: 'running',
  fromDate: '2027-01-30',
  endDate: '2027-02-28',
  maxStudents: 20,
  students: [kid('小明'), kid('小華')],
  sessions: [],
  cancelledRequests: [],
  cancelledMeals: [],
  ...o,
});

/** 恢復開班、延長、改結束日（#3469 第 3 張） */
describe('ClassReopenDialogComponent', () => {
  function setup(
    p: ClassReopenPreview,
    data: Partial<ClassReopenDialogData> = { endDate: '2027-02-28' },
    today = '2027-01-20',
  ) {
    const close = vi.fn();
    const add = vi.fn();
    const reopen = vi.fn((): Observable<unknown> => of({ data: p }));
    const reopenPreview = vi.fn((_id: string, endDate: string | null): Observable<unknown> =>
      of({ data: { ...p, endDate } }),
    );
    TestBed.configureTestingModule({
      imports: [ClassReopenDialogComponent],
      providers: [
        { provide: DynamicDialogRef, useValue: { close } },
        {
          provide: DynamicDialogConfig,
          useValue: { data: { classId: 'k1', preview: p, canGenerate: false, ...data } },
        },
        { provide: ClassesService, useValue: { reopen, reopenPreview } },
        { provide: SystemClockService, useValue: { todayTaipei: () => today } },
        { provide: MessageService, useValue: { add } },
      ],
    });
    const fixture = TestBed.createComponent(ClassReopenDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const flat = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    const box = (label: string) =>
      [...el.querySelectorAll('label')]
        .find((l) => flat(l).includes(label))!
        .querySelector('input') as HTMLInputElement;
    return {
      el,
      close,
      add,
      reopen,
      reopenPreview,
      box,
      text: () => flat(el),
      part: (id: string) => flat(el.querySelector(`[data-testid="${id}"]`)),
      click: (label: string) => {
        box(label).click();
        fixture.detectChanges();
      },
      press: (label: string) => {
        [...el.querySelectorAll('button')].find((b) => flat(b) === label)!.click();
        fixture.detectChanges();
      },
      setDate: (value: string) => {
        const input = el.querySelector('#reopen-end') as HTMLInputElement;
        input.value = value;
        input.dispatchEvent(new Event('change'));
        fixture.detectChanges();
      },
      detect: () => fixture.detectChanges(),
      submit: () => {
        el.querySelector('form')!.dispatchEvent(new Event('submit'));
        fixture.detectChanges();
      },
    };
  }

  it.each([
    ['running', '延長「國三英文 A 班」', '勾選繼續上的學生', '延長'],
    ['upcoming', '改「國三英文 A 班」的結束日', '勾選上到新結束日的學生', '改結束日'],
    ['ended', '恢復開班「國三英文 A 班」', '勾選要回來的學生', '恢復開班，帶回 2 位'],
  ] as const)('%s：標題、名單、按鈕各寫各的', (stage, title, pick, button) => {
    const d = setup(preview({ stage }));
    expect(d.text()).toContain(title);
    expect(d.part('reopen-students')).toContain(pick);
    expect(d.part('reopen-submit')).toBe(button);
    if (stage === 'upcoming') expect(d.text()).not.toMatch(/繼續上的|恢復上課/);
  });

  it('照後端先勾好的送；取消勾選的不送；日期已選好就不問', () => {
    const d = setup(preview());
    expect(d.el.querySelector('#reopen-end')).toBeNull();
    d.click('小華');
    d.submit();
    expect(d.reopen).toHaveBeenCalledWith('k1', {
      endDate: '2027-02-28',
      enrollmentIds: ['e-小明'],
      sessionIds: [],
      notifyParents: true,
    });
  });

  it('不能勾的鎖住、寫原因、要重新報名；全部勾選不會勾到他', () => {
    const d = setup(
      preview({
        stage: 'ended',
        students: [
          kid('小明', { selected: false }),
          kid('小美', { selectable: false, selected: false, note: '學費已經退給他了。' }),
        ],
      }),
    );
    expect(d.box('小美').disabled).toBe(true);
    expect(d.part('reopen-students')).toContain('學費已經退給他了。');
    expect(d.part('reopen-students')).toContain('請幫他重新報名');
    expect(d.part('reopen-submit')).toBe('恢復開班，沒有學生回來');
    d.press('全部勾選');
    expect(d.part('reopen-submit')).toBe('恢復開班，帶回 1 位');
  });

  it('名字旁寫會上到哪天、停權、少收過、剩幾堂；只知道少收過的不寫金額', () => {
    const d = setup(
      preview({
        students: [
          kid('甲', { until: '2027-02-20' }),
          kid('乙', { status: 'suspended', waived: 1000 }),
          kid('丙', { waived: true, packLeft: 0 }),
        ],
      }),
    );
    expect(d.part('reopen-students')).toContain('他的報名只到 2/20（六），勾了也只上到那天。');
    expect(d.part('reopen-students')).toContain(
      '他現在停權中。勾了也不會解除停權。班結束時，我們少收了他 1,000 元。要補收的話，請到他的帳單處理。',
    );
    expect(d.part('reopen-students')).toContain(
      '班結束時，我們少收過他的學費。要補收的話，請財務到他的帳單處理。買的堂數用完了，繼續上要再買。',
    );
  });

  it('超過名額寫出來，不擋', () => {
    const d = setup(preview({ maxStudents: 1 }));
    expect(d.part('reopen-over')).toBe('這個班的名額是 1 位，照這樣勾會有 2 位。');
    d.submit();
    expect(d.reopen).toHaveBeenCalled();
  });

  it('取消過的課預設全勾、可以拿掉放假那天；撞課的不能勾、不送', () => {
    const d = setup(
      preview({
        sessions: [
          lesson('2027-02-01'),
          lesson('2027-02-08'),
          lesson('2027-02-15', { blocked: '老師那個時間有別的課' }),
        ],
      }),
    );
    expect(d.box('2/15').disabled).toBe(true);
    d.click('2/8');
    // 有排回課一定通知，不再問
    expect(d.part('reopen-notify')).toContain('我們會通知有勾的學生家長');
    d.submit();
    expect(d.reopen.mock.calls[0]).toEqual([
      'k1',
      expect.objectContaining({ sessionIds: ['s-2027-02-01'] }),
    ]);
    expect(d.close).toHaveBeenCalledWith({
      endDate: '2027-02-28',
      sessionIds: ['s-2027-02-01'],
      generate: false,
    });
  });

  describe('通知家長（R46）', () => {
    const sent = (d: ReturnType<typeof setup>) => {
      d.submit();
      return d.reopen.mock.calls[0];
    };

    it('只延日期：預設勾著，可以取消', () => {
      const d = setup(preview());
      expect(d.box('通知有勾的學生家長').checked).toBe(true);
      d.click('通知有勾的學生家長');
      expect(sent(d)).toEqual(['k1', expect.objectContaining({ notifyParents: false })]);
    });

    it('有課排回：只寫會通知、沒有勾可以取消；之前取消勾選也照送通知', () => {
      const d = setup(preview({ sessions: [lesson('2027-02-01')] }));
      d.click('2/1');
      d.click('通知有勾的學生家長');
      d.click('2/1');
      expect(d.part('reopen-notify')).toContain('我們會通知有勾的學生家長');
      expect(d.el.querySelector('[data-testid="reopen-notify"] input')).toBeNull();
      expect(sent(d)).toEqual([
        'k1',
        expect.objectContaining({ sessionIds: ['s-2027-02-01'], notifyParents: true }),
      ]);
    });

    it('沒有人繼續上、排回的課有補課名單：寫名單上的家長會收到，不給取消；不排回就不寫', () => {
      const d = setup(
        preview({ students: [], sessions: [lesson('2027-02-01', { listed: true })] }),
      );
      expect(d.part('reopen-notify')).toBe(
        '按下去之後，我們會通知補課名單上的學生家長，告訴他們恢復上課了。',
      );
      expect(d.el.querySelector('[data-testid="reopen-notify"] input')).toBeNull();
      d.click('2/1');
      expect(d.part('reopen-notify')).toBe('');
    });

    it('沒有人繼續上：不出現這格', () => {
      const d = setup(preview());
      d.click('小明');
      d.click('小華');
      expect(d.el.querySelector('[data-testid="reopen-notify"]')).toBeNull();
      expect(sent(d)).toEqual([
        'k1',
        expect.objectContaining({ enrollmentIds: [], notifyParents: false }),
      ]);
    });
  });

  it('餐與申請不會自動恢復：寫出來', () => {
    const d = setup(
      preview({
        cancelledRequests: ['小明', '小華'],
        cancelledMeals: [{ name: '小明', dates: ['2027-02-01'] }],
      }),
    );
    expect(d.part('reopen-redo')).toContain('小明2/1（一）');
    expect(d.part('reopen-redo')).toContain('小明、小華家長送的申請也取消了');
  });

  describe('視窗自己問結束日', () => {
    const cancelled = preview({
      stage: 'ended',
      endDate: null,
      students: [kid('小明', { selected: false }), kid('小華', { selected: false })],
      sessions: [lesson('2027-02-01')],
    });

    it('還沒選日期：不列課、不能送；選了照那天重讀，勾過的留著', () => {
      const d = setup(cancelled, {}, '2027-02-01');
      expect(d.part('reopen-sessions')).toBe('');
      d.submit();
      expect(d.reopen).not.toHaveBeenCalled();
      expect(d.part('reopen-error')).toContain('請先選新的結束日');
      const button = d.el.querySelector('[data-testid="reopen-submit"]') as HTMLButtonElement;
      expect([button.disabled, d.part('reopen-submit')]).toEqual([true, '恢復開班']);
      expect(d.el.querySelector('#reopen-need-date')?.textContent).toBe('請先選新的結束日');
      d.click('小明');
      d.setDate('2027-02-28');
      expect(d.reopenPreview).toHaveBeenCalledWith('k1', '2027-02-28');
      expect(button.disabled).toBe(false);
      expect(d.el.querySelector('#reopen-need-date')).toBeNull();
      expect(d.part('reopen-error')).toBe('');
      expect(d.part('reopen-sessions')).toContain('2/1');
      d.submit();
      expect(d.reopen).toHaveBeenCalledWith(
        'k1',
        expect.objectContaining({ endDate: '2027-02-28', enrollmentIds: ['e-小明'] }),
      );
    });

    it('不設結束日：送 null', () => {
      const d = setup(cancelled, {}, '2027-02-01');
      d.click('不設結束日');
      d.submit();
      expect(d.reopen).toHaveBeenCalledWith('k1', expect.objectContaining({ endDate: null }));
    });

    it('換日期讀不到：寫原因', () => {
      const d = setup(cancelled, {}, '2027-02-01');
      d.reopenPreview.mockReturnValue(throwError(() => ({ error: { error: '日期不行' } })));
      d.setDate('2027-01-01');
      expect(d.part('reopen-error')).toBe('日期不行');
    });

    it('換日期讀不到就按送出：不拿上一個日期的名單去送，重讀到了、再按一次才送', () => {
      const d = setup(cancelled, {}, '2027-02-01');
      d.setDate('2027-02-28');
      d.reopenPreview.mockReturnValueOnce(throwError(() => ({})));
      d.setDate('2027-03-31');
      d.submit();
      expect(d.reopen).not.toHaveBeenCalled();
      expect(d.reopenPreview.mock.calls.map((c) => c[1])).toEqual([
        '2027-02-28',
        '2027-03-31',
        '2027-03-31',
      ]);
      expect(d.part('reopen-error')).toContain('請確認後再按一次');
      d.submit();
      expect(d.reopen).toHaveBeenCalledWith(
        'k1',
        expect.objectContaining({ endDate: '2027-03-31' }),
      );
    });

    it('先填好最早那天；還在上的班不能選到現在的結束日以前', () => {
      const d = setup(preview(), { minDate: '2027-02-03' });
      const input = d.el.querySelector('#reopen-end') as HTMLInputElement;
      expect([input.value, input.min]).toEqual(['2027-02-03', '2027-02-03']);
      TestBed.resetTestingModule();
      const plain = setup(preview(), {});
      expect((plain.el.querySelector('#reopen-end') as HTMLInputElement).min).toBe('2027-01-31');
    });
  });

  it('送出時名單變了：重讀，請他再確認一次，不關', () => {
    const d = setup(preview());
    d.reopen.mockReturnValue(throwError(() => ({ error: { code: 'CLASS_CHANGED', error: 'x' } })));
    d.submit();
    expect(d.reopenPreview).toHaveBeenCalledWith('k1', '2027-02-28');
    expect(d.part('reopen-error')).toContain('下面已經更新，請再確認一次');
    expect(d.close).not.toHaveBeenCalled();
  });

  it('重讀還沒回來不寫「已經更新」；讀不到只寫原因，讀到了才寫', () => {
    const d = setup(preview());
    d.reopen.mockReturnValue(throwError(() => ({ error: { code: 'CLASS_CHANGED', error: 'x' } })));
    const failed$ = new Subject<unknown>();
    d.reopenPreview.mockReturnValueOnce(failed$);
    d.submit();
    expect(d.part('reopen-error')).toBe('');
    // 還沒讀回來就再按：不送、也不再讀一次
    d.submit();
    expect(d.reopen).toHaveBeenCalledTimes(1);
    expect(d.reopenPreview).toHaveBeenCalledTimes(1);
    failed$.error({ error: { error: '連不上' } });
    d.detect();
    expect(d.part('reopen-error')).toBe('連不上');
    const ok$ = new Subject<unknown>();
    d.reopenPreview.mockReturnValueOnce(ok$);
    d.submit();
    expect(d.part('reopen-error')).toBe('');
    ok$.next({ data: preview() });
    d.detect();
    expect(d.part('reopen-error')).toContain('下面已經更新');
  });

  it('其他失敗：寫原因，不關', () => {
    const d = setup(preview());
    d.reopen.mockReturnValue(throwError(() => ({ error: { error: '課程已停用' } })));
    d.submit();
    expect(d.part('reopen-error')).toBe('沒有處理：課程已停用');
    expect(d.close).not.toHaveBeenCalled();
  });

  describe('做完之後', () => {
    it('之後有月份一堂都沒排：留著講，按關閉或去排課才回；有排回的月份不提', () => {
      const p = preview({ endDate: '2027-04-30', sessions: [lesson('2027-02-01')] });
      const d = setup(p, { endDate: '2027-04-30', canGenerate: true });
      d.submit();
      expect(d.close).not.toHaveBeenCalled();
      expect(d.text()).toContain('已延長「國三英文 A 班」');
      expect(d.part('reopen-done')).toBe(
        '班已經延長了，不過 3 月、4 月的課還沒有排。排好之後，才能開 3 月、4 月的學費帳單。',
      );
      d.press('去排課');
      expect(d.close).toHaveBeenCalledWith({
        endDate: '2027-04-30',
        sessionIds: ['s-2027-02-01'],
        generate: true,
      });
    });

    it('過去的月份不提；不設結束日只提最近一個月；呼叫端沒給就沒有去排課', () => {
      const d = setup(preview({ stage: 'ended', endDate: null }), { endDate: null }, '2027-03-10');
      d.submit();
      expect(d.part('reopen-done')).toBe(
        '班已經恢復了，不過 3 月的課還沒有排。排好之後，才能開 3 月的學費帳單。',
      );
      expect(d.text()).not.toContain('去排課');
      d.press('關閉');
      expect(d.close).toHaveBeenCalledWith({ endDate: null, sessionIds: [], generate: false });
    });

    it('同一個月內延長：沒有要講的，直接關', () => {
      const d = setup(preview({ fromDate: '2027-01-15', endDate: '2027-01-31' }), {
        endDate: '2027-01-31',
      });
      d.submit();
      expect(d.close).toHaveBeenCalledTimes(1);
    });

    it('刷過卡沒補到出席：寫出來', () => {
      const d = setup(preview({ fromDate: '2027-01-15', endDate: '2027-01-31' }), {
        endDate: '2027-01-31',
      });
      d.reopen.mockReturnValue(of({ data: { ...preview(), attendanceBackfillFailed: 2 } }));
      d.submit();
      expect(d.part('reopen-done')).toBe('2 位出席回補失敗，請重刷或補點。');
    });
  });

  describe('openClassReopen', () => {
    const run = (result: unknown, options: Parameters<typeof openClassReopen>[2]) => {
      const open = vi.fn(() => ({ onClose: of(result) }));
      const reopenPreview = vi.fn(() => of({ data: preview() }));
      return {
        open,
        reopenPreview,
        value: firstValueFrom(
          openClassReopen(
            {
              dialogService: { open } as unknown as DialogService,
              classesService: { reopenPreview } as unknown as ClassesService,
            },
            'k1',
            options,
          ),
        ),
      };
    };

    it('取消回 null；做完回結束日與排回的課；按去排課才叫 onGenerate', async () => {
      expect(await run(undefined, {}).value).toBeNull();
      const onGenerate = vi.fn();
      const done = { endDate: '2027-02-28', sessionIds: ['s1'], generate: false };
      expect(await run(done, { onGenerate }).value).toEqual({
        endDate: '2027-02-28',
        sessionIds: ['s1'],
      });
      expect(onGenerate).not.toHaveBeenCalled();
      await run({ ...done, generate: true }, { onGenerate }).value;
      expect(onGenerate).toHaveBeenCalledWith('2027-02-28');
    });

    it('第一次預覽：清空照不設結束日讀；自己問的照最早那天讀', () => {
      expect(run(undefined, { endDate: null }).reopenPreview).toHaveBeenCalledWith('k1', null);
      expect(run(undefined, { minDate: '2027-02-03' }).reopenPreview).toHaveBeenCalledWith(
        'k1',
        '2027-02-03',
      );
    });
  });
});
