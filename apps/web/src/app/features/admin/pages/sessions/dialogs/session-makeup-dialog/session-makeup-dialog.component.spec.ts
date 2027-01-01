import { TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { MessageService } from 'primeng/api';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';

import {
  SessionsService,
  type MakeupAttendee,
  type MakeupCandidate,
  type Session,
} from '@core/sessions.service';
import { SystemClockService } from '@core/system-clock.service';
import { SessionMakeupDialogComponent } from './session-makeup-dialog.component';

describe('SessionMakeupDialogComponent', () => {
  const candidates: MakeupCandidate[] = [
    { id: 'c1', sessionDate: '2026-09-04', startTime: '19:00', endTime: '21:00' },
    { id: 'c2', sessionDate: '2026-09-11', startTime: '19:00', endTime: '21:00' },
  ];

  const session = {
    id: 's1',
    sessionDate: '2026-09-20',
    startTime: '19:00',
    endTime: '21:00',
    makeupFor: null,
  } as unknown as Session;
  /** 已經在補 8/28 那堂 */
  const linked = {
    ...session,
    makeupFor: { id: 'c0', sessionDate: '2026-08-28', status: 'cancelled' },
  } as unknown as Session;

  const kid = (studentId: string, name: string, over: Partial<MakeupAttendee> = {}) => ({
    studentId,
    name,
    checked: true,
    attended: false,
    onLeave: false,
    notes: [],
    sessionsLeft: null,
    meal: null,
    refundTwice: false,
    unmarked: false,
    decision: null,
    parentReachable: true,
    ...over,
  });

  let listSpy: ReturnType<typeof vi.fn>;
  let setSpy: ReturnType<typeof vi.fn>;
  let clearSpy: ReturnType<typeof vi.fn>;
  let rosterSpy: ReturnType<typeof vi.fn>;
  let close: ReturnType<typeof vi.fn>;
  let add: ReturnType<typeof vi.fn>;

  let currentSpy: ReturnType<typeof vi.fn>;
  let updateSpy: ReturnType<typeof vi.fn>;

  function create(
    data: { session: Session } = { session },
    current: MakeupAttendee[] = [],
    now = '2026-09-15T12:00:00+08:00',
  ) {
    TestBed.resetTestingModule();
    listSpy = vi.fn().mockReturnValue(of({ data: candidates }));
    setSpy = vi.fn().mockReturnValue(of({ notified: true }));
    clearSpy = vi.fn().mockReturnValue(of({}));
    rosterSpy = vi.fn().mockReturnValue(
      of({
        data: [kid('hua', '小華'), kid('ming', '小明', { checked: false, meal: 'cancel' })],
        suspended: [],
      }),
    );
    currentSpy = vi.fn().mockReturnValue(of({ data: current, suspended: [] }));
    updateSpy = vi.fn().mockReturnValue(of({ data: { added: 0, removed: 1, notified: true } }));
    close = vi.fn();
    add = vi.fn();
    TestBed.configureTestingModule({
      imports: [SessionMakeupDialogComponent],
      providers: [
        { provide: DynamicDialogConfig, useValue: { data } },
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: MessageService, useValue: { add } },
        {
          provide: SessionsService,
          useValue: {
            listMakeupCandidates: listSpy,
            listMakeupAttendees: rosterSpy,
            setMakeup: setSpy,
            clearMakeup: clearSpy,
            listAttendees: currentSpy,
            updateAttendees: updateSpy,
          },
        },
        {
          provide: SystemClockService,
          useValue: { todayTaipei: () => now.slice(0, 10), nowEpochMs: () => Date.parse(now) },
        },
      ],
    });
    const fixture = TestBed.createComponent(SessionMakeupDialogComponent);
    fixture.detectChanges();
    return fixture;
  }

  /**
   * **前端不再過濾一次。** 排除條件（「還沒被補過」）在後端，而後端重用的是
   * 跟 DB partial unique index 同一份判定。前端加第三個載體就會漂移 ——
   * 那支 migration 正上方寫著後果：清單會列出索引會拒絕的選項，或藏起補得成的。
   */
  it('原樣顯示端點回的候選，不自己再篩一次', () => {
    const f = create();
    const options = (
      f.componentInstance as unknown as { options: () => { value: string }[] }
    ).options();

    expect(listSpy).toHaveBeenCalledWith('s1');
    expect(options.map((o) => o.value)).toEqual(['c1', 'c2']);
  });

  it('指定成功後回報 refresh', () => {
    const f = create();
    const c = f.componentInstance as unknown as {
      select: (v: string) => void;
      submit: () => void;
    };
    c.select('c1');
    c.submit();

    expect(rosterSpy).toHaveBeenCalledWith('c1', { sessionId: 's1' });
    expect(setSpy).toHaveBeenCalledWith('s1', 'c1', ['hua']);
    expect(close).toHaveBeenCalledWith('refresh');
    expect(add).toHaveBeenCalledTimes(1);
  });

  const lines = (f: { nativeElement: unknown }) =>
    [...(f.nativeElement as HTMLElement).querySelectorAll('[data-testid="roster-effects"] li')].map(
      (li) => li.textContent!.trim(),
    );
  /** 名單上的人 */
  const listed = (f: { nativeElement: unknown }) =>
    [...(f.nativeElement as HTMLElement).querySelectorAll('[data-testid="roster-person"]')].map(
      (row) => row.querySelector('span')!.textContent!.trim(),
    );
  const row = (f: { nativeElement: unknown }, name: string) =>
    [
      ...(f.nativeElement as HTMLElement).querySelectorAll(
        '[data-testid="roster-person"], [data-testid="roster-other"]',
      ),
    ].find((r) => r.querySelector('span')!.textContent!.trim() === name);
  /** 在名單上就拿掉，不在就加進來 */
  const move = (
    f: { nativeElement: unknown; detectChanges: () => void },
    ...people: readonly string[]
  ) => {
    const el = f.nativeElement as HTMLElement;
    const find = (name: string) =>
      el.querySelector<HTMLButtonElement>(
        `[aria-label="拿掉${name}"], [aria-label="把${name}加進來"]`,
      );
    for (const name of people) {
      if (!find(name)) el.querySelector<HTMLButtonElement>('[data-testid="roster-more"]')!.click();
      f.detectChanges();
      find(name)!.click();
      f.detectChanges();
    }
  };
  const why = (f: { nativeElement: unknown }) =>
    [
      ...(f.nativeElement as HTMLElement).querySelectorAll('[data-testid="roster-why-not"] li p'),
    ].map((x) => x.textContent!.trim());
  const button = (f: { nativeElement: unknown }) =>
    (f.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('[data-testid="op-submit"]')!;
  const act = (f: { componentInstance: unknown }) =>
    f.componentInstance as unknown as { select: (v: string) => void; submit: () => void };

  it('第一次指定：選了停課才列學生；改勾後送改過的，寫誰會收到什麼、誰的餐會取消', () => {
    const f = create();
    expect(f.nativeElement.querySelector('[data-testid="makeup-roster"]')).toBeNull();
    expect(button(f).disabled).toBe(true);
    act(f).select('c1');
    f.detectChanges();
    expect(lines(f)).toEqual([
      '名單上有 1 位的家長會收到補課通知。',
      '小明的家長會收到「不用來」的通知。',
      '小明 9/20 的餐會取消。',
    ]);
    move(f, '小明', '小華');
    expect(lines(f)).toEqual([
      '名單上有 1 位的家長會收到補課通知。',
      '小華的家長會收到「不用來」的通知。',
    ]);
    act(f).submit();
    expect(setSpy).toHaveBeenCalledWith('s1', 'c1', ['ming']);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('一位都不剩：說明、不能送', () => {
    const f = create();
    act(f).select('c1');
    f.detectChanges();
    move(f, '小華');
    expect(f.nativeElement.querySelector('[data-testid="roster-empty"]').textContent.trim()).toBe(
      '名單上至少要有一位，才能儲存。',
    );
    expect(button(f).disabled).toBe(true);
  });

  describe('上完才第一次指定', () => {
    const after = '2026-09-21T12:00:00+08:00';
    const open = (data: MakeupAttendee[], now = after) => {
      const f = create({ session }, [], now);
      rosterSpy.mockReturnValue(of({ data, suspended: [] }));
      act(f).select('c1');
      f.detectChanges();
      return f;
    };
    const came = { checked: true, attended: true };
    const absent = { checked: false };

    it('名單只有出席的；沒來的寫到哪裡處理，漏點的可以加進來', () => {
      const f = open([kid('hua', '小華', came), kid('ming', '小明', absent)]);
      expect(listed(f)).toEqual(['小華']);
      expect(f.nativeElement.textContent).toContain('這堂算補課的學生（1 位）');
      expect(lines(f)).toEqual(['名單上有 1 位的家長會收到通知，知道這堂算補課，不用再來一次。']);
      expect(why(f)).toEqual(['小明沒有來，所以還沒有補到課。之後請到「停課沒補課」處理。']);
      move(f, '小明');
      expect([listed(f), why(f)]).toEqual([['小華', '小明'], []]);
      button(f).click();
      expect(setSpy).toHaveBeenCalledWith('s1', 'c1', ['hua', 'ming']);
    });

    it.each([
      [
        '整堂',
        [kid('hua', '小華', { ...absent, unmarked: true }), kid('m', '小明', { unmarked: true })],
        '這堂課還沒有點名。請先點名，再指定成補課。',
      ],
      [
        '一部分',
        [kid('hua', '小華', came), kid('ming', '小明', { ...absent, unmarked: true })],
        '小明還沒有點名。請先點完，再指定成補課。',
      ],
    ])('%s還沒點名：說明、不列名單、不能存', (_n, data, text) => {
      const f = open(data);
      const problem = f.nativeElement.querySelector('[data-testid="roster-problem"]');
      expect(problem.textContent.trim()).toBe(text);
      expect(listed(f)).toEqual([]);
      expect(button(f).disabled).toBe(true);
    });

    it('沒有人來：說明、仍可加人', () => {
      const f = open([kid('hua', '小華', absent)]);
      expect(f.nativeElement.textContent).toContain('這堂課沒有人來。');
      expect(button(f).disabled).toBe(true);
      move(f, '小華');
      expect(button(f).disabled).toBe(false);
    });
  });

  it('家長沒有帳號：不算在收到通知的人數裡，存檔前寫打電話，存好再提醒一次', () => {
    const f = create();
    rosterSpy.mockReturnValue(
      of({
        data: [
          kid('hua', '小華'),
          kid('an', '小安', { parentReachable: false }),
          kid('ming', '小明', { checked: false, parentReachable: false }),
        ],
        suspended: [],
      }),
    );
    act(f).select('c1');
    f.detectChanges();
    const call = [
      '小安的家長沒有帳號，收不到通知，請打電話告訴家長，小安要來補課。',
      '小明的家長沒有帳號，收不到通知，請打電話告訴家長，小明不用來了。',
    ];
    expect(lines(f)).toEqual(['名單上有 1 位的家長會收到補課通知。', ...call]);
    button(f).click();
    expect(add).toHaveBeenLastCalledWith(expect.objectContaining({ detail: call.join('') }));
  });

  it('上完才指定，家長沒有帳號：打電話說這堂算補課，不說要來', () => {
    const f = create({ session }, [], '2026-09-21T12:00:00+08:00');
    const came = { attended: true, parentReachable: false };
    const absent = { checked: false, parentReachable: false };
    rosterSpy.mockReturnValue(
      of({ data: [kid('hua', '小華', came), kid('ming', '小明', absent)], suspended: [] }),
    );
    act(f).select('c1');
    f.detectChanges();
    expect(lines(f)).toEqual(['小華的家長沒有帳號，收不到通知，請打電話告訴家長，這堂算補課。']);
  });

  describe('改名單', () => {
    const now = [
      kid('an', '小安', { attended: true }),
      kid('hua', '小華', { meal: 'billed' }),
      kid('ming', '小明', {
        checked: false,
        notes: ['refunded', 'no_sessions_left'],
        sessionsLeft: -1,
      }),
    ] as MakeupAttendee[];

    it('開起來是現在的名單，不重算預設；沒改不能存', () => {
      const f = create({ session: linked }, now);
      expect(currentSpy).toHaveBeenCalledWith('s1');
      expect(rosterSpy).not.toHaveBeenCalled();
      expect(listed(f)).toEqual(['小安', '小華']);
      expect(why(f)).toEqual(['小明不用補，這堂已經退錢了。']);
      expect(lines(f)).toEqual(['名單還沒有改。']);
      expect(button(f).disabled).toBe(true);
    });

    it('已出席的沒有「拿掉」；堂數負的只寫用完、不印數字', () => {
      const f = create({ session: linked }, now);
      expect(row(f, '小安')!.querySelector('button')).toBeNull();
      move(f, '小明');
      const ming = row(f, '小明')!.textContent!;
      expect(ming).toContain('這堂已經退過錢，來補課不會自動收回・堂數用完');
      expect(ming).not.toMatch(/\d/);
    });

    it('只寫有變的人；存檔走改名單，不重新指定', () => {
      const f = create({ session: linked }, now);
      move(f, '小華', '小明');
      expect(lines(f)).toEqual([
        '小明的家長會收到補課通知。',
        '小明那天要吃飯的話，餐要另外訂。',
        '小華的家長會收到「不用來」的通知。',
        '小華 9/20 的餐已經開進帳單，不會取消；要退請到帳單按「退費」。',
      ]);
      button(f).click();
      expect(updateSpy).toHaveBeenCalledWith('s1', ['an', 'ming']);
      expect(setSpy).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledWith('refresh');
    });

    it('名單存了、通知沒發出去：要說', () => {
      const f = create({ session: linked }, now);
      updateSpy.mockReturnValue(of({ data: { added: 0, removed: 1, notified: false } }));
      move(f, '小華');
      button(f).click();
      expect(add).toHaveBeenLastCalledWith(expect.objectContaining({ summary: '通知沒有發出去' }));
    });

    it('換補另一堂：名單重讀，走指定補課', () => {
      const f = create({ session: linked }, now);
      // 在原本名單上改過的，換一堂就不算了
      move(f, '小華', '小明');
      act(f).select('c1');
      f.detectChanges();
      expect(rosterSpy).toHaveBeenCalledWith('c1', { sessionId: 's1' });
      act(f).submit();
      expect(setSpy).toHaveBeenCalledWith('s1', 'c1', ['hua']);
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it('標題跟選單的入口一致，選了別堂也不變', () => {
      const titled = (s: Session, current: MakeupAttendee[]) => {
        const f = create({ session: s }, current);
        const text = () => (f.nativeElement as HTMLElement).textContent!;
        const before = [text().includes('改補課'), text().includes('指定補課')];
        act(f).select('c1');
        f.detectChanges();
        expect([text().includes('改補課'), text().includes('指定補課')]).toEqual(before);
        return before;
      };
      expect(titled(linked, now)).toEqual([true, false]);
      expect(titled(session, [])).toEqual([false, true]);
      expect(titled(session, now)).toEqual([false, true]);
    });

    it('解除過連結、名單還在：照樣能改', () => {
      const f = create({ session }, now);
      move(f, '小明');
      button(f).click();
      expect(updateSpy).toHaveBeenCalledWith('s1', ['an', 'hua', 'ming']);
    });

    it('已經上完：仍可加人，不寫「不用來」與訂餐；不能解除', () => {
      const f = create({ session: linked }, now, '2026-09-21T12:00:00+08:00');
      move(f, '小明', '小華');
      expect(lines(f)).toContain('小明的家長會收到通知，知道這堂算補課，不用再來一次。');
      expect(lines(f).join()).not.toMatch(/「不用來」|另外訂/);
      expect(f.nativeElement.textContent).not.toContain('不算補課');
    });

    // 今天的餐可能已經訂出去；帳單的退餐費也只能退明天以後的
    it('今天這堂：餐照收，已開帳的也不叫他去退；四位以上寫幾位', () => {
      const today = [
        kid('a', '甲', { meal: 'today' }),
        kid('b', '乙', { meal: 'billed' }),
        kid('c', '丙'),
        kid('d', '丁'),
        kid('e', '戊'),
      ] as MakeupAttendee[];
      const f = create({ session: linked }, today, '2026-09-20T12:00:00+08:00');
      move(f, '甲', '乙', '丙', '丁');
      expect(lines(f)).toEqual([
        '甲、乙等 4 位的家長會收到「不用來」的通知。',
        '甲今天的餐照收。',
        '乙今天的餐已經開進帳單，照收。',
      ]);
    });

    // 餐不會取消的要知道是誰，才去退得到（反方席 12-27 第 5 點）
    it('餐照收、已開進帳單的，四位以上也把名字全列出來', () => {
      const kids = [...'甲乙丙丁戊己庚辛'].map((name, i) =>
        kid(name, name, { meal: i < 4 ? 'today' : 'billed' }),
      );
      const people = [...kids, kid('z', '壬')] as MakeupAttendee[];
      const shown = (at: string) => {
        const f = create({ session: linked }, people, at);
        move(f, ...kids.map((k) => k.name));
        return lines(f);
      };
      expect(shown('2026-09-20T12:00:00+08:00')).toEqual([
        '甲、乙等 8 位的家長會收到「不用來」的通知。',
        '甲、乙、丙、丁今天的餐照收。',
        '戊、己、庚、辛今天的餐已經開進帳單，照收。',
      ]);
      expect(shown('2026-09-18T12:00:00+08:00')).toContain(
        '戊、己、庚、辛 9/20 的餐已經開進帳單，不會取消；要退請到帳單按「退費」。',
      );
    });

    // 指錯了上完才發現：換得過去，但錢可能多退，存檔前要講清楚（反方席 12-31）
    it('上完才換補另一堂：可以換、不給解除；原本那堂回清單，多退的人點名提醒', () => {
      const f = create({ session: linked }, now, '2026-09-21T12:00:00+08:00');
      const el = f.nativeElement as HTMLElement;
      expect(el.querySelector('p-select')!.classList).not.toContain('p-disabled');
      expect(el.textContent).not.toContain('不算補課');
      rosterSpy.mockReturnValue(
        of({
          data: [
            kid('a', '甲', { notes: ['refunded'], refundTwice: true }),
            kid('b', '乙', { notes: ['suspended_unbilled'], refundTwice: true }),
            kid('c', '丙', { notes: ['refunded'] }),
            kid('d', '丁', { notes: ['refunded'], refundTwice: true, checked: false }),
          ],
          suspended: [],
        }),
      );
      act(f).select('c1');
      f.detectChanges();
      const to = '9/4';
      expect(lines(f)).toEqual(
        expect.arrayContaining([
          '換過去後，8/28 變回沒有補課，會回到「停課沒補課」。',
          `甲 ${to} 已經退過錢。換過去後，8/28 會回到「停課沒補課」，那堂請選「不退」，不然會退兩堂。`,
          `乙 ${to} 那堂沒收過錢。換過去後，8/28 會回到「停課沒補課」，那堂請選「不退」，不然等於兩堂都沒收。`,
        ]),
      );
      expect(el.textContent).toContain('停權，那堂沒收費');
      setSpy.mockReturnValue(of({ notified: true, financeNotified: false }));
      button(f).click();
      expect(setSpy).toHaveBeenCalledWith('s1', 'c1', ['a', 'b', 'c']);
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '財務沒有收到通知' }));
    });

    it('還沒選別堂：不寫換補的事，還沒上的照樣可以解除', () => {
      const f = create({ session: linked }, now);
      expect(lines(f).join()).not.toContain('換過去後');
      expect(
        (f.nativeElement as HTMLElement)
          .querySelector('[data-testid="makeup-unlink"] p')!
          .textContent!.trim(),
      ).toBe(
        '按「不算補課」以後，這堂就不算補 8/28 的課了，8/28 會回到「停課沒補課」。來上課的名單不會變，也不會通知家長。',
      );
    });

    // 上完了還沒點名的，選單一樣給得到這個視窗
    it('上完、還不是補課：照樣能第一次指定', () => {
      const select = (f: { nativeElement: unknown }) =>
        (f.nativeElement as HTMLElement).querySelector('p-select')!;
      const after = '2026-09-21T12:00:00+08:00';
      const f = create({ session }, [], after);
      expect(select(f).classList).not.toContain('p-disabled');
      act(f).select('c1');
      f.detectChanges();
      expect(lines(f).join()).not.toContain('不用來');
      button(f).click();
      expect(setSpy).toHaveBeenCalledWith('s1', 'c1', ['hua']);
    });

    it('讀不到現在的名單：說明、不能存', () => {
      const f = create({ session: linked }, now);
      currentSpy.mockReturnValue(throwError(() => new Error('x')));
      const g = TestBed.createComponent(SessionMakeupDialogComponent);
      g.detectChanges();
      expect(g.nativeElement.textContent).toContain('讀不到現在的補課名單');
      expect(button(g).disabled).toBe(true);
      f.destroy();
    });
  });

  it('沒有學生可以排：說明原因、不能送', () => {
    const f = create();
    rosterSpy.mockReturnValue(of({ data: [] }));
    const c = f.componentInstance as unknown as { select: (v: string) => void; submit: () => void };
    c.select('c1');
    f.detectChanges();
    const el = f.nativeElement as HTMLElement;
    expect(el.textContent).toContain('沒有學生需要補這堂課。');
    expect(el.querySelector<HTMLButtonElement>('[data-testid="op-submit"]')!.disabled).toBe(true);
    c.submit();
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('名單存了、通知沒發出去：請他自己告訴沒排到的', () => {
    const f = create();
    setSpy.mockReturnValue(of({ notified: false }));
    const c = f.componentInstance as unknown as { select: (v: string) => void; submit: () => void };
    c.select('c1');
    c.submit();
    expect(add).toHaveBeenLastCalledWith(
      expect.objectContaining({ severity: 'warn', summary: '通知沒有發出去' }),
    );
    expect(close).toHaveBeenCalledWith('refresh');
  });

  it('別的 409（例如平常排定的課）：照後端的原因說，不說成已經有補課', () => {
    const f = create();
    setSpy.mockReturnValue(
      throwError(() => ({ status: 409, error: { error: '後端的原因', code: 'OTHER' } })),
    );
    const c = f.componentInstance as unknown as { select: (v: string) => void; submit: () => void };
    c.select('c1');
    c.submit();
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ detail: '後端的原因' }));
    expect(rosterSpy).toHaveBeenCalledTimes(2);
  });

  it('解除連結不帶名單', () => {
    const f = create({ session: linked });
    (f.componentInstance as unknown as { clearLink: () => void }).clearLink();
    expect(clearSpy).toHaveBeenCalledWith('s1');
    expect(setSpy).not.toHaveBeenCalled();
  });

  /**
   * **這一段在正常流程裡看起來永遠不會發生 —— 但它不是死碼。**
   *
   * 清單已經隱藏了「已經被補過的」，所以使用者選不到那種選項。這個分支防的是
   * **時間差**：兩個人同時對同一堂停課指定補課，兩邊清單都顯示它可補，
   * 先送出的成功、後送出的撞上 DB 的 partial unique index。
   *
   * 1:1 是**資料層**強制的，清單只是快照 —— 所以提示必須**承接後端的 409**，
   * 前端自己判斷不出來。**沒有這條測試，下一個人很可能把那段當死碼刪掉。**
   */
  it('撞到 409 時提示並重新載入清單，不是當成一般錯誤', () => {
    const f = create();
    setSpy.mockReturnValue(
      throwError(() => ({ status: 409, error: { code: 'MAKEUP_TARGET_ALREADY_COVERED' } })),
    );
    const c = f.componentInstance as unknown as {
      select: (v: string) => void;
      submit: () => void;
    };
    c.select('c1');
    c.submit();

    const toast = add.mock.calls.map((call) => call[0])[0] as { severity: string; summary: string };
    expect(toast.severity).toBe('warn');
    expect(toast.summary).toContain('已經有補課');
    // 重新取清單，讓被別人補走的那個選項消失
    expect(listSpy).toHaveBeenCalledTimes(2);
    // 沒有關掉對話框 —— 使用者要重選
    expect(close).not.toHaveBeenCalled();
  });

  it('非 409 的失敗走一般錯誤訊息，不會重新載入清單', () => {
    const f = create();
    setSpy.mockReturnValue(throwError(() => ({ status: 500, error: { error: '設定補課失敗' } })));
    const c = f.componentInstance as unknown as {
      select: (v: string) => void;
      submit: () => void;
    };
    c.select('c1');
    c.submit();

    expect((add.mock.calls[0][0] as { severity: string }).severity).toBe('error');
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  /** 空清單有好幾個成因，使用者分不出來，所以都講 */
  it('沒有可以選的停課：說明原因', () => {
    const f = create();
    listSpy.mockReturnValue(of({ data: [] }));
    const g = TestBed.createComponent(SessionMakeupDialogComponent);
    g.detectChanges();
    expect(g.nativeElement.textContent).toContain('停課已經有別堂在補的不會出現');
    expect(g.nativeElement.textContent).toContain('平常排定的課也不能當補課');
    f.destroy();
  });
});
