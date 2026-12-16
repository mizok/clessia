import { Component, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { By } from '@angular/platform-browser';

import { FilterBarComponent, filterBarChips, type FilterBarField } from './filter-bar.component';
import { FilterBarChipsComponent } from './filter-bar-chips.component';

const FIELDS = (): FilterBarField[] => [
  {
    key: 'month',
    label: '期間',
    options: [
      { label: '近 30 天', value: 'last30' },
      { label: '不限期間', value: '' },
    ],
    value: 'last30',
    always: true,
    lead: true,
  },
  {
    key: 'class',
    label: '開課班',
    options: [
      { label: '全部班級', value: null },
      { label: '國小六年級英文班', value: 'c1' },
    ],
    value: null,
    long: true,
  },
  {
    key: 'event',
    label: '事件',
    options: [
      { label: '全部事件', value: null },
      { label: '新報名', value: 'joined' },
      { label: '退班', value: 'left' },
    ],
    value: null,
  },
  {
    key: 'unsigned',
    label: '簽收',
    kind: 'switch',
    options: [
      { label: '全部', value: false },
      { label: '只看未簽收', value: true },
    ],
    value: false,
    resetValue: false,
  },
];

@Component({
  imports: [FilterBarComponent],
  template: `<app-filter-bar
    ariaLabel="篩選測試"
    [fields]="fields()"
    (changed)="changes.push($event)"
  />`,
})
class HostComponent {
  readonly fields = signal(FIELDS());
  readonly changes: { key: string; value: unknown }[] = [];
}

describe('FilterBarComponent（#3062）', () => {
  let fixture: ComponentFixture<HostComponent>;
  let host: HostComponent;
  const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const sheetOption = (key: string, label: string) =>
    [...q(`filter-sheet-${key}`)!.querySelectorAll('button')].find(
      (b) => b.textContent!.trim() === label,
    )!;
  const setValue = (key: string, value: unknown) => {
    host.fields.update((fs) => fs.map((f) => (f.key === key ? { ...f, value } : f)));
    fixture.detectChanges();
  };

  beforeEach(() => {
    fixture = TestBed.createComponent(HostComponent);
    host = fixture.componentInstance;
    fixture.detectChanges();
  });

  afterEach(() => fixture.destroy());

  it('一條灰帶是 role=search，名稱由頁面給', () => {
    expect(document.querySelector('[role="search"]')!.getAttribute('aria-label')).toBe('篩選測試');
  });

  it('開關鈕：寫「只看未簽收」，按了發 true；開著時 aria-pressed、再按發回 false', () => {
    const btn = q('filter-bar-unsigned')!;
    expect(btn.textContent!.trim()).toBe('只看未簽收');
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    btn.click();
    expect(host.changes).toEqual([{ key: 'unsigned', value: true }]);

    setValue('unsigned', true);
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    btn.click();
    expect(host.changes.at(-1)).toEqual({ key: 'unsigned', value: false });
  });

  it('「篩選」鈕的數字＝生效中的篩選數，期間不算；沒有就不寫數字', () => {
    expect(q('filter-bar-count')).toBeNull();
    setValue('month', '');
    expect(q('filter-bar-count')).toBeNull();
    setValue('event', 'left');
    setValue('unsigned', true);
    expect(q('filter-bar-count')!.textContent!.trim()).toBe('2');
  });

  describe('手機 sheet', () => {
    beforeEach(() => {
      q('filter-bar-toggle')!.click();
      fixture.detectChanges();
    });

    it('每個欄位一組選項，選中的是目前的值', () => {
      expect(sheetOption('month', '近 30 天').getAttribute('aria-pressed')).toBe('true');
      expect(sheetOption('event', '全部事件').getAttribute('aria-pressed')).toBe('true');
      expect(sheetOption('unsigned', '全部').getAttribute('aria-pressed')).toBe('true');
    });

    it('點選項只改草稿，按「套用」才發出改了的那幾個', () => {
      sheetOption('event', '新報名').click();
      sheetOption('month', '不限期間').click();
      fixture.detectChanges();
      expect(sheetOption('event', '新報名').getAttribute('aria-pressed')).toBe('true');
      expect(host.changes).toEqual([]);
      expect(q('filter-sheet-apply')).not.toBeNull();

      q('filter-sheet-apply')!.click();
      expect(host.changes).toEqual([
        { key: 'month', value: '' },
        { key: 'event', value: 'joined' },
      ]);
      // 套用後 sheet 收起（#3062 二讀 F4）
      fixture.detectChanges();
      const bar = fixture.debugElement.query(By.directive(FilterBarComponent))
        .componentInstance as unknown as { sheetOpen: () => boolean };
      expect(bar.sheetOpen()).toBe(false);
    });

    it('「清除」把草稿清回全部（期間不動），套用後發出清掉的值', () => {
      setValue('event', 'left');
      setValue('class', 'c1');
      q('filter-bar-toggle')!.click();
      fixture.detectChanges();

      q('filter-sheet-clear')!.click();
      fixture.detectChanges();
      expect(sheetOption('event', '全部事件').getAttribute('aria-pressed')).toBe('true');
      expect(sheetOption('month', '近 30 天').getAttribute('aria-pressed')).toBe('true');

      q('filter-sheet-apply')!.click();
      expect(host.changes).toEqual([
        { key: 'class', value: null },
        { key: 'event', value: null },
      ]);
    });
  });
});

describe('filterBarChips', () => {
  it('只列生效中的，寫全名；開關寫它自己的字；期間不出 chip', () => {
    const fields = FIELDS().map((f) =>
      f.key === 'class'
        ? { ...f, value: 'c1' }
        : f.key === 'unsigned'
          ? { ...f, value: true }
          : f.key === 'month'
            ? { ...f, value: '' }
            : f,
    );
    expect(filterBarChips(fields)).toEqual([
      { key: 'class', label: '開課班：國小六年級英文班' },
      { key: 'unsigned', label: '只看未簽收' },
    ]);
    expect(filterBarChips(FIELDS())).toEqual([]);
  });
});

describe('FilterBarChipsComponent', () => {
  it('每個 chip 一顆鈕，可及名稱「移除篩選：…」，按了發 key', () => {
    const fixture = TestBed.createComponent(FilterBarChipsComponent);
    fixture.componentRef.setInput('filters', [{ key: 'class', label: '開課班：國三英文 B' }]);
    const removed: string[] = [];
    fixture.componentInstance.removed.subscribe((k) => removed.push(k));
    fixture.detectChanges();
    const btn = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    expect(btn.textContent!.trim()).toBe('開課班：國三英文 B');
    expect(btn.getAttribute('aria-label')).toBe('移除篩選：開課班：國三英文 B');
    btn.click();
    expect(removed).toEqual(['class']);
  });
});
