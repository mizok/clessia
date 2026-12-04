import { ComponentFixture, TestBed } from '@angular/core/testing';

import { SessionFiltersComponent } from './session-filters.component';

describe('SessionFiltersComponent', () => {
  let component: SessionFiltersComponent;
  let fixture: ComponentFixture<SessionFiltersComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SessionFiltersComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(SessionFiltersComponent);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  // 12-04 擁有者：篩選只有工具列「篩選」一個入口，這條只剩結果模式的日期與「清除篩選」
  it('不論哪種檢視都沒有篩選入口；有篩選時只有「清除篩選」', () => {
    for (const showDateRange of [false, true]) {
      fixture.componentRef.setInput('showDateRange', showDateRange);
      fixture.componentRef.setInput('hasActiveFilters', true);
      fixture.detectChanges();
      const labels = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('button:not([aria-label])'),
      ).map((b) => b.textContent?.replace(/\s+/g, ''));
      expect(labels).toEqual(['清除篩選']);
    }
  });

  it('沒有篩選條件時沒有「清除篩選」', () => {
    fixture.componentRef.setInput('showDateRange', false);
    fixture.componentRef.setInput('hasActiveFilters', false);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelectorAll('button')).toHaveLength(0);
  });
});
