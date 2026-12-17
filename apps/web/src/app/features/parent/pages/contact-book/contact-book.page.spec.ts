import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { ChildScopeService } from '@core/child-scope.service';
import { ParentSessionsService } from '@core/parent-sessions.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { SystemClockService } from '@core/system-clock.service';
import { ContactBookPage } from './contact-book.page';

describe('ContactBookPage（作業／聯絡簿，學生帳號 v1）', () => {
  let fixture: ComponentFixture<ContactBookPage>;
  const homework = vi.fn();
  const contactBook = vi.fn();

  const create = (self: boolean, override?: { homework?: unknown; contactBook?: unknown }) => {
    homework.mockReset().mockReturnValue(
      of({
        data: [
          {
            id: 'l1',
            classId: 'k1',
            className: '國一數學',
            logDate: '2026-12-07',
            homework: '第三章 1–20 題',
          },
        ],
      }),
    );
    contactBook.mockReset().mockReturnValue(
      of({
        data: [
          {
            id: 'e1',
            entryDate: '2026-12-06',
            content: '上課專心',
            lastEditedByName: null,
            updatedAt: '2026-12-06',
            signedAt: null,
            signedByName: null,
            editedAfterSign: false,
          },
        ],
      }),
    );
    if (override?.homework) homework.mockReturnValue(override.homework);
    if (override?.contactBook) contactBook.mockReturnValue(override.contactBook);
    const activeChildId = signal<string | null>(null);
    TestBed.configureTestingModule({
      imports: [ContactBookPage],
      providers: [
        provideRouter([]),
        {
          provide: ChildScopeService,
          useValue: {
            activeChildId,
            children: () => [{ id: 'c1', name: '王小明' }],
            activeChild: () => ({ id: 'c1', name: '王小明' }),
            status: () => 'ready' as const,
            canSwitch: () => false,
            isSelf: () => self,
            bandName: () => (self ? '' : '王小明'),
            load: vi.fn(),
          },
        },
        { provide: ParentSessionsService, useValue: { homework, contactBook } },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-08' } },
      ],
    });
    fixture = TestBed.createComponent(ContactBookPage);
    fixture.componentRef.setInput('page', RoutesCatalog.PARENT_CONTACT_BOOK);
    fixture.detectChanges();
    activeChildId.set('c1');
    fixture.detectChanges();
  };
  const el = () => fixture.nativeElement as HTMLElement;
  const rows = () => [
    ...el().querySelectorAll<HTMLAnchorElement>('[data-testid="contact-book-row"]'),
  ];

  it('讀最近 30 天（含今天）的作業與聯絡簿', () => {
    create(false);
    expect(homework).toHaveBeenCalledWith('c1', '2026-11-09', '2026-12-08');
    expect(contactBook).toHaveBeenCalledWith('c1', '2026-11-09', '2026-12-08');
  });

  it('依日期分組、新到舊；點列去課表那天（作業帶班）', () => {
    create(false);
    expect([...el().querySelectorAll('h2')].map((h) => h.textContent?.trim())).toEqual([
      '12/7（一）',
      '12/6（日）',
    ]);
    const router = TestBed.inject(Router);
    expect(router.serializeUrl(router.parseUrl(rows()[0]!.getAttribute('href')!))).toBe(
      '/parent/schedule?date=2026-12-07&classId=k1',
    );
    expect(rows()[1]!.getAttribute('href')).toBe('/parent/schedule?date=2026-12-06');
  });

  it('家長：標題寫孩子名字、聯絡簿標「還沒簽收」', () => {
    create(false);
    expect(el().querySelector('h1')?.textContent?.trim()).toBe('王小明的作業與聯絡簿');
    // 副行只留範圍（#3078）
    expect(el().querySelector('app-page-open h1 + p')!.textContent!.trim()).toBe('最近 30 天');
    expect(rows()[1]!.textContent).toContain('還沒簽收');
  });

  it('學生本人：標題「我的作業與聯絡簿」、不標簽收（那是家長的事）', () => {
    create(true);
    expect(el().querySelector('h1')?.textContent?.trim()).toBe('我的作業與聯絡簿');
    expect(rows()[1]!.textContent).not.toContain('簽收');
  });

  it('任一支讀不到 → 說讀不到（不是空清單、不寫「老師還沒發」）', () => {
    create(false, { contactBook: throwError(() => new Error('x')) });
    expect(el().textContent).toContain('沒有讀到作業與聯絡簿');
    expect(el().textContent).not.toContain('還沒發');
    expect(rows()).toHaveLength(0);
  });

  it('30 天都沒有 → 一句空狀態', () => {
    create(false, { homework: of({ data: [] }), contactBook: of({ data: [] }) });
    expect(el().querySelector('[data-testid="contact-book-empty"]')?.textContent?.trim()).toBe(
      '這 30 天老師還沒發作業或聯絡簿。',
    );
  });
});
