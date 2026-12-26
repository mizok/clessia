import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideRouter, Router, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { MessageService } from 'primeng/api';
import { of } from 'rxjs';
import { vi } from 'vitest';

import { ClassesService } from '@core/classes.service';
import { CoursesService } from '@core/courses.service';
import { EnrollmentsService } from '@core/enrollments.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { SessionsService, type Session } from '@core/sessions.service';
import { StudentsService } from '@core/students.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';

import { SessionsWeekPage } from './sessions-week.page';
import { CampusContextService } from '@core/campus-context.service';

const sess = (over: Partial<Session>): Session =>
  ({
    id: 's1',
    classId: 'c1',
    className: '國二數學 A 班',
    courseId: 'co1',
    campusId: 'cp1',
    sessionDate: '2026-04-15',
    startTime: '15:30',
    endTime: '17:00',
    teacherId: 't1',
    teacherName: '周雅琳',
    status: 'scheduled',
    assignmentStatus: 'assigned',
    hasChanges: false,
    eventId: 'e1',
    ...over,
  }) as Session;

describe('SessionsWeekPage（週總覽，12-05）', () => {
  let data: Session[];
  const list = vi.fn((_p: { from?: string; to?: string }) =>
    of({
      data,
      meta: {
        total: data.length,
        page: 1,
        pageSize: 500,
        totalPages: 1,
        monthUnassignedCount: 0,
        todayPendingAttendanceCount: 0,
        hiddenCancelledCount: 0,
      },
    }),
  );

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-04-15T12:00:00Z')); // 週三；那週 4/13–4/19
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
    data = [
      sess({ id: 's1' }),
      sess({ id: 's2', sessionDate: '2026-04-16', status: 'cancelled', eventId: null }),
    ];
    list.mockClear();
    TestBed.configureTestingModule({
      providers: [
        MessageService,
        provideRouter(
          [
            {
              path: 'admin/sessions/week',
              component: SessionsWeekPage,
              data: { page: RoutesCatalog.ADMIN_SESSIONS_WEEK },
            },
            { path: 'admin/sessions', children: [] },
          ],
          withComponentInputBinding(),
        ),
        {
          provide: ReferenceDataService,
          useValue: {
            campuses: signal([]),
            teachers: signal([]),
            loadCampuses: vi.fn(),
            loadTeachers: vi.fn(),
          },
        },
        { provide: CoursesService, useValue: { list: () => of({ data: [] }) } },
        { provide: ClassesService, useValue: { list: () => of({ data: [] }) } },
        {
          provide: StudentsService,
          useValue: { list: () => of({ data: [], meta: { totalPages: 1 } }) },
        },
        {
          provide: EnrollmentsService,
          useValue: { list: () => of({ data: [], meta: { totalPages: 1 } }) },
        },
        {
          provide: SessionsService,
          useValue: {
            list,
            listChanges: () => of({ data: [], meta: { total: 0, page: 1, pageSize: 100 } }),
          },
        },
      ],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const open = async (url = '/admin/sessions/week') => {
    const harness = await RouterTestingHarness.create(url);
    await harness.fixture.whenStable();
    harness.detectChanges();
    const el = harness.routeNativeElement as HTMLElement;
    return { harness, el, router: TestBed.inject(Router) };
  };
  const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const lastRange = () => {
    const p = list.mock.calls.at(-1)![0];
    return `${p.from}..${p.to}`;
  };
  const button = (el: HTMLElement, label: string) =>
    Array.from(el.querySelectorAll('button')).find(
      (b) => (b.getAttribute('aria-label') ?? text(b)) === label,
    )!;

  it('預設載入本週（週一到週日七欄），色面寫區間與摘要', async () => {
    const { el } = await open();
    expect(lastRange()).toBe('2026-04-13..2026-04-19');
    expect(text(el.querySelector('h1'))).toBe('4/13–4/19 這週 1 堂課， 1 堂有異動。');
    const cols = Array.from(el.querySelectorAll('section[aria-label^="週"]')).map((s) =>
      s.getAttribute('aria-label'),
    );
    expect(cols).toEqual([
      '週一 4/13',
      '週二 4/14',
      '週三 4/15',
      '週四 4/16',
      '週五 4/17',
      '週六 4/18',
      '週日 4/19',
    ]);
    expect(text(el.querySelector('section[aria-label="週一 4/13"] header'))).toContain('沒有排課');
    expect(text(el.querySelector('section[aria-label="週三 4/15"] header'))).toContain('今天');
    // A6 `.wc__h`：欄頭黏在捲動區頂，課從後面捲過，底色要不透明（今天那欄 zinc-50）
    for (const h of Array.from(
      el.querySelectorAll<HTMLElement>('section[aria-label^="週"] > header'),
    )) {
      expect(h.classList.contains('sticky') && h.classList.contains('top-0')).toBe(true);
      expect(h.classList.contains('bg-white') || h.classList.contains('bg-zinc-50')).toBe(true);
    }
  });

  // #3114（#3120 二讀）：週視圖的色面也寫這頁在看哪個分校，跟日課表同一顆 app-campus-scope-line
  it('#3114：色面副行寫「只顯示 景美分校 的課表 · 切換分校」', async () => {
    TestBed.inject(ReferenceDataService).campuses.set([
      { id: 'c3114-a', name: '文山旗艦校' },
      { id: 'c3114-b', name: '景美分校' },
    ] as never);
    TestBed.inject(CampusContextService).select('c3114-b');
    const { el } = await open();
    expect(text(el.querySelector('[data-testid="campus-scope-line"]'))).toBe(
      '只顯示 景美分校 的課表 · 切換分校',
    );
  });

  // R34（#3371）：台北週一 4/20 00:30，UTC 還是週日 4/19
  it('台灣剛跨到週一：本週是新的那一週，今天標在週一', async () => {
    vi.setSystemTime(new Date('2026-04-19T16:30:00Z'));
    const { el } = await open();
    expect(lastRange()).toBe('2026-04-20..2026-04-26');
    expect(text(el.querySelector('section[aria-label="週一 4/20"] header'))).toContain('今天');
  });

  it('?from= 任一天：看那天所在的那週', async () => {
    await open('/admin/sessions/week?from=2026-04-22');
    expect(lastRange()).toBe('2026-04-20..2026-04-26');
  });

  it('‹ › 換週、中間「本週」跳回本週，網址的 from 跟著換', async () => {
    const { harness, el, router } = await open();
    button(el, '下一週').click();
    await harness.fixture.whenStable();
    harness.detectChanges();
    expect(lastRange()).toBe('2026-04-20..2026-04-26');
    expect(router.url).toContain('from=2026-04-20');
    expect(el.querySelector('[data-testid="week-range"]')!.textContent).toContain('4/20–4/26');
    // 「全部異動」只留異動條上那顆（計畫席 12-05 裁：工具列再放一顆是重複入口）
    expect(el.querySelector('.bg-zinc-100')!.textContent).not.toContain('全部異動');
    button(el, '上一週').click();
    button(el, '上一週').click();
    await harness.fixture.whenStable();
    expect(lastRange()).toBe('2026-04-06..2026-04-12');
    button(el, '本週').click();
    await harness.fixture.whenStable();
    expect(lastRange()).toBe('2026-04-13..2026-04-19');
  });

  it('欄頭「看這天 →」帶著篩選進課表那天；「← 回課表」也帶著', async () => {
    const { el } = await open(
      '/admin/sessions/week?from=2026-04-13&courses=co1&statuses=scheduled',
    );
    const links = Array.from(el.querySelectorAll<HTMLAnchorElement>('[data-testid="day-link"]'));
    // 沒課的天沒有「看這天」
    expect(links).toHaveLength(2);
    const href = new URL(links[0].href);
    expect(href.pathname).toBe('/admin/sessions');
    expect(href.searchParams.get('day')).toBe('2026-04-15');
    expect(href.searchParams.get('courses')).toBe('co1');
    expect(href.searchParams.get('statuses')).toBe('scheduled');
    expect(list.mock.calls.at(-1)![0]).toMatchObject({
      courseIds: ['co1'],
      statuses: ['scheduled'],
    });
    const back = new URL(
      el.querySelector<HTMLAnchorElement>('[data-testid="back-to-schedule"]')!.href,
    );
    expect(back.pathname).toBe('/admin/sessions');
    expect(back.searchParams.get('courses')).toBe('co1');
    expect(back.searchParams.get('day')).toBeNull(); // 本週 → 回今天
  });

  it('看別週時「← 回課表」回那週的週一（篩選照帶）', async () => {
    const { el } = await open('/admin/sessions/week?from=2026-04-22&teachers=t1');
    const back = new URL(
      el.querySelector<HTMLAnchorElement>('[data-testid="back-to-schedule"]')!.href,
    );
    expect(back.searchParams.get('day')).toBe('2026-04-20');
    expect(back.searchParams.get('teachers')).toBe('t1');
  });

  it('篩選選了日期區間：帶著其他篩選去課表的篩選結果', async () => {
    const { harness, router } = await open('/admin/sessions/week?courses=co1&teachers=t1');
    const page = harness.routeDebugElement!.componentInstance as unknown as {
      applyFilterDateRange: (from: string | null, to: string | null) => void;
    };
    page.applyFilterDateRange('2026-04-01', '2026-04-30');
    await harness.fixture.whenStable();
    expect(router.url.split('?')[0]).toBe('/admin/sessions');
    expect(router.parseUrl(router.url).queryParams).toMatchObject({
      dateFrom: '2026-04-01',
      dateTo: '2026-04-30',
      courses: 'co1',
      teachers: 't1',
    });
  });

  it('批次處理：每堂出勾選框、預設不勾；「全勾」勾整週', async () => {
    const { harness, el } = await open();
    el.querySelector<HTMLButtonElement>('[data-testid="toolbar-batch"]')!.click();
    harness.detectChanges();
    expect(text(el.querySelector('[data-testid="toolbar-batch"]'))).toBe('已勾 0 堂');
    // 底部列的「全勾」要真的接上（點按鈕，不直接呼叫方法）
    button(el, '全勾').click();
    harness.detectChanges();
    expect(text(el.querySelector('[data-testid="toolbar-batch"]'))).toBe('已勾 2 堂');
  });

  it('跑馬燈點單堂：進課表那天並標出那一堂', async () => {
    const { harness, router } = await open('/admin/sessions/week?courses=co1');
    const page = harness.routeDebugElement!.componentInstance as unknown as {
      onTickerSession: (p: { sessionId: string; date: string }) => void;
    };
    page.onTickerSession({ sessionId: 's9', date: '2026-04-21' });
    await harness.fixture.whenStable();
    const url = router.parseUrl(router.url);
    expect(router.url.split('?')[0]).toBe('/admin/sessions');
    expect(url.queryParams).toMatchObject({
      focusDate: '2026-04-21',
      focusSession: 's9',
      courses: 'co1',
    });
  });

  it('手機（<wide）開到這裡：導回課表，篩選照帶', async () => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const { router } = await open('/admin/sessions/week?from=2026-04-20&teachers=t1');
    expect(router.url).toBe('/admin/sessions?teachers=t1');
  });
});
