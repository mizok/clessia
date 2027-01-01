import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError, type Observable } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import {
  SessionsService,
  type Session,
  type SessionDeleteCheck,
  type SessionFixMeal,
  type SessionFixRow,
} from '@core/sessions.service';
import { SessionDeleteDialogComponent } from './session-delete-dialog.component';

const session = { id: 's1', className: '國二數學' } as Session;
const base: SessionDeleteCheck = {
  sessionId: 's1',
  className: '國二數學',
  sessionDate: '2027-03-11',
  startTime: '19:00',
  endTime: '21:00',
  cancelled: false,
  blocks: [],
  undecided: 0,
  fix: { rows: [], meals: [], manual: [], basis: 'sessions', billing: 'monthly' },
  notifies: true,
};
const ROW: SessionFixRow = {
  enrollmentId: 'e1',
  studentId: 'st1',
  studentName: '陳小華',
  invoiceId: 'i1',
  term: false,
  reason: { kind: 'joined' },
  before: 1333,
  after: 1125,
  suggested: 208,
  left: 1333,
  expected: { total: 1333, netPaid: 1333 },
};
const MEAL: SessionFixMeal = {
  studentId: 'st2',
  name: '張家豪',
  invoiced: true,
  price: 80,
  invoiceId: 'i2',
};

describe('SessionDeleteDialogComponent（#3481）', () => {
  function setup(
    check: Partial<SessionDeleteCheck> = {},
    opts: { del?: () => Observable<unknown> } = {},
  ) {
    const close = vi.fn();
    const deleteSession = vi.fn(opts.del ?? (() => of({ success: true })));
    const deleteCheck = vi.fn(() => of({ ...base, ...check }));
    TestBed.configureTestingModule({
      imports: [SessionDeleteDialogComponent],
      providers: [
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: DynamicDialogConfig, useValue: { data: { session } } },
        { provide: SessionsService, useValue: { deleteCheck, deleteSession } },
      ],
    });
    const fixture = TestBed.createComponent(SessionDeleteDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const text = (sel: string) => el.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim();
    const items = (sel: string) =>
      [...el.querySelectorAll(`${sel} li`)].map((li) =>
        li.textContent!.replace(/\s+/g, ' ').trim(),
      );
    const submit = () => el.querySelector<HTMLButtonElement>('[data-testid="del-submit"]');
    const radio = (studentId: string, value: 'cancel' | 'keep') =>
      el.querySelector<HTMLButtonElement>(`[data-meal="${studentId}"] [data-choice="${value}"]`)!;
    return { fixture, el, text, items, submit, radio, close, deleteSession, deleteCheck };
  }

  it('能刪、沒有要更正的：先問是不是本來就不該有、寫會通知；按「刪除這堂」送空的決定', () => {
    const t = setup();
    expect(t.text('[data-testid="del-lead"]')).toBe('國二數學 3/11 19:00–21:00');
    // 四句字（擁有者 12-31 定案）
    expect(t.text('[data-testid="del-ask"]')).toBe(
      '這堂課如果是排錯了，可以在這裡刪除。 如果是原本要上，後來沒辦法照常上課，請改用「停課」。',
    );
    expect(t.items('[data-testid="del-notes"]')).toEqual([
      '這堂會從課表拿掉，像沒排過一樣。',
      '會通知那天在班上的家長和學生：課表更正。',
      '要加回來，到這個班的「產生課堂」勾那一天。',
    ]);
    expect(t.submit()!.textContent!.trim()).toBe('刪除這堂');
    t.submit()!.click();
    expect(t.deleteSession).toHaveBeenCalledWith('s1', { rows: [], meals: [] });
    expect(t.close).toHaveBeenCalledWith({ result: 'refresh', session });
  });

  it('已停課的：寫不會再通知', () => {
    const t = setup({ cancelled: true, notifies: false });
    expect(t.text('[data-testid="del-lead"]')).toContain('（已停課）');
    expect(t.items('[data-testid="del-notes"]')[1]).toBe('家長已經收過停課通知，不會再通知。');
  });

  it('已停課但有人要少收：寫會再通知家長金額（反方席 8226674054）', () => {
    const t = setup({
      cancelled: true,
      notifies: false,
      fix: { ...base.fix, rows: [ROW], meals: [], manual: [] },
    });
    expect(t.items('[data-testid="del-notes"]')[1]).toBe(
      '家長已經收過停課通知；有少收或取消餐的，會再通知家長金額。',
    );
  });

  it('有人要少收：列「1,333 → 1,125，少收 208」、只能〔改〕多；改過的送出前再確認一次', () => {
    const t = setup({ fix: { ...base.fix, rows: [ROW], meals: [], manual: [] } });
    expect(t.text('[data-testid="del-fix-row"]')).toBe(
      '陳小華是 3 月中途加入的，所以 3 月的學費照堂數算，這堂課也算進去了。 課刪掉後，我們會幫您少收 208 元，從 1,333 元變成 1,125 元。',
    );
    // 名字連到學生檔案、開新分頁（擁有者 12-31）
    const name = t.el.querySelector<HTMLAnchorElement>('[data-testid="del-student"]')!;
    expect(name.getAttribute('href')).toBe('/admin/students/st1');
    expect(name.target).toBe('_blank');
    expect(name.rel).toBe('noopener');
    expect(t.text('[data-testid="del-fix-edit"]')).toBe('改金額');
    expect(t.items('[data-testid="del-notes"]')[1]).toBe(
      '會通知那天在班上的家長和學生：課表更正。有少收的，那天不在班上也會通知家長金額。',
    );
    // 說明整塊只寫一次（擁有者 12-31）
    expect(t.items('[data-testid="del-notes"]').slice(2)).toEqual([
      '要加回來，到這個班的「產生課堂」勾那一天。',
      '少收的學費之後不能收回（加回這堂也不會）；已繳的會列進待退清單，由財務退給家長。',
    ]);
    expect(t.text('[data-testid="del-fix"]')).not.toContain('不能收回');
    expect(t.el.querySelector('[data-testid="del-notes"] strong')!.textContent).toBe('產生課堂');
    expect(t.submit()!.textContent!.trim()).toBe('刪除並更正');

    t.el.querySelector<HTMLButtonElement>('[data-testid="del-fix-edit"]')!.click();
    t.fixture.detectChanges();
    const input = t.el.querySelector<HTMLInputElement>('[data-testid="del-fix"] input')!;
    input.value = '207';
    input.dispatchEvent(new Event('input'));
    t.fixture.detectChanges();
    expect(t.text('[data-testid="del-fix"] [role="alert"]')).toBe(
      '只能改多：要在 208 到 1,333 元之間',
    );
    expect(t.submit()!.disabled).toBe(true);
    input.value = '300';
    input.dispatchEvent(new Event('input'));
    t.fixture.detectChanges();
    t.submit()!.click();
    t.fixture.detectChanges();
    expect(t.deleteSession).not.toHaveBeenCalled();
    expect(t.text('[data-testid="del-fix-row"]')).toContain(
      '我們會幫您少收 300 元，從 1,333 元變成 1,033 元。',
    );
    expect(t.text('[data-testid="del-confirm"]')).toBe(
      '陳小華：系統算 208 元，改成 300 元。 送出後不能收回，確定嗎？',
    );
    expect(t.submit()!.textContent!.trim()).toBe('確定，刪除並更正');
    t.submit()!.click();
    expect(t.deleteSession).toHaveBeenCalledWith('s1', {
      rows: [{ enrollmentId: 'e1', amount: 300, expected: { total: 1333, netPaid: 1333 } }],
      meals: [],
    });
  });

  it('沒改金額直接送，不再問；系統算的已經是剩的學費就不能改', () => {
    const t = setup({ fix: { ...base.fix, rows: [ROW], meals: [], manual: [] } });
    t.submit()!.click();
    expect(t.deleteSession).toHaveBeenCalledWith('s1', {
      rows: [{ enrollmentId: 'e1', amount: 208, expected: { total: 1333, netPaid: 1333 } }],
      meals: [],
    });
    TestBed.resetTestingModule();
    const u = setup({ fix: { ...base.fix, rows: [{ ...ROW, left: 208 }], meals: [], manual: [] } });
    expect(u.el.querySelector('[data-testid="del-fix-edit"]')).toBeNull();
  });

  it('那期有系統算不出來的帳單：寫出是哪幾位、請自己看，不擋刪除', () => {
    const t = setup({
      fix: {
        ...base.fix,
        rows: [],
        meals: [],
        manual: [
          { studentId: 'st1', name: '陳小華', invoiceId: 'i1' },
          { studentId: 'st4', name: '林小美', invoiceId: 'i4' },
        ],
      },
    });
    // 名字也連學生檔案（擁有者 12-31：視窗裡每一個學生名字）
    expect(
      [...t.el.querySelectorAll<HTMLAnchorElement>('[data-testid="del-manual"] a')].map((a) => [
        a.getAttribute('href'),
        a.target,
      ]),
    ).toEqual([
      ['/admin/students/st1', '_blank'],
      ['/admin/payments?invoice=i1', '_blank'],
      ['/admin/students/st4', '_blank'],
      ['/admin/payments?invoice=i4', '_blank'],
    ]);
    // 一位一格、四句字第 4 句（擁有者 12-31）；名字跟後面的字之間沒有空白
    expect(
      [...t.el.querySelectorAll('[data-testid="del-manual"] > li')].map((li) =>
        li.textContent!.replace(/\s+/g, ' ').trim(),
      ),
    ).toEqual([
      '陳小華的學費是人工填的，系統看不出有沒有算到這堂課。 麻煩您打開他的帳單看一下，需要少收的話，再幫他改就好。 看帳單',
      '林小美的學費是人工填的，系統看不出有沒有算到這堂課。 麻煩您打開他的帳單看一下，需要少收的話，再幫他改就好。 看帳單',
    ]);
    expect(t.submit()!.disabled).toBe(false);
  });

  it('期繳寫「這一期中途加入的」；〔為什麼？〕寫「整期」「這一期固定的學費」', () => {
    const t = setup({
      fix: {
        ...base.fix,
        rows: [{ ...ROW, term: true }],
        meals: [],
        manual: [],
        basis: 'sessions',
        billing: 'period',
      },
    });
    expect(t.text('[data-testid="del-fix-row"]')).toBe(
      '陳小華是這一期中途加入的，所以這一期的學費照堂數算，這堂課也算進去了。 課刪掉後，我們會幫您少收 208 元，從 1,333 元變成 1,125 元。',
    );
    expect(t.text('[data-testid="del-others"] summary')).toBe('其他同學的學費不用改。為什麼？');
    expect(t.text('[data-testid="del-why"]')).toBe(
      '整期都有上的同學，繳的是這一期固定的學費，少這一堂，金額也一樣。',
    );
  });

  // 擁有者 01-01 補的兩處說明（#3481 8259227618）：不能寫錯的情形各一則
  it('「其他同學的學費不用改」一直看得到、〔為什麼？〕點了才展開（原生 details，不是 tooltip）', () => {
    const t = setup({ fix: { ...base.fix, rows: [ROW] } });
    const details = t.el.querySelector<HTMLDetailsElement>('[data-testid="del-others"]')!;
    expect(details.tagName).toBe('DETAILS');
    expect(details.open).toBe(false);
    expect(t.text('[data-testid="del-others"] summary')).toBe('其他同學的學費不用改。為什麼？');
    expect(t.text('[data-testid="del-why"]')).toBe(
      '整個月都有上的同學，繳的是固定的月費，少這一堂，金額也一樣。',
    );
  });

  it('開帳時上滿、之後才要少收的：第一句用原本那句，不寫「沒有上滿」', () => {
    const t = setup({ fix: { ...base.fix, rows: [{ ...ROW, reason: null }] } });
    expect(t.text('[data-testid="del-fix-row"]')).toBe(
      '陳小華 3 月的學費，已經把這堂課算進去了。 課刪掉後，我們會幫您少收 208 元，從 1,333 元變成 1,125 元。',
    );
  });

  it('開帳時已排好上到哪天：寫「只上到 3/25」；其他原因（停權等）寫「學費是照堂數算的」（擁有者 01-01）', () => {
    const t = setup({
      fix: { ...base.fix, rows: [{ ...ROW, reason: { kind: 'leaving', until: '2027-03-25' } }] },
    });
    expect(t.text('[data-testid="del-fix-row"]')).toContain(
      '陳小華只上到 3/25，所以 3 月的學費照堂數算，這堂課也算進去了。',
    );
    TestBed.resetTestingModule();
    const u = setup({
      fix: { ...base.fix, rows: [{ ...ROW, term: true, reason: { kind: 'other' } }] },
    });
    expect(u.text('[data-testid="del-fix-row"]')).toContain(
      '陳小華這一期的學費是照堂數算的，這堂課也算進去了。',
    );
  });

  it('有人工填的：也寫「其他同學的學費不用改。」，而且排在那些格子後面', () => {
    const t = setup({
      fix: {
        ...base.fix,
        rows: [ROW],
        manual: [{ studentId: 'st9', name: '王大明', invoiceId: 'i9' }],
      },
    });
    expect(t.text('[data-testid="del-others"] summary')).toBe('其他同學的學費不用改。為什麼？');
    const manual = t.el.querySelector('[data-testid="del-manual"]')!;
    const others = t.el.querySelector('[data-testid="del-others"]')!;
    expect(manual.compareDocumentPosition(others) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('沒有人要少收（只有便當、或名單是空的）也寫；沒有人工填的寫「大家的學費都不用改。」', () => {
    const meal = setup({ fix: { ...base.fix, meals: [MEAL] } });
    expect(meal.text('[data-testid="del-others"] summary')).toBe('大家的學費都不用改。為什麼？');
    // ④ 大家都不用改時，便當那格不再加「學費不用改」
    expect(meal.el.querySelector('[data-testid="del-meal-only"]')).toBeNull();
    TestBed.resetTestingModule();
    const empty = setup();
    expect(empty.text('[data-testid="del-others"] summary')).toBe('大家的學費都不用改。為什麼？');
    TestBed.resetTestingModule();
    const onlyManual = setup({
      fix: { ...base.fix, manual: [{ studentId: 'st9', name: '王大明', invoiceId: 'i9' }] },
    });
    expect(onlyManual.text('[data-testid="del-others"] summary')).toBe(
      '其他同學的學費不用改。為什麼？',
    );
  });

  it('月繳、期繳混在同一班：〔為什麼？〕寫不分月期的那句（討論席 01-01）', () => {
    const t = setup({ fix: { ...base.fix, rows: [ROW], billing: 'mixed' } });
    expect(t.text('[data-testid="del-why"]')).toBe(
      '從頭到尾都有上的同學，繳的是固定的學費，少這一堂，金額也一樣。',
    );
  });

  it('①② 只有便當、班上有別人要少收或人工填：第一行寫「學費不用改，只要選便當。」；自己要少收的不寫（討論席 01-01）', () => {
    const t = setup({
      fix: {
        ...base.fix,
        rows: [ROW],
        meals: [{ ...MEAL, studentId: 'st1', name: '陳小華' }, MEAL],
      },
    });
    expect(t.text('[data-student="st2"] [data-testid="del-meal-only"]')).toBe(
      '學費不用改，只要選便當。',
    );
    // ② 便當＋自己要少收的那格不寫
    expect(t.el.querySelector('[data-student="st1"] [data-testid="del-meal-only"]')).toBeNull();
    // ① 班上沒人要少收、但有別人是人工填的：也寫
    TestBed.resetTestingModule();
    const u = setup({
      fix: {
        ...base.fix,
        meals: [MEAL],
        manual: [{ studentId: 'st9', name: '王大明', invoiceId: 'i9' }],
      },
    });
    expect(u.text('[data-student="st2"] [data-testid="del-meal-only"]')).toBe(
      '學費不用改，只要選便當。',
    );
  });

  it('③ 只有便當、但他的學費是人工填的：不寫「學費不用改」', () => {
    const t = setup({
      fix: {
        ...base.fix,
        meals: [MEAL],
        manual: [{ studentId: 'st2', name: '張家豪', invoiceId: 'i2' }],
      },
    });
    expect(t.el.querySelector('[data-student="st2"]')).not.toBeNull();
    expect(t.el.querySelector('[data-testid="del-meal-only"]')).toBeNull();
  });

  it('機構照天數折算：展開寫「照天數算的，不看堂數」，名單那句寫「大家的學費都不用改。」', () => {
    // 照天數的機構優先寫天數那句（這班就算混著也一樣）
    const t = setup({ fix: { ...base.fix, basis: 'days', billing: 'mixed' } });
    expect(t.text('[data-testid="del-others"] summary')).toBe('大家的學費都不用改。為什麼？');
    expect(t.text('[data-testid="del-why"]')).toBe(
      '學費是照天數算的，不看堂數，少這一堂，金額也一樣。',
    );
  });

  it('餐：沒選完不能送；已開帳的也能取消；選了取消就是「刪除並更正」', () => {
    const t = setup({
      fix: {
        ...base.fix,
        rows: [],
        meals: [MEAL, { ...MEAL, studentId: 'st3', name: '林小美', invoiced: false }],
        manual: [],
      },
    });
    expect(t.text('[data-student="st2"] [data-testid="del-student"]')).toContain('張家豪');
    expect(t.text('[data-meal="st2"]')).toContain('那天的便當（已開帳 80 元）');
    expect(t.text('[data-meal="st3"]')).toContain('那天的便當');
    expect(t.text('[data-meal="st3"]')).not.toContain('已開帳');
    expect(t.radio('st2', 'cancel').textContent!.trim()).toBe('取消這份餐');
    expect(t.radio('st2', 'cancel').disabled).toBe(false);
    expect(t.submit()!.disabled).toBe(true);
    // 按不下去時寫還差什麼（擁有者 12-31）
    // 便當說明只寫一次、放在最上面（擁有者 12-31）
    expect(t.text('[data-testid="del-meal-intro"]')).toBe(
      '那天有 2 位同學訂了便當。課不上了，便當還要留著嗎？請幫每一位選一下。',
    );
    expect(t.el.querySelectorAll('[data-testid="del-meal-intro"]')).toHaveLength(1);
    expect(t.text('[data-testid="del-missing"]')).toBe('還有 2 位的便當沒有選');

    t.radio('st2', 'keep').click();
    t.fixture.detectChanges();
    expect(t.radio('st2', 'keep').getAttribute('aria-pressed')).toBe('true');
    expect(t.radio('st2', 'cancel').getAttribute('aria-pressed')).toBe('false');
    expect(t.submit()!.disabled).toBe(true);
    expect(t.text('[data-testid="del-missing"]')).toBe('還有 1 位的便當沒有選');
    t.radio('st3', 'cancel').click();
    t.fixture.detectChanges();
    expect(t.el.querySelector('[data-testid="del-missing"]')).toBeNull();
    expect(t.submit()!.textContent!.trim()).toBe('刪除並更正');
    t.submit()!.click();
    expect(t.deleteSession).toHaveBeenCalledWith('s1', {
      rows: [],
      meals: [
        { studentId: 'st2', cancel: false },
        { studentId: 'st3', cancel: true },
      ],
    });
  });

  it('同一位學生學費和便當都有：放同一格；金額改錯時按不下去的旁邊寫還差什麼（擁有者 12-31）', () => {
    const t = setup({
      fix: {
        ...base.fix,
        rows: [ROW],
        meals: [{ ...MEAL, studentId: 'st1', name: '陳小華' }],
        manual: [],
      },
    });
    const cards = t.el.querySelectorAll('[data-student]');
    expect(cards).toHaveLength(1);
    expect(cards[0]!.querySelector('[data-testid="del-fix-row"]')).not.toBeNull();
    expect(cards[0]!.querySelector('[data-meal="st1"]')).not.toBeNull();
    t.radio('st1', 'keep').click();
    t.el.querySelector<HTMLButtonElement>('[data-testid="del-fix-edit"]')!.click();
    t.fixture.detectChanges();
    const input = t.el.querySelector<HTMLInputElement>('[data-testid="del-fix"] input')!;
    input.value = '9999';
    input.dispatchEvent(new Event('input'));
    t.fixture.detectChanges();
    expect(t.submit()!.disabled).toBe(true);
    expect(t.text('[data-testid="del-missing"]')).toBe('1 位的少收金額不在範圍內');
  });

  it('同一位有兩筆要少收（退班後又報回來）：兩格學費，便當只掛第一格', () => {
    const t = setup({
      fix: {
        ...base.fix,
        rows: [ROW, { ...ROW, enrollmentId: 'e9' }],
        meals: [{ ...MEAL, studentId: 'st1', name: '陳小華' }],
        manual: [],
      },
    });
    expect(t.el.querySelectorAll('[data-student="st1"]')).toHaveLength(2);
    expect(t.el.querySelectorAll('[data-meal="st1"]')).toHaveLength(1);
    expect(
      t.el.querySelectorAll('[data-student="st1"]')[0]!.querySelector('[data-meal]'),
    ).not.toBeNull();
  });

  it('不能刪：列原因、請改用停課，沒有刪除鈕；只因為停課名單還沒決定的不叫人改用停課', () => {
    const t = setup({ blocks: ['taken', 'leave'] });
    expect(t.items('[data-testid="del-blocked"]')).toEqual(['已經點過名', '有人請假']);
    expect(t.text('[data-testid="del-blocked"]')).toContain('請改用「停課」');
    expect(t.submit()).toBeNull();

    TestBed.resetTestingModule();
    const u = setup({ cancelled: true, notifies: false, blocks: ['undecided'], undecided: 2 });
    expect(u.items('[data-testid="del-blocked"]')).toEqual([
      '停課名單上還有 2 位沒決定退不退，請先到停課名單決定',
    ]);
    expect(u.text('[data-testid="del-blocked"]')).not.toContain('請改用「停課」');
  });

  it('送出時才被擋（剛好有人點名）：改列原因，不關窗', () => {
    const t = setup(
      {},
      {
        del: () =>
          throwError(
            () =>
              new HttpErrorResponse({
                status: 409,
                error: {
                  error: '這堂不能刪，請改用停課',
                  code: 'DELETE_BLOCKED',
                  blocks: ['taken'],
                },
              }),
          ),
      },
    );
    t.submit()!.click();
    t.fixture.detectChanges();
    expect(t.items('[data-testid="del-blocked"]')).toEqual(['已經點過名']);
    expect(t.close).not.toHaveBeenCalled();
  });

  it('視窗開著時有人收款（FIX_STALE）：寫剛被改過、重新載入', () => {
    const t = setup(
      { fix: { ...base.fix, rows: [ROW], meals: [], manual: [] } },
      {
        del: () =>
          throwError(
            () =>
              new HttpErrorResponse({
                status: 409,
                error: { error: '名單或帳單剛被改過，請重新看一次', code: 'FIX_STALE' },
              }),
          ),
      },
    );
    t.submit()!.click();
    t.fixture.detectChanges();
    expect(t.text('[role="alert"]')).toBe('名單或帳單剛被改過，已經重新載入，請再看一次。');
    expect(t.deleteCheck).toHaveBeenCalledTimes(2);
    expect(t.close).not.toHaveBeenCalled();
  });
});
