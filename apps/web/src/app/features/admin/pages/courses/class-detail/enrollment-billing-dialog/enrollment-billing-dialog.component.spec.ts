import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { MessageService } from 'primeng/api';

import {
  EnrollmentsService,
  type BillingChangePlan,
  type Enrollment,
} from '@core/enrollments.service';
import { FeeTemplatesService, type FeeTemplate } from '@core/fee-templates.service';
import {
  SessionPacksService,
  type SessionPack,
  type SessionPackListResponse,
} from '@core/session-packs.service';
import { OverlayContainerService } from '@core/overlay-container.service';

import { EnrollmentBillingDialogComponent } from './enrollment-billing-dialog.component';

const feeTemplate = (overrides?: Partial<FeeTemplate>): FeeTemplate => ({
  id: 'ft-1',
  orgId: 'org-1',
  name: '國中主科月繳',
  billingMode: 'monthly',
  calendarId: null,
  sessionCount: null,
  amount: 4500,
  isActive: true,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
  ...overrides,
});

const enrollment = (overrides?: Partial<Enrollment>): Enrollment =>
  ({
    id: 'en-1',
    studentId: 's-1',
    studentName: '王小明',
    classId: 'c-1',
    status: 'active',
    billingMode: null,
    feeTemplateId: null,
    agreedAmount: null,
    adjustmentNote: null,
    ...overrides,
  }) as Enrollment;

const emptyPackResponse: SessionPackListResponse = {
  data: [],
  summary: { purchased: 0, released: 0, deducted: 0, remaining: 0, leaveDeductsSession: false },
};

describe('EnrollmentBillingDialogComponent', () => {
  let component: EnrollmentBillingDialogComponent;
  let fixture: ComponentFixture<EnrollmentBillingDialogComponent>;

  const NO_CHANGE: BillingChangePlan = { reissue: null, from: null, sessionsLeft: null };
  const enrollments = { previewBilling: vi.fn(), changeBilling: vi.fn() };
  const feeTemplates = { list: vi.fn(() => of({ data: [feeTemplate()] })) };
  const sessionPacks = {
    list: vi.fn(() => of(emptyPackResponse)),
    delete: vi.fn(() => of({ success: true })),
  };
  const dialogRef = { close: vi.fn() };
  const dialogService = { open: vi.fn() };
  const overlayContainerService = { getContainer: vi.fn(() => null) };

  async function setup(
    data: Enrollment,
    packResponse: SessionPackListResponse = emptyPackResponse,
    templates: FeeTemplate[] = [feeTemplate()],
    plan: BillingChangePlan = NO_CHANGE,
  ) {
    TestBed.resetTestingModule();
    enrollments.previewBilling.mockReset().mockReturnValue(of({ data: plan }));
    enrollments.changeBilling.mockReset().mockReturnValue(of({ data, plan }));
    feeTemplates.list.mockReset().mockReturnValue(of({ data: templates }));
    sessionPacks.list.mockReset().mockReturnValue(of(packResponse));
    sessionPacks.delete.mockReset().mockReturnValue(of({ success: true }));
    dialogRef.close.mockReset();
    dialogService.open.mockReset();

    await TestBed.configureTestingModule({
      imports: [EnrollmentBillingDialogComponent],
      providers: [
        { provide: EnrollmentsService, useValue: enrollments },
        { provide: FeeTemplatesService, useValue: feeTemplates },
        { provide: SessionPacksService, useValue: sessionPacks },
        { provide: DialogService, useValue: dialogService },
        { provide: OverlayContainerService, useValue: overlayContainerService },
        { provide: DynamicDialogRef, useValue: dialogRef },
        { provide: DynamicDialogConfig, useValue: { data: { enrollment: data } } },
        MessageService,
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(EnrollmentBillingDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  type Internals = {
    form: { set: (v: Record<string, unknown>) => void; (): Record<string, unknown> };
    save: () => void;
    pricingHint: () => string | null;
    packs: () => SessionPack[];
    packSummary: () => unknown;
    openBuyPackDialog: () => void;
  };
  const internals = () => component as unknown as Internals;

  beforeEach(async () => {
    await setup(enrollment());
  });

  it('只列出啟用中的價目表 —— 停用的不該還能被挑到', () => {
    expect(feeTemplates.list).toHaveBeenCalledWith({ isActive: true });
  });

  it('選了價目表就把定價當參考顯示出來', () => {
    internals().form.set({
      billingMode: 'monthly',
      feeTemplateId: 'ft-1',
      agreedAmount: null,
      adjustmentNote: '',
    });

    expect(internals().pricingHint()).toContain('4,500');
  });

  describe('試算與存檔（R36，#3373）', () => {
    const host = () => fixture.nativeElement as HTMLElement;
    const plan = () => host().querySelector('[data-testid="billing-plan"]')?.textContent ?? '';
    const saveButton = () =>
      [...host().querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        /儲存|重開/.test(b.textContent!),
      )!;
    const fill = async (values: Record<string, unknown>) => {
      const c = component as unknown as { update(field: string, value: unknown): void };
      for (const [field, value] of Object.entries(values)) c.update(field, value);
      fixture.detectChanges();
      await new Promise((done) => setTimeout(done, 320));
      fixture.detectChanges();
    };
    const PERIOD = feeTemplate({ id: 'ft-p', name: '期繳', billingMode: 'period', amount: 20000 });
    const PACK = feeTemplate({
      id: 'ft-s',
      name: '堂數',
      billingMode: 'session_pack',
      amount: 5000,
      sessionCount: 10,
    });
    const templates = [feeTemplate(), PERIOD, PACK];
    const monthly = { billingMode: 'monthly' as const, feeTemplateId: 'ft-1' };
    const REISSUE: BillingChangePlan = {
      reissue: {
        invoiceId: 'i1',
        invoiceNo: 'INV-1',
        oldTotal: 4500,
        newTotal: 20000,
        dueDate: '2026-04-10',
        note: '依剩餘天數折算',
        reported: true,
      },
      from: null,
      sessionsLeft: null,
    };

    it('待繳費：先看到新舊金額與期限，才能「作廢舊單並重開」；看到的試算一起送', async () => {
      const e = enrollment({ ...monthly, status: 'pending_payment' });
      await setup(e, emptyPackResponse, templates, REISSUE);
      expect(saveButton().disabled).toBe(true);
      expect(enrollments.previewBilling).not.toHaveBeenCalled();
      await fill({ billingMode: 'period', feeTemplateId: 'ft-p' });
      expect(plan()).toContain('原本 4,500 元 → 新的 20,000 元');
      expect(plan()).toContain('繳費期限照舊：4/10');
      expect(plan()).toContain('家長回報過這張已轉帳');
      expect(saveButton().textContent).toContain('作廢舊單並重開');
      saveButton().click();
      const draft = {
        billingMode: 'period',
        feeTemplateId: 'ft-p',
        agreedAmount: null,
        adjustmentNote: null,
        sessionCount: null,
      };
      expect(enrollments.changeBilling).toHaveBeenCalledWith('en-1', draft, REISSUE);
      expect(dialogRef.close).toHaveBeenCalledWith(e);
    });

    it('付過錢的：寫哪天起用新方式、還剩幾堂；只換方案的寫已開的照舊', async () => {
      const later = { reissue: null, from: '2026-05-01', sessionsLeft: 8 };
      const e = enrollment({ billingMode: 'session_pack', feeTemplateId: 'ft-s' });
      await setup(e, emptyPackResponse, templates, later);
      await fill(monthly);
      expect(plan()).toContain('已經開的帳單照舊，5/1 起用月繳。');
      expect(plan()).toContain('還有 8 堂沒用完，要退請到帳單處理。');
      expect(saveButton().textContent).toContain('儲存');
      enrollments.previewBilling.mockReturnValue(of({ data: NO_CHANGE }));
      await fill({ agreedAmount: 4000, adjustmentNote: '老生' });
      expect(plan()).toContain('已經開的帳單照舊，還沒開的照新設定。');
    });

    it('換計費方式：方案要重選，只列那種方式的；談定金額要寫原因才算', async () => {
      await setup(enrollment({ ...monthly }), emptyPackResponse, templates);
      await fill({ billingMode: 'period' });
      const options = (component as unknown as { templateOptions(): { value: string }[] })
        .templateOptions()
        .map((o) => o.value);
      expect(options).toEqual(['ft-p']);
      expect(
        (component as unknown as { form(): { feeTemplateId: string | null } }).form().feeTemplateId,
      ).toBeNull();
      expect(saveButton().disabled).toBe(true);
      await fill({ feeTemplateId: 'ft-p', agreedAmount: 0 });
      expect(enrollments.previewBilling).not.toHaveBeenCalled();
      await fill({ adjustmentNote: '老師小孩' });
      expect(enrollments.previewBilling).toHaveBeenCalledWith(
        'en-1',
        expect.objectContaining({ agreedAmount: 0, adjustmentNote: '老師小孩' }),
      );
    });

    it('換方式、換方案時，舊定價不會被當成議價；同一種方式裡談好的價錢留著', async () => {
      const cheap = feeTemplate({ id: 'ft-2', name: '月繳 B', amount: 4000 });
      const form = () =>
        (
          component as unknown as {
            form(): { agreedAmount: number | null; adjustmentNote: string };
          }
        ).form();
      // 批次報名存的議定金額＝方案定價
      const atList = enrollment({ ...monthly, agreedAmount: feeTemplate().amount });
      await setup(atList, emptyPackResponse, [...templates, cheap]);
      await fill({ feeTemplateId: 'ft-2' });
      expect(form().agreedAmount).toBeNull();

      const deal = enrollment({ ...monthly, agreedAmount: 3000, adjustmentNote: '老生' });
      TestBed.resetTestingModule();
      await setup(deal, emptyPackResponse, [...templates, cheap]);
      await fill({ feeTemplateId: 'ft-2' });
      expect(form()).toMatchObject({ agreedAmount: 3000, adjustmentNote: '老生' });
      await fill({ billingMode: 'period', feeTemplateId: 'ft-p' });
      expect(form()).toMatchObject({ agreedAmount: null, adjustmentNote: '' });
      expect(saveButton().disabled).toBe(false);
    });

    it('待繳費改堂數制：問買幾堂，預設照方案', async () => {
      await setup(
        enrollment({ ...monthly, status: 'pending_payment' }),
        emptyPackResponse,
        templates,
        REISSUE,
      );
      await fill({ billingMode: 'session_pack', feeTemplateId: 'ft-s' });
      expect(host().querySelector('#eb-count')).not.toBeNull();
      expect(enrollments.previewBilling).toHaveBeenLastCalledWith(
        'en-1',
        expect.objectContaining({ sessionCount: 10 }),
      );
    });

    it('試算被擋：寫原因、不能存；算出 0 元會多出原因欄', async () => {
      await setup(enrollment({ ...monthly }), emptyPackResponse, templates);
      enrollments.previewBilling.mockReturnValue(
        throwError(() => ({ error: { error: '請寫原因', code: 'note-required' } })),
      );
      await fill({ billingMode: 'period', feeTemplateId: 'ft-p' });
      expect(host().querySelector('[role="alert"]')!.textContent).toContain('請寫原因');
      expect(host().querySelector('#eb-note')).not.toBeNull();
      expect(saveButton().disabled).toBe(true);
    });

    it('新帳單 0 元變正式：繳費前有來上課的列出來（#3490）', async () => {
      await setup(
        enrollment({ ...monthly, status: 'pending_payment' }),
        emptyPackResponse,
        templates,
        REISSUE,
      );
      await fill({ billingMode: 'period', feeTemplateId: 'ft-p' });
      const rows = [{ enrollmentId: 'e1', toConfirm: [{ sessionId: 's1' }] }];
      enrollments.changeBilling.mockReturnValue(
        of({ data: enrollment(monthly), plan: REISSUE, arrivalsToMark: rows }),
      );
      saveButton().click();
      expect(dialogService.open).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({ data: { rows } }),
      );
    });

    it('存的時候帳單剛好變了：說明留著、金額重算，不關視窗', async () => {
      await setup(
        enrollment({ ...monthly, status: 'pending_payment' }),
        emptyPackResponse,
        templates,
        REISSUE,
      );
      await fill({ billingMode: 'period', feeTemplateId: 'ft-p' });
      enrollments.changeBilling.mockReturnValue(
        throwError(() => ({ error: { error: '帳單剛剛有變動', code: 'stale' } })),
      );
      enrollments.previewBilling.mockReturnValue(
        of({ data: { ...REISSUE, reissue: { ...REISSUE.reissue!, oldTotal: 4000 } } }),
      );
      saveButton().click();
      await fill({});
      expect(host().querySelector('[role="alert"]')!.textContent).toContain('帳單剛剛有變動');
      expect(plan()).toContain('原本 4,000 元');
      expect(dialogRef.close).not.toHaveBeenCalled();
      expect(saveButton().disabled).toBe(false);
    });
  });

  describe('堂數包區塊', () => {
    it('一進 dialog 就打 API 查堂數帳，不等切到堂數制才載入', () => {
      expect(sessionPacks.list).toHaveBeenCalledWith('en-1');
    });

    it('不是堂數制時不顯示堂數帳區塊', () => {
      internals().form.set({
        billingMode: 'monthly',
        feeTemplateId: null,
        agreedAmount: null,
        adjustmentNote: '',
      });
      fixture.detectChanges();

      expect(fixture.nativeElement.querySelector('[data-testid="session-pack"]')).toBeNull();
    });

    it('剩餘 ≤ 0 時顯示追補買警示', async () => {
      await setup(enrollment({ billingMode: 'session_pack' }), {
        data: [],
        summary: {
          purchased: 10,
          released: 0,
          deducted: 12,
          remaining: -2,
          leaveDeductsSession: false,
        },
      });

      const notice = fixture.nativeElement.querySelector('app-inline-notice');
      expect(notice).not.toBeNull();
    });

    it('剩餘 > 0 時只顯示文字，不顯示警示', async () => {
      await setup(enrollment({ billingMode: 'session_pack' }), {
        data: [],
        summary: {
          purchased: 10,
          released: 0,
          deducted: 3,
          remaining: 7,
          leaveDeductsSession: false,
        },
      });

      expect(fixture.nativeElement.querySelector('app-inline-notice')).toBeNull();
      expect(fixture.nativeElement.textContent).toContain('剩餘');
      expect(fixture.nativeElement.textContent).toContain('7');
    });

    it('沒有收回堂數就不寫', async () => {
      await setup(enrollment({ billingMode: 'session_pack' }), {
        data: [],
        summary: {
          purchased: 10,
          released: 0,
          deducted: 3,
          remaining: 7,
          leaveDeductsSession: false,
        },
      });
      expect(fixture.nativeElement.textContent.replace(/\s+/g, '')).toContain(
        '剩餘7堂（買了10堂，已扣3堂）',
      );
    });

    it('收回 5 堂：買了 10、已扣 3、剩 2', async () => {
      await setup(enrollment({ billingMode: 'session_pack' }), {
        data: [],
        summary: {
          purchased: 10,
          released: 5,
          deducted: 3,
          remaining: 2,
          leaveDeductsSession: false,
        },
      });
      expect(fixture.nativeElement.textContent.replace(/\s+/g, '')).toContain(
        '剩餘2堂（買了10堂，已扣3堂，沒收錢收回5堂）',
      );
    });

    it('點「記錄一次購買」帶正確的 enrollmentId 開 dialog，關閉後重新載入堂數帳', () => {
      const onClose = of({
        id: 'sp-2',
        enrollmentId: 'en-1',
        purchasedCount: 5,
        releasedCount: 0,
        purchasedAt: '2026-09-05',
        expiresAt: null,
        invoiceItemId: null,
        note: null,
        createdAt: '2026-09-05T00:00:00.000Z',
      } as SessionPack);
      dialogService.open.mockReturnValue({ onClose });
      sessionPacks.list.mockClear();

      internals().openBuyPackDialog();

      expect(dialogService.open).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          data: expect.objectContaining({ enrollmentId: 'en-1', studentName: '王小明' }),
        }),
      );
      expect(sessionPacks.list).toHaveBeenCalledWith('en-1');
    });

    // #2945：續買的預設堂數＝報名方案的堂數
    it('記錄購買的預設堂數帶報名方案的堂數', async () => {
      await setup(
        enrollment({ billingMode: 'session_pack', feeTemplateId: 'ft-1' }),
        emptyPackResponse,
        [feeTemplate({ billingMode: 'session_pack', sessionCount: 12, amount: 6000 })],
      );
      dialogService.open.mockReturnValue({ onClose: of(undefined) });

      internals().openBuyPackDialog();

      expect(dialogService.open).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ data: expect.objectContaining({ defaultCount: 12 }) }),
      );
    });

    it('確認刪除後才真的呼叫 delete API', () => {
      const pack: SessionPack = {
        id: 'sp-1',
        enrollmentId: 'en-1',
        purchasedCount: 10,
        releasedCount: 0,
        purchasedAt: '2026-09-01',
        expiresAt: null,
        invoiceItemId: null,
        note: null,
        createdAt: '2026-09-01T00:00:00.000Z',
      };

      (component as unknown as { confirmDeletePack: (p: SessionPack) => void }).confirmDeletePack(
        pack,
      );

      // 確認走 ConfirmDialog（#2290）：使用者還沒按「刪除」前不會呼叫 delete
      expect(sessionPacks.delete).not.toHaveBeenCalled();
    });
  });
});
