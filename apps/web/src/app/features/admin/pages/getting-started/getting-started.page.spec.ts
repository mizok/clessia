import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { AuthService } from '@core/auth.service';
import {
  SetupProgressService,
  type SetupProgress,
  type SetupStepKey,
} from '@core/setup-progress.service';
import { GettingStartedPage } from './getting-started.page';

const KEYS: SetupStepKey[] = [
  'campuses',
  'courses',
  'classes',
  'feeTemplates',
  'schools',
  'staff',
  'students',
  'enrollments',
];

function progress(done: SetupStepKey[], skipped: SetupStepKey[] = []): SetupProgress {
  const steps = KEYS.map((key) => ({
    key,
    done: done.includes(key),
    skipped: skipped.includes(key),
  }));
  return { steps, complete: steps.every((s) => s.done || s.skipped) };
}

function render(p: SetupProgress | 'fail', perms = ['manage_org_settings']) {
  const api = {
    get: vi.fn(() => (p === 'fail' ? throwError(() => new Error('x')) : of(p))),
    setSkipped: vi.fn((key: SetupStepKey) => of(progress(KEYS.slice(0, 4), [key]))),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: SetupProgressService, useValue: api },
      { provide: AuthService, useValue: { hasPermission: (x: string) => perms.includes(x) } },
    ],
  });
  const fixture = TestBed.createComponent(GettingStartedPage);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const step = (key: string) => el.querySelector(`[data-step="${key}"]`) as HTMLElement;
  const status = (key: string) =>
    step(key).querySelector('[data-testid="step-status"]')!.textContent!.trim();
  const buttons = (key: string) =>
    [...step(key).querySelectorAll('button')].map((b) => b.textContent!.trim());
  return { fixture, el, api, step, status, buttons };
}

describe('開始使用頁', () => {
  it('八步照順序；做完的寫「已完成」、第一個沒做的寫「下一步」、其餘「還沒建」', () => {
    const { el, status } = render(progress(['campuses', 'courses']));
    const titles = [...el.querySelectorAll('li h2')].map((h) => h.firstChild!.textContent!.trim());
    expect(titles).toEqual([
      '分校',
      '課程',
      '班與上課時間',
      '費用方案',
      '學校',
      '人員',
      '學生與家長',
      '第一筆報名',
    ]);
    expect(status('campuses')).toBe('已完成');
    expect(status('classes')).toBe('下一步');
    expect(status('feeTemplates')).toBe('還沒建');
  });

  it('色面講進度：已完成 N／8 步＋下一步（按鈕上的字），不講分校在營運', () => {
    const { el } = render(progress(['campuses', 'courses'], ['schools']));
    const band = el.querySelector('app-page-open')!;
    expect(band.querySelector('h1')!.textContent!.trim()).toBe('已完成 3／8 步。');
    expect(band.querySelector('p')!.textContent!.trim()).toBe('下一步：去開班。');
    expect(band.textContent).not.toContain('分校在營運');
  });

  it('色面：全部做完或略過 → 「建置完成。」、沒有下一步；還沒讀到 → 頁名「開始使用」', () => {
    const done = render(progress(KEYS));
    const band = done.el.querySelector('app-page-open')!;
    expect(band.querySelector('h1')!.textContent!.trim()).toBe('建置完成。');
    expect(band.querySelector('p')!.textContent!.trim()).toBe('');
    TestBed.resetTestingModule();
    const failed = render('fail');
    expect(failed.el.querySelector('app-page-open h1')!.textContent!.trim()).toBe('開始使用');
  });

  it('沒做的步驟有一鍵前往；做完的沒有按鈕', () => {
    const { buttons, fixture } = render(progress(['campuses']));
    const router = TestBed.inject(Router);
    const nav = vi.spyOn(router, 'navigateByUrl').mockResolvedValue(true);
    expect(buttons('campuses')).toEqual([]);
    expect(buttons('courses')).toEqual(['新增課程']);
    (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLButtonElement>('[data-step="courses"] button')!
      .click();
    expect(nav).toHaveBeenCalledWith('/admin/courses');
  });

  it('只有學校、人員可以略過；按了存起來、狀態變「已略過」、算進完成數', () => {
    const { buttons, fixture, api, status, el, step } = render(progress(KEYS.slice(0, 4)));
    expect(buttons('schools')).toEqual(['新增學校', '略過']);
    expect(buttons('staff')).toEqual(['新增人員', '略過']);
    expect(buttons('students')).toEqual(['匯入學生與家長']);

    [...el.querySelectorAll<HTMLButtonElement>('[data-step="schools"] button')]
      .find((b) => b.textContent!.trim() === '略過')!
      .click();
    fixture.detectChanges();
    expect(api.setSkipped).toHaveBeenCalledWith('schools', true);
    expect(status('schools')).toBe('已略過');
    // 略過的步驟不算「下一步」：跳到人員（審核席 #2970 P1）
    expect(status('staff')).toBe('下一步');
    expect(step('schools').getAttribute('aria-current')).toBeNull();
    expect(step('staff').getAttribute('aria-current')).toBe('step');
    expect(buttons('schools')).toEqual(['取消略過']);
    // 色面跟著回應換：略過也算完成一步
    expect(el.querySelector('app-page-open h1')!.textContent!.trim()).toBe('已完成 5／8 步。');
  });

  it('沒有 manage_org_settings：看得到進度，但沒有略過鈕', () => {
    const { buttons } = render(progress([]), []);
    expect(buttons('schools')).toEqual(['新增學校']);
  });

  it('全部完成：說明換成「建置完成」並給回首頁', () => {
    const { el } = render(progress(KEYS));
    expect(el.querySelector('[data-testid="setup-lede"]')!.textContent).toContain('建置完成');
    expect(el.textContent).toContain('回首頁');
  });

  it('讀失敗：顯示讀取失敗，不畫步驟', () => {
    const { el } = render('fail');
    expect(el.textContent).toContain('沒有讀到建置進度');
    expect(el.querySelector('li')).toBeNull();
  });
});
