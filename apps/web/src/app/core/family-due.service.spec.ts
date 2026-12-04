import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { ChildScopeService } from './child-scope.service';
import { FamilyDueService, pickDefaultChild } from './family-due.service';
import { ParentAttendanceService } from './parent-attendance.service';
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
    nextDue: '2026-12-10',
    paymentInfo: [{ campusName: null, text: `帳戶${totalDue}` }],
    contacts: [{ campusName: `分校${totalDue}`, phone: `02-${totalDue}`, businessHours: null }],
  },
});

function setup(
  kids: Array<{ id: string; name: string }>,
  list: ReturnType<typeof vi.fn>,
  sessions: ReturnType<typeof vi.fn> = noSessions,
  checkins: ReturnType<typeof vi.fn> = vi.fn(),
) {
  TestBed.configureTestingModule({
    providers: [
      { provide: ChildScopeService, useValue: { children: () => kids } },
      { provide: ParentBillingService, useValue: { list } },
      { provide: ParentSessionsService, useValue: { list: sessions } },
      { provide: ParentAttendanceService, useValue: { checkins } },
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
    // #2651：帳戶資訊跟著存（怎麼繳看全家）；繳費頁重做 Q2／Q6：nextDue 與電話也跟著存
    expect(svc.dues()[1].paymentInfo).toEqual([{ campusName: null, text: '帳戶900' }]);
    expect(svc.dues()[1].nextDue).toBe('2026-12-10');
    expect(svc.dues()[1].contacts).toEqual([
      { campusName: '分校900', phone: '02-900', businessHours: null },
    ]);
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
    expect(svc.failedIds()).toEqual(new Set(['a']));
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
    // 課表讀不到不算帳單讀不到
    expect(svc.failedIds().size).toBe(0);
  });

  it('#2693 請假的堂不算有課：全請假 → todayStart null；一堂請假 → 另一堂的時間', () => {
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
    expect(svc.dues().map((d) => d.todayStart)).toEqual([null, '18:00']);
  });
});

describe('FamilyDueService：首頁「其他孩子」（#2735 D）', () => {
  const KIDS = [
    { id: 'a', name: '甲' },
    { id: 'b', name: '乙' },
  ];

  it('帳單讀不到進 failedIds（不進 dues）；課表照樣存，兩支各自失敗', () => {
    const list = vi.fn((q: { childId: string }) =>
      q.childId === 'a' ? throwError(() => new Error('boom')) : of(meta(500)),
    );
    const sessions = vi.fn((id: string) =>
      id === 'b'
        ? throwError(() => new Error('boom'))
        : of({ data: [{ date: TODAY, status: 'scheduled', startTime: '17:00:00', changes: [] }] }),
    );
    const svc = setup(KIDS, list, sessions);
    svc.refresh();
    expect([...svc.failedIds()]).toEqual(['a']);
    expect(svc.dues().map((d) => d.id)).toEqual(['b']);
    expect(svc.todaySessions().get('a')).toHaveLength(1);
    expect(svc.todaySessions().get('b')).toBeNull();
  });

  it('loadArrivals：每個孩子只打一次；讀不到存 null；resetArrivals 後重打', () => {
    const checkins = vi.fn((id: string) =>
      id === 'b'
        ? throwError(() => new Error('boom'))
        : of({ data: [{ date: TODAY, time: '16:50' }], dailyCheckinCampusIds: ['x'] }),
    );
    const svc = setup(KIDS, vi.fn(), noSessions, checkins);
    svc.loadArrivals(['a', 'b']);
    svc.loadArrivals(['a', 'b']);
    expect(checkins).toHaveBeenCalledTimes(2);
    expect(svc.arrivals().get('a')?.time).toBe('16:50');
    expect([...(svc.arrivals().get('a')?.dailyCampusIds ?? [])]).toEqual(['x']);
    expect(svc.arrivals().get('b')).toBeNull();
    svc.resetArrivals();
    svc.loadArrivals(['a']);
    expect(checkins).toHaveBeenCalledTimes(3);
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
    nextDue: null,
    paymentInfo: [],
    contacts: [],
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
