import { ComponentFixture, TestBed } from '@angular/core/testing';

import { SessionBatchComponent } from './session-batch.component';

describe('SessionBatchComponent', () => {
  let component: SessionBatchComponent;
  let fixture: ComponentFixture<SessionBatchComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SessionBatchComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(SessionBatchComponent);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  // #2651 N-4：最重、會通知所有家長的「停課」不是視覺預設（原本是唯一的橘色實心主鈕）
  it('動作一律描邊、沒有橘色主鈕；停課排最後、前面有分隔線、硃紅描邊', () => {
    fixture.componentRef.setInput('selectedCount', 3);
    fixture.componentRef.setInput('hasCancelled', true);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const actions = [...el.querySelectorAll('button')]
      .map((b) => b.textContent!.trim())
      .filter((t) => t !== '全部取消選取');
    expect(actions).toEqual([
      '改時間（同一天）',
      '改到別天',
      '指派老師',
      '批次代課',
      '恢復課堂',
      '停課',
    ]);
    expect(el.innerHTML).not.toContain('bg-accent-vivid');
    const cancel = el.querySelector('[data-testid="batch-cancel"]')!;
    expect(cancel.className).toContain('text-error-700');
    expect(cancel.previousElementSibling!.getAttribute('aria-hidden')).toBe('true');

    const sheet = vi.fn();
    component.openBatchSheet.subscribe(sheet);
    (cancel as HTMLButtonElement).click();
    expect(sheet).toHaveBeenCalledWith('cancel');
  });
});
