import { By } from '@angular/platform-browser';
import { Select } from 'primeng/select';
import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogRef } from 'primeng/dynamicdialog';
import { describe, expect, it, vi } from 'vitest';
import { NEVER } from 'rxjs';
import { InvoicesService } from '@core/invoices.service';
import { StudentsService } from '@core/students.service';
import { SystemClockService } from '@core/system-clock.service';
import { format } from 'date-fns';
import { provideRouter } from '@angular/router';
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

  // 開帳入口搬家（12-07）：開帳單是帳務頁工具列的主鈕，這裡不再指路去餐費頁
  it('沒有「去餐費頁跑月結」那一行；標題「手動開一張」（擁有者 12-10 易用性第 2 線改名）', async () => {
    await TestBed.configureTestingModule({
      imports: [InvoiceFormDialogComponent],
      providers: [
        provideRouter([]),
        { provide: InvoicesService, useValue: {} },
        { provide: StudentsService, useValue: { list: vi.fn() } },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-01' } },
        { provide: MessageService, useValue: { add: vi.fn() } },
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(InvoiceFormDialogComponent);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('月結');
    expect((fixture.nativeElement as HTMLElement).querySelector('h2')?.textContent?.trim()).toBe(
      '手動開一張',
    );
  });

  // 擁有者 12-08：「調整」拆成「折扣」（存負數）／「補收」（存正數），只填正數；加「雜項」
  describe('明細類型', () => {
    async function setup() {
      const create = vi.fn(() => NEVER);
      await TestBed.configureTestingModule({
        imports: [InvoiceFormDialogComponent],
        providers: [
          provideRouter([]),
          { provide: InvoicesService, useValue: { create } },
          { provide: StudentsService, useValue: { list: vi.fn() } },
          { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-01' } },
          { provide: MessageService, useValue: { add: vi.fn() } },
          { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
        ],
      }).compileComponents();
      const fixture = TestBed.createComponent(InvoiceFormDialogComponent);
      fixture.detectChanges();
      const c = fixture.componentInstance as unknown as {
        itemTypeOptions: { value: string; label: string }[];
        student: { set(v: unknown): void };
        addItem(): void;
        updateItem(i: number, field: string, value: unknown): void;
        total(): number;
        save(): void;
      };
      return { fixture, c, create };
    }

    it('下拉：學費、餐費、堂數包、雜項、折扣、補收（沒有「調整」「試聽」）', async () => {
      const { c } = await setup();
      expect(c.itemTypeOptions.map((o) => o.label)).toEqual([
        '學費',
        '餐費',
        '堂數包',
        '雜項',
        '折扣',
        '補收',
      ]);
    });

    // #2924 A17：下拉掛在對話框裡會被對話框底邊裁掉，「補收」要捲才看得到 —— 掛到 body、六項一次攤開
    it('種類下拉不被對話框裁掉：浮層掛 body，高度給到六項都看得到（同共用 select-field 的 360px）', async () => {
      const { fixture } = await setup();
      const select = fixture.debugElement.query(By.directive(Select)).componentInstance as Select;
      expect(select.appendTo()).toBe('body');
      expect(select.scrollHeight).toBe('360px');
    });

    it('折扣送負數的 adjustment、補收送正數的 adjustment、雜項送 misc；合計扣掉折扣', async () => {
      const { c, create } = await setup();
      c.student.set({ id: 'stu-1', name: '王小明' });
      c.updateItem(0, 'kind', 'misc');
      c.updateItem(0, 'amount', 800);
      c.addItem();
      c.updateItem(1, 'kind', 'discount');
      c.updateItem(1, 'amount', 300);
      c.addItem();
      c.updateItem(2, 'kind', 'surcharge');
      c.updateItem(2, 'amount', 50);
      expect(c.total()).toBe(550);
      c.save();
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          items: [
            { type: 'misc', amount: 800, note: undefined },
            { type: 'adjustment', amount: -300, note: undefined },
            { type: 'adjustment', amount: 50, note: undefined },
          ],
        }),
      );
    });

    it('金額欄不收負數（min 0）', async () => {
      const { fixture } = await setup();
      const input = (fixture.nativeElement as HTMLElement).querySelector(
        'p-inputnumber input',
      ) as HTMLInputElement;
      expect(input.getAttribute('aria-valuemin')).toBe('0');
    });
  });
});
