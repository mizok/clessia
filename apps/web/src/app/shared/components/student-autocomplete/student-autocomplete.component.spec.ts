import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { onTestFinished, vi } from 'vitest';
import { By } from '@angular/platform-browser';
import { AutoComplete } from 'primeng/autocomplete';
import { Subject, of, throwError } from 'rxjs';

import type { Student } from '@core/students.service';
import { injectPersonSearch } from '@shared/utils/person-search.util';

import { typeSearch } from '../../../../testing/type-search';
import { StudentAutocompleteComponent } from './student-autocomplete.component';

describe('StudentAutocompleteComponent', () => {
  let fixture: ComponentFixture<StudentAutocompleteComponent>;
  const list = vi.fn((_search: string) => of({ data: [] as Student[] }));

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [StudentAutocompleteComponent],
    }).compileComponents();

    list.mockReset().mockReturnValue(of({ data: [] }));
    fixture = TestBed.createComponent(StudentAutocompleteComponent);
    fixture.componentRef.setInput(
      'search',
      TestBed.runInInjectionContext(() => injectPersonSearch('學生', list)),
    );
    fixture.detectChanges();
  });

  it('does not force selection by default to avoid clearing IME input prematurely', () => {
    const autoComplete = fixture.debugElement.query(By.directive(AutoComplete))
      .componentInstance as AutoComplete;

    expect(autoComplete.forceSelection).toBe(false);
  });

  // #2468：placeholder 不是可及名稱 —— 三種接法都要落在真正的 input 上
  it('inputId／ariaLabelledBy／ariaLabel 落在真正的 input', () => {
    const input = () => fixture.nativeElement.querySelector('input') as HTMLInputElement;
    expect(input().getAttribute('aria-label')).toBeNull();
    fixture.componentRef.setInput('inputId', 'stu-x');
    fixture.componentRef.setInput('ariaLabelledBy', 'lbl-x');
    fixture.componentRef.setInput('ariaLabel', '篩選學生');
    fixture.detectChanges();
    expect(input().id).toBe('stu-x');
    expect(input().getAttribute('aria-labelledby')).toBe('lbl-x');
    expect(input().getAttribute('aria-label')).toBe('篩選學生');
  });

  // 沒搜成跟搜到 0 筆長得一樣，會讓人以為沒有這位學生（#3734）
  describe('找不到跟沒搜成分開寫', () => {
    const type = (text: string) => typeSearch(fixture, 'input', text);
    const reason = () =>
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-part="student-search-error"][role="alert"]')
        ?.textContent?.trim();
    const NOT_FOUND = '找不到這位學生，換個字再找一次。';
    beforeEach(() => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
        fixture.destroy();
      });
    });

    it.each([
      ['沒有權限', 403, '你沒有搜尋學生的權限，請找有權限的管理員。'],
      ['連不上', 0, '連不上伺服器，搜尋學生沒有完成。檢查網路後再試一次。'],
      ['伺服器出錯', 500, '系統出了點問題，還不知道有沒有這位學生。請稍後再搜尋一次。'],
    ])('%s（%i）：欄位下方寫原因，不寫找不到', async (_name, status, text) => {
      list.mockReturnValue(throwError(() => ({ status })));
      await type('王');
      expect(reason()).toBe(text);
      expect(document.body.textContent).not.toContain('找不到');
    });

    // PrimeNG 收起清單時會清掉沒選到的字，連帶把原因也收掉（直接報名）
    it('只能從清單選的欄位：沒搜成時打的字和原因都留著', async () => {
      fixture.componentRef.setInput('forceSelection', true);
      list.mockReturnValue(throwError(() => ({ status: 500 })));
      await type('王');
      await vi.advanceTimersByTimeAsync(50);
      fixture.detectChanges();
      expect((fixture.nativeElement as HTMLElement).querySelector('input')!.value).toBe('王');
      expect(reason()).toBeDefined();
    });

    it('搜尋成功、0 筆：才寫找不到，沒有原因', async () => {
      await type('王');
      expect(document.body.textContent).toContain(NOT_FOUND);
      expect(reason()).toBeUndefined();
    });

    it('沒搜成後再搜一次成功：原因收掉', async () => {
      list.mockReturnValueOnce(throwError(() => ({ status: 500 })));
      await type('王');
      expect(reason()).toBeDefined();
      await type('王小');
      expect(reason()).toBeUndefined();
    });

    it.each([
      ['清空', ''],
      ['只有空白', '  '],
    ])('%s：不查、原因收掉、不寫找不到；還沒回來的那次也不算', async (_name, text) => {
      const slow = new Subject<{ data: Student[] }>();
      list.mockReturnValueOnce(throwError(() => ({ status: 500 }))).mockReturnValueOnce(slow);
      await type('王');
      await type('王小');
      await type(text);
      slow.error({ status: 500 });
      fixture.detectChanges();
      expect(list).toHaveBeenCalledTimes(2);
      expect(reason()).toBeUndefined();
      expect(document.body.textContent).not.toContain('找不到');
    });

    it('還沒查回來就重來（換分校、重開）：根本沒查完，不寫找不到', async () => {
      list.mockReturnValue(new Subject());
      await type('王');
      fixture.componentInstance.search().reset();
      fixture.detectChanges();
      await vi.advanceTimersByTimeAsync(50);
      fixture.detectChanges();
      expect(list).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).not.toContain('找不到');
    });

    it('頁面把欄位清掉（清除篩選）：原因一起收掉', async () => {
      fixture.componentRef.setInput('value', '王');
      list.mockReturnValue(throwError(() => ({ status: 500 })));
      await type('王小');
      expect(reason()).toBeDefined();
      fixture.componentRef.setInput('value', null);
      fixture.detectChanges();
      expect(reason()).toBeUndefined();
    });
  });

  // #2205（使用者 11-03 裁定）：登記請假彈窗是 showModal() 的 top layer，手機改成內嵌清單
  describe('inline（#2205）', () => {
    const ac = () =>
      fixture.debugElement.query(By.directive(AutoComplete)).componentInstance as AutoComplete;
    const students = ['王一', '王二', '王三'].map((name, i) => ({ id: `s${i}`, name }) as never);

    it('預設不是內嵌：沒有 modifier、捲動照 PrimeNG 預設收起', () => {
      expect(ac().styleClass ?? '').not.toContain('student-autocomplete--inline');
      expect(ac().overlayOptions?.listener).toBeUndefined();
    });

    it('inline：掛 modifier、清單留在自己旁邊；捲動不收起，點外面照常收', () => {
      fixture.componentRef.setInput('inline', true);
      fixture.detectChanges();
      expect(ac().styleClass).toContain('student-autocomplete--inline');
      expect(ac().appendTo()).toBeUndefined(); // 預設 self：不掛 body（top layer 會蓋住）
      const listener = ac().overlayOptions!.listener!;
      const e = new Event('x');
      expect(listener(e, { type: 'scroll', mode: 'overlay', valid: true })).toBe(false);
      expect(listener(e, { type: 'outside', mode: 'overlay', valid: true })).toBe(true);
      expect(listener(e, { type: 'outside', mode: 'overlay', valid: false })).toBe(false);
    });

    it('inline：上下鍵選取照舊（aria-activedescendant 跟著移、Enter 選中）', async () => {
      // PrimeNG overlay 會查 matchMedia（jsdom 沒有）
      vi.stubGlobal('matchMedia', () => ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
      }));
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
      const picked: unknown[] = [];
      fixture.componentInstance.valueChange.subscribe((v) => picked.push(v));
      fixture.componentRef.setInput('inline', true);
      list.mockReturnValue(of({ data: students }));
      fixture.componentInstance.search().search('王');
      fixture.detectChanges();
      const input = (fixture.nativeElement as HTMLElement).querySelector('input')!;
      input.focus();
      input.dispatchEvent(new FocusEvent('focus'));
      ac().show();
      fixture.detectChanges();
      await fixture.whenStable();

      const key = (k: string) =>
        input.dispatchEvent(new KeyboardEvent('keydown', { key: k, code: k, bubbles: true }));
      key('ArrowDown');
      key('ArrowDown');
      fixture.detectChanges();
      expect(input.getAttribute('aria-activedescendant')).toMatch(/_1$/);
      key('Enter');
      fixture.detectChanges();
      expect(picked.at(-1)).toMatchObject({ id: 's1' });
    });

    // jsdom 不載全域樣式：直接讀 styles.css 守「內嵌版的 .p-overlay 排進版面、清單不內捲」，而且不分寬度
    it('styles.css：內嵌版的 .p-overlay 是 static、清單沒有 200px 上限（不包在 media query 裡）', () => {
      const css = readFileSync(join(resolve(process.cwd(), 'apps/web/src'), 'styles.css'), 'utf8');
      const block = css.match(
        /\n {2}\.student-autocomplete--inline \.p-overlay \{([^}]*)\}\s*\.student-autocomplete--inline \.p-autocomplete-list-container \{([^}]*)\}/,
      );
      expect(block).not.toBeNull();
      expect(block![1]).toMatch(/position:\s*static !important/);
      expect(block![2]).toMatch(/max-height:\s*none !important/);
      // 桌機浮動也會超出對話框底邊（計畫席 11-03）：不能再包回只在手機生效的 media query
      expect(css).not.toMatch(/@media[^{]*\{\s*\.student-autocomplete--inline/);
    });
  });

  it('formats student secondary metadata for duplicate-name disambiguation', () => {
    const component = fixture.componentInstance as any;

    expect(
      component.formatStudentMeta({
        id: 'student-1',
        orgId: 'org-1',
        name: '王小明',
        grade: 'J2',
        school: { id: 'school-1', name: '示範國中', shortName: null },
        birthday: null,
        gender: null,
        phone: null,
        email: null,
        address: null,
        emergencyContactName: null,
        emergencyContactPhone: null,
        notes: null,
        isActive: true,
        parentNames: [],
        campusNames: [],
        hasEnrollments: true,
        createdAt: '2026-04-02T00:00:00Z',
        updatedAt: '2026-04-02T00:00:00Z',
      }),
    ).toBe('國二 · 示範國中');
  });
});
