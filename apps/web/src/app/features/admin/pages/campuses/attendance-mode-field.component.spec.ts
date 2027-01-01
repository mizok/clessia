import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { CampusesService, type Campus, type CampusAttendanceMode } from '@core/campuses.service';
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

function setup(state: CampusAttendanceMode) {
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
  const radios = () => [...el.querySelectorAll<HTMLInputElement>('input[name="mode-from"]')];
  /** 表單上的兩個選項；選著的是哪個 */
  const mode = (value: string) => el.querySelector<HTMLInputElement>(`input[value="${value}"]`)!;
  const modeNow = () =>
    el.querySelector<HTMLInputElement>('input[name="campus-mode"]:checked')?.value;
  const choose = (value: string) => {
    mode(value).click();
    fixture.detectChanges();
  };
  const pick = (i: number) => {
    radios()[i]!.dispatchEvent(new Event('change'));
    fixture.detectChanges();
  };
  return {
    el,
    fixture,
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
    mode,
    modeNow,
    choose,
  };
}

describe('分校的點名方式（#3492、#3493）', () => {
  it('兩個附說明的選項、選著的是現況；已預約就寫哪天改成什麼，可以取消', () => {
    const a = setup(PER);
    expect(a.modeNow()).toBe('per_session');
    expect(a.mode('daily_checkin').closest('label')!.textContent).toContain(
      '學生到門口刷一次卡，當天的課就都算有來，老師不用一堂一堂點名。',
    );
    expect(a.mode('per_session').closest('label')!.textContent).toContain(
      '每堂課都要點名，由老師或行政來點。',
    );
    expect(a.part('mode-scheduled')).toBeUndefined();
    expect(a.buttons()).toEqual([]);

    TestBed.resetTestingModule();
    const b = setup({
      ...DAILY,
      locked: true,
      scheduled: { mode: 'per_session', from: '2027-01-01' },
    });
    expect(b.modeNow()).toBe('daily_checkin');
    expect(b.part('mode-scheduled')!.replace(/\s+/g, '')).toBe(
      '1/1起會改成隨堂點名。這個月已經有點名紀錄，所以要等1/1才會改。',
    );
    // 本月有紀錄：沒有「現在就改」可按
    expect(b.buttons()).toEqual(['取消預約']);
    expect(b.mode('per_session').disabled).toBe(true);
    b.mode('per_session').closest('label')!.click();
    expect(b.el.querySelector('dialog')!.hasAttribute('open')).toBe(false);
    b.press('取消預約');
    expect(b.cancelAttendanceModeChange).toHaveBeenCalledWith('cp-1', 'per_session');
    expect(b.changed).toHaveBeenCalledTimes(1);
    expect(b.attendanceMode).toHaveBeenCalledTimes(2);
  });

  it('點另一個只開視窗：還沒確認、按取消，選著的都是原本那個；成功重讀後才換', () => {
    const t = setup(DAILY);
    const dialog = t.el.querySelector('dialog')!;
    t.choose('daily_checkin');
    expect(dialog.hasAttribute('open')).toBe(false);

    t.choose('per_session');
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(t.modeNow()).toBe('daily_checkin');
    t.press('取消');
    expect(dialog.hasAttribute('open')).toBe(false);
    expect(t.modeNow()).toBe('daily_checkin');
    expect(t.changeAttendanceMode).not.toHaveBeenCalled();

    t.mode('per_session').closest('label')!.click(); // 點框裡的字也一樣
    t.fixture.detectChanges();
    expect(t.modeNow()).toBe('daily_checkin');
    t.attendanceMode.mockReturnValueOnce(of({ data: PER }));
    t.press('現在改成隨堂點名');
    expect(t.modeNow()).toBe('per_session');
  });

  it('改日到班：有人沒卡就預設下個月，寫幾位；選現在改寫今天幾堂與正在上的課', () => {
    const t = setup({ ...PER, withoutCard: 12, remainingToday: 3 });
    t.choose('daily_checkin');
    expect(t.radios().map((r) => r.checked)).toEqual([false, true]);
    expect(t.part('mode-effects')).toContain('還有 12 位學生沒有到班卡');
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
    t.choose('per_session');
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
    t.choose('per_session');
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
    expect(t.part('mode-scheduled')).toBe('1/1 起會改成日到班。'); // 能現在改就不寫原因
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
    t.choose('per_session');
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

  it('切換當下的刷卡沒補成：提醒看今天的名單', () => {
    const t = setup(PER);
    t.changeAttendanceMode.mockReturnValueOnce(of({ checkToday: true }));
    t.choose('daily_checkin');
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
    expect(t.modeNow()).toBeUndefined();
    expect(t.part('mode-failed')).toContain('沒有讀到點名方式');
    t.press('重試');
    expect(t.modeNow()).toBe('daily_checkin');
  });
});
