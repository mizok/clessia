import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { ChildScopeService } from './child-scope.service';
import { FamilyDueService, pickDefaultChild } from './family-due.service';
import { ParentBillingService } from './parent-billing.service';
import { ParentSessionsService } from './parent-sessions.service';
import { SystemClockService } from './system-clock.service';

const TODAY = '2026-12-02';
const noSessions = vi.fn(() => of({ data: [] }));

const meta = (totalDue: number) => ({
  data: [],
  meta: {
    totalDue,
    counts: { pending: 2, paid: 0, voided: 0 },
    overdueSince: null,
    paymentInfo: [{ campusName: null, text: `帳戶${totalDue}` }],
  },
});

function setup(
  kids: Array<{ id: string; name: string }>,
  list: ReturnType<typeof vi.fn>,
  sessions: ReturnType<typeof vi.fn> = noSessions,
) {
  TestBed.configureTestingModule({
    providers: [
      { provide: ChildScopeService, useValue: { children: () => kids } },
      { provide: ParentBillingService, useValue: { list } },
      { provide: ParentSessionsService, useValue: { list: sessions } },
      { provide: SystemClockService, useValue: { todayTaipei: () => TODAY } },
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
    // #2735 R4-11：讀完了（有人讀不到 ≠ 還在讀）
    expect(svc.settled()).toBe(true);
  });

  it('#2735 R4-11 settled：還沒回來是 false，回來（不論成敗）才 true', () => {
    const pending = new Subject<ReturnType<typeof meta>>();
    const svc = setup(
      [
        { id: 'a', name: '甲' },
        { id: 'b', name: '乙' },
      ],
      vi.fn(() => pending),
    );
    svc.refresh();
    expect(svc.settled()).toBe(false);
    pending.next(meta(0));
    pending.complete();
    expect(svc.settled()).toBe(true);
  });

  it('#2735 R4-11 settled：第二輪 refresh（換孩子、重整）還沒回來時回到 false，不沿用上一輪', () => {
    let pending: Subject<ReturnType<typeof meta>> | null = null;
    const svc = setup(
      [
        { id: 'a', name: '甲' },
        { id: 'b', name: '乙' },
      ],
      vi.fn(() => (pending ? pending : of(meta(0)))),
    );
    svc.refresh();
    expect(svc.settled()).toBe(true);
    pending = new Subject();
    svc.refresh();
    expect(svc.settled()).toBe(false);
  });

  it('#2651 N-16 今天第一堂沒停課的課幾點；沒課 null；課表讀不到 undefined（不說成沒課）', () => {
    const list = vi.fn(() => of(meta(0)));
    const sessions = vi.fn((childId: string) =>
      childId === 'a'
        ? of({
            data: [
              { date: TODAY, status: 'cancelled', startTime: '15:00:00' },
              { date: TODAY, status: 'scheduled', startTime: '18:30:00' },
              { date: TODAY, status: 'scheduled', startTime: '17:00:00' },
            ],
          })
        : childId === 'b'
          ? of({ data: [] })
          : throwError(() => new Error('boom')),
    );
    const svc = setup(
      [
        { id: 'a', name: '甲' },
        { id: 'b', name: '乙' },
        { id: 'c', name: '丙' },
      ],
      list,
      sessions,
    );
    svc.refresh();
    expect(sessions).toHaveBeenCalledWith('a', TODAY, TODAY);
    expect(svc.dues().map((d) => d.todayStart)).toEqual(['17:00', null, undefined]);
    // 課表讀不到不算帳單讀不到：全家合計照樣畫
    expect(svc.complete()).toBe(true);
  });

  it('#2693 請假的堂不算有課：全請假 → todayStart null、todayLeave true；一堂請假 → 另一堂的時間', () => {
    const leave = { status: 'on_leave', checkedInAt: null };
    const sessions = vi.fn((childId: string) =>
      of({
        data:
          childId === 'a'
            ? [{ date: TODAY, status: 'scheduled', startTime: '16:00:00', attendance: leave }]
            : [
                { date: TODAY, status: 'scheduled', startTime: '15:00:00', attendance: leave },
                { date: TODAY, status: 'scheduled', startTime: '18:00:00', attendance: null },
              ],
      }),
    );
    const svc = setup(
      [
        { id: 'a', name: '甲' },
        { id: 'b', name: '乙' },
      ],
      vi.fn(() => of(meta(0))),
      sessions,
    );
    svc.refresh();
    expect(svc.dues().map((d) => [d.todayStart, d.todayLeave])).toEqual([
      [null, true],
      ['18:00', false],
    ]);
  });
});

describe('pickDefaultChild（#2651 N-16）', () => {
  const kids = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const row = (id: string, over: object = {}) => ({
    id,
    name: id,
    totalDue: 0,
    pending: 0,
    overdueSince: null,
    paymentInfo: [],
    todayStart: null,
    ...over,
  });

  it('有待繳但還沒逾期不算逾期；逾期已繳清（totalDue 0）也不算', () => {
    expect(
      pickDefaultChild(
        kids,
        [row('a', { totalDue: 500 }), row('b', { overdueSince: '2026-07-01' }), row('c')],
        'c',
      ),
    ).toBe('c');
  });

  it('清單是空的（摘要全讀失敗）→ 上次看的，不在清單就第一個', () => {
    expect(pickDefaultChild(kids, [], 'b')).toBe('b');
    expect(pickDefaultChild(kids, [], 'gone')).toBe('a');
  });
});
