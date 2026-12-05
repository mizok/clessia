import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { DatePicker } from 'primeng/datepicker';
import { MultiSelect } from 'primeng/multiselect';
import type { Course } from '@core/courses.service';
import type { Staff } from '@core/staff.service';
import type { Student } from '@core/students.service';
import {
  EMPTY_CONDITIONS,
  SessionConditionsComponent,
  type SessionConditionField,
  type SessionConditions,
} from './session-conditions.component';

@Component({
  imports: [SessionConditionsComponent],
  template: `<app-session-conditions
    [fields]="fields()"
    [campusIds]="['ca']"
    [teachers]="teachers"
    [classes]="classes"
    [courses]="courses"
    [students]="students"
    [(value)]="value"
  />`,
})
class HostComponent {
  readonly fields = signal<SessionConditionField[]>(['date', 'teacher', 'class']);
  readonly value = signal<SessionConditions>(EMPTY_CONDITIONS);
  readonly teachers = [
    { id: 't1', displayName: '林老師', campusIds: ['ca'], subjectIds: ['m'] },
    { id: 't9', displayName: '別校老師', campusIds: ['other'], subjectIds: ['m'] },
  ] as Staff[];
  readonly classes = [
    { id: 'c1', name: '數學A', courseId: 'co1', campusId: 'ca' },
    { id: 'c2', name: '英文B', courseId: 'co2', campusId: 'ca' },
  ];
  readonly courses = [
    { id: 'co1', name: '數學', campusId: 'ca', subjectId: 'm' },
    { id: 'co2', name: '英文', campusId: 'ca', subjectId: 'e' },
  ] as Course[];
  readonly students = [{ id: 's1', name: '王小明', grade: 'J1', school: null }] as Student[];
}

describe('SessionConditionsComponent', () => {
  let current: { destroy: () => void } | null = null;
  function setup(fields?: SessionConditionField[]) {
    const fixture = TestBed.createComponent(HostComponent);
    current = fixture;
    if (fields) fixture.componentInstance.fields.set(fields);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const ms = (field: string) =>
      fixture.debugElement.query(By.css(`[data-field="${field}"]`)).query(By.directive(MultiSelect))
        .componentInstance as MultiSelect;
    const open = async (field: string) => {
      ms(field).show();
      fixture.detectChanges();
      await fixture.whenStable();
      return document.body.querySelector<HTMLElement>('.p-multiselect-overlay')!;
    };
    return { fixture, el, host: fixture.componentInstance, ms, open };
  }

  // PrimeNG 的浮層會問 matchMedia（jsdom 沒有）
  beforeEach(() =>
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    })),
  );
  // 先拆元件（浮層收起時也會問 matchMedia）再還原
  afterEach(() => {
    current?.destroy();
    current = null;
    vi.unstubAllGlobals();
  });
  afterEach(() =>
    document.body.querySelectorAll('.p-multiselect-overlay').forEach((n) => n.remove()),
  );

  it('fields 決定出現哪幾欄、照順序', () => {
    const { el } = setup(['class', 'date']);
    expect(
      [...el.querySelectorAll('[data-field]')].map((f) => f.getAttribute('data-field')),
    ).toEqual(['class', 'date']);
  });

  // 12-04 主訴：一打開就彈鍵盤。老師／班級／時段／課程沒有搜尋框，直接勾
  it.each(['teacher', 'class'])('打開「%s」下拉：面板裡沒有任何文字輸入框', async (f) => {
    const { open } = setup();
    const panel = await open(f);
    expect(panel).not.toBeNull();
    expect(panel.querySelectorAll('input[type="text"]')).toHaveLength(0);
  });

  it('打開「課程」下拉：沒有文字輸入框', async () => {
    const { open } = setup(['course']);
    const panel = await open('course');
    expect(panel.querySelectorAll('input[type="text"]')).toHaveLength(0);
  });

  it('學生可能上百人：留搜尋框，但打開時焦點不在搜尋框（不自動彈鍵盤）', async () => {
    const { open, ms } = setup(['student']);
    // jsdom 不跑浮層進場動畫，PrimeNG 的自動聚焦在這裡不會發生 —— 直接守設定值（審核 #2796 突變 4）
    expect(ms('student').autofocusFilter).toBe(false);
    const panel = await open('student');
    const search = panel.querySelector('input[type="text"]');
    expect(search).not.toBeNull();
    expect(document.activeElement).not.toBe(search);
  });

  it('老師選項只有頂欄分校的；勾了寫回 value', () => {
    const { ms, fixture, host } = setup();
    const t = ms('teacher');
    expect((t.options as { label: string }[]).map((o) => o.label)).toEqual(['林老師']);
    t.writeValue(['t1']);
    (t as unknown as { onModelChange: (v: unknown) => void }).onModelChange(['t1']);
    fixture.detectChanges();
    expect(host.value().teacherIds).toEqual(['t1']);
  });

  // 12-05 實機：先把迄日補成起日的話，日曆收到完整區間，第二下變成重新開始 —— 選不出跨日
  it('日期區間：只點了起日時迄日留空（日曆還在等第二下），點了迄日才寫回', () => {
    const { fixture, host } = setup(['date']);
    const dp = fixture.debugElement.query(By.directive(DatePicker)).componentInstance as DatePicker;
    const change = (v: unknown) =>
      (dp as unknown as { onModelChange: (v: unknown) => void }).onModelChange(v);
    change([new Date(2026, 11, 1), null]);
    fixture.detectChanges();
    expect(host.value()).toMatchObject({ from: '2026-12-01', to: null });
    change([new Date(2026, 11, 1), new Date(2026, 11, 20)]);
    fixture.detectChanges();
    expect(host.value()).toMatchObject({ from: '2026-12-01', to: '2026-12-20' });
  });

  it('選了課程：班級只剩那門課的、不屬於它的已選班級拿掉', () => {
    const { ms, fixture, host } = setup(['course', 'class']);
    host.value.set({ ...EMPTY_CONDITIONS, classIds: ['c1', 'c2'] });
    fixture.detectChanges();
    (ms('course') as unknown as { onModelChange: (v: unknown) => void }).onModelChange(['co1']);
    fixture.detectChanges();
    expect(host.value().classIds).toEqual(['c1']);
    expect((ms('class').options as { id: string }[]).map((o) => o.id)).toEqual(['c1']);
  });
});
