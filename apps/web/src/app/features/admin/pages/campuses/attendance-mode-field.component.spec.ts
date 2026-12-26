import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { MessageService } from 'primeng/api';
import { Subject, of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { AuthService } from '@core/auth.service';
import { CampusContextService } from '@core/campus-context.service';
import { CampusesService, type Campus, type CampusAttendanceMode } from '@core/campuses.service';
import { StudentsFilterStateService } from '../students/students-filter-state.service';
import { AttendanceModeFieldComponent } from './attendance-mode-field.component';

const CAMPUS = { id: 'cp-1', name: '中正', attendanceMode: 'daily_checkin' } as Campus;
const PER: CampusAttendanceMode = {
  mode: 'per_session',
  scheduled: null,
  locked: false,
  nextMonth: '2027-01-01',
  withoutCard: 0,
  remainingToday: 0,
};
const DAILY: CampusAttendanceMode = { ...PER, mode: 'daily_checkin' };

function setup(state: CampusAttendanceMode, canIssue = true) {
  const select = vi.fn();
  const navigateByUrl = vi.fn();
  const proto = HTMLDialogElement.prototype as any;
  proto.showModal = function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  proto.close = function (this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
  const attendanceMode = vi.fn((_id: string) => of({ data: state }) as any);
  const changeAttendanceMode = vi.fn(
    (_id: string, _input: unknown) => of({ checkToday: false }) as any,
  );
  const cancelAttendanceModeChange = vi.fn((_id: string, _mode: string) => of({}) as any);
  const add = vi.fn();
  TestBed.configureTestingModule({
    imports: [AttendanceModeFieldComponent],
    providers: [
      {
        provide: CampusesService,
        useValue: { attendanceMode, changeAttendanceMode, cancelAttendanceModeChange },
      },
      { provide: MessageService, useValue: { add } },
      { provide: AuthService, useValue: { hasPermission: () => canIssue } },
      { provide: CampusContextService, useValue: { select } },
      { provide: Router, useValue: { navigateByUrl } },
    ],
  });
  const fixture = TestBed.createComponent(AttendanceModeFieldComponent);
  fixture.componentRef.setInput('campus', CAMPUS);
  const changed = vi.fn();
  fixture.componentInstance.changed.subscribe(changed);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const buttons = () => [...el.querySelectorAll('button')].map((b) => b.textContent!.trim());
  const press = (label: string) => {
    [...el.querySelectorAll('button')].find((b) => b.textContent!.trim() === label)!.click();
    fixture.detectChanges();
  };
  const part = (name: string) => el.querySelector(`[data-part="${name}"]`)?.textContent?.trim();
  const radios = () => [...el.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
  const pick = (i: number) => {
    radios()[i]!.dispatchEvent(new Event('change'));
    fixture.detectChanges();
  };
  return {
    el,
    fixture,
    select,
    navigateByUrl,
    attendanceMode,
    changeAttendanceMode,
    cancelAttendanceModeChange,
    add,
    changed,
    buttons,
    press,
    part,
    radios,
    pick,
  };
}

describe('分校的點名方式（#3492、#3493）', () => {
  it('在刷卡或已約好要刷：寫還有幾位沒有卡，點了到那間分校的名單；發不了卡的分校不提', () => {
    const soon = { mode: 'daily_checkin' as const, from: '2027-01-01' };
    const line = (state: CampusAttendanceMode, canIssue = true) => {
      TestBed.resetTestingModule();
      const t = setup(state, canIssue);
      return { t, text: t.part('mode-cards')?.replace(/\s+/g, ' ') };
    };
    expect(line({ ...PER, withoutCard: 3 }).text).toBeUndefined();
    expect(line({ ...DAILY, withoutCard: 0 }).text).toBeUndefined();
    expect(line({ ...PER, withoutCard: 3, scheduled: soon }).text).toContain('還有 3 位');
    // 沒有發卡權限：看得到人數，沒有按鈕
    expect(line({ ...DAILY, withoutCard: 3 }, false).text).toBe('還有 3 位學生沒有到班卡。');

    const { t } = line({ ...DAILY, withoutCard: 3 });
    t.press('看名單');
    expect(t.select).toHaveBeenCalledWith('cp-1');
    expect(TestBed.inject(StudentsFilterStateService).openWithoutCard).toBe(true);
    expect(t.navigateByUrl).toHaveBeenCalledWith('/admin/students');
  });

  it('現況一行＋一顆「改成另一種」；已預約就寫哪天改成什麼，可以取消', () => {
    const a = setup(PER);
    expect(a.part('mode-now')).toBe('隨堂點名');
    expect(a.buttons()).toEqual(['改成日到班']);

    TestBed.resetTestingModule();
    const b = setup({
      ...DAILY,
      locked: true,
      scheduled: { mode: 'per_session', from: '2027-01-01' },
    });
    expect(b.part('mode-now')).toBe('日到班，1/1 起改成隨堂點名');
    // 本月有紀錄：沒有「現在就改」可按
    expect(b.buttons()).toEqual(['取消預約']);
    b.press('取消預約');
    expect(b.cancelAttendanceModeChange).toHaveBeenCalledWith('cp-1', 'per_session');
    expect(b.changed).toHaveBeenCalledTimes(1);
    expect(b.attendanceMode).toHaveBeenCalledTimes(2);
  });

  it('改日到班：有人沒卡就預設下個月，寫幾位；選現在改寫今天幾堂與正在上的課', () => {
    const t = setup({ ...PER, withoutCard: 12, remainingToday: 3 });
    t.press('改成日到班');
    expect(t.radios().map((r) => r.checked)).toEqual([false, true]);
    expect(t.part('mode-effects')).toContain('還有 12 位學生沒有到班卡，要先發卡');
    expect(t.part('mode-effects')).toContain('1/1 起刷卡');
    expect(t.part('mode-effects')).not.toContain('今天還有');
    t.pick(0);
    expect(t.part('mode-effects')).toContain('今天還有 3 堂課沒下課');
    expect(t.part('mode-effects')).toContain('正在上的課也算刷卡，沒刷的算缺席');
    t.pick(1);
    t.press('1/1 起改成日到班');
    expect(t.changeAttendanceMode).toHaveBeenCalledWith('cp-1', {
      mode: 'daily_checkin',
      from: '2027-01-01',
    });
    expect(t.changed).toHaveBeenCalledTimes(1);
  });

  it('改隨堂：預設現在；兩個時間都寫「以前缺席扣掉的堂數不變」', () => {
    const t = setup(DAILY);
    t.press('改成隨堂點名');
    expect(t.radios().map((r) => r.checked)).toEqual([true, false]);
    expect(t.part('mode-effects')).toContain('以前缺席扣掉的堂數不變');
    t.pick(1);
    expect(t.part('mode-effects')).toContain('以前缺席扣掉的堂數不變');
    expect(t.part('mode-effects')).toContain('1/1 起要逐堂點名，在那之前照常刷卡');
    t.pick(0);
    t.press('現在改成隨堂點名');
    expect(t.changeAttendanceMode).toHaveBeenCalledWith('cp-1', {
      mode: 'per_session',
      from: 'now',
    });
  });

  it('本月有紀錄：不能選現在、寫原因，預設下個月', () => {
    const t = setup({ ...DAILY, locked: true });
    t.press('改成隨堂點名');
    expect(t.radios().map((r) => [r.disabled, r.checked])).toEqual([
      [true, false],
      [false, true],
    ]);
    expect(t.part('mode-locked')).toBe('這個月已有出勤紀錄，只能從下個月開始');
  });

  it('已預約、本月沒有紀錄：可以提前現在就改，只剩這一個時間', () => {
    const t = setup({
      ...PER,
      withoutCard: 5,
      scheduled: { mode: 'daily_checkin', from: '2027-01-01' },
    });
    t.press('現在就改');
    expect(t.radios().map((r) => r.checked)).toEqual([true]);
    t.press('現在改成日到班');
    expect(t.changeAttendanceMode).toHaveBeenCalledWith('cp-1', {
      mode: 'daily_checkin',
      from: 'now',
    });
  });

  it('畫面過期（409）：關掉、重讀、寫原因；其他失敗留在視窗裡可以再按', () => {
    const t = setup(DAILY);
    const failed = (status: number, error?: string) =>
      t.changeAttendanceMode.mockReturnValueOnce(
        throwError(() => ({ status, error: error ? { error } : null })),
      );
    t.press('改成隨堂點名');
    failed(0);
    t.press('現在改成隨堂點名');
    expect(t.el.querySelector('dialog')!.hasAttribute('open')).toBe(true);
    expect(t.el.querySelector('dialog')!.textContent).toContain('沒有切換成功，請再試一次');
    failed(409, '點名方式或日期跟畫面上的不一樣了，請重新確認');
    t.press('現在改成隨堂點名');
    expect(t.attendanceMode).toHaveBeenCalledTimes(2);
    expect(t.el.querySelector('[role="alert"]')!.textContent).toContain('請重新確認');
    expect(t.changed).not.toHaveBeenCalled();
  });

  it.each([
    ['切換成功', of({ checkToday: false })],
    ['畫面過期（409）', throwError(() => ({ status: 409, error: { error: '請重新確認' } }))],
  ])('%s：視窗淡出中再按不會送第二次、也還不重讀；關完才放開', async (_name, reply) => {
    const t = setup(DAILY);
    const dialog = t.el.querySelector('dialog')!;
    let faded = () => {};
    const finished = new Promise<void>((resolve) => (faded = resolve));
    dialog.getAnimations = () => [{ finished, effect: null } as unknown as Animation];
    t.changeAttendanceMode.mockReturnValue(reply);
    t.press('改成隨堂點名');
    const submit = t.el.querySelector<HTMLButtonElement>('[data-part="mode-submit"]')!;
    submit.click();
    // 重讀回來就是反方向了
    t.attendanceMode.mockReturnValue(of({ data: PER }));
    t.fixture.detectChanges();
    submit.click();
    expect(dialog.open).toBe(true);
    expect(t.changeAttendanceMode).toHaveBeenCalledTimes(1);
    expect(t.attendanceMode).toHaveBeenCalledTimes(1);

    faded();
    await vi.waitFor(() => expect(dialog.open).toBe(false));
    t.fixture.detectChanges();
    expect(t.attendanceMode).toHaveBeenCalledTimes(2);
    t.press('改成日到班');
    expect(dialog.open).toBe(true);
  });

  it('送出中先按 X 關掉：回來後照樣重讀、按鈕放開', () => {
    const t = setup(DAILY);
    const reply = new Subject<{ checkToday: boolean }>();
    t.changeAttendanceMode.mockReturnValueOnce(reply);
    t.press('改成隨堂點名');
    t.press('現在改成隨堂點名');
    t.press('取消');
    reply.next({ checkToday: false });
    t.fixture.detectChanges();
    expect(t.attendanceMode).toHaveBeenCalledTimes(2);
    t.press('改成隨堂點名');
    expect(t.el.querySelector('dialog')!.open).toBe(true);
  });

  it('切換當下的刷卡沒補成：提醒看今天的名單', () => {
    const t = setup(PER);
    t.changeAttendanceMode.mockReturnValueOnce(of({ checkToday: true }));
    t.press('改成日到班');
    t.press('現在改成日到班');
    expect(t.add).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'warn',
        summary: expect.stringContaining('請看一下今天的名單'),
      }),
    );
  });

  it('讀不到：不猜現況，給重試', () => {
    const t = setup(DAILY);
    t.attendanceMode.mockReturnValueOnce(throwError(() => new Error('x')));
    t.fixture.componentRef.setInput('campus', { ...CAMPUS, id: 'cp-2' });
    t.fixture.detectChanges();
    expect(t.part('mode-now')).toBeUndefined();
    expect(t.part('mode-failed')).toContain('沒有讀到點名方式');
    t.press('重試');
    expect(t.part('mode-now')).toBe('日到班');
  });
});
