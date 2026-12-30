import { ComponentFixture, TestBed } from '@angular/core/testing';
import { computed, signal } from '@angular/core';
import { Router, provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { ChildScopeService } from '@core/child-scope.service';
import {
  ParentSessionsService,
  type ParentContactBookEntry,
  type ParentSession,
} from '@core/parent-sessions.service';
import { MessageService } from 'primeng/api';
import { SystemClockService } from '@core/system-clock.service';
import { ScheduleComponent } from './schedule.component';

const PAGE = {
  label: '課表查看',
  relativePath: '',
  absolutePath: '',
  role: undefined,
  icon: '',
  showInMenu: true,
};

// 固定時鐘：2026-10-08（週四）台北 17:30。fixture 的日期都是這個鐘的相對值，不吃真實時間（#670）
const TODAY = '2026-10-08';
const NOW = Date.parse('2026-10-08T09:30:00Z');

function session(over: Partial<ParentSession>): ParentSession {
  return {
    sessionId: 's',
    date: TODAY,
    startTime: '17:00:00',
    endTime: '18:30:00',
    status: 'scheduled',
    classId: 'c1',
    className: '國三數學 B 班',
    courseName: '國中數學',
    campusId: null,
    dailyCheckin: false,
    campusName: '文山旗艦校',
    usesContactBook: false,
    campusPhone: '02-2930-1234',
    campusBusinessHours: '週一至週五 14:00–21:00',
    classroomName: null,
    teacherName: '游佩珊',
    isSubstitute: false,
    originalTeacherName: null,
    examCount: 0,
    examNames: [],
    changes: [],
    attendance: null,
    ...over,
  };
}

const SESSIONS: ParentSession[] = [
  session({
    sessionId: 'wed',
    date: '2026-10-07',
    startTime: '19:00:00',
    endTime: '20:30:00',
    className: '國三自然 B 班',
    classroomName: '小教室',
    examCount: 1,
    attendance: { status: 'present', checkedInAt: '2026-10-07T08:52:00Z' },
  }),
  session({ sessionId: 'live' }),
  session({
    sessionId: 'fri',
    date: '2026-10-09',
    startTime: '19:00:00',
    endTime: '20:30:00',
    className: '國三英文 A 班',
    isSubstitute: true,
    teacherName: '蕭立恆',
    originalTeacherName: '簡志明',
    changes: [
      {
        changeType: 'substitute',
        originalDate: null,
        originalStartTime: null,
        originalEndTime: null,
        newDate: null,
        newStartTime: null,
        newEndTime: null,
        reason: null,
      },
    ],
  }),
  session({
    sessionId: 'off',
    date: '2026-10-10',
    status: 'cancelled',
    campusBusinessHours: null, // #2677：沒填 → 那一列不出現
    className: '國三國文 A 班',
    changes: [
      {
        changeType: 'cancellation',
        originalDate: null,
        originalStartTime: null,
        originalEndTime: null,
        newDate: null,
        newStartTime: null,
        newEndTime: null,
        reason: '颱風停課',
      },
    ],
  }),
];

describe('家長端課表 ScheduleComponent', () => {
  let fixture: ComponentFixture<ScheduleComponent>;
  const activeChildId = signal('kid-1');
  const list = vi.fn((..._a: unknown[]) => of({ data: SESSIONS, notices: [] as unknown[] }));
  const homework = vi.fn((..._a: unknown[]) =>
    of({
      // 別班同一天的排最前面：只比日期不比班級的實作會先撈到它
      data: [
        { id: 'x', classId: 'other', className: '別班', logDate: TODAY, homework: '別班的作業' },
        {
          id: 'l1',
          classId: 'c1',
          className: '國三數學 B 班',
          logDate: TODAY,
          homework: '講義 p.42–45',
        },
        {
          id: 'l0',
          classId: 'c1',
          className: '國三數學 B 班',
          logDate: '2026-10-01',
          homework: '習作第 8 回',
        },
      ],
    }),
  );

  const entry = (over: Partial<ParentContactBookEntry>): ParentContactBookEntry => ({
    id: 'e-today',
    entryDate: TODAY,
    content: '單字小考 18／20，回家複習 Unit 5',
    lastEditedByName: '簡志明',
    updatedAt: '2026-10-08T10:12:00Z',
    signedAt: null,
    signedByName: null,
    editedAfterSign: false,
    ...over,
  });
  const contactBook = vi.fn((..._a: unknown[]) =>
    of({
      data: [
        entry({}),
        entry({
          id: 'e-old',
          entryDate: '2026-10-01',
          content: '作文初稿完成',
          signedAt: '2026-10-01T12:00:00Z',
          signedByName: '王媽媽',
          updatedAt: '2026-10-01T13:00:00Z',
          editedAfterSign: true,
        }),
      ],
    }),
  );
  const signContactBook = vi.fn((..._a: unknown[]) =>
    of(
      entry({
        signedAt: '2026-10-08T12:15:00Z',
        signedByName: '王媽媽',
        updatedAt: '2026-10-08T12:15:00Z',
      }),
    ),
  );
  const toast = vi.fn();

  /** 學生帳號 v1：學生本人登入 */
  let self = false;

  async function build(url?: string) {
    contactBook.mockClear();
    signContactBook.mockClear();
    toast.mockClear();
    // 每條都從預設實作開始（前面的測試會用 mockImplementation／mockReset 換掉它）
    list.mockReset();
    list.mockImplementation((() => of({ data: SESSIONS, notices: [] })) as never);
    homework.mockClear();
    // jsdom 沒有 <dialog>.showModal
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.removeAttribute('open');
    };
    activeChildId.set('kid-1');
    const child = { id: 'kid-1', name: '林子晴', grade: 'J3', school: null };
    const other = { id: 'kid-2', name: '王柏翰', grade: 'P5', school: null };
    await TestBed.configureTestingModule({
      imports: [ScheduleComponent],
      providers: [
        provideRouter([]),
        {
          provide: ParentSessionsService,
          useValue: { list, homework, contactBook, signContactBook },
        },
        { provide: MessageService, useValue: { add: toast } },
        {
          provide: SystemClockService,
          useValue: { todayTaipei: signal(TODAY), nowEpochMs: signal(NOW) },
        },
        {
          provide: ChildScopeService,
          useValue: {
            children: signal([child, other]),
            status: signal('ready'),
            activeChildId,
            activeChild: computed(() => (activeChildId() === 'kid-1' ? child : other)),
            loading: signal(false),
            canSwitch: signal(true),
            isSelf: () => self,
            bandName() {
              return self ? '' : (this.activeChild()?.name ?? '');
            },
            load: vi.fn(),
            setActiveChild: vi.fn(),
          },
        },
      ],
    }).compileComponents();
    // 作業／聯絡簿頁的深連結：先導到帶 query 的網址，元件建構時讀得到
    if (url) await TestBed.inject(Router).navigateByUrl(url);
    fixture = TestBed.createComponent(ScheduleComponent);
    fixture.componentRef.setInput('page', PAGE);
    await fixture.whenStable();
    fixture.detectChanges();
  }

  beforeEach(async () => {
    self = false;
    await build();
  });

  const host = () => fixture.nativeElement as HTMLElement;
  const cards = () => [...host().querySelectorAll<HTMLElement>('[data-part="session"]')];
  const card = (phase: string) => cards().find((c) => c.dataset['phase'] === phase)!;

  it('開頁查本週＋下週（週一到下下週日），帶孩子 id', () => {
    expect(list).toHaveBeenCalledWith('kid-1', '2026-10-05', '2026-10-18');
  });

  it('開場句：上課中就寫「正在上」那班，並寫幾點下課、本週幾堂（停課不算）', () => {
    const title = host().querySelector('h1')!.textContent!.replace(/\s+/g, ' ');
    expect(title).toContain('林子晴 正在上');
    expect(title).toContain('國三數學 B 班。');
    // 本週：週三、週四（上課中）、週五，停課的週六不算 → 3 堂
    expect(host().textContent).toContain('18:30 下課 · 本週 3 堂');
  });

  it('週曆七天都在；卡片依狀態標記：上課中、代課、小考、停課（刪除線）', () => {
    expect(host().querySelectorAll('[data-part="day"]')).toHaveLength(7);
    expect(card('live').textContent).toContain('上課中');
    const fri = cards().find((c) => c.textContent?.includes('國三英文 A 班'))!;
    expect(fri.textContent).toContain('代課');
    const wed = cards().find((c) => c.textContent?.includes('國三自然 B 班'))!;
    expect(wed.textContent).toContain('小考');
    expect(card('off').querySelector('.line-through')).not.toBeNull();
  });

  it('手機：沒課的日子週名與「沒課」同一行、不畫底線；有課的日子照常（A6 .wk__d--empty，#1967）', () => {
    const days = Array.from(host().querySelectorAll<HTMLElement>('[data-part="day"]'));
    const empty = days.filter((d) => d.textContent?.includes('沒課'));
    const busy = days.filter((d) => d.querySelector('[data-part="session"]'));
    expect(empty.length).toBeGreaterThan(0);
    expect(busy.length).toBeGreaterThan(0);
    for (const d of empty) {
      expect(d.classList.contains('max-wide:flex')).toBe(true);
      expect(d.querySelector('h2')!.classList.contains('max-wide:border-0')).toBe(true);
    }
    for (const d of busy) {
      expect(d.classList.contains('max-wide:flex')).toBe(false);
      expect(d.querySelector('h2')!.classList.contains('max-wide:border-0')).toBe(false);
    }
  });

  // R37（#3375）
  it('待繳費的課標「待繳費」，「看帳單」帶到那張帳單；還沒開帳單就只有標籤', async () => {
    list.mockReturnValueOnce(
      of({
        data: [
          session({ sessionId: 'p1', pendingPayment: { invoiceId: 'inv-9' } }),
          session({ sessionId: 'p2', date: '2026-10-09', pendingPayment: { invoiceId: null } }),
          session({ sessionId: 'ok', date: '2026-10-07', pendingPayment: null }),
        ],
        notices: [],
      }),
    );
    activeChildId.set('kid-2');
    await fixture.whenStable();
    fixture.detectChanges();
    const chips = [...host().querySelectorAll('[data-testid="pending-payment-chip"]')];
    expect(chips.map((c) => c.textContent!.trim())).toEqual(['待繳費', '待繳費']);
    const links = [...host().querySelectorAll('[data-testid="pending-payment-link"]')];
    expect(links.map((l) => l.getAttribute('href'))).toEqual(['/parent/payments?invoice=inv-9']);
  });

  it('停權的班寫「停權中，恢復請洽補習班」，這週沒有別的課也看得到；換到沒停權的孩子就不見', async () => {
    list.mockReturnValueOnce(
      of({
        data: [],
        notices: [
          { type: 'suspended', classId: 'c1', className: '國三數學 B 班', since: '2026-10-11' },
        ],
      }) as never,
    );
    activeChildId.set('kid-2');
    await fixture.whenStable();
    fixture.detectChanges();
    const notice = () => host().querySelector('[data-part="suspended-notice"]');
    expect(notice()!.textContent!.trim()).toBe('國三數學 B 班：停權中，恢復請洽補習班');
    expect(host().querySelector('[data-part="week-empty"]')).not.toBeNull();
    activeChildId.set('kid-1');
    await fixture.whenStable();
    fixture.detectChanges();
    expect(notice()).toBeNull();
  });

  it('下週一才停權：看本週不寫，翻到下一週才寫（本週用的是兩週的資料）', async () => {
    list.mockImplementation((() =>
      of({
        data: SESSIONS,
        notices: [
          { type: 'suspended', classId: 'c1', className: '國三數學 B 班', since: '2026-10-12' },
        ],
      })) as never);
    activeChildId.set('kid-2');
    await fixture.whenStable();
    fixture.detectChanges();
    const notice = () => host().querySelector('[data-part="suspended-notice"]');
    expect(notice()).toBeNull();
    (host().querySelector('[aria-label="下一週"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(notice()!.textContent!.trim()).toBe('國三數學 B 班：停權中，恢復請洽補習班');
  });

  it('下一週：只查那一週（週一到週日）；回本週重查本週＋下週、週標籤寫（本週）', () => {
    (host().querySelector('[aria-label="下一週"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(list).toHaveBeenLastCalledWith('kid-1', '2026-10-12', '2026-10-18');
    expect(host().querySelector('[data-part="week-label"]')!.textContent).toContain('10/12～10/18');
    expect(host().querySelector('[data-part="week-label"]')!.textContent).not.toContain('本週');
    [...host().querySelectorAll('button')].find((b) => b.textContent?.includes('回本週'))!.click();
    fixture.detectChanges();
    expect(list).toHaveBeenLastCalledWith('kid-1', '2026-10-05', '2026-10-18');
    expect(host().querySelector('[data-part="week-label"]')!.textContent).toContain('（本週）');
  });

  // #1641 項 3：換週的方向淡入，資料套上時才給
  it('換週給方向：下一週往後、回本週往前；進頁沒有方向', () => {
    const motion = () =>
      (
        fixture.componentInstance as unknown as { contentMotion: () => { dir: string } | null }
      ).contentMotion();
    expect(motion()).toBeNull();
    (host().querySelector('[aria-label="下一週"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(motion()?.dir).toBe('forward');
    [...host().querySelectorAll('button')].find((b) => b.textContent?.includes('回本週'))!.click();
    fixture.detectChanges();
    expect(motion()?.dir).toBe('back');
  });

  it('沒有任何課的一週：寫「這週沒有課」，不是七個「沒課」', async () => {
    list.mockReturnValueOnce(of({ data: [], notices: [] }));
    (host().querySelector('[aria-label="下一週"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(host().querySelector('[data-part="week-empty"]')!.textContent).toContain('這週沒有課');
    expect(host().querySelectorAll('[data-part="day"]')).toHaveLength(0);
  });

  it('點已上過的課：詳情寫到班時間（台北）、這堂的作業只取同班同日、之前的作業照日期倒序', () => {
    const wed = cards().find((c) => c.textContent?.includes('國三自然 B 班'))!;
    wed.click();
    fixture.detectChanges();
    expect(host().querySelector('[data-part="attendance"]')!.textContent).toContain(
      '到了 · 16:52 到班',
    );
    expect(host().querySelector('[data-part="exam"]')!.textContent).toContain('這天有 1 場小考');
    expect(homework).toHaveBeenCalled();
    // #1796：A6 p-schedule 詳情「分校 · 教室」；沒指定教室的只寫分校
    const kv = () => host().textContent!.replace(/\s+/g, ' ');
    expect(kv()).toContain('文山旗艦校 · 小教室');

    // 上課中那堂：作業取 c1＋今天，不拿到別班同一天的
    card('live').click();
    fixture.detectChanges();
    expect(kv()).not.toContain('文山旗艦校 ·');
    const hw = host().querySelector('[data-part="homework"]')!.textContent!;
    expect(hw).toContain('講義 p.42–45');
    expect(hw).not.toContain('別班的作業');
    expect(host().querySelector('[data-part="homework-history"]')!.textContent).toContain(
      '習作第 8 回',
    );
  });

  describe('學生本人（學生帳號 v1）', () => {
    beforeEach(async () => {
      TestBed.resetTestingModule();
      self = true;
      await build();
    });

    it('開場句不寫名字', () => {
      const title = host().querySelector('h1')!.textContent!.replace(/\s+/g, ' ').trim();
      expect(title.startsWith('正在上')).toBe(true);
      expect(title).not.toContain('林子晴');
    });

    it('開聯絡簿的班：看得到聯絡簿，但沒有簽收鈕（簽收是家長的事），寫「家長還沒簽收」', () => {
      list.mockImplementation((() =>
        of({
          data: [session({ sessionId: 'live', usesContactBook: true })],
          notices: [],
        })) as never);
      activeChildId.set('kid-2');
      fixture.detectChanges();
      card('live').click();
      fixture.detectChanges();
      expect(host().querySelector('[data-part="contact-book"]')!.textContent).toContain(
        '單字小考 18／20',
      );
      expect(host().querySelector('[data-part="sign"] button')).toBeNull();
      expect(host().querySelector('[data-testid="book-unsigned-self"]')!.textContent).toBe(
        '家長還沒簽收',
      );
    });
  });

  describe('作業／聯絡簿頁點進來（?date=&classId=）', () => {
    it('帶班：跳到那週、開那堂的詳情', async () => {
      TestBed.resetTestingModule();
      await build('/?date=2026-10-09&classId=c1');
      fixture.detectChanges();
      expect(host().querySelector('dialog')!.textContent).toContain('國三英文 A 班');
    });

    it('只帶日期、那天沒課：停在那週，不開詳情', async () => {
      TestBed.resetTestingModule();
      await build('/?date=2026-10-17');
      fixture.detectChanges();
      expect(host().querySelector('dialog [data-part="dialog-context"]')).toBeNull();
    });

    it('日期格式不對：照常開本週，不開詳情', async () => {
      TestBed.resetTestingModule();
      await build('/?date=abc');
      fixture.detectChanges();
      expect(list).toHaveBeenCalledWith('kid-1', '2026-10-05', '2026-10-18');
      expect(host().querySelector('dialog [data-part="dialog-context"]')).toBeNull();
    });
  });

  describe('#1100 #26 開聯絡簿的班：當天的聯絡簿＋已閱簽收', () => {
    function openElemLive() {
      list.mockImplementation((() =>
        of({
          data: [session({ sessionId: 'live', usesContactBook: true })],
          notices: [],
        })) as never);
      activeChildId.set('kid-2');
      fixture.detectChanges();
      card('live').click();
      fixture.detectChanges();
    }

    it('顯示當天那則、不查教務日誌；按「已閱簽收」→ 就地換成已簽收＋toast', () => {
      homework.mockClear();
      openElemLive();
      expect(homework).not.toHaveBeenCalled();
      expect(contactBook).toHaveBeenCalledWith('kid-2', '2026-06-10', TODAY);
      expect(host().querySelector('[data-part="homework"]')).toBeNull();
      const book = () => host().querySelector('[data-part="contact-book"]')!.textContent!;
      expect(book()).toContain('10/8 的聯絡簿');
      expect(book()).toContain('單字小考 18／20');
      expect(book()).toContain('簡志明 · 10/8 18:12 寫');

      const button = host().querySelector<HTMLButtonElement>('[data-part="sign"] button')!;
      expect(button.textContent).toContain('已閱簽收');
      button.click();
      fixture.detectChanges();
      expect(signContactBook).toHaveBeenCalledWith('e-today');
      expect(book()).toContain('王媽媽 已簽收 · 10/8 20:15');
      expect(host().querySelector('[data-part="sign"] button')).toBeNull();
      expect(toast).toHaveBeenCalledWith({ severity: 'success', summary: '已簽收 10/8 的聯絡簿' });
    });

    it('之前的聯絡簿：簽收後又改過的寫「有更新」', () => {
      openElemLive();
      expect(host().querySelector('[data-part="contact-book-history"]')!.textContent).toContain(
        '已簽收 · 有更新',
      );
    });

    it('簽收失敗：按鈕還在、error toast；讀取失敗不寫「老師還沒有寫」', () => {
      signContactBook.mockReturnValueOnce(throwError(() => new Error('boom')) as never);
      openElemLive();
      host().querySelector<HTMLButtonElement>('[data-part="sign"] button')!.click();
      fixture.detectChanges();
      expect(toast).toHaveBeenCalledWith({ severity: 'error', summary: '簽收失敗，請稍後再試' });
      expect(host().querySelector('[data-part="sign"] button')!.textContent).toContain('已閱簽收');

      contactBook.mockReturnValueOnce(throwError(() => new Error('boom')) as never);
      card('live').click();
      fixture.detectChanges();
      const book = host().querySelector('[data-part="contact-book"]')!.textContent!;
      expect(book).toContain('聯絡簿讀取失敗');
      expect(book).not.toContain('老師還沒有寫');
    });
  });

  it('課堂詳情：共用殼的 h2 是可及名稱、副標是日期時段；✕ 與底部「關閉」都關得掉（#2290）', () => {
    cards()
      .find((c) => c.textContent?.includes('國三英文 A 班'))!
      .click();
    fixture.detectChanges();
    const d = host().querySelector('dialog')!;
    const h2 = d.querySelector('h2')!;
    expect(h2.textContent).toContain('國三英文 A 班');
    expect(d.getAttribute('aria-labelledby')).toBe(h2.id);
    expect(d.querySelector('[data-part="dialog-context"]')!.textContent?.trim()).toMatch(
      /^\d+\/\d+（週.）\d\d:\d\d–\d\d:\d\d$/,
    );
    const foot = d.querySelector('.form-dialog__footer')!;
    expect(foot.textContent?.trim()).toBe('關閉');
    d.querySelector<HTMLButtonElement>('button[aria-label="關閉"]')!.click();
    fixture.detectChanges();
    expect(d.hasAttribute('open')).toBe(false);
  });

  it('還沒上的課沒發布作業：不顯示作業區；停課不去查作業；代課寫原任課老師；停課寫「不用到班」', () => {
    homework.mockClear();
    cards()
      .find((c) => c.textContent?.includes('國三英文 A 班'))!
      .click();
    fixture.detectChanges();
    expect(homework).toHaveBeenCalledTimes(1);
    expect(host().querySelector('[data-part="homework"]')).toBeNull();
    homework.mockClear();
    expect(host().querySelector('dialog')!.textContent).toContain('代課，原任課 簡志明');
    expect(host().querySelector('[data-part="changes"]')!.textContent).toContain(
      '本堂由 蕭立恆 老師代課',
    );
    // #1100 #44：課堂詳情帶分校電話（可撥打）
    expect(
      host().querySelector<HTMLAnchorElement>('[data-part="campus-phone"] a')?.getAttribute('href'),
    ).toBe('tel:02-2930-1234');
    // #2677：分校填了營業時間 → 電話下一列
    expect(host().querySelector('[data-part="campus-hours"]')?.textContent?.trim()).toBe(
      '週一至週五 14:00–21:00',
    );
    // 代課沒有原因可顯示（API 只回停課原因，#1100 #46）
    expect(host().querySelector('[data-part="change-reason"]')).toBeNull();
    card('off').click();
    fixture.detectChanges();
    expect(host().querySelector('[data-part="campus-hours"]')).toBeNull();
    expect(host().querySelector('[data-part="change-reason"]')!.textContent).toContain(
      '原因：颱風停課',
    );
    expect(host().querySelector('[data-part="attendance"]')!.textContent).toContain(
      '停課，不用到班',
    );
    expect(homework).not.toHaveBeenCalled();
  });

  // #2924 第五輪 P1：「聯絡簿已發布」通知連到今天還沒上／未來的課，已發布的作業要看得到
  it('還沒上的課：老師已經發布了 → 詳情有「這堂的作業」', () => {
    homework.mockReturnValueOnce(
      of({
        data: [
          {
            id: 'l-fri',
            classId: 'c1',
            className: '國三英文 A 班',
            logDate: '2026-10-09',
            homework: '先預習 Unit 5',
          },
        ],
      }) as never,
    );
    cards()
      .find((c) => c.textContent?.includes('國三英文 A 班'))!
      .click();
    fixture.detectChanges();
    expect(homework).toHaveBeenCalledWith('kid-1', '2026-06-11', '2026-10-09');
    const hw = host().querySelector('[data-part="homework"]')!.textContent!;
    expect(hw).toContain('這堂的作業');
    expect(hw).toContain('先預習 Unit 5');
  });

  it('還沒上的課（開聯絡簿的班）：那天的聯絡簿已發布 → 詳情看得到', () => {
    list.mockImplementation((() =>
      of({
        data: [session({ sessionId: 'tmr', date: '2026-10-09', usesContactBook: true })],
        notices: [],
      })) as never);
    contactBook.mockReturnValueOnce(
      of({
        data: [entry({ id: 'e-tmr', entryDate: '2026-10-09', content: '明天帶直笛' })],
      }) as never,
    );
    activeChildId.set('kid-2');
    fixture.detectChanges();
    card('future').click();
    fixture.detectChanges();
    expect(host().querySelector('[data-part="contact-book"]')!.textContent).toContain('明天帶直笛');
  });

  // #2749 審核席：停課後又恢復的堂，詳情「課務異動」要寫「恢復上課 · 本堂照常上課」，卡片與詳情都不再標停課
  it('停課後恢復上課：詳情課務異動寫「恢復上課 · 本堂照常上課」，沒有「停課」標籤', () => {
    list.mockImplementation((() =>
      of({
        data: [
          session({
            sessionId: 'back',
            date: '2026-10-13',
            className: '國三理化 A 班',
            changes: [
              {
                changeType: 'cancellation',
                originalDate: null,
                originalStartTime: null,
                originalEndTime: null,
                newDate: null,
                newStartTime: null,
                newEndTime: null,
                reason: '颱風停課',
              },
              {
                changeType: 'uncancel',
                originalDate: null,
                originalStartTime: null,
                originalEndTime: null,
                newDate: null,
                newStartTime: null,
                newEndTime: null,
                reason: null,
              },
            ],
          }),
        ],
        notices: [],
      })) as never);
    (host().querySelector('[aria-label="下一週"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    const c = cards().find((el) => el.textContent?.includes('國三理化 A 班'))!;
    expect(c.textContent).not.toContain('停課');
    c.click();
    fixture.detectChanges();
    const changes = host().querySelector('[data-part="changes"]')!;
    const lines = [...changes.querySelectorAll('p.m-0')].map((p) =>
      p.textContent!.replace(/\s+/g, ' ').trim(),
    );
    expect(lines).toContain('恢復上課 · 本堂照常上課');
    expect(host().querySelector('dialog')!.textContent).not.toContain('停課，不用到班');
  });

  // #2750：time_change／makeup 以前在詳情畫出空字
  it('詳情課務異動：改時間、補課、加開各寫出字，不是空的；加開帶原因（#2924 P5）', () => {
    const ch = (changeType: 'time_change' | 'makeup' | 'creation', over = {}) => ({
      changeType,
      originalDate: null,
      originalStartTime: null,
      originalEndTime: null,
      newDate: null,
      newStartTime: null,
      newEndTime: null,
      reason: null,
      ...over,
    });
    list.mockImplementation((() =>
      of({
        data: [
          session({
            sessionId: 'tc',
            date: '2026-10-13',
            className: '國三理化 A 班',
            changes: [
              ch('creation', { reason: '段考前總複習' }),
              ch('time_change', { originalStartTime: '17:00', newStartTime: '18:00' }),
              ch('makeup'),
            ],
          }),
        ],
        notices: [],
      })) as never);
    (host().querySelector('[aria-label="下一週"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    cards()
      .find((el) => el.textContent?.includes('國三理化 A 班'))!
      .click();
    fixture.detectChanges();
    const lines = [...host().querySelector('[data-part="changes"]')!.querySelectorAll('p.m-0')].map(
      (p) => p.textContent!.replace(/\s+/g, ' ').trim(),
    );
    expect(lines.slice(1)).toEqual([
      '加開 · 本堂為加開的課',
      '原因：段考前總複習',
      '改時間 · 上課時間從 17:00 改到 18:00',
      '補課 · 本堂為補課',
    ]);
    const card = cards().find((el) => el.textContent?.includes('國三理化 A 班'))!;
    expect(card.textContent).toContain('加開');
  });

  // 這兩條是 #1523 讀 diff 抓到的：回應要綁孩子／週，不能「後回來的就贏」
  describe('切孩子、切週的資料歸屬', () => {
    const flush = async () => {
      await fixture.whenStable();
      fixture.detectChanges();
    };

    it('在別週切孩子：Hero 不能留著前一個孩子的「下一堂」，等新孩子的資料回來才換', async () => {
      list.mockReturnValueOnce(
        of({
          data: [session({ sessionId: 'k1w2', date: '2026-10-13', className: '林子晴的第二週課' })],
          notices: [],
        }) as never,
      );
      (host().querySelector('[aria-label="下一週"]') as HTMLButtonElement).click();
      await flush();
      expect(host().querySelector('h1')!.textContent).toContain('林子晴 正在上');
      expect(host().textContent).toContain('林子晴的第二週課');

      const heroOfKid2 = new Subject<{ data: ParentSession[]; notices: unknown[] }>();
      list.mockImplementation(((childId: string, from: string) =>
        childId === 'kid-2' && from === '2026-10-05'
          ? heroOfKid2
          : of({ data: [], notices: [] })) as never);
      activeChildId.set('kid-2');
      await flush();

      const title = host().querySelector('h1')!.textContent!;
      // 新孩子的本週資料還沒回來：不能把「還沒讀到」說成「沒有課」，也不能留著舊孩子的標題
      expect(title).toContain('王柏翰');
      expect(title).toContain('載入中');
      expect(title).not.toContain('沒有課');
      expect(host().querySelector('h1 + p')!.textContent!.trim()).toBe('');
      // 標題不能還是林子晴那一班
      expect(title).not.toContain('國三數學 B 班');
      expect(title).not.toContain('林子晴');
      expect(host().textContent).not.toContain('林子晴的第二週課'); // 週曆也不能留著舊孩子的課

      heroOfKid2.next({
        data: [session({ sessionId: 'k2', className: '國小英文班', classId: 'c9' })],
        notices: [],
      });
      heroOfKid2.complete(); // HTTP 回應會自己 complete；forkJoin 等它
      await flush();
      expect(host().querySelector('h1')!.textContent).toContain('王柏翰 正在上');
    });

    it('連按下一週：先送出的慢回應晚到，不能蓋掉最後選的那一週', async () => {
      const slow = new Subject<{ data: ParentSession[]; notices: unknown[] }>();
      const fast = new Subject<{ data: ParentSession[]; notices: unknown[] }>();
      list.mockReset();
      list.mockReturnValueOnce(slow as never).mockReturnValueOnce(fast as never);
      const next = host().querySelector('[aria-label="下一週"]') as HTMLButtonElement;
      next.click();
      await flush();
      next.click();
      await flush();
      expect(host().querySelector('[data-part="week-label"]')!.textContent).toContain(
        '10/19～10/25',
      );

      fast.next({
        data: [session({ sessionId: 'w3', date: '2026-10-20', className: '第三週的課' })],
        notices: [],
      });
      fast.complete();
      slow.next({
        data: [session({ sessionId: 'w2', date: '2026-10-13', className: '第二週的課' })],
        notices: [],
      });
      slow.complete();
      await flush();
      expect(host().textContent).toContain('第三週的課');
      expect(host().textContent).not.toContain('第二週的課');
    });

    it('再翻到沒回來的下一週：畫面不能還顯示上一週的課', async () => {
      list.mockReset();
      list.mockReturnValueOnce(
        of({
          data: [session({ sessionId: 'w2', date: '2026-10-13', className: '第二週的課' })],
          notices: [],
        }) as never,
      );
      const next = host().querySelector('[aria-label="下一週"]') as HTMLButtonElement;
      next.click();
      await flush();
      expect(host().textContent).toContain('第二週的課');

      list.mockReturnValueOnce(new Subject() as never); // 第三週還沒回來
      next.click();
      await flush();
      expect(host().textContent).not.toContain('第二週的課');
    });

    it('讀取失敗：標題不寫「載入中」也不寫「沒有課」（兩個都是假話），body 有失敗訊息', async () => {
      list.mockImplementation((() => throwError(() => new Error('boom'))) as never);
      activeChildId.set('kid-2');
      await flush();
      const title = host().querySelector('h1')!.textContent!;
      expect(title).toContain('王柏翰');
      expect(title).not.toContain('載入中');
      expect(title).not.toContain('沒有課');
      expect(host().textContent).toContain('載入失敗');
    });

    it('連點兩堂課：先點那堂的作業慢回應晚到，不能蓋掉後點那堂的作業', async () => {
      const slow = new Subject<{ data: unknown[] }>();
      const fast = new Subject<{ data: unknown[] }>();
      homework.mockReset();
      homework.mockReturnValueOnce(slow as never).mockReturnValueOnce(fast as never);
      // 先點週三那堂（過去的課），再點今天上課中那堂
      cards()
        .find((c) => c.textContent?.includes('國三自然 B 班'))!
        .click();
      fixture.detectChanges();
      card('live').click();
      fixture.detectChanges();

      fast.next({
        data: [
          {
            id: 'b',
            classId: 'c1',
            className: '國三數學 B 班',
            logDate: TODAY,
            homework: 'B堂的作業',
          },
        ],
      });
      fast.complete();
      slow.next({
        data: [
          {
            id: 'a',
            classId: 'c1',
            className: '國三自然 B 班',
            logDate: '2026-10-07',
            homework: 'A堂的作業',
          },
        ],
      });
      slow.complete();
      await flush();
      const hw = host().querySelector('[data-part="homework"]')!.textContent!;
      expect(hw).toContain('B堂的作業');
      expect(hw).not.toContain('還沒有發布');
    });
  });
});
