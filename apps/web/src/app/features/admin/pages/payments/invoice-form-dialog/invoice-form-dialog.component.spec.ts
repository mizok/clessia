import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogRef } from 'primeng/dynamicdialog';
import { describe, expect, it, vi } from 'vitest';
import { InvoicesService } from '@core/invoices.service';
import { StudentsService } from '@core/students.service';
import { SystemClockService } from '@core/system-clock.service';
import { format } from 'date-fns';
import { Router, provideRouter } from '@angular/router';
import { InvoiceFormDialogComponent } from './invoice-form-dialog.component';
import { accessibleName, studentInput } from '../../../../../../testing/accessible-name';

describe('InvoiceFormDialogComponent', () => {
  // #1641 項 5：原本 track $index —— 刪中間一列時 Angular 移掉的是最後一個節點，
  // 再把其餘節點重綁，所以「被刪的那一列淡出」會播在錯的列上
  it('刪掉中間的明細：其餘明細的 DOM 節點不換（track 用穩定 key）', async () => {
    await TestBed.configureTestingModule({
      imports: [InvoiceFormDialogComponent],
      providers: [
        { provide: InvoicesService, useValue: {} },
        { provide: StudentsService, useValue: { list: vi.fn() } },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-01' } },
        { provide: MessageService, useValue: { add: vi.fn() } },
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(InvoiceFormDialogComponent);
    fixture.detectChanges();
    const c = fixture.componentInstance as unknown as {
      addItem: () => void;
      removeItem: (i: number) => void;
    };
    c.addItem();
    c.addItem();
    fixture.detectChanges();
    const rows = () =>
      Array.from(fixture.nativeElement.querySelectorAll('.vt-row')) as HTMLElement[];
    expect(rows()).toHaveLength(3);
    const third = rows()[2];
    c.removeItem(1);
    fixture.detectChanges();
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toBe(third);
  });

  // #2468：學生欄的可及名稱要落在真正的 input 上（placeholder 不算名稱）
  it('#2468：學生欄的名稱是「學生 *」label（for 指到真正的 input）', async () => {
    await TestBed.configureTestingModule({
      imports: [InvoiceFormDialogComponent],
      providers: [
        { provide: InvoicesService, useValue: {} },
        { provide: StudentsService, useValue: { list: vi.fn() } },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-01' } },
        { provide: MessageService, useValue: { add: vi.fn() } },
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(InvoiceFormDialogComponent);
    fixture.detectChanges();
    expect(accessibleName(studentInput(fixture.nativeElement))).toBe('學生 *');
  });

  it('開立日預設＝台北今天（不是瀏覽器本地日，#2735 前置）', async () => {
    await TestBed.configureTestingModule({
      imports: [InvoiceFormDialogComponent],
      providers: [
        { provide: InvoicesService, useValue: {} },
        { provide: StudentsService, useValue: { list: vi.fn() } },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-01' } },
        { provide: MessageService, useValue: { add: vi.fn() } },
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
      ],
    }).compileComponents();
    const c = TestBed.createComponent(InvoiceFormDialogComponent).componentInstance as unknown as {
      issuedAt: () => Date;
    };
    expect(format(c.issuedAt(), 'yyyy-MM-dd')).toBe('2026-12-01');
  });

  it('第一行是月結入口：關掉這個對話框、到餐費頁 ?billingRun=month（#2735 Q1）', async () => {
    const close = vi.fn();
    await TestBed.configureTestingModule({
      imports: [InvoiceFormDialogComponent],
      providers: [
        provideRouter([]),
        { provide: InvoicesService, useValue: {} },
        { provide: StudentsService, useValue: { list: vi.fn() } },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-01' } },
        { provide: MessageService, useValue: { add: vi.fn() } },
        { provide: DynamicDialogRef, useValue: { close } },
      ],
    }).compileComponents();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const fixture = TestBed.createComponent(InvoiceFormDialogComponent);
    fixture.detectChanges();
    const line = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="month-end-link"]',
    )!;
    expect(line.textContent?.replace(/\s+/g, '')).toBe(
      '要一次開這個月的學費和餐費：去餐費頁跑月結→',
    );
    line.querySelector('button')!.click();
    expect(close).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(['/admin/meals'], {
      queryParams: { billingRun: 'month' },
    });
  });
});
