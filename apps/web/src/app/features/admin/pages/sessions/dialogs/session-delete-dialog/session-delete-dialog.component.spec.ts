import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError, type Observable } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { AuthService } from '@core/auth.service';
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
  fix: { rows: [], meals: [], manual: [] },
  notifies: true,
};
const ROW: SessionFixRow = {
  enrollmentId: 'e1',
  studentId: 'st1',
  studentName: '陳小華',
  invoiceId: 'i1',
  term: false,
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
    opts: { finance?: boolean; del?: () => Observable<unknown> } = {},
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
        {
          provide: AuthService,
          useValue: { hasPermission: (p: string) => p === 'manage_finance' && !!opts.finance },
        },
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
    expect(t.text('[data-testid="del-ask"]')).toBe('這堂本來就不該有嗎？該上卻沒上的，請用停課。');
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
      fix: { rows: [ROW], meals: [], manual: [] },
    });
    expect(t.items('[data-testid="del-notes"]')[1]).toBe(
      '家長已經收過停課通知；有少收或取消餐的，會再通知家長金額。',
    );
  });

  it('有人要少收（有財務權限）：列「1,333 → 1,125，少收 208」、只能〔改〕多；改過的送出前再確認一次', () => {
    const t = setup({ fix: { rows: [ROW], meals: [], manual: [] } }, { finance: true });
    expect(t.text('[data-testid="del-fix-row"]')).toBe('學費 1,333 → 1,125，這個月少收 208 元');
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
      '學費 1,333 → 1,033，這個月少收 300 元',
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
    const t = setup({ fix: { rows: [ROW], meals: [], manual: [] } }, { finance: true });
    t.submit()!.click();
    expect(t.deleteSession).toHaveBeenCalledWith('s1', {
      rows: [{ enrollmentId: 'e1', amount: 208, expected: { total: 1333, netPaid: 1333 } }],
      meals: [],
    });
    TestBed.resetTestingModule();
    const u = setup(
      { fix: { rows: [{ ...ROW, left: 208 }], meals: [], manual: [] } },
      { finance: true },
    );
    expect(u.el.querySelector('[data-testid="del-fix-edit"]')).toBeNull();
  });

  it('那期有系統算不出來的帳單：寫出是哪幾位、請自己看，不擋刪除', () => {
    const t = setup({
      fix: {
        rows: [],
        meals: [],
        manual: [
          { studentId: 'st1', name: '陳小華' },
          { studentId: 'st4', name: '林小美' },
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
      ['/admin/students/st4', '_blank'],
    ]);
    expect(t.text('[data-testid="del-manual"]')).toBe(
      '陳小華、林小美的帳單是手動開的，系統算不出來，請自己看。',
    );
    expect(t.submit()!.disabled).toBe(false);
  });

  it('期繳寫「這期」', () => {
    const t = setup(
      { fix: { rows: [{ ...ROW, term: true }], meals: [], manual: [] } },
      { finance: true },
    );
    expect(t.text('[data-testid="del-fix-row"]')).toContain('這期少收 208 元');
  });

  it('有人要少收、沒有財務權限：伺服器只回名字，畫面只列名字（不能改），寫請有財務權限的人來刪，沒有刪除鈕', () => {
    const { enrollmentId, studentId, studentName, invoiceId, term } = ROW;
    const t = setup({
      fix: {
        rows: [{ enrollmentId, studentId, studentName, invoiceId, term }],
        meals: [],
        manual: [],
      },
    });
    expect(t.text('[data-testid="del-student"]')).toContain('陳小華');
    expect(t.text('[data-testid="del-fix-row"]')).toBe('學費少收（金額要有財務管理權限才看得到）');
    expect(t.text('[data-testid="del-finance"]')).toBe('請有財務管理權限的人來刪。');
    expect(t.el.querySelector('[data-testid="del-fix-edit"]')).toBeNull();
    expect(t.submit()).toBeNull();
  });

  it('沒有財務權限又有人要少收（刪不了）：便當只寫「那天有訂便當」，不放按鈕（討論席 12-31）', () => {
    const { enrollmentId, studentId, studentName, invoiceId, term } = ROW;
    const t = setup({
      fix: {
        rows: [{ enrollmentId, studentId, studentName, invoiceId, term }],
        meals: [
          { ...MEAL, price: undefined },
          { ...MEAL, studentId: 'st3', name: '林小美', invoiced: false, price: undefined },
        ],
        manual: [],
      },
    });
    expect(t.el.querySelector('[data-choice]')).toBeNull();
    expect(t.text('[data-meal="st2"]')).toBe('那天有訂便當（已開帳）');
    expect(t.text('[data-meal="st3"]')).toBe('那天有訂便當');
    expect(t.el.querySelector('[data-testid="del-missing"]')).toBeNull();
    expect(t.submit()).toBeNull();
  });

  it('餐：沒選完不能送；已開帳的沒財務權限只能保留；選了取消就是「刪除並更正」', () => {
    const t = setup({
      fix: {
        rows: [],
        // 沒有財務權限：伺服器不回餐費
        meals: [
          { ...MEAL, price: undefined },
          { ...MEAL, studentId: 'st3', name: '林小美', invoiced: false, price: undefined },
        ],
        manual: [],
      },
    });
    expect(t.text('[data-student="st2"] [data-testid="del-student"]')).toContain('張家豪');
    expect(t.text('[data-meal="st2"]')).toContain('那天的便當（已開帳）');
    expect(t.radio('st2', 'cancel').textContent!.trim()).toBe('取消這份餐');
    expect(t.radio('st2', 'cancel').disabled).toBe(true);
    expect(t.text('[data-meal="st2"]')).toContain('已開帳的餐要有財務管理權限才能從「餐費」取消');
    expect(t.radio('st3', 'cancel').disabled).toBe(false);
    expect(t.submit()!.disabled).toBe(true);
    // 按不下去時寫還差什麼（擁有者 12-31）
    expect(t.text('[data-testid="del-missing"]')).toBe('還有 2 份餐沒選');

    t.radio('st2', 'keep').click();
    t.fixture.detectChanges();
    expect(t.radio('st2', 'keep').getAttribute('aria-pressed')).toBe('true');
    expect(t.radio('st2', 'cancel').getAttribute('aria-pressed')).toBe('false');
    expect(t.submit()!.disabled).toBe(true);
    expect(t.text('[data-testid="del-missing"]')).toBe('還有 1 份餐沒選');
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
    const t = setup(
      { fix: { rows: [ROW], meals: [{ ...MEAL, studentId: 'st1', name: '陳小華' }], manual: [] } },
      { finance: true },
    );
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
    const t = setup(
      {
        fix: {
          rows: [ROW, { ...ROW, enrollmentId: 'e9' }],
          meals: [{ ...MEAL, studentId: 'st1', name: '陳小華' }],
          manual: [],
        },
      },
      { finance: true },
    );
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
      { fix: { rows: [ROW], meals: [], manual: [] } },
      {
        finance: true,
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
