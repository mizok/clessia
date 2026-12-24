import { TestBed } from '@angular/core/testing';
import { NEVER } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { CampusContextService } from '@core/campus-context.service';
import { DailyCheckinsService } from '@core/daily-checkins.service';
import { SystemClockService } from '@core/system-clock.service';
import { CheckinPage } from './checkin.page';

describe('CheckinPage（/admin/checkin，#1127）', () => {
  it('掛跟機台同一個打卡站', async () => {
    await TestBed.configureTestingModule({
      imports: [CheckinPage],
      providers: [
        { provide: DailyCheckinsService, useValue: { checkIn: vi.fn() } },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-10-03' } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(CheckinPage);
    fixture.detectChanges();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('app-checkin-station'),
    ).not.toBeNull();
    // 色面沒有說明副行（#3078）
    expect(
      (fixture.nativeElement as HTMLElement)
        .querySelector('app-page-open h1 + p')!
        .textContent!.trim(),
    ).toBe('');
  });

  it('掃碼寫入帶頂欄目前分校（#3212）', async () => {
    const checkIn = vi.fn(() => NEVER);
    await TestBed.configureTestingModule({
      imports: [CheckinPage],
      providers: [
        { provide: DailyCheckinsService, useValue: { checkIn } },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-10-03' } },
        {
          provide: CampusContextService,
          useValue: { use: () => ({ id: () => 'campus-a' }) },
        },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(CheckinPage);
    fixture.detectChanges();
    // template-driven form 的控制項在 microtask 才接上
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const input = el.querySelector<HTMLInputElement>('[data-testid="checkin-code"]')!;
    input.value = 'CK1-0123456789ABCDEF';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    expect(checkIn).toHaveBeenCalledWith(expect.objectContaining({ campusId: 'campus-a' }));
  });
});
