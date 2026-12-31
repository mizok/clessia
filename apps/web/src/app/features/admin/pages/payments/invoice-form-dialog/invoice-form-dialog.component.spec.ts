import { By } from '@angular/platform-browser';
import { Select } from 'primeng/select';
import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogRef } from 'primeng/dynamicdialog';
import { describe, expect, it, vi } from 'vitest';
import { NEVER, of } from 'rxjs';
import { InvoicesService } from '@core/invoices.service';
import { StudentsService } from '@core/students.service';
import { SystemClockService } from '@core/system-clock.service';
import { format } from 'date-fns';
import { provideRouter } from '@angular/router';
import { signal } from '@angular/core';
import { AuthService } from '@core/auth.service';
import { CampusContextService } from '@core/campus-context.service';
import { OrgSettingsService, type OrgSettings } from '@core/org-settings.service';
import { InvoiceFormDialogComponent } from './invoice-form-dialog.component';
import { accessibleName, studentInput } from '../../../../../../testing/accessible-name';
import {
  STUDENT_SEARCH_FAILED,
  failStudentSearch,
} from '../../../../../../testing/fail-student-search';

/** 期限旁的「依設定」讀機構設定與權限（#2991 第 10 列）；預設：有財務設定、有改設定權限 */
function settingsProviders(
  settings: Partial<OrgSettings> | null = { invoiceDueDays: 14 },
  permissions: string[] = ['manage_finance', 'manage_org_settings'],
) {
  return [
    provideRouter([]),
    {
      provide: OrgSettingsService,
      useValue: { settings: signal(settings), status: signal('ready'), load: vi.fn() },
    },
    {
      provide: AuthService,
      useValue: {
        activeRole: signal('admin'),
        hasPermission: (p: string) => permissions.includes(p),
      },
    },
  ];
}

describe('InvoiceFormDialogComponent', () => {
  // #3298：一張帳單只屬於一間分校
  describe('分校', () => {
    const C1 = { id: 'c1', name: '文山校' };
    const C2 = { id: 'c2', name: '景美校' };
    async function render(campuses: { id: string; name: string }[], top = 'c1') {
      const create = vi.fn((_body: { campusId?: string }) => of({ data: {} }));
      const add = vi.fn();
      await TestBed.configureTestingModule({
        imports: [InvoiceFormDialogComponent],
        providers: [
          { provide: InvoicesService, useValue: { create } },
          { provide: StudentsService, useValue: { list: vi.fn() } },
          { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-01' } },
          { provide: MessageService, useValue: { add } },
          { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
          {
            provide: CampusContextService,
            useValue: { campuses: signal(campuses), id: signal(top) },
          },
          ...settingsProviders(),
        ],
      }).compileComponents();
      const fixture = TestBed.createComponent(InvoiceFormDialogComponent);
      fixture.detectChanges();
      const c = fixture.componentInstance as unknown as {
        student: { set(v: unknown): void };
        pickedCampusId: { set(v: string): void };
        updateItem(i: number, field: string, value: unknown): void;
        save(): void;
      };
      const save = (campusNames: string[]) => {
        c.student.set({ id: 'stu-1', name: '王小明', campusNames });
        c.updateItem(0, 'kind', 'misc');
        c.updateItem(0, 'amount', 800);
        c.save();
        return create.mock.calls.at(-1)![0].campusId;
      };
      const select = () =>
        (fixture.nativeElement as HTMLElement).querySelector('[data-testid="invoice-campus"]');
      return { c, save, select, add };
    }

    it('預設學生唯一上課的那間，不是頂欄；兩校都上或沒報名才看頂欄', async () => {
      const { save, select } = await render([C1, C2]);
      expect(select()).not.toBeNull();
      expect(save(['景美校'])).toBe('c2');
      expect(save(['文山校', '景美校'])).toBe('c1');
      expect(save([])).toBe('c1');
    });

    it('改選了就照選的，成功訊息寫開在哪間', async () => {
      const { c, save, add } = await render([C1, C2]);
      c.pickedCampusId.set('c2');
      expect(save(['文山校'])).toBe('c2');
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ detail: '王小明 · 景美校 · 800 元' }),
      );
    });

    it('只管一間：沒有下拉，照樣送那間', async () => {
      const { save, select } = await render([C1]);
      expect(select()).toBeNull();
      expect(save(['文山校'])).toBe('c1');
    });
  });

  describe('期限留白：依設定（#2991 第 10 列）', () => {
    async function render(...args: Parameters<typeof settingsProviders>) {
      await TestBed.configureTestingModule({
        imports: [InvoiceFormDialogComponent],
        providers: [
          { provide: InvoicesService, useValue: {} },
          { provide: StudentsService, useValue: { list: vi.fn() } },
          { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-01' } },
          { provide: MessageService, useValue: { add: vi.fn() } },
          { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
          ...settingsProviders(...args),
        ],
      }).compileComponents();
      const fixture = TestBed.createComponent(InvoiceFormDialogComponent);
      fixture.detectChanges();
      return fixture;
    }
    const source = (el: HTMLElement) =>
      el.querySelector('[data-testid="setting-source"]')?.textContent?.replace(/\s+/g, ' ').trim();

    it('有改設定權限：「依設定：開立日起 14 天 · 改設定」，連到設定頁繳費段', async () => {
      const el = (await render()).nativeElement as HTMLElement;
      expect(source(el)).toBe('依設定：開立日起 14 天 · 改設定');
      expect(el.querySelector('[data-testid="setting-source"] a')?.getAttribute('href')).toBe(
        '/admin/settings/general#finance',
      );
    });

    it('沒有改設定權限：只有文字', async () => {
      const el = (await render(undefined, ['manage_finance'])).nativeElement as HTMLElement;
      expect(source(el)).toBe('依設定：開立日起 14 天');
      expect(el.querySelector('[data-testid="setting-source"] a')).toBeNull();
    });

    it('讀不到天數（沒有財務設定）：寫設定名，不猜天數', async () => {
      const el = (await render({}, [])).nativeElement as HTMLElement;
      expect(source(el)).toBe('依設定：預設繳費期限');
    });

    it('自己填了期限：不顯示依設定（那張照填的）', async () => {
      const fixture = await render();
      (fixture.componentInstance as unknown as { dueDate: { set(d: Date): void } }).dueDate.set(
        new Date(2026, 11, 20),
      );
      fixture.detectChanges();
      expect(source(fixture.nativeElement)).toBeUndefined();
    });
  });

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
        ...settingsProviders(),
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

  // #3000：390 寬時四欄的最小寬（96＋120＋140＋刪除鈕）撐破對話框。jsdom 量不到寬度（瀏覽器實量見 PR），
  // 這裡守根因：窄版的欄寬沒有固定最小值、說明欄自己一行；四欄只在桌機（wide:）才出現
  it('#3000：明細列窄版是兩行（類型｜金額｜刪除、說明換行撐滿整列），桌機才是四欄', async () => {
    await TestBed.configureTestingModule({
      imports: [InvoiceFormDialogComponent],
      providers: [
        { provide: InvoicesService, useValue: {} },
        { provide: StudentsService, useValue: { list: vi.fn() } },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-01' } },
        { provide: MessageService, useValue: { add: vi.fn() } },
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
        ...settingsProviders(),
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(InvoiceFormDialogComponent);
    fixture.detectChanges();
    const row = fixture.nativeElement.querySelector(
      '[data-testid="invoice-item-row"]',
    ) as HTMLElement;
    const narrow = [...row.classList].filter((c) => c.startsWith('grid-cols-'));
    expect(narrow).toEqual(['grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]']);
    expect([...row.classList].some((c) => c.startsWith('wide:grid-cols-[minmax(96px'))).toBe(true);
    const note = row.querySelector('input[placeholder="說明（選填）"]')!;
    expect(note.classList).toContain('row-start-2');
    expect(note.classList).toContain('col-span-3');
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
        ...settingsProviders(),
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(InvoiceFormDialogComponent);
    fixture.detectChanges();
    expect(accessibleName(studentInput(fixture.nativeElement))).toBe('學生 *');
  });

  it('搜尋學生沒搜成：欄位下方寫出原因（#3734）', async () => {
    await TestBed.configureTestingModule({
      imports: [InvoiceFormDialogComponent],
      providers: [
        { provide: InvoicesService, useValue: {} },
        { provide: StudentsService, useValue: { list: vi.fn() } },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-01' } },
        { provide: MessageService, useValue: { add: vi.fn() } },
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
        ...settingsProviders(),
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(InvoiceFormDialogComponent);
    fixture.detectChanges();
    expect(await failStudentSearch(fixture)).toBe(STUDENT_SEARCH_FAILED);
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
        ...settingsProviders(),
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
        ...settingsProviders(),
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
          ...settingsProviders(),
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
