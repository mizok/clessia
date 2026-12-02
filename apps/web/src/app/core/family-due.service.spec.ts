import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { ChildScopeService } from './child-scope.service';
import { FamilyDueService } from './family-due.service';
import { ParentBillingService } from './parent-billing.service';

const meta = (totalDue: number) => ({
  data: [],
  meta: {
    totalDue,
    counts: { pending: 2, paid: 0, voided: 0 },
    overdueSince: null,
    paymentInfo: [{ campusName: null, text: `帳戶${totalDue}` }],
  },
});

function setup(kids: Array<{ id: string; name: string }>, list: ReturnType<typeof vi.fn>) {
  TestBed.configureTestingModule({
    providers: [
      { provide: ChildScopeService, useValue: { children: () => kids } },
      { provide: ParentBillingService, useValue: { list } },
    ],
  });
  return TestBed.inject(FamilyDueService);
}

describe('FamilyDueService（#2621 C-19）', () => {
  it('每個孩子打一次帳單列表，只取 meta', () => {
    const list = vi.fn((q: { childId: string }) => of(meta(q.childId === 'a' ? 0 : 900)));
    const svc = setup(
      [
        { id: 'a', name: '甲' },
        { id: 'b', name: '乙' },
      ],
      list,
    );
    svc.refresh();
    expect(list).toHaveBeenCalledTimes(2);
    expect(svc.dues().map((d) => [d.name, d.totalDue, d.pending])).toEqual([
      ['甲', 0, 2],
      ['乙', 900, 2],
    ]);
    // #2651：帳戶資訊跟著存（怎麼繳看全家）；全部讀到才算 complete（全家合計才畫數字）
    expect(svc.dues()[1].paymentInfo).toEqual([{ campusName: null, text: '帳戶900' }]);
    expect(svc.complete()).toBe(true);
  });

  it('單一孩子不打 API；某個孩子讀失敗只略過他', () => {
    const none = vi.fn();
    const one = setup([{ id: 'a', name: '甲' }], none);
    one.refresh();
    expect(none).not.toHaveBeenCalled();
    expect(one.dues()).toEqual([]);

    TestBed.resetTestingModule();
    const list = vi.fn((q: { childId: string }) =>
      q.childId === 'a' ? throwError(() => new Error('boom')) : of(meta(500)),
    );
    const svc = setup(
      [
        { id: 'a', name: '甲' },
        { id: 'b', name: '乙' },
      ],
      list,
    );
    svc.refresh();
    expect(svc.dues().map((d) => d.id)).toEqual(['b']);
    expect(svc.complete()).toBe(false);
  });
});
