import { Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { BillingCalendarsService } from '@core/billing-calendars.service';
import { BillingPeriodsService } from '@core/billing-periods.service';
import { FeeTemplatesService } from '@core/fee-templates.service';
import { BillingCalendarFormDialogComponent } from './billing-calendar-form-dialog/billing-calendar-form-dialog.component';
import { BillingPeriodFormDialogComponent } from './billing-period-form-dialog/billing-period-form-dialog.component';
import { FeeTemplateFormDialogComponent } from './fee-template-form-dialog/fee-template-form-dialog.component';

/** 期制三個對話框（billing-rules 規則 1「期制」）：錯誤寫在該改的欄位下，不是 toast */
const CAL = { id: 'cal-1', name: '國中部學期制', description: null, isActive: true };
const OFF = { id: 'cal-2', name: '舊制', description: null, isActive: false };

function mount<T>(cmp: Type<T>, data: object) {
  const periods = { create: vi.fn(), update: vi.fn() };
  const calendars = {
    list: vi.fn(() => of({ data: [CAL, OFF] })),
    create: vi.fn(),
    update: vi.fn(),
  };
  const templates = { create: vi.fn(), update: vi.fn() };
  const close = vi.fn();
  const toast = vi.fn();
  TestBed.configureTestingModule({
    imports: [cmp],
    providers: [
      { provide: BillingPeriodsService, useValue: periods },
      { provide: BillingCalendarsService, useValue: calendars },
      { provide: FeeTemplatesService, useValue: templates },
      { provide: MessageService, useValue: { add: toast } },
      { provide: DynamicDialogRef, useValue: { close } },
      { provide: DynamicDialogConfig, useValue: { data } },
    ],
  });
  const fixture = TestBed.createComponent(cmp);
  fixture.detectChanges();
  const c = fixture.componentInstance as any;
  const el = fixture.nativeElement as HTMLElement;
  const text = (id: string) => el.querySelector(`[data-testid="${id}"]`)?.textContent?.trim();
  const render = () => fixture.detectChanges();
  return { c, el, text, render, periods, calendars, templates, close, toast };
}

describe('收費期間表單：期屬於從哪個期制開的', () => {
  const fill = (c: any) => {
    c.update('name', '下學期');
    c.update('startDate', new Date('2027-02-01T00:00:00'));
    c.update('endDate', new Date('2027-06-30T00:00:00'));
  };

  it('寫出期制名；新增送 calendarId', () => {
    const m = mount(BillingPeriodFormDialogComponent, { calendar: CAL });
    m.periods.create.mockReturnValue(of({ data: { id: 'p' } }));
    expect(m.text('period-calendar')).toContain('國中部學期制');
    fill(m.c);
    m.c.save();
    expect(m.periods.create).toHaveBeenCalledExactlyOnceWith({
      calendarId: 'cal-1',
      name: '下學期',
      startDate: '2027-02-01',
      endDate: '2027-06-30',
    });
  });

  it('409 OVERLAP：伺服器訊息寫在日期欄下、不 toast、不關；改了日期就收掉', () => {
    const m = mount(BillingPeriodFormDialogComponent, { calendar: CAL });
    const msg = '跟同一期制的「上學期」（2026-09-01 ～ 2027-01-31）重疊。同一期制裡的期不能重疊';
    m.periods.create.mockReturnValue(
      throwError(() => ({ status: 409, error: { code: 'OVERLAP', error: msg } })),
    );
    fill(m.c);
    m.c.save();
    m.render();
    expect(m.text('date-error')).toBe(msg);
    expect(m.toast).not.toHaveBeenCalled();
    expect(m.close).not.toHaveBeenCalled();
    m.c.update('startDate', new Date('2027-02-02T00:00:00'));
    m.render();
    expect(m.text('date-error')).toBeUndefined();
  });

  // 易用性第 2 線④：跨期制重疊、機構沒開允許 → 400，一樣寫在日期欄下（訊息帶去哪裡開）
  it('400 CROSS_CALENDAR_OVERLAP：伺服器訊息寫在日期欄下、不 toast、不關', () => {
    const m = mount(BillingPeriodFormDialogComponent, { calendar: CAL });
    const msg =
      '跟「會考衝刺制」的「衝刺期」（2027-03-01 ～ 2027-05-31）重疊。不同期制的期預設不能重疊；真的要重疊，請到「系統設定 › 繳費」打開「允許不同期制的期重疊」';
    m.periods.create.mockReturnValue(
      throwError(() => ({ status: 400, error: { code: 'CROSS_CALENDAR_OVERLAP', error: msg } })),
    );
    fill(m.c);
    m.c.save();
    m.render();
    expect(m.text('date-error')).toBe(msg);
    expect(m.toast).not.toHaveBeenCalled();
    expect(m.close).not.toHaveBeenCalled();
  });
});

describe('方案表單：期繳要選期制', () => {
  it('期繳沒選期制：欄下寫「期繳方案要選一個期制」、不送；選項只列啟用中的期制', () => {
    const m = mount(FeeTemplateFormDialogComponent, {});
    m.c.update('name', '國三衝刺');
    m.c.update('billingMode', 'period');
    m.c.update('amount', 15000);
    m.render();
    expect(m.c.calendarOptions().map((x: { id: string }) => x.id)).toEqual(['cal-1']);
    m.c.save();
    m.render();
    expect(m.text('calendar-error')).toBe('期繳方案要選一個期制');
    expect(m.templates.create).not.toHaveBeenCalled();

    m.templates.create.mockReturnValue(of({ data: { id: 't' } }));
    m.c.update('calendarId', 'cal-1');
    m.c.save();
    expect(m.templates.create).toHaveBeenCalledWith(
      expect.objectContaining({ billingMode: 'period', calendarId: 'cal-1' }),
    );
  });

  it('編輯時原本的期制停用了：選單仍留著它（不然一打開就像沒選），其他停用的不列', () => {
    const m = mount(FeeTemplateFormDialogComponent, {
      template: {
        id: 't',
        name: '舊期繳',
        billingMode: 'period',
        calendarId: 'cal-2',
        amount: 1,
        isActive: true,
      },
    });
    expect(m.c.calendarOptions().map((x: { id: string }) => x.id)).toEqual(['cal-1', 'cal-2']);
  });

  it('月繳不顯示期制欄，送 calendarId null（從期繳改月繳時清掉）', () => {
    const m = mount(FeeTemplateFormDialogComponent, {});
    m.c.update('name', '月繳');
    m.c.update('billingMode', 'period');
    m.c.update('calendarId', 'cal-1');
    m.c.update('billingMode', 'monthly');
    m.render();
    expect(m.el.querySelector('[data-testid="calendar-field"]')).toBeNull();
    m.templates.create.mockReturnValue(of({ data: { id: 't' } }));
    m.c.save();
    expect(m.templates.create).toHaveBeenCalledWith(
      expect.objectContaining({ billingMode: 'monthly', calendarId: null }),
    );
  });

  it('409 CALENDAR_IN_USE：伺服器訊息寫在期制欄下、不 toast', () => {
    const m = mount(FeeTemplateFormDialogComponent, {
      template: {
        id: 't',
        name: '期繳',
        billingMode: 'period',
        calendarId: 'cal-1',
        amount: 1,
        isActive: true,
      },
    });
    const msg = '已有 3 筆報名用這個方案，不能換期制或計費模式。要換請建一個新方案';
    m.templates.update.mockReturnValue(
      throwError(() => ({ status: 409, error: { code: 'CALENDAR_IN_USE', error: msg } })),
    );
    m.c.save();
    m.render();
    expect(m.text('calendar-error')).toBe(msg);
    expect(m.toast).not.toHaveBeenCalled();
  });

  // #2945：堂數包要填幾堂（公開頁寫「6,000 元／12 堂」、報名時帶入）
  it('堂數包：只在堂數包顯示堂數欄；沒填寫在欄下不送，填了送 sessionCount', () => {
    const m = mount(FeeTemplateFormDialogComponent, {});
    m.render();
    expect(m.el.querySelector('[data-testid="session-count-field"]')).toBeNull();
    m.c.update('name', '國三數學 12 堂');
    m.c.update('billingMode', 'session_pack');
    m.c.update('amount', 6000);
    m.render();
    expect(m.el.querySelector('[data-testid="session-count-field"]')?.textContent).toContain(
      '報名時帶入這個堂數，可再改。',
    );
    m.c.save();
    m.render();
    expect(m.text('session-count-error')).toBe('堂數包方案要填幾堂');
    expect(m.templates.create).not.toHaveBeenCalled();

    m.templates.create.mockReturnValue(of({ data: { id: 't' } }));
    m.c.update('sessionCount', 12);
    m.render();
    expect(m.text('session-count-error')).toBeUndefined();
    m.c.save();
    expect(m.templates.create).toHaveBeenCalledWith(
      expect.objectContaining({ billingMode: 'session_pack', sessionCount: 12, calendarId: null }),
    );
  });

  it('編輯堂數包帶出原堂數；改成月繳送 sessionCount null', () => {
    const m = mount(FeeTemplateFormDialogComponent, {
      template: {
        id: 't',
        name: '才藝班',
        billingMode: 'session_pack',
        calendarId: null,
        sessionCount: 10,
        amount: 6000,
        isActive: true,
      },
    });
    expect(m.c.form().sessionCount).toBe(10);
    m.c.update('billingMode', 'monthly');
    m.templates.update.mockReturnValue(of({ data: { id: 't' } }));
    m.c.save();
    expect(m.templates.update).toHaveBeenCalledWith(
      't',
      expect.objectContaining({ billingMode: 'monthly', sessionCount: null }),
    );
  });

  it('400 SESSION_COUNT_REQUIRED：伺服器訊息寫在堂數欄下、不 toast', () => {
    const m = mount(FeeTemplateFormDialogComponent, {});
    m.c.update('name', '堂數包');
    m.c.update('billingMode', 'session_pack');
    m.c.update('sessionCount', 12);
    m.templates.create.mockReturnValue(
      throwError(() => ({
        status: 400,
        error: { code: 'SESSION_COUNT_REQUIRED', error: '堂數包方案要填幾堂' },
      })),
    );
    m.c.save();
    m.render();
    expect(m.text('session-count-error')).toBe('堂數包方案要填幾堂');
    expect(m.toast).not.toHaveBeenCalled();
  });
});

describe('期制表單', () => {
  it('同名 409：寫在名稱欄下、不關；空白名稱不送', () => {
    const m = mount(BillingCalendarFormDialogComponent, {});
    m.c.save();
    m.render();
    expect(m.text('name-error')).toBe('請填期制名稱');
    expect(m.calendars.create).not.toHaveBeenCalled();

    m.calendars.create.mockReturnValue(
      throwError(() => ({ status: 409, error: { code: 'DUPLICATE', error: '已有同名的期制' } })),
    );
    m.c.name.set('國中部學期制');
    m.c.save();
    m.render();
    expect(m.text('name-error')).toBe('已有同名的期制');
    expect(m.close).not.toHaveBeenCalled();
  });

  it('新增送名稱＋說明（空說明送 null），成功關掉帶回新期制', () => {
    const m = mount(BillingCalendarFormDialogComponent, {});
    m.calendars.create.mockReturnValue(of({ data: CAL }));
    m.c.name.set(' 會考衝刺制 ');
    m.c.save();
    expect(m.calendars.create).toHaveBeenCalledExactlyOnceWith({
      name: '會考衝刺制',
      description: null,
    });
    expect(m.close).toHaveBeenCalledWith(CAL);
  });
});
