import { TestBed } from '@angular/core/testing';
import { CampusContextService } from '@core/campus-context.service';
import type { Session } from '@core/sessions.service';
import { ScheduleListComponent } from './schedule-list.component';

describe('ScheduleListComponent —— 手機長按（#1174 G3）', () => {
  const s = {
    id: 's1',
    className: '數學A',
    sessionDate: '2026-10-07',
    startTime: '17:00',
    endTime: '18:00',
    teacherName: '林',
    status: 'scheduled',
    campusName: '總校',
  } as Session;

  function setup(opts: { picking?: boolean; selected?: boolean; compact?: boolean } = {}) {
    vi.useFakeTimers();
    const fixture = TestBed.createComponent(ScheduleListComponent);
    fixture.componentRef.setInput('groups', [{ start: '17:00', sessions: [s] }]);
    fixture.componentRef.setInput('now', new Date(2026, 9, 7, 9));
    fixture.componentRef.setInput('picking', !!opts.picking);
    fixture.componentRef.setInput('compact', !!opts.compact);
    if (opts.selected) fixture.componentRef.setInput('selectedIds', new Set([s.id]));
    fixture.detectChanges();
    const long = vi.fn();
    const menu = vi.fn();
    fixture.componentInstance.longPress.subscribe(long);
    fixture.componentInstance.menu.subscribe(menu);
    const main = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
      'button[aria-label$="看看能做什麼"]',
    )!;
    const press = (pointerType: string) =>
      main.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerType }));
    const el = fixture.nativeElement as HTMLElement;
    return { main, press, long, menu, el };
  }

  afterEach(() => vi.useRealTimers());

  it('手指按住 500ms：勾起這堂；放開後那一下 click 不開選單', () => {
    const { main, press, long, menu } = setup();
    press('touch');
    vi.advanceTimersByTime(500);
    expect(long).toHaveBeenCalledWith('s1');
    main.click();
    expect(menu).not.toHaveBeenCalled();
    main.click(); // 下一次普通點按照常開選單
    expect(menu).toHaveBeenCalledTimes(1);
  });

  it('每一列掛 data-session-card（跑馬燈點單堂要標的外框），⋯ 鈕在它裡面', () => {
    const { el } = setup({ compact: true });
    const card = el.querySelector('[data-session-card="s1"]')!;
    expect(card).not.toBeNull();
    expect(card.querySelector('[data-session-menu="s1"]')).not.toBeNull();
  });

  it('按不到 500ms 就放開、或捲動（pointercancel）：照常是點一下', () => {
    const { main, press, long, menu } = setup();
    press('touch');
    vi.advanceTimersByTime(300);
    main.dispatchEvent(new Event('pointercancel'));
    vi.advanceTimersByTime(500);
    expect(long).not.toHaveBeenCalled();
    main.click();
    expect(menu).toHaveBeenCalledTimes(1);
  });

  // #1620：手機的勾選欄是 hidden，display:none 不佔 grid 格子 —— 三欄的話 ⋯ 會落進中間那欄、
  // 貼在班名旁邊。手機要兩欄（內容撐滿、⋯ 貼右緣，A6 x≈322），桌機才三欄
  it('手機兩欄、桌機三欄：⋯ 貼卡片右緣', () => {
    const { main } = setup({ picking: false });
    const row = main.parentElement!;
    expect(row.classList.contains('grid-cols-[minmax(0,1fr)_auto]')).toBe(true);
    expect(row.classList.contains('wide:grid-cols-[auto_minmax(0,1fr)_auto]')).toBe(true);
  });

  // 12-04：批次模式（含手機長按進來）手機也出勾選框 —— 那就是「進了批次」的回饋，三欄
  it('批次模式：手機也出勾選框、三欄', () => {
    const { main } = setup({ picking: true });
    const row = main.parentElement!;
    expect(row.classList.contains('grid-cols-[auto_minmax(0,1fr)_auto]')).toBe(true);
    expect(row.querySelector('label')!.classList.contains('hidden')).toBe(false);
  });

  // #2621 C-26：桌機勾選框一直在、平常淡淡的（原 #1923 不在模式就沒有）
  describe('桌機勾選框平常淡、勾選課堂或已勾才實（#2621 C-26）', () => {
    const pickCell = (el: HTMLElement) =>
      el.querySelector('input[type="checkbox"]')!.closest('label')!;
    it('平常：桌機三欄、勾選框在但淡', () => {
      const { main, el } = setup();
      expect(
        main.parentElement!.classList.contains('wide:grid-cols-[auto_minmax(0,1fr)_auto]'),
      ).toBe(true);
      expect(pickCell(el).classList).toContain('wide:grid');
      expect(pickCell(el).classList).toContain('opacity-40');
    });
    it('勾選課堂模式、或這堂已勾：不淡', () => {
      expect(pickCell(setup({ picking: true }).el).classList).not.toContain('opacity-40');
      expect(pickCell(setup({ selected: true }).el).classList).not.toContain('opacity-40');
    });
  });

  describe('課塊上露出動作（#2621 C-26）', () => {
    function mount(over: Partial<Session>, compact = false) {
      const fixture = TestBed.createComponent(ScheduleListComponent);
      fixture.componentRef.setInput('groups', [{ start: '17:00', sessions: [{ ...s, ...over }] }]);
      fixture.componentRef.setInput('now', new Date(2026, 9, 7, 17, 30));
      fixture.componentRef.setInput('compact', compact);
      fixture.detectChanges();
      const act = vi.fn();
      fixture.componentInstance.act.subscribe(act);
      const btn = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
        '[data-testid="block-action"]',
      );
      return { btn, act };
    }
    it.each([
      [{ status: 'cancelled' }, '加開補課', 'makeup'],
      [{ eventId: 'e1' }, '點名', 'attendance'],
      [{ assignmentStatus: 'unassigned', startTime: '18:00' }, '指派', 'assign'],
    ] as const)('%o → 露「%s」，點了發 %s', (over, label, key) => {
      for (const compact of [false, true]) {
        const { btn, act } = mount(over as Partial<Session>, compact);
        expect(btn!.textContent!.trim()).toBe(label);
        btn!.click();
        expect(act).toHaveBeenCalledWith(expect.objectContaining({ key }));
      }
    });
    it('按鈕高 44、底色畫小一圈，hover 不加底線；整列上下置中（#3597）', () => {
      const { btn } = mount({ eventId: 'e1' });
      expect(btn!.className).toContain('min-h-11');
      expect(btn!.className).toContain('hover:no-underline');
      const row = btn!.closest('[data-session-card]')!;
      expect(row.classList).toContain('items-center');
      for (const b of [btn!, row.querySelector('[data-session-menu]')!]) {
        expect(b.classList).toContain('hover-pad');
        expect(b.className).not.toMatch(/(^| )hover:bg-/);
      }
    });
    it('週視圖窄欄也一樣：〔點名〕「⋯」底色畫小一圈（#3597）', () => {
      const { btn } = mount({ eventId: 'e1' }, true);
      expect(btn!.className).toContain('min-h-11');
      const row = btn!.closest('[data-session-card]')!;
      for (const b of [btn!, row.querySelector('button[aria-label$="的操作"]')!]) {
        expect(b.classList).toContain('hover-pad');
        expect(b.className).not.toMatch(/(^| )hover:bg-/);
      }
    });
    it('沒有該做的事（點過名、有老師）：不露', () => {
      expect(mount({ eventId: 'e1', attendanceTakenAt: '2026-10-07T09:00:00Z' }).btn).toBeNull();
    });
  });

  it('週視圖窄欄（compact）也有 ⋯（A6 `.wc .li__more`），按了發 menu', () => {
    const { el, menu } = setup({ compact: true });
    const more = el.querySelector<HTMLButtonElement>('button[aria-label="數學A 的操作"]')!;
    expect(more).not.toBeNull();
    more.click();
    expect(menu).toHaveBeenCalledTimes(1);
  });

  it('開始時間分組不是 landmark（A6 `.lg` 是 div）', () => {
    const { el } = setup();
    expect(el.querySelector('section')).toBeNull();
  });

  // #1786：舊寫法 `pressed && $event.preventDefault()` 在沒長按時值是 false，Angular 照樣擋掉
  it('沒長按時右鍵選單照常出（不 preventDefault）；長按中才擋', () => {
    const { main, press } = setup();
    const ctx = () => {
      const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      main.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(ctx()).toBe(false);

    press('touch');
    vi.advanceTimersByTime(500);
    expect(ctx()).toBe(true);
  });

  it('滑鼠沒有長按', () => {
    const { press, long } = setup();
    press('mouse');
    vi.advanceTimersByTime(1000);
    expect(long).not.toHaveBeenCalled();
  });
});

describe('ScheduleListComponent —— 分校名只在看全部分校時寫', () => {
  const s = {
    id: 's1',
    className: '數學A',
    sessionDate: '2026-10-07',
    startTime: '17:00',
    endTime: '18:00',
    teacherName: '林',
    status: 'scheduled',
    campusName: '總校',
  } as Session;

  const render = (campusId: string | null) => {
    TestBed.configureTestingModule({
      providers: [{ provide: CampusContextService, useValue: { id: () => campusId } }],
    });
    const fixture = TestBed.createComponent(ScheduleListComponent);
    fixture.componentRef.setInput('groups', [{ start: '17:00', sessions: [s] }]);
    fixture.componentRef.setInput('now', new Date(2026, 9, 7, 9));
    fixture.detectChanges();
    return (fixture.nativeElement as HTMLElement).textContent ?? '';
  };

  it('全部分校：列上寫分校名', () => expect(render(null)).toContain('總校'));
  it('頂欄選了某分校：不重複寫', () => expect(render('c1')).not.toContain('總校'));
});
