import { Component, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Select } from 'primeng/select';
import { MultiSelect } from 'primeng/multiselect';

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
  >
    <button filterBarAction type="button" data-testid="page-action">匯出</button>
  </app-filter-bar>`,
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

  describe('手機條件 chip 列（#3081）', () => {
    const chip = (key: string) => q(`filter-chip-${key}`)!;
    const chipText = (key: string) => chip(key).textContent!.replace(/\s+/g, ' ').trim();

    it('每個欄位一顆「標籤：值」，一直有值的期間也出；沒在篩的寫「全部」', () => {
      expect(chipText('month')).toBe('期間：近 30 天');
      expect(chipText('class')).toBe('開課班：全部');
      expect(chipText('event')).toBe('事件：全部');
      expect(chipText('unsigned')).toBe('簽收：全部');
      expect(chip('event').hasAttribute('data-on')).toBe(false);
    });

    it('值跟預設不同就標成生效（黑框）；期間沒給預設值時不算', () => {
      setValue('event', 'left');
      setValue('unsigned', true);
      setValue('month', '');
      expect(chipText('event')).toBe('事件：退班');
      expect(chip('event').hasAttribute('data-on')).toBe(true);
      expect(chipText('unsigned')).toBe('簽收：只看未簽收');
      expect(chip('unsigned').hasAttribute('data-on')).toBe(true);
      expect(chip('month').hasAttribute('data-on')).toBe(false);
    });

    it('期間給了預設值：離開它才標成生效', () => {
      host.fields.update((fs) =>
        fs.map((f) => (f.key === 'month' ? { ...f, resetValue: 'last30' } : f)),
      );
      fixture.detectChanges();
      expect(chip('month').hasAttribute('data-on')).toBe(false);
      setValue('month', '');
      expect(chipText('month')).toBe('期間：不限期間');
      expect(chip('month').hasAttribute('data-on')).toBe(true);
    });

    it('全部預設值又沒有一直有值的欄：整排不畫；有一欄在篩就畫回來', () => {
      host.fields.update((fs) => fs.filter((f) => f.key !== 'month'));
      fixture.detectChanges();
      expect(q('filter-bar-conditions')).toBeNull();
      setValue('event', 'joined');
      expect(q('filter-bar-conditions')).not.toBeNull();
    });

    // 計畫席 12-17：<640 頁面行動不進搜尋列、也不能消失 —— 排在條件 chip 列後面（DOM 順序＝手機的顯示順序，
    // 641 以上靠 CSS order 回到搜尋列尾）
    it('頁面行動（例：匯出）排在條件 chip 列後面；chip 列不畫時它照樣在', () => {
      const action = q('page-action')!;
      expect(action.textContent!.trim()).toBe('匯出');
      expect(
        q('filter-bar-conditions')!.compareDocumentPosition(action) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        q('filter-bar-toggle')!.compareDocumentPosition(q('filter-bar-conditions')!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      host.fields.update((fs) => fs.filter((f) => f.key !== 'month'));
      fixture.detectChanges();
      expect(q('filter-bar-conditions')).toBeNull();
      expect(q('page-action')).not.toBeNull();
    });

    // #3082：預設值本身是個條件（學生狀態「在籍」）時照寫，不寫成「全部」；選項的人數只在選項上
    it('預設值不是「全部…」時 chip 寫它本身；選項帶的人數出現在 sheet，不進 chip', () => {
      host.fields.set([
        {
          key: 'status',
          label: '狀態',
          options: [
            { label: '在籍', value: 'active' },
            { label: '全部', value: 'all' },
          ],
          value: 'active',
          resetValue: 'active',
        },
        {
          key: 'grade',
          label: '年級',
          options: [
            { label: '全部', value: null, count: 12 },
            { label: '國三', value: 'J3', count: 5 },
          ],
          value: 'J3',
        },
      ]);
      fixture.detectChanges();
      expect(chip('status').textContent!.replace(/\s+/g, '')).toBe('狀態：在籍');
      expect(chip('grade').textContent!.replace(/\s+/g, '')).toBe('年級：國三');
      chip('grade').click();
      fixture.detectChanges();
      expect(
        [...q('filter-sheet-grade')!.querySelectorAll('button')].map((b) =>
          b.textContent!.replace(/\s+/g, ' ').trim(),
        ),
      ).toEqual(['全部 12', '國三 5']);
    });

    // #3082：人數主要顯示在桌機下拉的選項上（sheet 那條守手機）
    it('桌機下拉：有 count 的選項在面板裡畫出人數，鈕上的值不帶；可捲清單能用鍵盤聚焦', () => {
      host.fields.set([
        {
          key: 'grade',
          label: '年級',
          options: [
            { label: '全部', value: null, count: 12 },
            { label: '國三', value: 'J3', count: 5 },
          ],
          value: 'J3',
        },
      ]);
      fixture.detectChanges();
      // jsdom 沒有 matchMedia：PrimeNG 的浮層開關時會問（桌機寬＝不是 modal）
      vi.stubGlobal('matchMedia', (q: string) => ({
        matches: false,
        media: q,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }));
      const select = fixture.debugElement.query(By.directive(Select)).componentInstance as Select;
      select.show();
      fixture.detectChanges();
      const options = [...document.querySelectorAll('.p-select-option')].map((o) =>
        o.textContent!.replace(/\s+/g, ' ').trim(),
      );
      expect(options).toEqual(['全部 12', '國三 5']);
      // axe scrollable-region-focusable（#3098 a11y 掃描）：選項不吃焦點，清單容器要能 Tab 進去
      expect(document.querySelector('.p-select-list-container')!.getAttribute('tabindex')).toBe(
        '0',
      );
      expect(q('filter-bar-grade')!.querySelector('.filter-bar__value')!.textContent!.trim()).toBe(
        '國三',
      );
      select.hide();
      fixture.destroy();
      vi.unstubAllGlobals();
    });

    it('點 chip 開 sheet，滑上來後焦點落在那一欄選中的選項', () => {
      setValue('event', 'left');
      chip('event').click();
      fixture.detectChanges();
      expect(q('filter-sheet-event')).not.toBeNull();
      const bar = fixture.debugElement.query(By.directive(FilterBarComponent))
        .componentInstance as unknown as { onSheetShown: () => void };
      bar.onSheetShown(); // p-dialog 的 onShow
      expect(document.activeElement).toBe(sheetOption('event', '退班'));
      // p-dialog 的 [focusOnShow]="false" 這裡守不到：jsdom 沒有版面，PrimeNG 判定沒有可聚焦元素、
      // 本來就不會搶焦點 —— 那條只在真瀏覽器驗（390 實測點「事件」chip，sheet 捲到事件欄、焦點在選中項）
    });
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

  // #3082 計畫席 12-18：多選欄（出勤分頁的結果／班級、成績總覽班級視角的年級）
  // #3082 PR-C（計畫席 12-18）：課程頁的老師——同名靠「教什麼科」分辨；清單讀不到時那組寫一行說明
  describe('選項 hint 與欄位 note', () => {
    const NAMES = [
      '王小明',
      '王小明',
      '李大華',
      '陳美玲',
      '林志強',
      '張雅婷',
      '黃俊傑',
      '吳淑芬',
      '劉建國',
    ];
    const TEACHERS: FilterBarField = {
      key: 'teacher',
      label: '老師',
      kind: 'multi',
      long: true,
      options: NAMES.map((label, i) => ({
        label,
        value: `t${i}`,
        hint: i === 1 ? '數學' : i === 0 ? '國文、作文' : undefined,
      })),
      value: [],
    };
    const open = () => {
      q('filter-bar-toggle')!.click();
      fixture.detectChanges();
    };
    const options = () =>
      [...q('filter-sheet-teacher')!.querySelectorAll('button')].map((b) =>
        b.textContent!.replace(/\s+/g, ''),
      );

    it('sheet 的選項名字下面寫 hint；搜尋也比對 hint（打「數學」找到教數學的那位王小明）', () => {
      host.fields.set([TEACHERS]);
      fixture.detectChanges();
      open();
      expect(options().slice(0, 4)).toEqual(['全部', '王小明國文、作文', '王小明數學', '李大華']);

      const search = q('filter-sheet-teacher')!.querySelector(
        'input[type="search"]',
      ) as HTMLInputElement;
      search.value = '數學';
      search.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      expect(options()).toEqual(['全部', '王小明數學']);
    });

    /** 桌機多選面板（掛在 body）：jsdom 沒有 matchMedia，PrimeNG 開關浮層時會問 */
    const openPanel = (): MultiSelect => {
      vi.stubGlobal('matchMedia', (mq: string) => ({
        matches: false,
        media: mq,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }));
      const ms = fixture.debugElement.query(By.directive(MultiSelect))
        .componentInstance as MultiSelect;
      ms.show();
      fixture.detectChanges();
      return ms;
    };
    const closePanel = (ms: MultiSelect) => {
      ms.hide();
      fixture.destroy();
      vi.unstubAllGlobals();
    };

    // #3107 二讀 H2／MS1：桌機面板也畫 hint；long 的多選面板有搜尋框
    it('桌機面板：有 hint 的選項名字下面畫出那行灰字；long 的多選有搜尋框', () => {
      host.fields.set([TEACHERS]);
      fixture.detectChanges();
      const ms = openPanel();
      const hints = [
        ...document.querySelectorAll('.p-multiselect-option [data-part=option-hint]'),
      ].map((h) => h.textContent!.trim());
      expect(hints).toEqual(['國文、作文', '數學']);
      expect(document.querySelector('.p-multiselect-filter')).not.toBeNull();
      closePanel(ms);
    });

    // #3107 二讀 N2：清單讀不到（沒有選項）時，桌機面板的空清單字就是 note
    it('多選欄帶 note 又沒有選項：桌機面板的空清單字寫 note', () => {
      host.fields.set([{ ...TEACHERS, options: [], note: '沒有讀到老師' }]);
      fixture.detectChanges();
      const ms = openPanel();
      expect(document.querySelector('.p-multiselect-empty-message')!.textContent!.trim()).toBe(
        '沒有讀到老師',
      );
      closePanel(ms);
    });

    it('欄位帶 note：sheet 那組標題下面寫出來；沒帶的組不寫', () => {
      host.fields.set([{ ...TEACHERS, options: [], note: '沒有讀到老師' }, FIELDS()[1]]);
      fixture.detectChanges();
      open();
      expect(
        q('filter-sheet-teacher')!.querySelector('[data-part=sheet-note]')!.textContent!.trim(),
      ).toBe('沒有讀到老師');
      expect(q('filter-sheet-class')!.querySelector('[data-part=sheet-note]')).toBeNull();
      expect(options()).toEqual(['全部']);
    });
  });

  describe('多選欄（kind: multi）', () => {
    const GRADES: FilterBarField = {
      key: 'grade',
      label: '年級',
      kind: 'multi',
      options: [
        { label: '國一', value: 'J1' },
        { label: '國二', value: 'J2' },
        { label: '國三', value: 'J3' },
      ],
      value: [],
    };
    const chipText = () => q('filter-chip-grade')!.textContent!.replace(/\s+/g, '');
    const deskValue = () =>
      q('filter-bar-grade')!.querySelector('.filter-bar__value')!.textContent!.trim();
    const pressed = () =>
      [...q('filter-sheet-grade')!.querySelectorAll('button[aria-pressed="true"]')].map((b) =>
        b.textContent!.trim(),
      );
    const set = (value: unknown[]) => {
      host.fields.set([{ ...GRADES, value }]);
      fixture.detectChanges();
    };

    it('桌機多選面板的可捲清單能用鍵盤聚焦（axe scrollable-region-focusable）', () => {
      set([]);
      vi.stubGlobal('matchMedia', (mq: string) => ({
        matches: false,
        media: mq,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }));
      const ms = fixture.debugElement.query(By.directive(MultiSelect))
        .componentInstance as MultiSelect;
      ms.show();
      fixture.detectChanges();
      expect(
        document.querySelector('.p-multiselect-list-container')!.getAttribute('tabindex'),
      ).toBe('0');
      ms.hide();
      fixture.destroy();
      vi.unstubAllGlobals();
    });

    it('空陣列＝全部：不算在篩、chip 列不畫、桌機鈕寫「全部」', () => {
      set([]);
      expect(q('filter-bar-count')).toBeNull();
      expect(q('filter-bar-conditions')).toBeNull();
      expect(deskValue()).toBe('全部');
    });

    it('鈕值與 chip：一兩個用頓號連，超過兩個寫「第一個 等 N 個」；照選項順序不照勾的順序', () => {
      set(['J3', 'J2']);
      expect(deskValue()).toBe('國二、國三');
      expect(chipText()).toBe('年級：國二、國三');
      expect(q('filter-chip-grade')!.hasAttribute('data-on')).toBe(true);
      expect(q('filter-bar-count')!.textContent!.trim()).toBe('1');
      set(['J3', 'J1', 'J2']);
      expect(deskValue()).toBe('國一 等 3 個');
      expect(chipText()).toBe('年級：國一等3個');
      expect(filterBarChips(host.fields())).toEqual([
        { key: 'grade', label: '年級：國一 等 3 個' },
      ]);
    });

    it('sheet：選項可多按（再按拿掉），「全部」清空；套用發出照選項順序的陣列', () => {
      set(['J2']);
      q('filter-bar-toggle')!.click();
      fixture.detectChanges();
      expect(pressed()).toEqual(['國二']);
      sheetOption('grade', '國三').click();
      sheetOption('grade', '國一').click();
      fixture.detectChanges();
      expect(pressed()).toEqual(['國一', '國二', '國三']);
      sheetOption('grade', '國二').click();
      fixture.detectChanges();
      expect(pressed()).toEqual(['國一', '國三']);
      q('filter-sheet-apply')!.click();
      expect(host.changes.at(-1)).toEqual({ key: 'grade', value: ['J1', 'J3'] });

      set(['J1', 'J3']);
      q('filter-bar-toggle')!.click();
      fixture.detectChanges();
      sheetOption('grade', '全部').click();
      fixture.detectChanges();
      expect(pressed()).toEqual(['全部']);
      q('filter-sheet-apply')!.click();
      expect(host.changes.at(-1)).toEqual({ key: 'grade', value: [] });
    });

    it('「清除」回全部；勾的跟原本一樣（順序不同也算）就不發', () => {
      set(['J1', 'J2']);
      const before = host.changes.length;
      q('filter-bar-toggle')!.click();
      fixture.detectChanges();
      sheetOption('grade', '國一').click();
      sheetOption('grade', '國一').click(); // 拿掉又加回：順序變了、內容沒變
      q('filter-sheet-apply')!.click();
      expect(host.changes.length).toBe(before);

      q('filter-bar-toggle')!.click();
      fixture.detectChanges();
      q('filter-sheet-clear')!.click();
      fixture.detectChanges();
      expect(pressed()).toEqual(['全部']);
      q('filter-sheet-apply')!.click();
      expect(host.changes.at(-1)).toEqual({ key: 'grade', value: [] });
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
